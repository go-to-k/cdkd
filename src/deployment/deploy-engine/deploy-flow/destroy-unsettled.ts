import {
  destroySuspectsOf,
  destroyUnsettledMarker,
  markedAtOf,
  unsettledByDeploy,
} from '../../../state/destroy-unsettled.js';
import { nestedChildStackName } from '../../nested-child-journal.js';
import { DELETED_OUTSIDE_READ_TIMEOUT_MS } from '../../deleted-outside-cdkd.js';
import type { ProviderRegistry } from '../../../provisioning/provider-registry.js';
import { RESOURCE_NOT_FOUND } from '../../../types/resource.js';
import { shouldRetainResource, type ResourceState, type StackState } from '../../../types/state.js';
import { CdkdError } from '../../../utils/error-handler.js';
import { displaySafe, safeMsg } from '../../../utils/display-safe.js';
import { pasteableCommand } from '../../../utils/pasteable-command.js';
import { retiredNameGenerationsAfter } from '../../../state/name-generation.js';
import { withGuardReadRetry } from '../../guard-read-retry.js';
import { isCustomResourceType } from '../../../provisioning/custom-resource-secure-references.js';
import { LONGEST_DEFAULT_DEADLINE_MS } from '../../../provisioning/slow-cc-operation-timeouts.js';

const NESTED_STACK_TYPE = 'AWS::CloudFormation::Stack';
const READ_CONCURRENCY = 16;

export type SuspectVerdict = 'gone' | 'present' | 'unreadable';

export interface DestroyUnsettledDeps {
  providerRegistry: Pick<ProviderRegistry, 'getProviderFor' | 'getCloudControlProvider'>;
  /** `undefined`: the child record could not be read. */
  childState: (childStackName: string) => Promise<StackState | null | undefined>;
  logger: { info(message: string): void; warn(message: string): void };
  withPrinting?: <T>(logicalId: string, read: () => Promise<T>) => Promise<T>;
  readTimeoutMs?: number;
  now?: () => number;
}

/** A delete the destroy sent may still run this long: a resource read present stays suspect. */
export const DESTROY_SETTLE_WINDOW_MS = LONGEST_DEFAULT_DEADLINE_MS;

async function withinTimeout<T>(
  work: () => Promise<T>,
  ms: number,
  onTimeout?: () => void
): Promise<T | 'timeout'> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      Promise.resolve().then(work),
      new Promise<'timeout'>((resolve) => {
        timer = setTimeout(() => {
          onTimeout?.();
          resolve('timeout');
        }, ms);
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

/** Never print the read error: it could echo a resolved secret value. */
export async function readSuspect(
  deps: DestroyUnsettledDeps,
  stackName: string,
  logicalId: string,
  record: ResourceState
): Promise<SuspectVerdict> {
  const timeoutMs = deps.readTimeoutMs ?? DELETED_OUTSIDE_READ_TIMEOUT_MS;
  try {
    if (record.resourceType === NESTED_STACK_TYPE) {
      // A nested child's destroy deletes its record last; one still interrupted holds its own marker.
      const child = await withinTimeout(
        () => deps.childState(nestedChildStackName(stackName, logicalId)),
        timeoutMs
      );
      if (child === null) return 'gone';
      if (child === 'timeout' || child === undefined) return 'unreadable';
      return destroySuspectsOf(child) === undefined ? 'present' : 'unreadable';
    }
    // No read answers for a custom resource: its handler, not AWS, made what it stands for.
    if (isCustomResourceType(record.resourceType)) return 'unreadable';
    const { provider } = deps.providerRegistry.getProviderFor({
      resourceType: record.resourceType,
      provisionedBy: record.provisionedBy,
    });
    const properties = record.properties ?? {};
    // A throttle is asked again: refusing on it would block a deploy that should proceed. A read
    // that lost to the timeout stops retrying.
    const stop = new AbortController();
    const read = (): Promise<unknown> =>
      withGuardReadRetry(
        () =>
          provider.readCurrentState !== undefined
            ? provider.readCurrentState(
                record.physicalId,
                logicalId,
                record.resourceType,
                properties
              )
            : deps.providerRegistry
                .getCloudControlProvider()
                .readCurrentState(record.physicalId, logicalId, record.resourceType, properties),
        `${logicalId} existence`,
        { signal: stop.signal, silent: true }
      );
    const printed = deps.withPrinting;
    const result = await withinTimeout(
      printed === undefined ? read : () => printed(logicalId, read),
      timeoutMs,
      () => stop.abort()
    );
    if (result === RESOURCE_NOT_FOUND) return 'gone';
    if (result === 'timeout' || result === undefined) return 'unreadable';
    return 'present';
  } catch {
    return 'unreadable';
  }
}

function suspectRecords(state: StackState): Array<[string, ResourceState]> {
  const suspects = destroySuspectsOf(state);
  if (suspects === undefined) return [];
  return Object.entries(state.resources).filter(
    ([id, record]) =>
      (suspects === 'all' || suspects.has(id)) &&
      typeof record === 'object' &&
      record !== null &&
      !shouldRetainResource(record.deletionPolicy) &&
      (record.resourceType === NESTED_STACK_TYPE ||
        (typeof record.physicalId === 'string' && record.physicalId.trim() !== ''))
  );
}

/**
 * Drops each suspect record AWS reports gone so the diff re-creates it; one still reported stays
 * suspect inside the window. An unreadable one outside `declared` is planned as a delete: no refusal.
 */
export async function reconcileDestroyUnsettled(
  deps: DestroyUnsettledDeps,
  stackName: string,
  state: StackState,
  declared?: ReadonlySet<string>
): Promise<number> {
  if (destroySuspectsOf(state) === undefined) return 0;
  const byDeploy = unsettledByDeploy(state);
  const by = byDeploy ? 'an earlier cdkd deploy or rollback' : 'an interrupted cdkd destroy';
  const suspects = suspectRecords(state);
  const verdicts = new Map<string, SuspectVerdict>();
  let next = 0;
  const worker = async (): Promise<void> => {
    while (next < suspects.length) {
      const [logicalId, record] = suspects[next++]!;
      verdicts.set(logicalId, await readSuspect(deps, stackName, logicalId, record));
    }
  };
  await Promise.all(
    Array.from({ length: Math.min(READ_CONCURRENCY, suspects.length) }, () => worker())
  );

  const refused = suspects.filter(
    ([id]) => verdicts.get(id) === 'unreadable' && (declared === undefined || declared.has(id))
  );
  if (refused.length > 0) throw destroyUnsettledRefusal(stackName, refused, byDeploy);

  const gone = suspects.filter(([id]) => verdicts.get(id) === 'gone');
  for (const [logicalId, record] of gone) {
    const next =
      declared === undefined || declared.has(logicalId) ? 're-creating it' : 'dropping its record';
    deps.logger.info(safeMsg`${logicalId} (${record.resourceType}) was deleted by ${by}; ${next}.`);
    delete state.resources[logicalId];
  }
  // The re-create takes the next name generation, as for any record that leaves.
  Object.assign(
    state,
    retiredNameGenerationsAfter(
      state,
      gone.map(([logicalId, record]) => ({ logicalId, record }))
    )
  );
  const present = suspects.filter(([id]) => verdicts.get(id) !== 'gone').map(([id]) => id);
  const now = (deps.now ?? Date.now)();
  const since = markerSince(state) ?? now;
  // Each suspect's window runs from its own latest delete: a later one restarts it.
  const stamps = markedAtOf(state.destroyUnsettled);
  const startOf = (id: string): number =>
    Object.hasOwn(stamps, id) ? Math.max(since, stamps[id]!) : since;
  const waiting = present.filter((id) => now - startOf(id) < DESTROY_SETTLE_WINDOW_MS);
  if (waiting.length > 0) {
    state.destroyUnsettled = destroyUnsettledMarker(since, waiting, now, byDeploy, stamps);
    const how = waiting.every((id) => verdicts.get(id) === 'present')
      ? 'still exist in AWS'
      : 'were not confirmed gone from AWS';
    deps.logger.warn(
      safeMsg`${waiting.length} resource(s) ${by} of ${stackName} may still be ` +
        safeMsg`deleting ${how}: their records are kept, and the next deploy checks them again.`
    );
  } else {
    delete state.destroyUnsettled;
  }
  return gone.length;
}

function markerSince(state: StackState): number | undefined {
  const since: unknown = (state.destroyUnsettled as { since?: unknown } | null | undefined)?.since;
  return typeof since === 'number' && Number.isFinite(since) ? since : undefined;
}

function destroyUnsettledRefusal(
  stackName: string,
  unreadable: ReadonlyArray<[string, ResourceState]>,
  byDeploy: boolean
): CdkdError {
  const named = unreadable
    .map(([id, record]) => `${displaySafe(id)} (${displaySafe(record.resourceType)})`)
    .join(', ');
  const destroy = pasteableCommand('cdkd destroy', [{ value: stackName, hole: 'stack' }]).command;
  const orphan = pasteableCommand('cdkd state orphan', [
    { value: stackName, hole: 'stack' },
    { flag: '--resource', hole: 'logicalId' },
  ]).command;
  const custom = unreadable.some(([, record]) => isCustomResourceType(record.resourceType))
    ? ' (a custom resource cannot be checked)'
    : '';
  if (byDeploy) {
    return new CdkdError(
      safeMsg`The last cdkd deploy or rollback of ${stackName} did not confirm deleting the resources it ` +
        `removed from its template, replaced or rolled back, and cdkd could not read whether these resources it may have deleted ` +
        `still exist${custom}: ${named}. Deploying now could leave the stack without them while its ` +
        `state names them, so nothing was deployed. For a resource you confirmed is gone from AWS, ` +
        `drop its record so the next deploy re-creates it:\n  ${orphan}\nor remove it from the ` +
        `template: a deploy without it deletes it and checks nothing.`,
      'DEPLOY_DESTROY_UNSETTLED_UNREADABLE'
    );
  }
  return new CdkdError(
    safeMsg`The last cdkd destroy of ${stackName} was interrupted, and cdkd could not read whether ` +
      `these resources it may have deleted still exist${custom}: ${named}. Deploying now could leave the ` +
      `stack without them while its state names them, so nothing was deployed. Finish the destroy, ` +
      `then deploy again:\n  ${destroy}\nor, for a resource you confirmed is gone from AWS, drop its ` +
      `record so the next deploy re-creates it:\n  ${orphan}`,
    'DEPLOY_DESTROY_UNSETTLED_UNREADABLE'
  );
}
