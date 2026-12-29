import { owedDeleteContext } from '../../state/unsettled-properties.js';
import type { ResourceProvider, ResourceUpdateResult } from '../../types/resource.js';
import type { ResourceState, StackState, SupersededResourceRecord } from '../../types/state.js';
import {
  oldCopyGoneCause,
  unrecordedOldCopyRemedy,
  untrackedOldCopyNote,
} from '../old-copy-mismatch.js';
import { displayPhysicalId } from '../../provisioning/secret-physical-id.js';
import { protectionRefusalNote } from '../../provisioning/protection-refusal.js';
import { replacementDeletePolicy } from '../../provisioning/final-snapshot.js';
import { displaySafe } from '../../utils/display-safe.js';
import { describeAwsFailure } from '../../utils/aws-failure-text.js';
import {
  addSuperseded,
  canRecordSuperseded,
  namesSameResource,
  removeSuperseded,
  supersededResourcesOf,
  supersededKeptRemedy,
} from '../superseded-resources.js';
import type { RecordedSecretValues } from '../secret-redaction.js';
import { replayStackMask } from './replay-scope.js';
import { convertDeleteBag } from '../scalar-coerce.js';
import { safe, shownLogicalId, throwIfDeleteSkipped } from './messages.js';
import { sendGatedDelete } from './delete-gate.js';
import type { MaskerFn } from '../../provisioning/masked-retry-logger.js';
import type { FailedOperation, RollbackExecutorContext, RollbackReplayResult } from './types.js';
import { mergedLeftLiveReads, type LeftLiveRead } from '../../types/rollback-journal.js';
import { keepRetainedAccessKeys } from '../stack-access-keys.js';
import { isCustomResourceType } from '../../provisioning/custom-resource-secure-references.js';
import { mayNameCopy, namesCopy, provesCopy, type CopyRef } from './registry-identity.js';

interface MovedIdCleanup {
  readonly logicalId: string;
  readonly sent: ResourceState;
  readonly provider: ResourceProvider;
  readonly provisionedBy: 'sdk' | 'cc-api' | undefined;
  readonly superseded: SupersededResourceRecord | undefined;
  readonly secrets: RecordedSecretValues;
  readonly mask: MaskerFn;
}

/** A record the replay dropped from state while its resource stays live in AWS. */
export interface LeftLiveReader {
  readonly logicalId: string;
  /** Its copy, which names the resource; its `dependencies` are all it reads, unless `readsUnknown`. */
  record: ResourceState;
  /**
   * A failed op's attempt AWS may hold: `record.properties` keeps only what it sent unlike its
   * previous record, whose dependencies say nothing of it. Never settled by a revert: it keeps the
   * id for the run, a needless keep costing a warning and the next deploy's delete.
   */
  readonly attempt?: true;
  /** From the journal's `leftLiveReads`: an earlier, stopped pass of the rollback noted it. */
  readonly saved?: true;
  /**
   * Left by a policy the template or the command chose (`Retain`, `Snapshot`, `--orphan`), and by
   * no failure (every note of it is a policy's): a new-copy delete does not keep for it, as
   * CloudFormation does not.
   */
  byPolicy?: true;
  /** A new copy whose deferred delete has not been decided yet: it holds only until then. */
  waiting?: true;
  /**
   * Seeded because the copy may exist (the journal or a create of this run says so): it holds
   * while no record names it, and leaves only on a confirmed delete (`delete-gate.ts`).
   */
  seeded?: true;
  /**
   * No record of the copy says what it reads: it may read any other logical id of the stack, so it
   * holds every delete but its own logical id's.
   */
  readsUnknown?: true;
  /**
   * Copies it cannot name: made after its record was written (a record from before the deploy
   * that made them), or by an op of its segment that never completed, which nothing waited on.
   */
  namesNone?: readonly CopyRef[];
}

export type LeftLiveReaders = LeftLiveReader[];

export interface MovedIdCleanupQueue {
  readonly pending: MovedIdCleanup[];
  readonly leftLiveReaders: LeftLiveReaders;
  /** The records the replay over this queue keeps: a copy one of them names is recorded. */
  records?: Record<string, ResourceState> | undefined;
  readonly listedCopies: (() => readonly SupersededResourceRecord[]) | undefined;
  readonly onSuperseded: ((entry: SupersededResourceRecord) => void) | undefined;
  readonly onSupersededSettled: ((entry: SupersededResourceRecord) => unknown) | undefined;
  /** The entries the run's saves list for `state`'s resource, loaded ones included. */
  readonly supersededNaming?: ((state: ResourceState) => SupersededResourceRecord[]) | undefined;
  /**
   * When this run began: a row listed earlier holds an id this run moved off only by naming it,
   * as before the registry. Absent: every listed row holds by dependency too.
   */
  readonly listedSince?: number | undefined;
}

export function newMovedIdCleanupQueue(hooks: {
  onSuperseded?: ((entry: SupersededResourceRecord) => void) | undefined;
  onSupersededSettled?: ((entry: SupersededResourceRecord) => unknown) | undefined;
  supersededNaming?: ((state: ResourceState) => SupersededResourceRecord[]) | undefined;
  listedCopies?: (() => readonly SupersededResourceRecord[]) | undefined;
  leftLiveReaders?: LeftLiveReaders | undefined;
  listedSince?: number | undefined;
}): MovedIdCleanupQueue {
  return {
    pending: [],
    leftLiveReaders: hooks.leftLiveReaders ?? [],
    ...(hooks.listedSince !== undefined && { listedSince: hooks.listedSince }),
    listedCopies: hooks.listedCopies,
    onSuperseded: hooks.onSuperseded,
    onSupersededSettled: hooks.onSupersededSettled,
    supersededNaming: hooks.supersededNaming,
  };
}

// Keyed by the run's superseded host: an older segment's cleanup must see what a newer one left.
const leftLiveByHost = new WeakMap<object, LeftLiveReaders>();

const runStartByHost = new WeakMap<object, number>();

export function leftLiveReadersOf(host: object): LeftLiveReaders {
  let leftLive = leftLiveByHost.get(host);
  if (leftLive === undefined) {
    leftLiveByHost.set(host, (leftLive = []));
    runStartByHost.set(host, Date.now());
  }
  return leftLive;
}

/** When this run's registry began: a row listed before it was written before this rollback. */
export function runStartOf(host: object): number | undefined {
  return runStartByHost.get(host);
}

/**
 * One queue per segment: an id a --revert-failed update moved off is deleted only after completed
 * ops revert too.
 */
export function segmentCleanupOptions(
  shared: boolean,
  host: Pick<StackState, 'supersededResources'>,
  /**
   * Settled entries must leave `base` too, or the save carries them and the next deploy re-sends
   * Delete.
   */
  base?: Pick<StackState, 'supersededResources'>,
  /** The segment about to replay: its failed ops' attempts, and the reads saved on it. */
  segment?: {
    readonly failedOperations?: readonly FailedOperation[] | undefined;
    readonly leftLiveReads?: readonly LeftLiveRead[] | undefined;
    /**
     * The automatic rollback's live view: a write accepted or marked after the ops were stamped,
     * or an update call it abandoned that may still write.
     */
    readonly mayHold?: ((logicalId: string) => boolean) | undefined;
  }
): {
  onSuperseded: (entry: SupersededResourceRecord) => void;
  onSupersededSettled: (entry: SupersededResourceRecord) => boolean;
  supersededNaming: (state: ResourceState) => SupersededResourceRecord[];
  listedCopies: () => SupersededResourceRecord[];
  leftLiveReaders: LeftLiveReaders;
  listedSince: number | undefined;
  movedIdCleanups?: MovedIdCleanupQueue;
} {
  const leftLiveReaders = leftLiveReadersOf(host);
  noteLeftLive(leftLiveReaders, [
    ...(segment?.failedOperations ?? []).flatMap(
      (op) => attemptReader(op, segment?.mayHold?.(op.logicalId) === true) ?? []
    ),
    ...savedReaders(segment?.leftLiveReads),
  ]);
  const lists = base === undefined ? [host] : [host, base];
  const listedCopies = (): SupersededResourceRecord[] => [
    ...new Set(lists.flatMap((list) => supersededResourcesOf(list))),
  ];
  const hooks = {
    supersededNaming: (state: ResourceState) =>
      lists.flatMap((list) =>
        supersededResourcesOf(list).filter((own) => namesSameResource(own.state, state))
      ),
    onSuperseded: (entry: SupersededResourceRecord) => addSuperseded(host, entry),
    onSupersededSettled: (entry: SupersededResourceRecord) => {
      let removed = false;
      for (const list of lists) {
        for (const own of supersededResourcesOf(list)) {
          if (!namesSameResource(own.state, entry.state)) continue;
          removeSuperseded(list, own);
          removed = true;
        }
      }
      return removed;
    },
  };
  return shared
    ? {
        ...hooks,
        listedCopies,
        leftLiveReaders,
        listedSince: runStartOf(host),
        movedIdCleanups: newMovedIdCleanupQueue({
          ...hooks,
          listedCopies,
          leftLiveReaders,
          listedSince: runStartOf(host),
        }),
      }
    : { ...hooks, listedCopies, leftLiveReaders, listedSince: runStartOf(host) };
}

function stringLeaves(value: unknown): string[] {
  if (typeof value === 'string') return [value];
  if (typeof value !== 'object' || value === null) return [];
  return Object.values(value).flatMap(stringLeaves);
}

// Any containment keeps the id: a needless keep costs a warning, a wrong delete a resource.
function readsMovedId(
  record: unknown,
  logicalId: string,
  needles: readonly string[],
  anyDependency: boolean
): boolean {
  if (typeof record !== 'object' || record === null) return false;
  const { dependencies, properties } = record as Partial<ResourceState>;
  const depends = Array.isArray(dependencies) && dependencies.includes(logicalId);
  if (!depends && !anyDependency) return false;
  return stringLeaves(properties).some((leaf) => needles.some((needle) => leaf.includes(needle)));
}

/**
 * The one write of a copy this replay leaves live in AWS while neither state nor
 * `supersededResources` records it: the cleanup and the new-copy checks see it only here.
 */
export function noteLeftLiveCopy(
  queue: Pick<MovedIdCleanupQueue, 'leftLiveReaders'>,
  logicalId: string,
  record: ResourceState,
  how: 'policy' | 'unrecorded'
): void {
  noteLeftLive(queue.leftLiveReaders, [
    { logicalId, record, ...(how === 'policy' && { byPolicy: true as const }) },
  ]);
}

/** The logical ids naming the target's resource: its own, and any whose record, entry or row may. */
export function aliasesOf(
  queue: Pick<MovedIdCleanupQueue, 'leftLiveReaders'> &
    Partial<Pick<MovedIdCleanupQueue, 'records' | 'listedCopies'>>,
  target: CopyRef & { readonly logicalId: string }
): Set<string> {
  // A custom resource's id is its handler's to mint, per logical id as it likes: another logical
  // id answering the same one is no evidence it is the same resource.
  if (isCustomResourceType(target.resourceType)) return new Set([target.logicalId]);
  return new Set([
    target.logicalId,
    ...Object.entries(queue.records ?? {})
      .filter(([, record]) => mayNameCopy(record, target))
      .map(([id]) => id),
    ...queue.leftLiveReaders
      .filter((r) => isCopy(r) && mayNameCopy(r.record, target))
      .map((r) => r.logicalId),
    ...(queue.listedCopies?.() ?? [])
      .filter((row) => mayNameCopy(row.state, target))
      .map((row) => row.logicalId),
  ]);
}

/**
 * The logical ids whose copy, live in AWS and recorded nowhere, reads the target copy: `leftLive`,
 * a copy this pass noted, and `queued`, a moved-off id (listed or not) the cleanup deletes last
 * unless a reader keeps it, or a new copy whose deferred delete is still undecided. A copy reads
 * what its record's dependencies name, any logical id whose record or entry names the target's
 * resource included; one with no record reads anything but its own logical id. A failed op's
 * attempt and a saved read are not copies: the failed op's own revert decides for it.
 */
export function leftLiveCopyReaders(
  queue: Pick<MovedIdCleanupQueue, 'leftLiveReaders' | 'pending'> &
    Partial<Pick<MovedIdCleanupQueue, 'records' | 'listedCopies'>>,
  target: CopyRef & { readonly logicalId: string }
): { leftLive: string[]; queued: string[] } {
  const entries = holdingEntries(queue);
  const aliases = aliasesOf(queue, target);
  const reads = (
    logicalId: string,
    record: ResourceState,
    unknown = false,
    namesNone: readonly CopyRef[] = []
  ): boolean =>
    logicalId !== target.logicalId &&
    !provesCopy(record, target) &&
    !namesNone.some((made) => provesCopy(made, target)) &&
    (unknown || depsOf(record).some((d) => aliases.has(d)));
  const ids = (found: Array<{ logicalId: string }>): string[] =>
    [...new Set(found.map(({ logicalId }) => logicalId))].sort();
  return {
    leftLive: ids(
      entries.filter(
        (r) =>
          r.attempt === undefined &&
          r.saved === undefined &&
          r.byPolicy === undefined &&
          r.waiting === undefined &&
          reads(r.logicalId, r.record, r.readsUnknown === true, r.namesNone)
      )
    ),
    queued: ids([
      ...queue.pending.filter((p) => reads(p.logicalId, p.sent)),
      ...entries.filter(
        (r) =>
          r.waiting === true && reads(r.logicalId, r.record, r.readsUnknown === true, r.namesNone)
      ),
    ]),
  };
}

export { mayNameCopy, namesCopy, provesCopy, type CopyRef } from './registry-identity.js';

const isCopy = (r: LeftLiveReader): boolean => r.attempt === undefined && r.saved === undefined;

/** One note of one copy: the same logical id naming the same resource. */
/**
 * Two notes of one copy: its logical id's id and type with the same bag, or a scope proven the same.
 * Notes whose bags differ unproven stay two entries, so neither's reads or scope is lost.
 */
const sameCopy = (a: LeftLiveReader, b: LeftLiveReader): boolean =>
  isCopy(a) &&
  isCopy(b) &&
  a.logicalId === b.logicalId &&
  mayNameCopy(a.record, b.record) &&
  (JSON.stringify(a.record.properties ?? {}) === JSON.stringify(b.record.properties ?? {}) ||
    namesCopy(a.record, b.record));

const depsOf = (record: ResourceState | undefined): string[] =>
  Array.isArray(record?.dependencies)
    ? record.dependencies.filter((d): d is string => typeof d === 'string')
    : [];

/**
 * Adds, in place, each reader not noted yet: every queue of the run shares the array. A second
 * note of a copy only adds to it (dependencies, unknown reads) and keeps only the copies both
 * notes say it cannot name; nothing here removes a reader.
 */
export function noteLeftLive(leftLive: LeftLiveReaders, readers: readonly LeftLiveReader[]): void {
  const key = (r: LeftLiveReader): string =>
    JSON.stringify([r.logicalId, r.attempt ?? null, r.record]);
  const seen = new Set(leftLive.map(key));
  for (const reader of readers) {
    const same = isCopy(reader) ? leftLive.find((r) => sameCopy(r, reader)) : undefined;
    if (same !== undefined) {
      // Kept by a policy only while every note of it says so (a seed says nothing): a note of a
      // failure or a partial answer, in either order, makes it hold.
      if (reader.byPolicy === true && (same.seeded === true || same.byPolicy === true)) {
        same.byPolicy = true;
      }
      if (reader.byPolicy !== true && reader.seeded !== true) delete same.byPolicy;
      if (reader.readsUnknown === true) same.readsUnknown = true;
      const namesNone = (same.namesNone ?? []).filter((c) =>
        (reader.namesNone ?? []).some((d) => provesCopy(d, c))
      );
      if (namesNone.length > 0) same.namesNone = namesNone;
      else delete same.namesNone;
      const deps = depsOf(reader.record).filter((d) => !depsOf(same.record).includes(d));
      if (deps.length > 0) {
        same.record = { ...same.record, dependencies: [...depsOf(same.record), ...deps] };
      }
      if (reader.waiting === true) same.waiting = true;
      else if (reader.seeded !== true) {
        delete same.waiting;
        delete same.seeded;
      }
      continue;
    }
    if (seen.has(key(reader))) continue;
    seen.add(key(reader));
    leftLive.push(reader);
  }
}

/**
 * Whether a record of the replay, or a listed row, of the copy's own logical id names its resource
 * now: another logical id's record of the same resource says nothing of what this copy reads.
 */
function recordedNow(
  queue: Partial<Pick<MovedIdCleanupQueue, 'records' | 'listedCopies'>>,
  r: LeftLiveReader
): boolean {
  const records = queue.records ?? {};
  // The record must carry the copy's reads too: a record of the copy it replaced under the same
  // name (a delete-first replacement) says nothing of what the new one reads.
  const covers = (record: ResourceState | undefined): boolean =>
    r.readsUnknown !== true &&
    record !== undefined &&
    namesCopy(record, r.record) &&
    depsOf(r.record).every((d) => depsOf(record).includes(d));
  return (
    (Object.hasOwn(records, r.logicalId) && covers(records[r.logicalId])) ||
    (queue.listedCopies?.() ?? []).some((row) => row.logicalId === r.logicalId && covers(row.state))
  );
}

/** The registry's entries that hold now: an attempt or a saved read, or a copy no record names. */
export function holdingEntries(
  queue: Pick<MovedIdCleanupQueue, 'leftLiveReaders'> &
    Partial<Pick<MovedIdCleanupQueue, 'records' | 'listedCopies'>>
): LeftLiveReaders {
  return queue.leftLiveReaders.filter((r) => !isCopy(r) || !recordedNow(queue, r));
}

type AttemptSource = Pick<
  FailedOperation,
  | 'logicalId'
  | 'changeType'
  | 'resourceType'
  | 'physicalId'
  | 'attemptedProperties'
  | 'previousState'
  | 'acceptedWrite'
  | 'ownUpdateMarked'
  | 'pendingCloudControlRequest'
>;

/**
 * What a failed CREATE, or an UPDATE AWS may have taken (the automatic rollback's own test: a write
 * accepted or marked, a Cloud Control request left running), may have left in AWS: the leaves it
 * sent unlike its previous record.
 */
export function attemptReader(op: AttemptSource, heldByRun = false): LeftLiveReader | undefined {
  const attempted = op.attemptedProperties;
  if (op.changeType === 'DELETE' || typeof attempted !== 'object' || attempted === null) {
    return undefined;
  }
  const mayHold =
    op.changeType === 'CREATE' ||
    heldByRun ||
    op.acceptedWrite === true ||
    op.ownUpdateMarked === true ||
    op.pendingCloudControlRequest !== undefined;
  if (!mayHold) return undefined;
  const before = new Map(
    leavesByPath(op.changeType === 'UPDATE' ? op.previousState?.properties : undefined)
  );
  const sent = leavesByPath(attempted).filter(([path, value]) => before.get(path) !== value);
  if (sent.length === 0) return undefined;
  return {
    logicalId: op.logicalId,
    attempt: true,
    record: {
      physicalId: typeof op.physicalId === 'string' ? op.physicalId : '',
      resourceType: op.resourceType,
      properties: Object.fromEntries(sent),
      dependencies: [],
    },
  };
}

/** `DeletionPolicy: Retain` leaves a failed CREATE in AWS, its record and what it sent. */
export function noteRetainedCreate(
  leftLive: LeftLiveReaders,
  op: FailedOperation,
  record: ResourceState | undefined
): void {
  const attempt = attemptReader(op);
  // With no record, the copy the seed holds for the op is marked kept by policy all the same.
  const kept =
    record ??
    (typeof op.physicalId === 'string' && op.physicalId !== ''
      ? {
          physicalId: op.physicalId,
          resourceType: op.resourceType,
          properties: op.attemptedProperties ?? {},
          dependencies: [],
          ...(op.provisionedBy !== undefined && { provisionedBy: op.provisionedBy }),
        }
      : undefined);
  noteLeftLive(leftLive, [
    ...(kept === undefined
      ? []
      : [{ logicalId: op.logicalId, record: kept, byPolicy: true as const }]),
    ...(attempt === undefined ? [] : [attempt]),
  ]);
}

/**
 * Every read the journal's segments hold, replayed here or not: a nested child's segment its
 * parent's earlier pass replayed and marked stays until the parent drops it.
 */
export function noteSavedReads(
  host: object,
  segments: ReadonlyArray<{ readonly leftLiveReads?: readonly LeftLiveRead[] | undefined }>
): void {
  noteLeftLive(
    leftLiveReadersOf(host),
    savedReaders(segments.flatMap((s) => s.leftLiveReads ?? []))
  );
}

/** The reads a journal segment holds, as readers of the run. */
export function savedReaders(reads: readonly LeftLiveRead[] | undefined): LeftLiveReader[] {
  return (reads ?? []).flatMap((read) =>
    read.readers.map((logicalId) => ({
      logicalId,
      saved: true as const,
      record: {
        physicalId: '',
        resourceType: '',
        properties: { reads: read.physicalId },
        dependencies: [read.logicalId],
      },
    }))
  );
}

/**
 * The ids `leftLive` reads in `stateResources`, as the journal keeps them: after an interrupt, the
 * re-run has no other note of what an earlier pass left live.
 */
export function leftLiveReadsOf(
  leftLive: readonly LeftLiveReader[],
  stateResources: Record<string, ResourceState>
): LeftLiveRead[] {
  const out: LeftLiveRead[] = [];
  for (const reader of leftLive) {
    // A seeded copy no site noted is saved by no evidence write; a re-run seeds it again.
    if (reader.seeded === true || reader.waiting === true) continue;
    if (isCopy(reader) && recordedNow({ records: stateResources }, reader)) continue;
    const deps =
      reader.attempt === undefined && reader.readsUnknown !== true
        ? reader.record.dependencies
        : Object.keys(stateResources);
    for (const id of Array.isArray(deps) ? deps : []) {
      if (typeof id !== 'string' || id === reader.logicalId || !Object.hasOwn(stateResources, id)) {
        continue;
      }
      const target = stateResources[id];
      // Only a custom resource's revert moves its id off.
      if (!isCustomResourceType(String(target?.resourceType))) continue;
      if (typeof target?.physicalId !== 'string' || target.physicalId.trim() === '') continue;
      if (movedIdReaders(id, target, {}, [], [reader]).length === 0) continue;
      out.push({ logicalId: id, physicalId: target.physicalId, readers: [reader.logicalId] });
    }
  }
  return mergedLeftLiveReads(out);
}

// An array index is a number in the path, so `['x']` and `{ 0: 'x' }` stay apart.
function leavesByPath(
  value: unknown,
  path: ReadonlyArray<string | number> = []
): Array<[string, string]> {
  if (typeof value === 'string') return [[JSON.stringify(path), value]];
  if (Array.isArray(value)) return value.flatMap((v, i) => leavesByPath(v, [...path, i]));
  if (typeof value !== 'object' || value === null) return [];
  return Object.entries(value).flatMap(([key, v]) => leavesByPath(v, [...path, key]));
}

/**
 * The logical ids whose live resource may still read the id `logicalId` moved off (`moved`): a
 * record in state, a listed copy, or a resource the replay left in AWS and dropped from state,
 * whose properties hold that id anywhere (a join may prefix it) or an attribute the revert changed.
 */
export function movedIdReaders(
  logicalId: string,
  moved: Pick<ResourceState, 'physicalId' | 'attributes'> & Partial<CopyRef>,
  stateResources: Record<string, ResourceState>,
  listed: readonly SupersededResourceRecord[],
  leftLive: LeftLiveReaders,
  /** Every logical id whose record names the moved copy (`aliasesOf`); else `logicalId` alone. */
  aliases: ReadonlySet<string> = new Set([logicalId]),
  listedSince?: number
): string[] {
  const movedCopy = typeof moved.resourceType === 'string' ? (moved as CopyRef) : undefined;
  const dependsOnIt = (record: ResourceState): boolean =>
    depsOf(record).some((d) => aliases.has(d));
  const reverted = new Map(
    leavesByPath(
      Object.hasOwn(stateResources, logicalId) ? stateResources[logicalId]?.attributes : undefined
    )
  );
  const needles = [
    moved.physicalId,
    ...leavesByPath(moved.attributes)
      .filter(([path, value]) => reverted.get(path) !== value)
      .map(([, value]) => value),
  ].filter((needle) => typeof needle === 'string' && needle.trim() !== '');
  if (needles.length === 0) return [];
  const readers = [
    ...Object.entries(stateResources).map(([id, record]) => ({
      id,
      record,
      any: false,
      unknown: false,
    })),
    // A listed copy and a copy left live hold what they read when made, however their bags spell
    // it: their dependencies are the fact. An attempt or a saved read carries the id it holds.
    ...listed.map((row) => ({
      id: row.logicalId,
      record: row.state,
      any: false,
      unknown:
        (listedSince === undefined || row.supersededAt >= listedSince) && dependsOnIt(row.state),
    })),
    ...leftLive
      .filter(
        (left) => movedCopy === undefined || !(isCopy(left) && provesCopy(left.record, movedCopy))
      )
      .map((left) => ({
        id: left.logicalId,
        record: left.record,
        any: left.attempt !== undefined,
        unknown:
          !(
            movedCopy !== undefined && (left.namesNone ?? []).some((c) => provesCopy(c, movedCopy))
          ) &&
          (left.readsUnknown === true || (isCopy(left) && dependsOnIt(left.record))),
      })),
  ].filter(
    ({ id, record, any, unknown }) =>
      id !== logicalId && (unknown || readsMovedId(record, logicalId, needles, any))
  );
  return [...new Set(readers.map(({ id }) => id))].sort();
}

// A reader's own moved-off copy goes first, so the id it read is no longer kept for it.
function dependentsFirst(entries: readonly MovedIdCleanup[]): MovedIdCleanup[] {
  const out: MovedIdCleanup[] = [];
  let left = [...entries];
  while (left.length > 0) {
    const ready = left.filter(
      (entry) =>
        !left.some(
          (other) =>
            other !== entry &&
            Array.isArray(other.sent.dependencies) &&
            other.sent.dependencies.includes(entry.logicalId)
        )
    );
    const take = ready.length > 0 ? ready : [left[0]!];
    out.push(...take);
    left = left.filter((entry) => !take.includes(entry));
  }
  return out;
}

/**
 * Retain (and Snapshot without --skip-final-snapshot) keeps the old id; else record it superseded
 * BEFORE the delete.
 */
export async function queueMovedIdCleanup(
  queue: MovedIdCleanupQueue,
  scope: {
    ctx: Pick<RollbackExecutorContext, 'logger' | 'skipFinalSnapshot'>;
    result: Pick<RollbackReplayResult, 'warnings'>;
    mask: MaskerFn;
    stateResources: Record<string, ResourceState>;
  },
  op: { logicalId: string },
  sent: ResourceState,
  answer: Partial<ResourceUpdateResult> | undefined,
  route: {
    provider: ResourceProvider;
    provisionedBy: 'sdk' | 'cc-api' | undefined;
    secrets: RecordedSecretValues;
  }
): Promise<void> {
  const { logicalId } = op;
  const { mask } = scope;
  // A replacing revert that did not finish may leave the copy it moved off live, unlisted.
  if (
    answer?.wasReplaced === true &&
    answer.oldPhysicalIdLeftForCleanup !== true &&
    answer.physicalId !== sent.physicalId &&
    answer.outcome === 'partial'
  ) {
    noteLeftLiveCopy(queue, logicalId, sent, 'unrecorded');
  }
  if (answer?.oldPhysicalIdLeftForCleanup !== true) return;
  if (scope.stateResources[logicalId]?.physicalId === sent.physicalId) return;
  const shown = displaySafe(mask(String(displayPhysicalId(sent.resourceType, sent.physicalId))));
  const policy = sent.updateReplacePolicy;
  if (policy === 'Retain') {
    noteLeftLiveCopy(queue, logicalId, sent, 'policy');
    await keepRetainedAccessKeys(sent.resourceType, logicalId, sent.physicalId);
    scope.ctx.logger.info(
      mask(
        `  Rollback: ${safe(logicalId)} has UpdateReplacePolicy: Retain — the physical id it ` +
          `moved off (${shown}) is not sent a Delete and is no longer tracked by cdkd`
      )
    );
    return;
  }
  if (policy === 'Snapshot' && scope.ctx.skipFinalSnapshot !== true) {
    noteLeftLiveCopy(queue, logicalId, sent, 'policy');
    scope.ctx.logger.warn(
      mask(
        `  ⚠ Rollback: ${safe(logicalId)} has UpdateReplacePolicy: Snapshot, which a custom ` +
          `resource cannot take — the physical id it moved off (${shown}) is not sent a Delete ` +
          `and is no longer tracked by cdkd`
      )
    );
    scope.result.warnings++;
    return;
  }
  const record = canRecordSuperseded(sent, {});
  const superseded: SupersededResourceRecord | undefined =
    record && queue.onSuperseded !== undefined
      ? {
          logicalId,
          supersededAt: Date.now(),
          state: sent,
          ...((policy === 'Delete' || policy === 'RetainExceptOnCreate') && {
            updateReplacePolicy: policy,
          }),
        }
      : undefined;
  if (superseded !== undefined) queue.onSuperseded?.(superseded);
  queue.pending.push({
    logicalId,
    sent,
    provider: route.provider,
    provisionedBy: route.provisionedBy,
    superseded,
    secrets: route.secrets,
    mask,
  });
  scope.ctx.logger.info(
    mask(
      `  Rollback: ${safe(logicalId)} moved off ${shown}, which is sent a Delete once the ` +
        `rollback completes, unless another resource still reads it`
    )
  );
}

export async function runMovedIdCleanups(
  queue: MovedIdCleanupQueue,
  scope: {
    stateResources: Record<string, ResourceState>;
    stackName: string;
    ctx: RollbackExecutorContext;
    result: RollbackReplayResult;
    afterOp: ((logicalId: string) => Promise<void> | void) | undefined;
    interrupted: boolean;
    /** Leave queued an id only copies whose deferred delete is undecided read: decided after. */
    deferWaiting?: boolean;
  }
): Promise<void> {
  const { stateResources, stackName, ctx, result, afterOp } = scope;
  const { logger } = ctx;
  // Undecided entries stay queued, so every delete's gate sees them.
  const entries = dependentsFirst(queue.pending.splice(0));
  queue.pending.push(...entries);
  const deferred: MovedIdCleanup[] = [];
  for (const entry of entries) {
    queue.pending.splice(queue.pending.indexOf(entry), 1);
    const { logicalId, sent, mask, superseded } = entry;
    const shown = displaySafe(mask(String(displayPhysicalId(sent.resourceType, sent.physicalId))));
    const untracked = (why: string): void => {
      noteLeftLiveCopy(queue, logicalId, sent, 'unrecorded');
      ctx.recordEvent?.({
        eventType: 'ROLLBACK_RESOURCE_SUCCEEDED',
        stackName,
        operation: 'UPDATE',
        logicalId,
        resourceType: sent.resourceType,
        ...(entry.provisionedBy && { provisionedBy: entry.provisionedBy }),
        physicalId: sent.physicalId,
        reason: mask(
          `The rollback moved ${logicalId} off ${shown}, which ${why}; it is no longer ` +
            `tracked by cdkd.`
        ),
      });
    };
    if (scope.interrupted) {
      logger.warn(
        mask(
          `  Rollback: the physical id ${safe(logicalId)} moved off (${shown}) was not sent its ` +
            `Delete: the rollback was interrupted. ` +
            (superseded !== undefined
              ? `${supersededKeptRemedy('not-sent')}.`
              : `It is no longer tracked by cdkd; delete what the handler made under it manually.`)
        )
      );
      result.warnings++;
      if (superseded === undefined) untracked('was not sent its Delete (interrupted)');
      continue;
    }
    const settle = async (): Promise<void> => {
      if (superseded === undefined) return;
      queue.onSupersededSettled?.(superseded);
      try {
        await afterOp?.(logicalId);
      } catch (saveError) {
        logger.warn(
          mask(
            `  Rollback: saving state after settling the physical id ${safe(logicalId)} moved ` +
              `off (${shown}) failed: ${displaySafe(describeAwsFailure(saveError).detail)}`
          )
        );
        result.warnings++;
      }
    };
    const holder = Object.entries(stateResources).find(
      ([, record]) =>
        typeof record === 'object' && record !== null && record.physicalId === sent.physicalId
    )?.[0];
    if (holder !== undefined) {
      logger.warn(
        mask(
          `  Rollback: the physical id ${safe(logicalId)} moved off (${shown}) is not sent a ` +
            `Delete: ${safe(holder)} records the same physical id, and cdkd never ` +
            `deletes an id a record names`
        )
      );
      result.warnings++;
      // That record's properties say nothing of what the handler made under the id reads.
      if (superseded === undefined) noteLeftLiveCopy(queue, logicalId, sent, 'unrecorded');
      await settle();
      continue;
    }
    const listed = queue.listedCopies?.() ?? ctx.supersededResources ?? [];
    const holding = holdingEntries(queue);
    const aliases = aliasesOf(queue, { ...sent, logicalId });
    const since = queue.listedSince;
    const readers = movedIdReaders(
      logicalId,
      sent,
      stateResources,
      listed,
      holding,
      aliases,
      since
    );
    if (
      readers.length > 0 &&
      scope.deferWaiting === true &&
      movedIdReaders(
        logicalId,
        sent,
        stateResources,
        listed,
        holding.filter((r) => r.waiting === undefined),
        aliases,
        since
      ).length === 0
    ) {
      deferred.push(entry);
      continue;
    }
    if (readers.length > 0) {
      const among = (keep: (r: LeftLiveReader) => boolean): string[] =>
        movedIdReaders(
          logicalId,
          sent,
          stateResources,
          listed,
          holding.filter(keep),
          aliases,
          since
        );
      // A seeded copy an earlier pass saved a read of is that pass's: this one never saw it read.
      const savedBy = new Set(holding.filter((r) => r.saved === true).map((r) => r.logicalId));
      const reading = among(
        (r) =>
          r.attempt === undefined &&
          r.saved === undefined &&
          !(r.seeded === true && savedBy.has(r.logicalId))
      );
      const attempting = among((r) => r.attempt === true).filter((id) => !reading.includes(id));
      const noted = readers.filter((id) => !reading.includes(id) && !attempting.includes(id));
      const named = readers.map((id) => safe(id)).join(', ');
      const list = (ids: string[]): string => ids.map((id) => safe(id)).join(', ');
      const why = [
        ...(reading.length === 0
          ? []
          : [`${list(reading)} still ${reading.length === 1 ? 'reads' : 'read'} it`]),
        ...(attempting.length === 0
          ? []
          : [
              `the failed ${attempting.length === 1 ? 'operation' : 'operations'} of ` +
                `${list(attempting)} may have written it into AWS, ` +
                `whether or not the rollback reverted ${attempting.length === 1 ? 'it' : 'them'}`,
            ]),
        ...(noted.length === 0
          ? []
          : [
              `an earlier, stopped pass of this rollback left ${list(noted)} in AWS, which may ` +
                `still read it`,
            ]),
      ].join('; ');
      logger.warn(
        mask(
          `  ⚠ Rollback: the physical id ${safe(logicalId)} moved off (${shown}) is not sent a ` +
            `Delete: ${why}. ` +
            (superseded !== undefined
              ? `${supersededKeptRemedy('not-sent')}${reading.length + noted.length === 0 ? '; no action is needed' : ''}.`
              : `It is no longer tracked by cdkd; delete what the handler made under it manually ` +
                `once nothing reads it.`)
        )
      );
      result.warnings++;
      if (superseded === undefined) untracked(`was not sent its Delete while ${named} read it`);
      continue;
    }
    let deleted = false;
    try {
      const sentProperties = await convertDeleteBag(
        sent.resourceType,
        sent.properties,
        [entry.secrets, ctx.logOnlyNeedlesFor?.(logicalId)],
        sent
      );
      const outcome = await sendGatedDelete({
        target: {
          kind: 'moved-off',
          logicalId,
          physicalId: sent.physicalId,
          resourceType: sent.resourceType,
          properties: sent.properties,
          provisionedBy: sent.provisionedBy,
          record: sent,
          ...(Object.hasOwn(stateResources, logicalId) && { restored: stateResources[logicalId] }),
        },
        registry: queue,
        provider: entry.provider,
        resourceType: sent.resourceType,
        properties: sentProperties,
        context: {
          expectedRegion: ctx.region,
          maskStackSecretNames: replayStackMask({
            ctx,
            op: { logicalId },
            secrets: entry.secrets,
          }),
          deletionPolicy: replacementDeletePolicy(sent.updateReplacePolicy),
          supersededCopy: true,
          recordedAttributes: sent.attributes,
          recordedCreateOnlyDrops: sent.acceptedCreateOnlyDrops,
          recordedNoEchoLeaves: sent.noEchoLeaves,
          recordedTypedPayloadLeaves: sent.typedPayloadLeaves,
          recordedCustomResourceStackId: sent.customResourceStackId,
          ...owedDeleteContext(sent),
          maskSecrets: mask,
        },
        printing: {
          ctx,
          op: { logicalId, changeType: 'UPDATE', resourceType: sent.resourceType },
          secrets: entry.secrets,
        },
        retry: { logger, isInterrupted: undefined, mask },
      });
      throwIfDeleteSkipped(
        outcome,
        logicalId,
        sent.physicalId,
        'while deleting the physical id the rollback moved off',
        {
          ctx,
          stackName,
          resourceType: sent.resourceType,
          provisionedBy: entry.provisionedBy,
          mask,
        }
      );
      deleted = true;
    } catch (deleteError) {
      const goneCause = oldCopyGoneCause(deleteError, sent.resourceType);
      if (goneCause !== undefined) {
        logger.warn(
          mask(
            `  ⚠ Rollback: the ${sent.resourceType} ${shownLogicalId(logicalId)} moved off (${shown}) ` +
              `was not deleted: ${goneCause}. ${untrackedOldCopyNote(sent.resourceType)}`
          )
        );
        result.warnings++;
        await settle();
        continue;
      }
      logger.warn(
        mask(
          `  Rollback: ${shownLogicalId(logicalId)} was restored, but deleting the physical id ` +
            `it moved off (${shown}) failed: ${displaySafe(describeAwsFailure(deleteError).detail)}${protectionRefusalNote(deleteError, sent.physicalId)}. ` +
            (superseded !== undefined
              ? `${supersededKeptRemedy({ error: deleteError, resourceType: sent.resourceType, physicalId: sent.physicalId })}.`
              : `${unrecordedOldCopyRemedy(deleteError, 'It is no longer tracked by cdkd; delete what the handler made under it manually')}.`)
        )
      );
      result.warnings++;
      if (superseded === undefined) untracked('its Delete did not complete');
    }
    if (deleted) {
      logger.info(mask(`  ✓ Rollback: ${safe(logicalId)}'s old physical id (${shown}) deleted`));
      await settle();
    }
  }
  queue.pending.push(...deferred);
}
