import { AsyncLocalStorage } from 'node:async_hooks';
import { type CcCreateHistory, CcCreateKeys } from './cc-create-keys.js';
import { shouldRetainResource, type ResourceState } from '../types/state.js';

export interface StackRecordsView {
  /** Set on a view that also counts other stacks: this stack's records alone. */
  readonly own?: StackRecordsView;
  readonly stackName?: string;
  /** A rollback: the stacks end with the records they started from. */
  readonly replaying?: true;
  readonly destroying?: true;
  readonly ccCreateKeys?: CcCreateKeys;
  /**
   * The old record of the replacement in progress. Only its create-first call, or the delete that
   * reverses it, may match this holder.
   */
  readonly replacing?: readonly [string, ResourceState];
  readonly live: () => Iterable<readonly [string, ResourceState]>;
  /** Unlike live(), includes a record whose own update is still running. */
  readonly recorded?: () => Iterable<readonly [string, ResourceState]>;
  /** The records as the deploy found them. */
  readonly previous?: () => Iterable<readonly [string, ResourceState]>;
  /**
   * Excludes records this operation is concurrently deleting, or two deletes of a shared rule
   * would each leave it to the other.
   */
  readonly survivors: () => Iterable<readonly [string, ResourceState]>;
  readonly inFlight?: () => Iterable<InFlightWrite>;
  /** What the other stacks of the nested tree are writing, as their records will be. */
  readonly writing?: () => Iterable<readonly [string, StackWrite]>;
  /** In a rollback, the other stacks' records that the rollback deletes or reverts. */
  readonly undoneElsewhere?: () => Iterable<readonly [string, ResourceState]>;
  /** In a rollback, the objects whose delete left them to another record of the nested tree. */
  readonly leftByRollback?: Set<string>;
  /** Another stack's record as this deploy found it; `undefined` when that stack does not run. */
  readonly foundBefore?: (holder: string) => { readonly record?: ResourceState } | undefined;
  /** Each waiting write and the one it waits for. */
  readonly waiting?: Map<string, string>;
  readonly writtenFreshThisRun?: (logicalId: string) => boolean;
  readonly runKey?: object;
  /** The run whose let-go dependents count for this view, where it has no `runKey` of its own. */
  readonly letGoScope?: object | undefined;
  readonly journaledWrites?: () => Iterable<JournaledWrite>;
  readonly retainedLeaving?: (logicalId: string) => boolean;
  /** A rollback leaves this record's resource in AWS, so it must not write over it. */
  readonly keptByReplay?: (logicalId: string) => boolean;
  /** A rollback puts this record's earlier values back in place, Retain or not. */
  readonly revertedByReplay?: (logicalId: string) => boolean;
  readonly removing?: () => Iterable<readonly [string, ResourceState]>;
  readonly recordMovedId?: (
    logicalId: string,
    physicalId: string,
    attributes: Readonly<Record<string, unknown>>
  ) => boolean;
  readonly recordObservedDropped?: (logicalId: string, key: string) => boolean;
  readonly recordObservedEntriesDropped?: (
    logicalId: string,
    key: string,
    detached: (entry: unknown) => boolean
  ) => boolean;
}

function movedIdWriter(
  records: Record<string, ResourceState>,
  keys: CcCreateKeys
): NonNullable<StackRecordsView['recordMovedId']> {
  return (logicalId, physicalId, attributes) => {
    if (!Object.hasOwn(records, logicalId)) return false;
    const record = records[logicalId]!;
    records[logicalId] = {
      ...record,
      physicalId,
      attributes: { ...record.attributes, ...attributes },
    };
    keys.record(logicalId, records[logicalId]);
    return true;
  };
}

/** Also drop the key from the pending readback, or the deploy's drain puts the detached value back. */
function observedDropper(
  records: Record<string, ResourceState>,
  pendingKeyDropped?: (logicalId: string, key: string) => void
): NonNullable<StackRecordsView['recordObservedDropped']> {
  return (logicalId, key) => {
    if (!Object.hasOwn(records, logicalId)) return false;
    pendingKeyDropped?.(logicalId, key);
    const record = records[logicalId]!;
    if (record.observedProperties === undefined) return true;
    const { [key]: _dropped, ...rest } = record.observedProperties;
    records[logicalId] = { ...record, observedProperties: rest };
    return true;
  };
}

interface PendingObservedCaptures {
  readonly observedCaptureTasks: Map<string, Promise<Record<string, unknown> | undefined>>;
  readonly recapturedBaselines: WeakMap<object, object>;
}

function rewritePendingObserved(
  capture: PendingObservedCaptures,
  logicalId: string,
  rewrite: (observed: Record<string, unknown>) => Record<string, unknown>
): void {
  const { observedCaptureTasks: tasks, recapturedBaselines: recaptured } = capture;
  const task = tasks.get(logicalId);
  if (task === undefined) return;
  tasks.set(
    logicalId,
    task.then((observed) => {
      if (observed === undefined) return observed;
      const next = rewrite(observed);
      const from = recaptured.get(observed);
      if (next !== observed && from !== undefined) recaptured.set(next, from);
      return next;
    })
  );
}

export function dropPendingObservedKey(
  capture: PendingObservedCaptures,
  logicalId: string,
  key: string
): void {
  rewritePendingObserved(capture, logicalId, (observed) => {
    if (!Object.hasOwn(observed, key)) return observed;
    const { [key]: _dropped, ...rest } = observed;
    return rest;
  });
}

export function dropPendingObservedEntries(
  capture: PendingObservedCaptures,
  logicalId: string,
  key: string,
  detached: (entry: unknown) => boolean
): void {
  rewritePendingObserved(capture, logicalId, (observed) => {
    const list = observed[key];
    if (!Array.isArray(list) || !list.some(detached)) return observed;
    return { ...observed, [key]: list.filter((entry) => !detached(entry)) };
  });
}

function observedEntriesDropper(
  records: Record<string, ResourceState>,
  pendingEntriesDropped?: (
    logicalId: string,
    key: string,
    detached: (entry: unknown) => boolean
  ) => void
): NonNullable<StackRecordsView['recordObservedEntriesDropped']> {
  return (logicalId, key, detached) => {
    if (!Object.hasOwn(records, logicalId)) return false;
    pendingEntriesDropped?.(logicalId, key, detached);
    const record = records[logicalId]!;
    const list = record.observedProperties?.[key];
    if (!Array.isArray(list)) return true;
    const { [key]: _list, ...rest } = record.observedProperties!;
    records[logicalId] = {
      ...record,
      observedProperties: { ...rest, [key]: list.filter((entry) => !detached(entry)) },
    };
    return true;
  };
}

export interface JournaledWrite {
  readonly resourceType: string;
  readonly physicalId?: string | undefined;
  readonly properties?: Readonly<Record<string, unknown>> | undefined;
  readonly attributes?: Readonly<Record<string, unknown>> | undefined;
}

const verifiedIdentityCaches = new WeakMap<object, Map<string, Promise<void>>>();

/**
 * Cache only matching identity compares; callers delete a rejected entry so the next attempt reads
 * again.
 */
export function verifiedIdentityCache(
  view: StackRecordsView | undefined
): Map<string, Promise<void>> | undefined {
  const key = view?.runKey;
  if (key === undefined) return undefined;
  let cache = verifiedIdentityCaches.get(key);
  if (cache === undefined) {
    cache = new Map();
    verifiedIdentityCaches.set(key, cache);
  }
  return cache;
}

export interface StackWrite {
  readonly before?: ResourceState;
  readonly resourceType: string;
  /** `undefined` while the new values are not known. */
  readonly properties?: Record<string, unknown>;
}

export interface InFlightWrite {
  readonly logicalId: string;
  readonly resourceType: string;
  readonly properties: () => Record<string, unknown> | undefined;
  /** Never rejects. */
  readonly settled: Promise<boolean>;
}

/**
 * `undefined` when the sibling waits, through any chain, for this write. That check and the mark
 * must stay one synchronous step, or the writes of a cycle wait on each other forever.
 */
export async function awaitInFlightSibling(
  view: StackRecordsView,
  self: string,
  sibling: InFlightWrite
): Promise<boolean | undefined> {
  const waiting = view.waiting;
  if (waiting === undefined) return undefined;
  for (let at: string | undefined = sibling.logicalId; at !== undefined; at = waiting.get(at)) {
    if (at === self) return undefined;
  }
  waiting.set(self, sibling.logicalId);
  try {
    return await sibling.settled;
  } finally {
    waiting.delete(self);
  }
}

const stackRecordsStore = new AsyncLocalStorage<StackRecordsView | undefined>();

export function withStackRecords<T>(view: StackRecordsView | undefined, fn: () => T): T {
  return stackRecordsStore.run(view, fn);
}

export function getStackRecords(): StackRecordsView | undefined {
  return stackRecordsStore.getStore();
}

/** For a step that changes other resources: only this stack's are its own to change. */
export function withOwnStackRecords<T>(fn: () => T): T {
  const view = getStackRecords();
  return view?.own === undefined ? fn() : withStackRecords(view.own, fn);
}

/** Leave live() and survivors() alone: the in-flight record must not count as a settled sibling. */
export function withReplacementHolder<T>(
  logicalId: string,
  resourceType: string,
  old: ResourceState | undefined,
  create: () => T
): T {
  const view = getStackRecords();
  if (!view || old?.resourceType !== resourceType) return create();
  return withStackRecords({ ...view, replacing: [logicalId, old] }, create);
}

/** For the delete of a replacement's new copy: the old record, about to be adopted again. */
export function withReadoptedRecord<T>(logicalId: string, old: ResourceState, remove: () => T): T {
  const view = getStackRecords();
  return view ? withStackRecords({ ...view, replacing: [logicalId, old] }, remove) : remove();
}

/**
 * A record with an UPDATE in flight is in neither view, or two updates leaving a shared rule would
 * each leave it to the other.
 */
export function deployStackRecordsView(
  records: Record<string, ResourceState>,
  before: Record<string, ResourceState>,
  deleting: ReadonlySet<string>,
  unsettled: (logicalId: string) => boolean = () => false,
  inFlight?: () => Iterable<InFlightWrite>,
  writtenFresh?: (logicalId: string) => boolean,
  pendingObservedKeyDropped?: (logicalId: string, key: string) => void,
  deletedBeforeCreate?: ReadonlySet<string>,
  history?: CcCreateHistory,
  pendingObservedEntriesDropped?: Parameters<typeof observedEntriesDropper>[1],
  stackName?: string
): StackRecordsView {
  const settled = (): Array<[string, ResourceState]> =>
    Object.entries(records).filter(([lid]) => !unsettled(lid));
  const ccCreateKeys = new CcCreateKeys(records, deletedBeforeCreate, history, before);
  return {
    ...(stackName !== undefined && { stackName }),
    ccCreateKeys,
    ...(inFlight && { inFlight, waiting: new Map<string, string>() }),
    ...(writtenFresh && { writtenFreshThisRun: writtenFresh }),
    // Own runKey, not the bag: the auto-rollback replays over the same bag and must re-read
    // identities.
    runKey: {},
    recordMovedId: movedIdWriter(records, ccCreateKeys),
    recordObservedDropped: observedDropper(records, pendingObservedKeyDropped),
    recordObservedEntriesDropped: observedEntriesDropper(records, pendingObservedEntriesDropped),
    live: settled,
    recorded: () => Object.entries(records),
    previous: () => Object.entries(before),
    retainedLeaving: (lid) =>
      deleting.has(lid) &&
      Object.hasOwn(before, lid) &&
      shouldRetainResource(before[lid]!.deletionPolicy),
    removing: () =>
      Object.entries(before).filter(
        ([lid, record]) => deleting.has(lid) && !shouldRetainResource(record.deletionPolicy)
      ),
    survivors: () => [
      ...settled().filter(([lid]) => !deleting.has(lid)),
      ...Object.entries(before).filter(
        ([lid, record]) => deleting.has(lid) && shouldRetainResource(record.deletionPolicy)
      ),
    ],
  };
}

export function destroyStackRecordsView(records: Record<string, ResourceState>): StackRecordsView {
  // Bound around the delete of a nested stack: a rollback destroys the one it had created.
  const replaying = getStackRecords()?.replaying;
  return {
    destroying: true,
    ...(replaying === true && { replaying }),
    runKey: records,
    live: () => Object.entries(records),
    survivors: () =>
      Object.entries(records).filter(([, record]) => shouldRetainResource(record.deletionPolicy)),
  };
}

export function replayStackRecordsView(
  records: Record<string, ResourceState>,
  orphanLogicalIds: ReadonlySet<string> = new Set(),
  failedOps: ReadonlyArray<{
    resourceType: string;
    logicalId?: string;
    changeType?: string;
    oldDeletedBeforeCreate?: boolean | undefined;
    previousState?:
      | (Pick<ResourceState, 'resourceType'> & Partial<Pick<ResourceState, 'physicalId'>>)
      | undefined;
    physicalId?: string | undefined;
    attemptedProperties?: Record<string, unknown> | undefined;
    physicalIdRecoveredFromError?: boolean | undefined;
    createdResourceIdentity?: string | undefined;
  }> = [],
  history?: CcCreateHistory
): StackRecordsView {
  // Not shouldRetainResource: a replay deletes a rolled-back CREATE under RetainExceptOnCreate.
  const kept = Object.entries(records).filter(
    ([lid, record]) => record.deletionPolicy === 'Retain' || orphanLogicalIds.has(lid)
  );
  const replaced = (op: {
    physicalId?: string | undefined;
    wasReplaced?: boolean | undefined;
    previousState?: { physicalId?: string } | undefined;
  }): boolean =>
    // The engine's own replacement leaves wasReplaced unset.
    op.wasReplaced ?? (op.previousState?.physicalId ?? op.physicalId) !== op.physicalId;
  const updatedInPlace = (lid: string): boolean => {
    const own = [
      ...failedOps,
      ...(history?.completedOps ?? []),
      ...(history?.segments ?? []).flatMap((s) => [...s.operations, ...(s.failedOperations ?? [])]),
    ].filter((op) => op.logicalId === lid);
    return own.length > 0 && own.every((op) => op.changeType === 'UPDATE' && !replaced(op));
  };
  const deleted = new Set<string>();
  for (const op of failedOps) {
    if (!op.oldDeletedBeforeCreate || op.logicalId === undefined) continue;
    const current = records[op.logicalId];
    if (
      current &&
      current.physicalId === op.physicalId &&
      current.resourceType === op.previousState?.resourceType
    )
      deleted.add(op.logicalId);
  }
  const ccCreateKeys = new CcCreateKeys(
    records,
    deleted,
    { failedOps, ...history },
    undefined,
    kept
  );
  return {
    replaying: true,
    ccCreateKeys,
    runKey: records,
    recordMovedId: movedIdWriter(records, ccCreateKeys),
    recordObservedDropped: observedDropper(records),
    recordObservedEntriesDropped: observedEntriesDropper(records),
    live: () => Object.entries(records),
    keptByReplay: (lid) => kept.some(([held]) => held === lid),
    revertedByReplay: (lid) => !orphanLogicalIds.has(lid) && updatedInPlace(lid),
    survivors: () => [
      ...Object.entries(records),
      ...kept.filter(([lid]) => !Object.hasOwn(records, lid)),
    ],
    journaledWrites: () =>
      failedOps
        .filter((op) => op.physicalIdRecoveredFromError !== false)
        .map((op) => {
          const idKey = Object.hasOwn(JOURNALED_IDENTITY_KEYS, op.resourceType)
            ? JOURNALED_IDENTITY_KEYS[op.resourceType]
            : undefined;
          return {
            resourceType: op.resourceType,
            physicalId: op.physicalId,
            properties: op.attemptedProperties,
            ...(idKey !== undefined &&
              op.createdResourceIdentity !== undefined && {
                attributes: { [idKey]: op.createdResourceIdentity },
              }),
          };
        }),
  };
}

const JOURNALED_IDENTITY_KEYS: Readonly<Record<string, string>> = {
  'AWS::IAM::User': 'UserId',
  'AWS::IAM::InstanceProfile': 'InstanceProfileId',
};

export const REVERT_VIEW_RECORD_TYPES: ReadonlySet<string> = new Set([
  'AWS::IAM::Role',
  'AWS::IAM::Group',
  'AWS::IAM::User',
]);

/**
 * Holds only IAM records on purpose: binding others would change what a revert does (e.g. skip
 * security group rule changes).
 */
export function revertStackRecordsView(records: Record<string, ResourceState>): StackRecordsView {
  const principals = (): Array<[string, ResourceState]> =>
    Object.entries(records).filter(([, record]) =>
      REVERT_VIEW_RECORD_TYPES.has(record.resourceType)
    );
  return { runKey: records, live: principals, survivors: principals };
}
