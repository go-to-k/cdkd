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

/** `read` with each aliased key as `properties` declares it; by identity when none applies. */
export function underDeclaredKeys(
  resourceType: string,
  properties: Bag | undefined,
  read: Bag
): Bag {
  let out = read;
  for (const [declared, reported] of aliasesDeclared(resourceType, properties)) {
    out = renamed(out, reported, declared);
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

/**
 * A loaded record with its drift snapshot, and the coordinates that point into
 * it, under the declared keys. Any shape a state body can hold is tolerated;
 * by identity when nothing applies.
 */
export function withSnapshotUnderDeclaredKeys<T>(record: T): T {
  if (!isBag(record)) return record;
  const aliases = aliasesDeclared(record['resourceType'], record['properties']);
  const snapshot = record['observedProperties'];
  if (aliases.length === 0 || !isBag(snapshot)) return record;
  let next: Bag = record;
  for (const [declared, reported] of aliases) {
    const bag = renamed(next['observedProperties'] as Bag, reported, declared);
    if (bag === next['observedProperties']) continue;
    next = { ...next, ['observedProperties']: bag };
    const leaves = next['observedMaskedLeaves'];
    if (Array.isArray(leaves)) {
      next['observedMaskedLeaves'] = leaves.map((leaf: unknown) =>
        Array.isArray(leaf) && leaf[0] === reported
          ? [declared, ...(leaf as unknown[]).slice(1)]
          : leaf
      );
    }
  }
  return next as T;
}

/** {@link withSnapshotUnderDeclaredKeys} over a freshly parsed `resources` map, in place. */
export function renameSnapshotKeysOnLoad(resources: unknown): void {
  if (!isBag(resources)) return;
  for (const [logicalId, record] of Object.entries(resources)) {
    const next = withSnapshotUnderDeclaredKeys(record);
    if (next !== record) resources[logicalId] = next;
  }
}
