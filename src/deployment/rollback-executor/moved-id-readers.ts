import type { ResourceState, SupersededResourceRecord } from '../../types/state.js';
import type { FailedOperation } from './types.js';
import { provesCopy, type CopyRef } from './registry-identity.js';
import type { LeftLiveReader, LeftLiveReaders } from './replay-moved-id-cleanup.js';

export const isCopy = (r: LeftLiveReader): boolean =>
  r.attempt === undefined && r.saved === undefined;

export const depsOf = (record: ResourceState | undefined): string[] =>
  Array.isArray(record?.dependencies)
    ? record.dependencies.filter((d): d is string => typeof d === 'string')
    : [];

export function stringLeaves(value: unknown): string[] {
  if (typeof value === 'string') return [value];
  if (typeof value !== 'object' || value === null) return [];
  return Object.values(value).flatMap(stringLeaves);
}

// Any containment keeps the id: a needless keep costs a warning, a wrong delete a resource.
export function readsMovedId(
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

export type AttemptSource = Pick<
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

/** The id `logicalId` moved off, and each attribute value of it the revert changed. */
export function movedIdNeedles(
  logicalId: string,
  moved: Pick<ResourceState, 'physicalId' | 'attributes'>,
  stateResources: Record<string, ResourceState>
): string[] {
  const reverted = new Map(
    leavesByPath(
      Object.hasOwn(stateResources, logicalId) ? stateResources[logicalId]?.attributes : undefined
    )
  );
  return [
    moved.physicalId,
    ...leavesByPath(moved.attributes)
      .filter(([path, value]) => reverted.get(path) !== value)
      .map(([, value]) => value),
  ].filter((needle) => typeof needle === 'string' && needle.trim() !== '');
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
  const needles = movedIdNeedles(logicalId, moved, stateResources);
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
        // A failure's saved read also names the copy it read, which a re-run may know no alias of.
        any: left.attempt !== undefined || left.failed === true,
        unknown:
          !(
            movedCopy !== undefined && (left.namesNone ?? []).some((c) => provesCopy(c, movedCopy))
          ) &&
          (left.readsUnknown === true ||
            ((isCopy(left) || left.failed === true || left.revertOf !== undefined) &&
              dependsOnIt(left.record))),
      })),
  ].filter(
    ({ id, record, any, unknown }) =>
      id !== logicalId && (unknown || readsMovedId(record, logicalId, needles, any))
  );
  return [...new Set(readers.map(({ id }) => id))].sort();
}
