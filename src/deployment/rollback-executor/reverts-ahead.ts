import type { ResourceState } from '../../types/state.js';
import { classifyFailedOp, replaySteps, seedsDeleteFirstGuard } from './plan.js';
import { classifyRollbackOp, isReplacementOp, type ReplayMoves } from './plan/classify.js';
import { rolePoliciesBehind } from './plan/role-policy-order.js';
import type { ReplayStep } from './plan/replay-order.js';
import { readsRegeneratingSecret, regeneratesOnRevert } from './regenerated-secrets.js';
import { stringDependencies } from './replay-completed-settle.js';
import {
  isAccountWide,
  ReplayEdges,
  runsInAWave,
  serviceOf,
  shiftOf,
  slotsOf,
  waitsOf,
} from './replay-wave.js';
import type { CompletedOperation, FailedOperation } from './types.js';

type Records = Record<string, ResourceState>;

export interface RevertsAhead {
  /** What the failed Update's old configuration reaches: its revert waits for these. */
  readonly awaits: ReadonlySet<string>;
  /** `awaits` and the reverts those wait for: the replay runs them before every other step. */
  readonly first: ReadonlySet<string>;
  /** For each of `first` that still sends something, the other reverts it waits for, through finished ones. */
  readonly waits: ReadonlyMap<string, ReadonlySet<string>>;
}

const recordOf = (records: Records, id: string): ResourceState | undefined =>
  Object.hasOwn(records, id) ? records[id] : undefined;

/** Whether `revert` takes back a name, a number or an amount the failed attempt may hold. */
function takesFrom(
  failed: FailedOperation,
  revert: CompletedOperation,
  stateResources: Records
): boolean {
  const old = failed.previousState ?? recordOf(stateResources, failed.logicalId);
  if (old === undefined) return true;
  const attempt: CompletedOperation = {
    logicalId: failed.logicalId,
    changeType: 'UPDATE',
    resourceType: failed.resourceType,
    previousState: old,
  };
  const attempted = {
    [failed.logicalId]: { ...old, properties: failed.attemptedProperties ?? old.properties },
  };
  const left = new Set(slotsOf(attempt, attempted).left);
  const taken = slotsOf(revert, stateResources).taken.filter((slot) => left.has(slot));
  if (serviceOf(failed.resourceType) !== serviceOf(revert.resourceType)) {
    // Two services compete for an address, a domain name or an ARN, never for a word both use.
    return taken.some((slot) => /[a-z0-9][.:][a-z0-9]/.test(slot));
  }
  if (taken.length > 0) return true;
  const lowered = new Set(shiftOf(attempt, attempted).lowers);
  return shiftOf(revert, stateResources).raises.some((name) => lowered.has(name));
}

/**
 * For each failed Update a rollback reverts, the completed in-place reverts that go ahead of it, as
 * CloudFormation restores a resource after what it depends on: an ECS service cannot settle on a
 * target group whose health check is still the failed deploy's. Only reverts that wait for no
 * delete, re-create or move: those may take away what the attempt still uses, so they come after it.
 */
export function revertsAhead(
  failedOps: readonly FailedOperation[],
  stateResources: Records,
  completedOps: readonly CompletedOperation[],
  orphanLogicalIds: ReadonlySet<string> = new Set(),
  moves?: ReplayMoves
): Map<FailedOperation, RevertsAhead> {
  const out = new Map<FailedOperation, RevertsAhead>();
  const inPlace = completedOps.filter(
    (op) =>
      op.changeType === 'UPDATE' && !isReplacementOp(op) && !orphanLogicalIds.has(op.logicalId)
  );
  const updates = failedOps.filter(
    (op) =>
      op.changeType === 'UPDATE' &&
      // IAM accepts a write whatever state its dependencies are in.
      !op.resourceType.startsWith('AWS::IAM::') &&
      !orphanLogicalIds.has(op.logicalId) &&
      !seedsDeleteFirstGuard(op) &&
      // A failed op naming this secret resolves the new value only behind it.
      !regeneratesOnRevert(op) &&
      classifyFailedOp(op, stateResources, failedOps) === 'revert-failed-update' &&
      !readsRegeneratingSecret(op.logicalId, stateResources, completedOps)
  );
  if (inPlace.length === 0 || updates.length === 0) return out;

  const done = new Map(completedOps.map((op) => [op.logicalId, op]));
  const oldRecord = (id: string): ResourceState | undefined => {
    const op = done.get(id);
    if (op === undefined) return recordOf(stateResources, id);
    return op.changeType === 'CREATE' ? undefined : op.previousState;
  };
  const inPlaceIds = new Set(inPlace.map((op) => op.logicalId));
  const policies = rolePoliciesBehind(
    updates.map((op) => op.logicalId),
    [...inPlaceIds],
    [...Object.keys(stateResources), ...done.keys()],
    oldRecord
  );
  const reachedFrom = (from: string): Set<string> => {
    const reached = new Set([from]);
    for (const id of reached) {
      for (const dependency of stringDependencies(oldRecord(id)?.dependencies)) {
        reached.add(dependency);
      }
    }
    reached.delete(from);
    return reached;
  };
  const reachedBy = new Map<FailedOperation, string[]>();
  for (const op of updates) {
    const ids = new Set([...reachedFrom(op.logicalId), ...(policies.get(op.logicalId) ?? [])]);
    const candidates = [...ids].filter((id) => inPlaceIds.has(id));
    if (candidates.length > 0) reachedBy.set(op, candidates);
  }
  if (reachedBy.size === 0) return out;

  const edges = new ReplayEdges();
  const orphans = new Set(orphanLogicalIds);
  const steps = replaySteps(
    completedOps,
    stateResources,
    orphans,
    undefined,
    moves,
    (first, then) => edges.add(first, then)
  );
  const waits = waitsOf(steps, edges, stateResources);
  const scope = { stateResources, orphanLogicalIds: orphans, moves, heldForNewer: undefined };
  // What needs an account-wide setting records no dependency on it, so nothing passes one.
  const accountWide = steps.findIndex((step) => isAccountWide(step.op));
  const failedUpdates = failedOps.filter((op) => op.changeType === 'UPDATE');
  /** Its old configuration may read a value only that failed update's own revert restores. */
  const readsFailed = (id: string): boolean => {
    const reached = reachedFrom(id);
    return failedUpdates.some((op) => reached.has(op.logicalId));
  };
  const alreadyDone = (step: ReplayStep): boolean =>
    classifyRollbackOp(step.op, stateResources, orphans, moves) === 'skip-already-done';
  const movable = steps.map(
    (step, at) =>
      (accountWide === -1 || at < accountWide) &&
      inPlaceIds.has(step.op.logicalId) &&
      !readsFailed(step.op.logicalId) &&
      // A step an earlier run finished sends nothing.
      (runsInAWave(step, scope) || alreadyDone(step)) &&
      !updates.some((op) => takesFrom(op, step.op, stateResources))
  );
  /** The step and every step it waits for, or `undefined` when one of them has to stay behind. */
  const closureOf = (at: number): number[] | undefined => {
    const members = new Set([at]);
    for (const member of members) {
      if (movable[member] !== true) return undefined;
      for (const earlier of waits[member]!) members.add(earlier);
    }
    return [...members];
  };
  const stepsOf = new Map<string, number[]>();
  steps.forEach((step, at) =>
    stepsOf.set(step.op.logicalId, [...(stepsOf.get(step.op.logicalId) ?? []), at])
  );
  for (const [op, candidates] of reachedBy) {
    const awaits = new Set<string>();
    const first = new Set<string>();
    const waitsById = new Map<string, ReadonlySet<string>>();
    for (const id of candidates) {
      const own = stepsOf.get(id) ?? [];
      const closure = own.length === 1 ? closureOf(own[0]!) : undefined;
      if (closure === undefined) continue;
      awaits.add(id);
      for (const at of closure) {
        const own = steps[at]!.op.logicalId;
        first.add(own);
        if (alreadyDone(steps[at]!)) continue;
        const before = new Set(waits[at]!);
        for (const earlier of before) {
          if (alreadyDone(steps[earlier]!)) for (const other of waits[earlier]!) before.add(other);
        }
        waitsById.set(own, new Set([...before].map((earlier) => steps[earlier]!.op.logicalId)));
      }
    }
    if (awaits.size > 0) out.set(op, { awaits, first, waits: waitsById });
  }
  return out;
}

/** `steps` with the reverts some failed Update waits for first, both parts in the order they had. */
export function withRevertsAhead(
  steps: ReplayStep[],
  ahead: ReadonlyMap<FailedOperation, RevertsAhead> | undefined
): ReplayStep[] {
  if (ahead === undefined || ahead.size === 0) return steps;
  const first = new Set([...ahead.values()].flatMap((reverts) => [...reverts.first]));
  const leads = (step: ReplayStep): boolean => first.has(step.op.logicalId);
  return [...steps.filter(leads), ...steps.filter((step) => !leads(step))];
}

/**
 * `ahead` with what each op waits for besides. Such a wait also waits for the op's own
 * dependencies: the outcome of a replaced one decides whether the op is held.
 */
export function withOtherWaits(
  ahead: ReadonlyMap<FailedOperation, RevertsAhead>,
  awaits: ReadonlyMap<FailedOperation, ReadonlySet<string>>
): Map<FailedOperation, RevertsAhead> {
  return new Map(
    [...ahead].map(([op, reverts]) => {
      const others = awaits.get(op);
      if (others === undefined) return [op, reverts] as const;
      const own = stringDependencies(op.previousState?.dependencies);
      return [op, { ...reverts, awaits: new Set([...reverts.awaits, ...others, ...own]) }] as const;
    })
  );
}
