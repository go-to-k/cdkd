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
import {
  holdsAny,
  registryHolders,
  sendGatedDelete,
  type GatedDeleteTarget,
} from './delete-gate.js';
import type { MaskerFn } from '../../provisioning/masked-retry-logger.js';
import type { FailedOperation, RollbackExecutorContext, RollbackReplayResult } from './types.js';
import { mergedLeftLiveReads, type LeftLiveRead } from '../../types/rollback-journal.js';
import { keepRetainedAccessKeys } from '../stack-access-keys.js';
import { isCustomResourceType } from '../../provisioning/custom-resource-secure-references.js';
import { EQUAL_ID_HOOK_TYPES, equalIdScopeBag } from '../type-change-guard.js';
import { mayNameCopy, namesCopy, provesCopy, type CopyRef } from './registry-identity.js';
import {
  attemptReader,
  depsOf,
  isCopy,
  movedIdNeedles,
  movedIdReaders,
  readsMovedId,
} from './moved-id-readers.js';
import { attemptCopy, attemptHolds, attemptReadsReader, attemptSpells } from './attempt-reads.js';

export { attemptReader, movedIdReaders } from './moved-id-readers.js';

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
  /**
   * The failed UPDATE whose attempt this entry is, read by its `dependencies` (`attemptReadsReader`):
   * it holds every delete it may read until that op's revert lands (`settleRevertedAttempt`).
   */
  readonly revertOf?: FailedOperation;
  /** Its op leaves the journal unreverted (a partial automatic revert): every save keeps its reads. */
  leavesJournal?: true;
  /** An attempt's: the logical ids of journal-only copies its sent values spell. */
  readonly spells?: readonly string[];
  /** From the journal's `leftLiveReads`: an earlier, stopped pass of the rollback noted it. */
  readonly saved?: true;
  /** A saved read by a copy a failure left (`leftBy`), which `record` names: it holds a new copy. */
  readonly failed?: true;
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
 * One queue per segment: an id a --revert-failed update moved off is deleted only once no completed
 * op still to revert can read it.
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
    readonly journaled?: readonly { logicalId: string; physicalId: string }[];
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
    ...(segment?.failedOperations ?? []).flatMap((op) => {
      const held = segment?.mayHold?.(op.logicalId) === true;
      const reads = [attemptReader(op, held), attemptReadsReader(op, held, segment?.journaled)];
      return reads.filter((r) => r !== undefined);
    }),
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
 * resource included; one with no record reads anything but its own logical id. `attempting`: a
 * failed UPDATE whose revert has not landed, by what it journaled reading or its attempt spells. A
 * saved read of a copy a failure left holds as that copy did, or by naming the target's physical id.
 */
export function leftLiveCopyReaders(
  queue: Pick<MovedIdCleanupQueue, 'leftLiveReaders' | 'pending'> &
    Partial<Pick<MovedIdCleanupQueue, 'records' | 'listedCopies'>>,
  target: CopyRef & { readonly logicalId: string }
): { leftLive: string[]; queued: string[]; attempting: string[] } {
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
  const attemptReads = (r: LeftLiveReader): boolean =>
    attemptHolds(r) &&
    reads(r.logicalId, r.record, r.readsUnknown === true || attemptSpells(r, target.physicalId));
  return {
    leftLive: ids(
      entries.filter(
        (r) =>
          r.attempt === undefined &&
          (r.saved === undefined || r.failed === true) &&
          r.byPolicy === undefined &&
          r.waiting === undefined &&
          reads(
            r.logicalId,
            r.record,
            r.readsUnknown === true || savedReadOf(r, target),
            r.namesNone
          )
      )
    ),
    queued: ids([
      ...queue.pending.filter((p) => reads(p.logicalId, p.sent)),
      ...entries.filter(
        (r) =>
          r.waiting === true && reads(r.logicalId, r.record, r.readsUnknown === true, r.namesNone)
      ),
    ]),
    attempting: ids(entries.filter(attemptReads)),
  };
}

export { mayNameCopy, namesCopy, provesCopy, type CopyRef } from './registry-identity.js';

/** A saved read of exactly this copy by a copy a failure left: an earlier pass's note of it. */
const savedReadOf = (r: LeftLiveReader, target: CopyRef): boolean =>
  r.saved === true && r.failed === true && r.record.properties?.['reads'] === target.physicalId;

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

/**
 * Adds, in place, each reader not noted yet: every queue of the run shares the array. A second
 * note of a copy only adds to it (dependencies, unknown reads) and keeps only the copies both
 * notes say it cannot name; nothing here removes a reader.
 */
export function noteLeftLive(leftLive: LeftLiveReaders, readers: readonly LeftLiveReader[]): void {
  const key = (r: LeftLiveReader): string =>
    JSON.stringify([
      r.logicalId,
      r.attempt ?? null,
      r.revertOf !== undefined,
      r.readsUnknown === true,
      r.record,
    ]);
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
  return (reads ?? []).flatMap((read) => [
    ...read.readers.map((logicalId) => ({
      logicalId,
      saved: true as const,
      record: {
        physicalId: '',
        resourceType: '',
        properties: { reads: read.physicalId },
        dependencies: [read.logicalId],
      },
    })),
    ...(read.leftBy ?? []).map((copy) => ({
      logicalId: copy.logicalId,
      saved: true as const,
      failed: true as const,
      record: {
        physicalId: copy.physicalId,
        resourceType: copy.resourceType,
        // The copy's own entry names no copy it reads, only the logical ids.
        properties:
          copy.logicalId === read.logicalId && copy.physicalId === read.physicalId
            ? { ...copy.scope }
            : { ...copy.scope, reads: read.physicalId },
        dependencies: copy.reads ?? [read.logicalId],
        ...(copy.provisionedBy !== undefined && { provisionedBy: copy.provisionedBy }),
      },
      ...(copy.readsUnknown === true && { readsUnknown: true as const }),
    })),
  ]);
}

/**
 * The ids `leftLive` reads in `stateResources`, as the journal keeps them: after an interrupt, the
 * re-run has no other note of what an earlier pass left live.
 */
export function leftLiveReadsOf(
  leftLive: readonly LeftLiveReader[],
  stateResources: Record<string, ResourceState>,
  listed: readonly SupersededResourceRecord[] = [],
  /**
   * Seeded copies (of these logical ids) no record or row names: the pop, markLeft or failed-op
   * strip about to run takes the journal entry that seeds them.
   */
  seeded: boolean | ((logicalId: string) => boolean) = false
): LeftLiveRead[] {
  const out: LeftLiveRead[] = [];
  // Every copy each logical id may name now: a saved read names them, as a re-run may not know them.
  const copies = new Map<string, Set<string>>();
  const add = (logicalId: string, record: unknown): void => {
    const id = (record as Partial<ResourceState> | undefined)?.physicalId;
    if (typeof id !== 'string' || id.trim() === '') return;
    copies.set(logicalId, (copies.get(logicalId) ?? new Set()).add(id));
  };
  for (const [id, record] of Object.entries(stateResources)) add(id, record);
  for (const r of leftLive) if (isCopy(r)) add(r.logicalId, r.record);
  for (const row of listed) add(row.logicalId, row.state);
  for (const reader of leftLive) {
    // Until its segment leaves the journal, a re-run seeds it again; saved earlier, a later
    // confirmed delete in this run would leave its read behind in the journal.
    const saveSeed = typeof seeded === 'function' ? seeded(reader.logicalId) : seeded;
    if (reader.waiting === true || (reader.seeded === true && !saveSeed)) continue;
    // Saved once its op leaves the journal unreverted; a landed revert on a re-run releases it.
    if (reader.revertOf !== undefined) {
      if (!saveSeed && reader.leavesJournal !== true) continue;
      out.push(...failureCopyReads(attemptCopy(reader, copies), copies));
      continue;
    }
    if (isCopy(reader) && recordedNow({ records: stateResources }, reader)) continue;
    if (
      reader.seeded === true &&
      isCopy(reader) &&
      recordedNow({ records: stateResources, listedCopies: () => listed }, reader)
    ) {
      continue;
    }
    out.push(...failureCopyReads(reader, copies));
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

/**
 * What a copy a failure left reads, of every type: a new copy's delete holds for it, so a re-run
 * must know it once the op that made it has left the journal.
 */
function failureCopyReads(
  reader: LeftLiveReader,
  copies: ReadonlyMap<string, ReadonlySet<string>>
): LeftLiveRead[] {
  const { record } = reader;
  if (!isCopy(reader) || reader.byPolicy === true) return [];
  if (typeof record.physicalId !== 'string' || record.physicalId === '') return [];
  if (typeof record.resourceType !== 'string' || record.resourceType === '') return [];
  const ids = reader.readsUnknown === true ? [...copies.keys()] : depsOf(record);
  // What tells this copy apart from another of its id goes with it, and nothing else of its bag:
  // the journal must not carry a resolved value the state save would have masked.
  const scoped =
    EQUAL_ID_HOOK_TYPES.has(record.resourceType) || record.resourceType === 'AWS::Glue::Connection';
  const scope = equalIdScopeBag(record.resourceType, record.properties);
  const token = record.properties?.['ServiceToken'];
  const leftBy = [
    {
      logicalId: reader.logicalId,
      physicalId: record.physicalId,
      resourceType: record.resourceType,
      ...(scope !== undefined && { scope }),
      ...(isCustomResourceType(record.resourceType) &&
        typeof token === 'string' && { scope: { ServiceToken: token } }),
      ...(scoped &&
        (record.provisionedBy === 'sdk' || record.provisionedBy === 'cc-api') && {
          provisionedBy: record.provisionedBy,
        }),
    },
  ];
  // Its own entry keeps what it reads by logical id, for an id with no copy known yet.
  const own: LeftLiveRead = {
    logicalId: reader.logicalId,
    physicalId: record.physicalId,
    readers: [],
    leftBy: leftBy.map((copy) => ({
      ...copy,
      ...(reader.readsUnknown === true
        ? { readsUnknown: true as const }
        : { reads: depsOf(record).filter((id) => id !== reader.logicalId) }),
    })),
  };
  return [
    own,
    ...ids.flatMap((id) =>
      id === reader.logicalId
        ? []
        : [...(copies.get(id) ?? [])].map((physicalId) => ({
            logicalId: id,
            physicalId,
            readers: [],
            leftBy,
          }))
    ),
  ];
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
      `  Rollback: ${safe(logicalId)} moved off ${shown}, which is sent a Delete once nothing ` +
        `left to roll back or still in AWS reads it, by the end of the rollback at the latest`
    )
  );
}

interface CleanupScope {
  stateResources: Record<string, ResourceState>;
  stackName: string;
  ctx: RollbackExecutorContext;
  result: RollbackReplayResult;
  afterOp: ((logicalId: string) => Promise<void> | void) | undefined;
}

export async function runMovedIdCleanups(
  queue: MovedIdCleanupQueue,
  scope: CleanupScope & {
    interrupted: boolean;
    /** Leave queued an id only copies whose deferred delete is undecided read: decided after. */
    deferWaiting?: boolean;
  }
): Promise<void> {
  // Undecided entries stay queued, so every delete's gate sees them.
  const entries = dependentsFirst(queue.pending.splice(0));
  queue.pending.push(...entries);
  await runCleanupEntries(entries, queue, scope);
}

/** A record the replay has yet to write, or to replay from: its current or its old version. */
export type UnreplayedRecord = {
  readonly logicalId: string;
  readonly record: unknown;
  /** The resource's record now, which a later step may leave live as it is. */
  readonly current?: boolean;
};

function movedOffTarget(
  entry: MovedIdCleanup,
  stateResources: Record<string, ResourceState>
): GatedDeleteTarget {
  const { logicalId, sent } = entry;
  return {
    kind: 'moved-off',
    logicalId,
    physicalId: sent.physicalId,
    resourceType: sent.resourceType,
    properties: sent.properties,
    provisionedBy: sent.provisionedBy,
    record: sent,
    ...(Object.hasOwn(stateResources, logicalId) && { restored: stateResources[logicalId] }),
  };
}

// Ahead of the end only what the end would send now, past the gate too, and what no record still
// to be replayed holds or reads.
function sendableNow(
  entry: MovedIdCleanup,
  queue: MovedIdCleanupQueue,
  scope: CleanupScope,
  unreplayed: readonly UnreplayedRecord[]
): boolean {
  const { logicalId, sent } = entry;
  const { stateResources, ctx } = scope;
  const holds = (record: unknown): boolean =>
    typeof record === 'object' &&
    record !== null &&
    (record as Partial<ResourceState>).physicalId === sent.physicalId;
  if (
    queue.pending.some(
      (other) =>
        other !== entry &&
        ((Array.isArray(other.sent.dependencies) && other.sent.dependencies.includes(logicalId)) ||
          namesSameResource(other.sent, sent))
    )
  ) {
    return false;
  }
  if (Object.values(stateResources).some(holds)) return false;
  const listed = queue.listedCopies?.() ?? ctx.supersededResources ?? [];
  const readers = movedIdReaders(
    logicalId,
    sent,
    stateResources,
    listed,
    holdingEntries(queue),
    aliasesOf(queue, { ...sent, logicalId }),
    queue.listedSince
  );
  if (readers.length > 0) return false;
  if (holdsAny(registryHolders(movedOffTarget(entry, stateResources), queue))) return false;
  const needles = movedIdNeedles(logicalId, sent, stateResources);
  // A current record still to replay may be left live reading the id however it spells it (a
  // Retain-kept create deriving from it): its dependency alone holds it, as the registry's note would.
  return !unreplayed.some(
    ({ logicalId: id, record, current }) =>
      holds(record) ||
      (id !== logicalId &&
        ((current === true && depsOf(record as ResourceState | undefined).includes(logicalId)) ||
          readsMovedId(record, logicalId, needles, false)))
  );
}

/**
 * Sends each queued delete that is sendable now, one at a time, so a later step's reader check
 * no longer counts a moved-off copy this replay deleted.
 */
export async function runReadyMovedIdCleanups(
  queue: MovedIdCleanupQueue,
  scope: CleanupScope & {
    isInterrupted: () => boolean;
    unreplayed: readonly UnreplayedRecord[];
  }
): Promise<void> {
  for (;;) {
    if (queue.pending.length === 0 || scope.isInterrupted()) return;
    const entry = queue.pending.find((e) => sendableNow(e, queue, scope, scope.unreplayed));
    if (entry === undefined) return;
    await runCleanupEntries([entry], queue, { ...scope, interrupted: false });
  }
}

async function runCleanupEntries(
  entries: readonly MovedIdCleanup[],
  queue: MovedIdCleanupQueue,
  scope: CleanupScope & { interrupted: boolean; deferWaiting?: boolean }
): Promise<void> {
  const { stateResources, stackName, ctx, result, afterOp } = scope;
  const { logger } = ctx;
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
      // A seeded copy an earlier pass saved a read of this id by is that pass's.
      const savedBy = new Set(among((r) => r.saved === true));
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
        target: movedOffTarget(entry, stateResources),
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
