type Bag = Record<string, unknown>;

/**
 * Updatable top-level members a read returns as the first version holds them, mapped to the
 * read-only object holding the current version's. Must stay a LEAF.
 */
export const CURRENT_VERSION_MEMBERS: ReadonlyMap<
  string,
  { readonly current: string; readonly members: readonly string[] }
> = new Map([['AWS::MSK::Configuration', { current: 'LatestRevision', members: ['Description'] }]]);

function isBag(value: unknown): value is Bag {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function rowOf(resourceType: unknown) {
  return typeof resourceType === 'string' ? CURRENT_VERSION_MEMBERS.get(resourceType) : undefined;
}

/** `model` with those members as the current version holds them: absent where it holds none. */
export function withCurrentVersionMembers(resourceType: string, model: Bag): Bag {
  const row = rowOf(resourceType);
  const current = row === undefined ? undefined : model[row.current];
  if (row === undefined || !isBag(current)) return model;
  const out = { ...model };
  for (const member of row.members) {
    const value = current[member];
    if (value === undefined || value === null) delete out[member];
    else out[member] = value;
  }
  return out;
}

/** Text the state keeps in place of a value: never swap in what another member holds. */
function standsForValue(value: unknown): boolean {
  return typeof value === 'string' && (value.includes('{{resolve:') || value.includes('***'));
}

/**
 * A stored snapshot that still holds the version object was captured before the members were read
 * from it. Dropping the object marks the snapshot as healed: `--accept` moves a member alone.
 */
export function withCurrentVersionSnapshot<T>(record: T): T {
  if (!isBag(record)) return record;
  const row = rowOf(record['resourceType']);
  const snapshot = record['observedProperties'];
  if (row === undefined || !isBag(snapshot) || !isBag(snapshot[row.current])) return record;
  const { [row.current]: _version, ...healed } = withCurrentVersionMembers(
    record['resourceType'] as string,
    snapshot
  );
  const unset = record['ccUnsetKeysAtCapture'];
  const declared = record['properties'];
  const kept = new Set<string>();
  // A capture stores a declared reference or mask as the record declares it.
  for (const member of row.members) {
    const literal = isBag(declared) ? declared[member] : undefined;
    if (isBag(declared) && standsForValue(literal)) healed[member] = declared[member];
    // Only a value the version holds can be the one masked; the declared literal is not a secret.
    else if (
      standsForValue(snapshot[member]) &&
      Object.hasOwn(healed, member) &&
      healed[member] !== literal
    )
      healed[member] = snapshot[member];
    else continue;
    kept.add(member);
  }
  const nowUnset = row.members.filter(
    (member) =>
      !Object.hasOwn(healed, member) && !(isBag(declared) && Object.hasOwn(declared, member))
  );
  const next = {
    ...record,
    observedProperties: healed,
    ...(Array.isArray(unset) && {
      ccUnsetKeysAtCapture: [...new Set([...(unset as string[]), ...nowUnset])].sort(),
    }),
  };
  const leaves = record['observedMaskedLeaves'];
  if (!Array.isArray(leaves)) return next;
  const moved = row.members.filter(
    (member) =>
      !kept.has(member) &&
      leaves.some((leaf) => Array.isArray(leaf) && leaf[0] === row.current && leaf[1] === member)
  );
  return {
    ...next,
    observedMaskedLeaves: [
      ...leaves.filter(
        (leaf) =>
          !Array.isArray(leaf) ||
          (leaf[0] !== row.current &&
            (kept.has(leaf[0] as string) || !row.members.includes(leaf[0] as string)))
      ),
      ...moved.map((member) => [member]),
    ],
  };
}

function withoutVersionObject<T>(record: T): T {
  if (!isBag(record)) return record;
  const row = rowOf(record['resourceType']);
  const snapshot = record['observedProperties'];
  if (row === undefined || !isBag(snapshot) || !Object.hasOwn(snapshot, row.current)) return record;
  const { [row.current]: _version, ...kept } = snapshot;
  const leaves = record['observedMaskedLeaves'];
  return {
    ...record,
    observedProperties: kept,
    ...(Array.isArray(leaves) && {
      observedMaskedLeaves: leaves.filter(
        (leaf) => !Array.isArray(leaf) || leaf[0] !== row.current
      ),
    }),
  };
}

/** For a save: a kept version object would make the next load take its members again. */
export function withoutVersionObjects<T extends { resources?: unknown }>(state: T): T {
  const resources = state.resources;
  if (!isBag(resources)) return state;
  let next: Bag | undefined;
  for (const [logicalId, record] of Object.entries(resources)) {
    const kept = withoutVersionObject(record);
    if (kept !== record) (next ??= { ...resources })[logicalId] = kept;
  }
  return next === undefined ? state : { ...state, resources: next };
}
