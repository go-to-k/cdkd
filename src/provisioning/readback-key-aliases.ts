/**
 * A top-level key AWS reads back under ANOTHER name than the record declares
 * (go-to-k/cdkd#8848). AWS describes every Firehose S3 destination as the
 * extended shape, so for a record declaring the legacy
 * `S3DestinationConfiguration` every pass that pairs the read with the
 * record's `properties` by path (masking a rotated secret before it reaches
 * state, the comparison, a baseline capture, an import) found nothing there.
 *
 * So a provider's `readCurrentState` names the key as the record declares it,
 * and a snapshot an older cdkd wrote is renamed where it is loaded: every
 * consumer sees one spelling. Only an update that sends the read back
 * (`cdkd drift --revert`) spells it the service's way again. LEAF.
 */

type Bag = Record<string, unknown>;

/** Resource type -> declared key -> the key AWS reports it under. */
const READBACK_KEY_ALIASES: Readonly<Record<string, Readonly<Record<string, string>>>> = {
  'AWS::KinesisFirehose::DeliveryStream': {
    S3DestinationConfiguration: 'ExtendedS3DestinationConfiguration',
  },
};

function isBag(value: unknown): value is Bag {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** [name to use, other name] for each aliased key `properties` declares by one name only. */
function spellingsDeclared(resourceType: unknown, properties: unknown): [string, string][] {
  if (typeof resourceType !== 'string' || !Object.hasOwn(READBACK_KEY_ALIASES, resourceType)) {
    return [];
  }
  if (!isBag(properties)) return [];
  return Object.entries(READBACK_KEY_ALIASES[resourceType]!).flatMap(([declared, reported]) => {
    const legacy = Object.hasOwn(properties, declared);
    if (legacy === Object.hasOwn(properties, reported)) return [];
    return [legacy ? [declared, reported] : [reported, declared]] as [string, string][];
  });
}

/** [declared, reported] pairs of `resourceType` that `properties` declares by the first name only. */
function aliasesDeclared(resourceType: unknown, properties: unknown): [string, string][] {
  if (typeof resourceType !== 'string' || !Object.hasOwn(READBACK_KEY_ALIASES, resourceType)) {
    return [];
  }
  if (!isBag(properties)) return [];
  return Object.entries(READBACK_KEY_ALIASES[resourceType]!).filter(
    ([declared, reported]) =>
      Object.hasOwn(properties, declared) && !Object.hasOwn(properties, reported)
  );
}

function renamed(bag: Bag, from: string, to: string): Bag {
  if (!Object.hasOwn(bag, from) || Object.hasOwn(bag, to)) return bag;
  const { [from]: value, ...rest } = bag;
  return { ...rest, [to]: value };
}

/**
 * `read` with each aliased key as `properties` declares it, whichever name it
 * came under (a read made for a record of the other spelling, before a
 * template switched it); by identity when none applies.
 */
export function underDeclaredKeys(
  resourceType: string,
  properties: Bag | undefined,
  read: Bag
): Bag {
  let out = read;
  for (const [name, other] of spellingsDeclared(resourceType, properties)) {
    out = renamed(out, other, name);
  }
  return out;
}

/** Whether a read reports `declared`, a write-only key to the schema, through its alias. */
export function readsThroughAlias(resourceType: string, declared: string): boolean {
  return (
    Object.hasOwn(READBACK_KEY_ALIASES, resourceType) &&
    Object.hasOwn(READBACK_KEY_ALIASES[resourceType]!, declared)
  );
}

/** The reverse, for a request built from a read: each key as the service reports and updates it. */
export function underReportedKeys(resourceType: string, bag: Bag): Bag {
  let out = bag;
  for (const [declared, reported] of aliasesDeclared(resourceType, bag)) {
    out = renamed(out, declared, reported);
  }
  return out;
}

/** `coordinates` pointing under `to` where they pointed under `from`. */
function repointed(coordinates: unknown, from: string, to: string): unknown {
  if (!Array.isArray(coordinates)) return coordinates;
  return coordinates.map((leaf: unknown) =>
    Array.isArray(leaf) && leaf[0] === from ? [to, ...(leaf as unknown[]).slice(1)] : leaf
  );
}

/**
 * A loaded record with its drift snapshot, and the coordinates that point into
 * it, under the declared keys. Any shape a state body can hold is tolerated;
 * by identity when nothing applies.
 */
export function withSnapshotUnderDeclaredKeys<T>(record: T): T {
  if (!isBag(record)) return record;
  let next: Bag = record;
  for (const [name, other] of spellingsDeclared(record['resourceType'], record['properties'])) {
    const snapshot = next['observedProperties'];
    if (!isBag(snapshot)) return record;
    const bag = renamed(snapshot, other, name);
    if (bag === snapshot) continue;
    next = { ...next, ['observedProperties']: bag };
    if (next['observedMaskedLeaves'] !== undefined) {
      next['observedMaskedLeaves'] = repointed(next['observedMaskedLeaves'], other, name);
    }
  }
  return next as T;
}

/**
 * An earlier generation of a record as its successor's `properties` spell the
 * aliased keys, with every coordinate it names: a template that switched the
 * spelling did not remove the block, only what the block no longer holds.
 */
export function priorUnderKeysOf<T extends object>(
  resourceType: unknown,
  properties: unknown,
  prior: T
): T {
  let next = prior as Bag;
  for (const [name, other] of spellingsDeclared(resourceType, properties)) {
    const bag = next['properties'];
    if (!isBag(bag)) return prior;
    const spelled = renamed(bag, other, name);
    if (spelled === bag) continue;
    next = { ...next, properties: spelled };
    for (const field of ['noEchoLeaves', 'observedMaskedLeaves']) {
      if (next[field] !== undefined) next[field] = repointed(next[field], other, name);
    }
  }
  return next as T;
}

/**
 * {@link withSnapshotUnderDeclaredKeys} over every record of a freshly parsed
 * state body (`resources`, and the `state` of each orphan and superseded
 * entry), in place.
 */
export function renameSnapshotKeysOnLoad(state: unknown): void {
  if (!isBag(state)) return;
  const rename = (holder: unknown, key: string): void => {
    if (!isBag(holder)) return;
    const next = withSnapshotUnderDeclaredKeys(holder[key]);
    if (next !== holder[key]) holder[key] = next;
  };
  const resources = state['resources'];
  if (isBag(resources))
    for (const logicalId of Object.keys(resources)) rename(resources, logicalId);
  for (const list of [state['orphans'], state['supersededResources']]) {
    if (Array.isArray(list)) for (const entry of list as unknown[]) rename(entry, 'state');
  }
}
