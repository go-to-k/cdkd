import {
  CHILD_RECORD_CHANGED_KEY,
  isMarkedChildRow,
  withoutChildRecordMark,
} from '../../state/nested-child-record.js';
import { unsettledPropertiesOf } from '../../state/unsettled-properties.js';
import type { CloudFormationTemplate } from '../../types/resource.js';
import type { ResourceChange, ResourceState, StackState } from '../../types/state.js';
import { safeMsg } from '../../utils/display-safe.js';
import { AccountIdUnavailableError, CdkdError, StateError } from '../../utils/error-handler.js';
import { withLogMuted } from '../../utils/log-mute.js';
import type { DeployEngine } from '../deploy-engine.js';
import { calculateDeployDiff, maskedReadScopeOf } from './deploy-flow/diff.js';
import { refuseUnsafePlan } from './deploy-flow/plan-checks.js';
import { silent } from './untrimmed-run.js';
import { collecting } from '../earlier-comparison.js';
import { nestedChildStackName } from '../nested-child-journal.js';
import { recreateTargetIdsFor } from '../recreate-target-promotion.js';
import { replaceResourceIdsFor } from '../replace-resource-targets.js';
import { lacksMaskedRead } from '../masked-read-runs.js';
import { revertedPropertiesOf } from '../masked-property-fingerprints/spelled-references.js';
import {
  unfinishedChildNote,
  unfinishedNestedChildrenInBackend,
  type JournalReader,
} from '../unfinished-nested-children.js';

const NESTED_STACK_TYPE = 'AWS::CloudFormation::Stack';
const MAX_DEPTH = 32;

type StateReader = (stackName: string) => Promise<Pick<StackState, 'resources'> | undefined>;

/**
 * Whether an unfinished nested stack runs only to send again what a rollback could not put back.
 * Any other unfinished work must keep refusing the deploy, so an unreadable record answers no.
 */
async function runsOnlyForReverted(args: {
  logicalId: string;
  state: StackState;
  template: CloudFormationTemplate;
  stackName: string;
  region: string;
  stateOf: StateReader;
  loadJournal: JournalReader;
}): Promise<boolean> {
  const { logicalId, state, template, stackName, region, stateOf, loadJournal } = args;
  const row = state.resources[logicalId];
  if (row === undefined || !isUnsettledRow(row)) return false;
  const properties = withoutChildRecordMark(row.resourceType, row.properties);
  const unmarked = { ...state, resources: { [logicalId]: { ...row, properties } } };
  try {
    const scope = { state: unmarked, template, stackName, region, loadJournal };
    if ((await unfinishedNestedChildrenInBackend(scope)).size > 0) return false;
    return await holdsOnlyReverted(nestedChildStackName(stackName, logicalId), stateOf);
  } catch {
    return false;
  }
}

const isUnsettledRow = (row: ResourceState | undefined): boolean =>
  row?.resourceType === NESTED_STACK_TYPE &&
  row.properties[CHILD_RECORD_CHANGED_KEY] === 'unsettled';

async function holdsOnlyReverted(
  stackName: string,
  stateOf: StateReader,
  depth = 0
): Promise<boolean> {
  const state = depth > MAX_DEPTH ? undefined : await stateOf(stackName);
  if (state === undefined) return false;
  for (const [id, row] of Object.entries(state.resources)) {
    const reverted = revertedPropertiesOf(row);
    if ([...unsettledPropertiesOf(row)].some((name) => !reverted.includes(name))) return false;
    if (row.resourceType !== NESTED_STACK_TYPE || !isMarkedChildRow(row)) continue;
    if (!isUnsettledRow(row)) return false;
    if (!(await holdsOnlyReverted(nestedChildStackName(stackName, id), stateOf, depth + 1))) {
      return false;
    }
  }
  return true;
}

type Plan = Parameters<typeof calculateDeployDiff>[1];
type PlanChecks = Pick<
  Parameters<typeof refuseUnsafePlan>[1],
  'ssmNameHeals' | 'legacyMaskedReads'
>;

const copied = <T>(value: T): T =>
  (value instanceof Map
    ? new Map([...value].map(([key, held]) => [key, copied(held)]))
    : value instanceof Set
      ? new Set(value)
      : value) as T;

/** `run` with collections of its own: what a trial records must not reach the deploy. */
function withOwnRecords<T extends object>(run: T): T {
  const own = Object.create(Object.getPrototypeOf(run) as object) as T;
  return Object.assign(
    own,
    Object.fromEntries(Object.entries(run).map(([key, value]) => [key, copied(value)]))
  );
}

/** A refusal of the plan, whose text names only template ids; not a failed AWS or S3 call. */
const isRefusal = (error: unknown): error is CdkdError =>
  error instanceof CdkdError &&
  !(error instanceof StateError || error instanceof AccountIdUnavailableError) &&
  error.cause === undefined;

interface Trial {
  refused?: string;
  changes?: ReadonlyMap<string, ResourceChange>;
}

/** The plan of this deploy, and what refuses it, where all unfinished nested stacks but `left` run. */
async function trialWithout(
  engine: DeployEngine,
  plan: Plan,
  checks: PlanChecks,
  reverted: ReadonlySet<string>,
  left: ReadonlySet<string>,
  /** The plan where none of `reverted` runs. */
  without?: Trial['changes']
): Promise<Trial> {
  const { stackName, effectiveTemplate, conditions, parameterValues, unfinishedChildren } = plan;
  const currentState = {
    ...plan.currentState,
    resources: structuredClone(plan.currentState.resources),
  };
  const run = Object.create(engine) as DeployEngine;
  Object.assign(run, {
    options: {
      ...engine.options,
      onNestedStackLeftBehind: undefined,
      ...(engine.options.onOutputsPlanned && { onOutputsPlanned: () => undefined }),
    },
    logger: silent,
    lockManager: Object.assign(Object.create(engine.lockManager) as DeployEngine['lockManager'], {
      // It writes to the lock object.
      listRetiringExports: () => Promise.resolve(),
    }),
    resolver: Object.create(engine.resolver) as DeployEngine['resolver'],
    diffCalculator: collecting(engine.diffCalculator, []),
    earlier: engine.earlier && { ...engine.earlier },
    secretsRun: withOwnRecords(engine.secretsRun),
    noEchoRun: withOwnRecords(engine.noEchoRun),
    replacementRun: withOwnRecords(engine.replacementRun),
    recordedImports: [...engine.recordedImports],
    recordedOutputReads: [...engine.recordedOutputReads],
  });
  return withLogMuted(async () => {
    try {
      const { changes, diffResolverContext } = await calculateDeployDiff(run, {
        ...plan,
        currentState,
        clock: { lap: () => undefined },
        unfinishedChildren: withoutRows(unfinishedChildren, left),
        notRun: left,
      });
      await refuseUnsafePlan(run, {
        ...checks,
        stackName,
        currentState,
        effectiveTemplate,
        parameterValues,
        conditions,
        changes,
        diffResolverContext,
      });
      // The checks take a nested stack that runs as one that gives each of its outputs.
      const ran = withoutRows(reverted, left);
      const scope = {
        ...maskedReadScopeOf(run, {
          stackName,
          currentState,
          effectiveTemplate,
          context: diffResolverContext,
        }),
        unfinished: unfinishedChildren,
        notRun: left,
      };
      const recreated = new Set([
        ...(recreateTargetIdsFor(engine.options.recreateTargets, stackName) ?? []),
        ...(replaceResourceIdsFor(engine.options.replaceResources, stackName) ?? []),
      ]);
      for (const { logicalId, changeType } of changes.values()) {
        const added =
          changeType === 'UPDATE' && without?.get(logicalId)?.changeType === 'NO_CHANGE';
        if (changeType !== 'CREATE' && !added && !recreated.has(logicalId)) continue;
        if (ran.has(logicalId)) continue;
        if (await lacksMaskedRead(logicalId, changes, ran, scope, conditions)) {
          return {
            changes,
            refused: safeMsg`${logicalId} reads a value that cdkd stores masked and that no resource of this deploy gives again.`,
          };
        }
      }
      return { changes };
    } catch (error) {
      if (!isRefusal(error)) throw error;
      return { refused: error.message };
    }
  });
}

const withoutRows = (
  rows: ReadonlySet<string> | undefined,
  left: ReadonlySet<string>
): ReadonlySet<string> => new Set([...(rows ?? [])].filter((id) => !left.has(id)));

/**
 * The unfinished nested stacks this deploy leaves as they are, and why: only a rollback left them so, and
 * a trial of the plan and its checks shows that a run of them would have the deploy refused.
 */
export async function nestedStacksToLeave(
  engine: DeployEngine,
  plan: Plan,
  checks: PlanChecks
): Promise<ReadonlyMap<string, string>> {
  const { currentState: state, effectiveTemplate: template, stackName } = plan;
  const { stackRegion: region, stateBackend } = engine;
  const unfinished = plan.unfinishedChildren ?? new Set<string>();
  const reverted = new Set<string>();
  for (const logicalId of unfinished) {
    if (!isUnsettledRow(state.resources[logicalId])) continue;
    const only = await runsOnlyForReverted({
      logicalId,
      state,
      template,
      stackName,
      region,
      stateOf: async (name) =>
        (await stateBackend.getState(name, region, { readOnly: true }))?.state,
      loadJournal: (name, at) => stateBackend.loadRollbackJournal(name, at),
    });
    if (only) reverted.add(logicalId);
  }
  const left = new Map<string, string>();
  const without =
    reverted.size === 0
      ? undefined
      : (await trialWithout(engine, plan, checks, reverted, reverted)).changes;
  const refusal = async (leaves: ReadonlySet<string>): Promise<string | undefined> =>
    (await trialWithout(engine, plan, checks, reverted, leaves, without)).refused;
  const all = reverted.size === 0 ? undefined : await refusal(new Set());
  if (all !== undefined) for (const logicalId of reverted) left.set(logicalId, all);
  // One that runs can give what another needs, so each addition asks for the others again.
  for (let again = left.size > 1; again;) {
    again = false;
    for (const logicalId of [...left.keys()]) {
      const why = await refusal(withoutRows(new Set(left.keys()), new Set([logicalId])));
      if (why !== undefined) {
        left.set(logicalId, why);
        continue;
      }
      left.delete(logicalId);
      again = true;
    }
  }
  return left;
}

/** Says of each unfinished nested stack whether `changes` runs it. */
export function noteUnfinishedNestedStacks(
  engine: DeployEngine,
  unfinished: ReadonlySet<string>,
  left: ReadonlyMap<string, string>,
  changes: ReadonlyMap<string, ResourceChange>
): void {
  for (const logicalId of unfinished) {
    const why = left.get(logicalId);
    // One left out can still run for a change of its own.
    if (why === undefined || changes.get(logicalId)?.changeType !== 'NO_CHANGE') {
      engine.logger.info(unfinishedChildNote(logicalId));
      continue;
    }
    engine.logger.warn(leftBehindWarning(logicalId, why));
    engine.options.onNestedStackLeftBehind?.();
  }
}

function leftBehindWarning(logicalId: string, why: string): string {
  return (
    safeMsg`${logicalId}: its resources may still hold a value that a deploy sent before it was rolled back. ` +
    'This deploy does not run the nested stack again to put it back, because cdkd would refuse a ' +
    `deploy that does:\n${why}`
  );
}
