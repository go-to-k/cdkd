import type { StackOrphanRecord, StackState } from './stack-state.js';

export function shouldRetainResource(
  deletionPolicy: 'Delete' | 'Retain' | 'Snapshot' | 'RetainExceptOnCreate' | undefined
): boolean {
  // An unsettled intrinsic never means "delete".
  if (typeof deletionPolicy === 'object' && deletionPolicy !== null) return true;
  return deletionPolicy === 'Retain' || deletionPolicy === 'RetainExceptOnCreate';
}

/**
 * Guard for state bags: `?? {}` and `Object.hasOwn` let strings and lists through, `in` lets lists
 * through, and `Object.entries` then fabricates entries.
 */
export function isReadableBag(container: unknown): boolean {
  return typeof container === 'object' && container !== null && !Array.isArray(container);
}

/**
 * Returns only the kind: never print the region value, which a state-key writer controls and could
 * use to misdirect a destructive re-run.
 */
export function describeRegionValueKind(value: unknown): string {
  if (value === null) return 'null';
  if (Array.isArray(value)) return 'an array';
  const type = typeof value;
  return `${/^[aeiou]/.test(type) ? 'an' : 'a'} ${type}`;
}

/**
 * Fail closed, never throw: unreadable records export nothing. Absent `exportNames` means every
 * key; a malformed set is empty, not unknown.
 */
export function importableOutputKeys(state: Pick<StackState, 'outputs' | 'exportNames'>): string[] {
  if (!hasReadableExportSet(state)) return [];
  const outputs = state.outputs;
  if (state.exportNames === undefined) return Object.keys(outputs);
  return state.exportNames.filter(
    (name) => typeof name === 'string' && Object.hasOwn(outputs, name)
  );
}

export function acceptedCreateOnlyDropsOf(record: unknown): ReadonlySet<string> {
  if (record === null || typeof record !== 'object') return new Set();
  const value = (record as { acceptedCreateOnlyDrops?: unknown }).acceptedCreateOnlyDrops;
  if (!Array.isArray(value)) return new Set();
  return new Set(value.filter((entry): entry is string => typeof entry === 'string'));
}

export function hasReadableExportSet(state: Pick<StackState, 'outputs' | 'exportNames'>): boolean {
  if (!isReadableBag(state.outputs)) return false;
  if (state.exportNames === undefined) return true;
  if (!Array.isArray(state.exportNames)) return false;
  // `some`, not `every`: `[]` and partly string sets are readable; a non-empty set with no string
  // is damaged.
  return state.exportNames.length === 0 || state.exportNames.some((n) => typeof n === 'string');
}

export function importableOutputs(
  state: Pick<StackState, 'outputs' | 'exportNames'>
): Record<string, unknown> {
  const outputs = isReadableBag(state.outputs) ? state.outputs : {};
  // Null prototype: an export named `__proto__` must stay an own key, not hit the prototype
  // setter.
  const picked: Record<string, unknown> = Object.create(null);
  for (const name of importableOutputKeys(state)) picked[name] = outputs[name];
  return picked;
}

/**
 * Spread beside a carried-forward `outputs` bag: absent `exportNames` means "unknown" and must not
 * become `[]`.
 */
export function exportNamesCarriedFrom(
  previous: Pick<StackState, 'exportNames'>
): Pick<StackState, 'exportNames'> {
  return previous.exportNames === undefined ? {} : { exportNames: previous.exportNames };
}

/**
 * Every field-enumerating StackState literal must spread this, or the carried fields are silently
 * lost. Values are copied verbatim.
 */
export function stackInstanceIdCarriedFrom(
  previous:
    | Pick<
        StackState,
        | 'stackInstanceId'
        | 'stackIdFromInstance'
        | 'migratedStackName'
        | 'migratedStackId'
        | 'retiredNameGenerations'
        | 'supersededResources'
        | 'pendingMovesOut'
        | 'terminationProtection'
        | 'nestedSsmNamesChecked'
        | 'nestedStackTags'
        | 'signalReceiverStackId'
        | 'supersededJournalSegments'
        | 'destroyUnsettled'
      >
    | null
    | undefined
): Pick<
  StackState,
  | 'stackInstanceId'
  | 'stackIdFromInstance'
  | 'migratedStackName'
  | 'migratedStackId'
  | 'retiredNameGenerations'
  | 'supersededResources'
  | 'pendingMovesOut'
  | 'terminationProtection'
  | 'nestedSsmNamesChecked'
  | 'nestedStackTags'
  | 'signalReceiverStackId'
  | 'supersededJournalSegments'
  | 'destroyUnsettled'
> {
  return {
    ...(previous?.stackInstanceId !== undefined && { stackInstanceId: previous.stackInstanceId }),
    ...(previous?.stackIdFromInstance !== undefined && {
      stackIdFromInstance: previous.stackIdFromInstance,
    }),
    ...(previous?.migratedStackName !== undefined && {
      migratedStackName: previous.migratedStackName,
    }),
    ...(previous?.migratedStackId !== undefined && {
      migratedStackId: previous.migratedStackId,
    }),
    ...(previous?.retiredNameGenerations !== undefined && {
      retiredNameGenerations: previous.retiredNameGenerations,
    }),
    ...(previous?.supersededResources !== undefined && {
      supersededResources: previous.supersededResources,
    }),
    ...(previous?.pendingMovesOut !== undefined && {
      pendingMovesOut: previous.pendingMovesOut,
    }),
    ...(previous?.terminationProtection === true && { terminationProtection: true }),
    ...(previous?.nestedSsmNamesChecked === true && { nestedSsmNamesChecked: true }),
    ...(previous?.nestedStackTags !== undefined && { nestedStackTags: previous.nestedStackTags }),
    ...(typeof previous?.signalReceiverStackId === 'string' && {
      signalReceiverStackId: previous.signalReceiverStackId,
    }),
    ...(previous?.supersededJournalSegments !== undefined && {
      supersededJournalSegments: previous.supersededJournalSegments,
    }),
    ...(previous?.destroyUnsettled !== undefined && {
      destroyUnsettled: previous.destroyUnsettled,
    }),
  };
}

/**
 * For saves that carry the previous `outputs` forward; writers that re-resolve outputs must not
 * use it.
 */
export function skippedOutputsCarriedFrom(
  previous: Pick<StackState, 'skippedOutputs'>
): Pick<StackState, 'skippedOutputs'> {
  return previous.skippedOutputs === undefined ? {} : { skippedOutputs: previous.skippedOutputs };
}

/**
 * Every field-enumerating StackState literal that does not re-decide orphans must spread this: it
 * is the only record that a retained orphan exists.
 */
export function orphansCarriedFrom(
  previous: Pick<StackState, 'orphans'>
): Pick<StackState, 'orphans'> {
  return previous.orphans === undefined ? {} : { orphans: previous.orphans };
}

export function orphansAfterRollback(
  previous: Pick<StackState, 'orphans'>,
  newlyOrphaned: readonly StackOrphanRecord[]
): Pick<StackState, 'orphans'> {
  if (previous.orphans === undefined && newlyOrphaned.length === 0) return {};
  const byLogicalId = new Map<string, StackOrphanRecord>();
  for (const entry of previous.orphans ?? []) byLogicalId.set(entry.logicalId, entry);
  for (const entry of newlyOrphaned) byLogicalId.set(entry.logicalId, entry);
  return { orphans: [...byLogicalId.values()] };
}

/**
 * Kept access keys `orphansAfterRollback` drops for a later orphan of the same logical id: each
 * must be recorded elsewhere, or a later user delete takes it.
 */
export function displacedOrphanKeys(
  previous: Pick<StackState, 'orphans'>,
  newlyOrphaned: readonly StackOrphanRecord[]
): Array<{ logicalId: string; resourceType: string; physicalId: string }> {
  const kept = latestPerLogicalId([...(previous.orphans ?? []), ...newlyOrphaned], (entry) => ({
    logicalId: entry.logicalId,
    resourceType: entry.state?.resourceType,
    physicalId: entry.state?.physicalId,
  }));
  const survivors = new Set(orphansAfterRollback(previous, newlyOrphaned).orphans ?? []);
  return kept
    .filter((entry) => !survivors.has(entry) && typeof entry.state?.physicalId === 'string')
    .map((entry) => ({
      logicalId: entry.logicalId,
      resourceType: entry.state.resourceType,
      physicalId: entry.state.physicalId,
    }));
}

/**
 * The last entry per logical id wins, but an earlier kept access key with another physical id
 * stays: the delete guards read every kept key, and only the record says it is kept.
 */
export function latestPerLogicalId<T>(
  entries: readonly T[],
  keyOf: (entry: T) => { logicalId: string; resourceType: unknown; physicalId: unknown }
): T[] {
  const latest = new Map<string, T>();
  for (const entry of entries) latest.set(keyOf(entry).logicalId, entry);
  const kept: T[] = [];
  const seen = new Map<string, Array<{ resourceType: unknown; physicalId: unknown }>>();
  for (let i = entries.length - 1; i >= 0; i--) {
    const entry = entries[i]!;
    const { logicalId, resourceType, physicalId } = keyOf(entry);
    const winner = latest.get(logicalId)!;
    if (entry === winner || resourceType !== 'AWS::IAM::AccessKey') continue;
    const ids = seen.get(logicalId) ?? [keyOf(winner)];
    if (ids.some((k) => k.resourceType === resourceType && k.physicalId === physicalId)) continue;
    seen.set(logicalId, [...ids, { resourceType, physicalId }]);
    kept.unshift(entry);
  }
  return [...kept, ...latest.values()];
}
