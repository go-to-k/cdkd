import type {
  CallAs,
  CloudFormationClient,
  DeploymentTargets,
  StackInstanceSummary,
  StackSetOperationPreferences,
  StackSetOperationResultSummary,
} from '@aws-sdk/client-cloudformation';
import {
  deadlineSleep,
  enclosingDeadlineRemainingMs,
  throwIfDeadlineExpired,
} from '../../deployment/resource-deadline.js';
import { isThrottleRefusal, markNonRetryable } from '../../deployment/retryable-errors.js';
import { ambientClientDefaults } from '../../utils/ambient-client-defaults.js';
import { safeMsg } from '../../utils/display-safe.js';
import { maskCallerIdentity } from './caller-identity.js';
import { InterruptedWaitError } from '../interrupt-watch.js';
import { isRedactedRecordedValue } from '../redacted-delete-address.js';
import { getLogger } from '../../utils/logger.js';
import { waitReads } from '../status-read-again.js';
import { waitUnlessInterrupted } from './handler-settle.js';
import type { DirectDelete } from './write-only-delete-parameters.js';
import { isNamed } from './write-only-delete-parameters/direct-delete-wait.js';

export const STACK_SET_TYPE = 'AWS::CloudFormation::StackSet';
export const STACK_SET_GROUPS = 'StackInstancesGroup';

const POLL_MS = 5_000;
/** Holds only where no resource deadline does, as in the cleanup of a failed create. */
const MAX_WAIT_MS = 120 * 60_000;
const RETRY_DELAYS_MS: readonly number[] = [5_000, 10_000, 15_000, 30_000, 30_000];

type Bag = Readonly<Record<string, unknown>>;
type Instance = Pick<StackInstanceSummary, 'Account' | 'Region' | 'OrganizationalUnitId'>;

interface Group {
  readonly units: readonly string[];
  readonly accounts: readonly string[];
  /** Which accounts of the units hold an instance depends on a filter or a file cdkd does not evaluate. */
  readonly partial: boolean;
  /** A recorded member came from a secret, so the record does not say which target it is. */
  readonly hidden: boolean;
  readonly regions: readonly string[];
  readonly spelled: string;
  readonly targets: DeploymentTargets;
}

const strings = (value: unknown): string[] =>
  Array.isArray(value) ? value.filter((v) => v !== null && v !== undefined).map(String) : [];

function groupsOf(properties: Bag): Group[] {
  const groups = properties[STACK_SET_GROUPS];
  if (!Array.isArray(groups)) return [];
  return groups.map((group: Bag | null) => {
    const targets = (group?.['DeploymentTargets'] ?? {}) as Bag;
    const filter = targets['AccountFilterType'];
    const units = strings(targets['OrganizationalUnitIds']);
    const accounts = strings(targets['Accounts']);
    const regions = strings(group?.['Regions']);
    const named = [...units, ...accounts, ...regions, filter, targets['AccountsUrl']];
    const hidden = named.some(isRedactedRecordedValue);
    return {
      units,
      accounts,
      partial: (typeof filter === 'string' && filter !== 'NONE') || Boolean(targets['AccountsUrl']),
      hidden,
      regions,
      spelled: JSON.stringify(targets, Object.keys(targets).sort()),
      targets: targets as DeploymentTargets,
    };
  });
}

/** An operation on a unit reaches its child units, and the template does not say which nest. */
const mayNest = (groups: readonly Group[], { OrganizationalUnitId, Region }: Instance): boolean =>
  OrganizationalUnitId !== undefined &&
  groups.some((group) => group.units.length > 0 && group.regions.includes(Region ?? ''));

type Cover = 'covered' | 'none' | { filteredBy: string };

function coverOf(groups: readonly Group[], instance: Instance): Cover {
  const unit = instance.OrganizationalUnitId;
  const filters: string[] = [];
  for (const group of groups) {
    const here = group.regions.includes(instance.Region ?? '');
    if (group.hidden && (here || group.regions.some(isRedactedRecordedValue)))
      filters.push(group.spelled);
    if (!here) continue;
    const named =
      unit !== undefined && group.units.length > 0
        ? group.units.includes(unit)
        : group.accounts.includes(instance.Account ?? '');
    if (!group.partial) {
      if (named) return 'covered';
    } else if (group.hidden) {
      continue;
    } else if (named || group.units.length === 0 || unit === undefined) {
      filters.push(group.spelled);
    }
  }
  return filters.length === 0 ? 'none' : { filteredBy: filters.sort().join() };
}

/**
 * The live instances the previous template declared and the desired one does not. One neither side
 * declared is not this resource's.
 */
export function instancesLeftBehind(
  previous: Bag,
  desired: Bag,
  live: readonly Instance[]
): { remove: Instance[]; undecided: Instance[] } {
  const [before, after] = [groupsOf(previous), groupsOf(desired)];
  const remove: Instance[] = [];
  const undecided: Instance[] = [];
  for (const instance of live) {
    const was = coverOf(before, instance);
    const is = coverOf(after, instance);
    if (was === 'none' || is === 'covered') continue;
    if (is === 'none' && was === 'covered')
      (mayNest(after, instance) ? undecided : remove).push(instance);
    else if (after.length === 0 && !before.some((group) => group.hidden)) continue;
    else if (typeof was === 'string' || typeof is === 'string' || was.filteredBy !== is.filteredBy)
      undecided.push(instance);
  }
  return { remove, undecided };
}

export interface InstanceDeletion {
  targets: DeploymentTargets;
  regions: string[];
}

/** With nothing declared any more, AWS itself evaluates the filter of a filtered group. */
export function filteredDeletionsOf(previous: Bag, live: readonly Instance[]): InstanceDeletion[] {
  const byTargets = new Map<string, InstanceDeletion>();
  for (const group of groupsOf(previous)) {
    if (!group.partial || group.hidden) continue;
    const held = group.regions.filter((region) =>
      live.some((instance) => instance.Region === region && coverOf([group], instance) !== 'none')
    );
    if (held.length === 0) continue;
    // Each failed update adds the group it sent, so the same targets can come more than once.
    const regions = byTargets.get(group.spelled)?.regions ?? [];
    byTargets.set(group.spelled, {
      targets: group.targets,
      regions: [...new Set([...regions, ...held])],
    });
  }
  return [...byTargets.values()];
}

/** One operation per set of Regions, so that no operation names a pair that is to stay. */
export function deletionsOf(instances: readonly Instance[]): InstanceDeletion[] {
  const regionsByTarget = new Map<string, Set<string>>();
  for (const { Account, OrganizationalUnitId, Region } of instances) {
    const key = OrganizationalUnitId !== undefined ? `ou ${OrganizationalUnitId}` : `ac ${Account}`;
    regionsByTarget.set(key, (regionsByTarget.get(key) ?? new Set()).add(Region ?? ''));
  }
  const merged = new Map<string, { kind: string; ids: string[]; regions: string[] }>();
  for (const [key, set] of regionsByTarget) {
    const regions = [...set].sort();
    const [kind, id] = [key.slice(0, 2), key.slice(3)];
    const slot = `${kind} ${regions.join(' ')}`;
    const entry = merged.get(slot) ?? { kind, ids: [], regions };
    entry.ids.push(id);
    merged.set(slot, entry);
  }
  return [...merged.values()].map(({ kind, ids, regions }) => ({
    targets: kind === 'ou' ? { OrganizationalUnitIds: ids } : { Accounts: ids },
    regions,
  }));
}

/** A role made moments ago: StackSets reports it only as a failed operation. */
export function isRoleNotSpreadYet(reason: string): boolean {
  return /should have '[^']*' role with trust relationship to Role '/.test(reason);
}

interface Session {
  client: CloudFormationClient;
  stackSet: string;
  callAs: { CallAs?: CallAs };
  preferences: { OperationPreferences?: StackSetOperationPreferences };
  waitedMs: number;
}

async function pause(ms: number, session: Session, note = ''): Promise<void> {
  const what = safeMsg`the wait for the operations of stack set ${session.stackSet}`;
  if (!(await waitUnlessInterrupted(deadlineSleep, ms, what))) throw new InterruptedWaitError(what);
  throwIfDeadlineExpired();
  session.waitedMs += ms;
  if (session.waitedMs >= MAX_WAIT_MS && enclosingDeadlineRemainingMs() === Infinity) {
    throw new Error(
      safeMsg`The operations of stack set ${session.stackSet} did not finish in time${note}. Retry once they have.`
    );
  }
}

async function whileBusy<T>(session: Session, send: () => Promise<T>): Promise<T> {
  for (;;) {
    throwIfDeadlineExpired();
    try {
      return await send();
    } catch (error) {
      if (!isNamed(error, 'OperationInProgressException')) throw error;
    }
    await pause(POLL_MS, session);
  }
}

async function liveInstances(session: Session): Promise<Instance[]> {
  const { ListStackInstancesCommand } = await import('@aws-sdk/client-cloudformation');
  const found: Instance[] = [];
  let NextToken: string | undefined;
  do {
    const page = await session.client.send(
      new ListStackInstancesCommand({
        StackSetName: session.stackSet,
        ...session.callAs,
        ...(NextToken !== undefined && { NextToken }),
      })
    );
    for (const { Account, Region, OrganizationalUnitId: unit } of page.Summaries ?? []) {
      // An instance targeted by account answers an empty unit.
      found.push({ Account, Region, ...(unit && { OrganizationalUnitId: unit }) });
    }
    NextToken = page.NextToken;
  } while (NextToken !== undefined);
  return found;
}

interface OperationFailure {
  reason: string;
  /** Somebody stopped it, so it is not sent again. */
  stopped: boolean;
}

/** Undefined once it succeeded, else why it did not. */
async function operationFailure(
  session: Session,
  OperationId: string
): Promise<OperationFailure | undefined> {
  const { DescribeStackSetOperationCommand, ListStackSetOperationResultsCommand } =
    await import('@aws-sdk/client-cloudformation');
  const operation = { StackSetName: session.stackSet, OperationId, ...session.callAs };
  const reads = waitReads(getLogger(), `Stack set ${session.stackSet}`, 'ends-on-interrupt');
  const instancesNotDone = async (): Promise<StackSetOperationResultSummary[]> => {
    const found: StackSetOperationResultSummary[] = [];
    let NextToken: string | undefined;
    do {
      const page = await session.client.send(
        new ListStackSetOperationResultsCommand({
          ...operation,
          ...(NextToken !== undefined && { NextToken }),
        })
      );
      found.push(...(page.Summaries ?? []).filter((s) => s.Status !== 'SUCCEEDED'));
      NextToken = page.NextToken;
    } while (NextToken !== undefined);
    return found;
  };
  for (;;) {
    const answer = await reads.next(() =>
      session.client.send(new DescribeStackSetOperationCommand(operation))
    );
    const StackSetOperation = answer?.StackSetOperation;
    const status = StackSetOperation?.Status;
    // A failure tolerance lets an operation succeed with failed instances.
    const { FailureToleranceCount, FailureTolerancePercentage } =
      session.preferences.OperationPreferences ?? {};
    const tolerant = Boolean(Number(FailureToleranceCount) || Number(FailureTolerancePercentage));
    if (status === 'SUCCEEDED' && !tolerant) return undefined;
    if (status === 'STOPPED') {
      return { reason: StackSetOperation?.StatusReason || status, stopped: true };
    }
    if (status === 'SUCCEEDED' || status === 'FAILED') {
      const failed = await reads.next(instancesNotDone);
      if (failed === undefined) {
        await pause(POLL_MS, session, reads.note());
        continue;
      }
      if (status === 'SUCCEEDED' && failed.length === 0) return undefined;
      const reasons = new Set(failed.map((s) => s.StatusReason).filter(Boolean));
      return {
        reason: [...reasons].slice(0, 3).join('; ') || StackSetOperation?.StatusReason || status,
        stopped: false,
      };
    }
    await pause(POLL_MS, session, reads.note());
  }
}

async function deleteInstances(session: Session, deletion: InstanceDeletion): Promise<void> {
  const { DeleteStackInstancesCommand } = await import('@aws-sdk/client-cloudformation');
  for (let attempt = 0; ; attempt++) {
    throwIfDeadlineExpired();
    const { OperationId } = await whileBusy(session, () =>
      session.client.send(
        new DeleteStackInstancesCommand({
          StackSetName: session.stackSet,
          DeploymentTargets: deletion.targets,
          Regions: deletion.regions,
          RetainStacks: false,
          ...session.callAs,
          ...session.preferences,
        })
      )
    );
    const failure =
      OperationId === undefined
        ? { reason: 'AWS returned no operation id', stopped: false }
        : await operationFailure(session, OperationId);
    if (failure === undefined) return;
    const delay = RETRY_DELAYS_MS[attempt];
    if (
      delay === undefined ||
      failure.stopped ||
      !(isRoleNotSpreadYet(failure.reason) || isThrottleRefusal(new Error(failure.reason)))
    ) {
      // What is worth another try was tried here; the reason may still read as retryable.
      throw markNonRetryable(
        new Error(
          safeMsg`Deleting the stack instances of ${session.stackSet} in ${deletion.regions.join(', ')} failed: ${maskCallerIdentity(failure.reason)}`
        )
      );
    }
    await pause(delay, session);
  }
}

async function withSession<T>(
  region: string,
  stackSet: string,
  properties: Bag,
  use: (session: Session) => Promise<T>
): Promise<T> {
  const { CloudFormationClient } = await import('@aws-sdk/client-cloudformation');
  const client = new CloudFormationClient({ ...ambientClientDefaults(), region });
  const callAs = properties['CallAs'];
  const preferences = properties['OperationPreferences'];
  try {
    return await use({
      client,
      stackSet,
      callAs: typeof callAs === 'string' ? { CallAs: callAs as CallAs } : {},
      preferences:
        preferences !== null && typeof preferences === 'object'
          ? { OperationPreferences: preferences as StackSetOperationPreferences }
          : {},
      waitedMs: 0,
    });
  } finally {
    client.destroy();
  }
}

/** Deletes the stacks of the targets an update dropped, which Cloud Control's handler never learns of. */
export async function deleteDroppedStackInstances(input: {
  region: string;
  physicalId: string;
  previous: Bag;
  desired: Bag;
  warn: (message: string) => void;
}): Promise<void> {
  await withSession(input.region, input.physicalId, input.desired, async (session) => {
    const live = await liveInstances(session);
    const { remove, undecided } = instancesLeftBehind(input.previous, input.desired, live);
    const filtered =
      groupsOf(input.desired).length === 0 ? filteredDeletionsOf(input.previous, live) : [];
    for (const deletion of [...deletionsOf(remove), ...filtered]) {
      throwIfDeadlineExpired();
      await deleteInstances(session, deletion);
    }
    if (undecided.length > 0) {
      const shown = undecided.slice(0, 5).map((i) => `${i.Account ?? '?'}/${i.Region ?? '?'}`);
      // A redacted target is one of these, and the masker may no longer know its value.
      const named = groupsOf(input.previous).some((group) => group.hidden)
        ? ''
        : ` (${shown.join(', ')})`;
      input.warn(
        safeMsg`${undecided.length} stack instance(s) may no longer be targeted${named}, but cdkd cannot tell: an account filter, AccountsUrl, a nested organizational unit or a value redacted from the state decides that. ` +
          'They were left in place. Check them, and delete the ones you dropped with aws cloudformation delete-stack-instances.'
      );
    }
  });
}

/** The delete handler gets no StackInstancesGroup, and a stack set with instances refuses its delete. */
export const stackSetInstancesThenDelete: DirectDelete = {
  applies: (properties) =>
    properties !== undefined &&
    (groupsOf(properties).length > 0 || properties['CallAs'] === 'DELEGATED_ADMIN'),
  run: async ({ region, physicalId, properties = {} }) => {
    const { DeleteStackSetCommand } = await import('@aws-sdk/client-cloudformation');
    await withSession(region, physicalId, properties, async (session) => {
      try {
        const live = await liveInstances(session);
        const { remove } = instancesLeftBehind(properties, {}, live);
        const deletions = [...deletionsOf(remove), ...filteredDeletionsOf(properties, live)];
        for (const deletion of deletions) {
          throwIfDeadlineExpired();
          await deleteInstances(session, deletion);
        }
        throwIfDeadlineExpired();
        await whileBusy(session, () =>
          session.client.send(
            new DeleteStackSetCommand({ StackSetName: physicalId, ...session.callAs })
          )
        );
      } catch (error) {
        if (!isNamed(error, 'StackSetNotFoundException')) throw error;
      }
    });
  },
};
