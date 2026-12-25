/**
 * Masking, comparison and capture pair a read with the record's `properties` by path, so a read and
 * a stored snapshot must spell each key as the record declares it. Imports leaves only.
 */
import { withCurrentVersionSnapshot } from './cloud-control/versioned-read-members.js';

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

/** `[name to use, other name]` pairs. */
function spellingsDeclared(resourceType: unknown, properties: unknown): [string, string][] {
  if (typeof resourceType !== 'string' || !Object.hasOwn(READBACK_KEY_ALIASES, resourceType)) {
    return [];
  }
  if (!isBag(properties)) return [];
  return Object.entries(READBACK_KEY_ALIASES[resourceType]!).flatMap(([declared, reported]) => {
    const legacy = Object.hasOwn(properties, declared);
    if (legacy && Object.hasOwn(properties, reported)) return [];
    return [legacy ? [declared, reported] : [reported, declared]] as [string, string][];
  });
}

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

export function readsThroughAlias(resourceType: string, declared: string): boolean {
  return (
    Object.hasOwn(READBACK_KEY_ALIASES, resourceType) &&
    Object.hasOwn(READBACK_KEY_ALIASES[resourceType]!, declared)
  );
}

/** For a request built from a read: the service updates a key under the name it reports. */
export function underReportedKeys(resourceType: string, bag: Bag): Bag {
  let out = bag;
  for (const [declared, reported] of aliasesDeclared(resourceType, bag)) {
    out = renamed(out, declared, reported);
  }
  return out;
}

function repointed(coordinates: unknown, from: string, to: string): unknown {
  if (!Array.isArray(coordinates)) return coordinates;
  return coordinates.map((leaf: unknown) =>
    Array.isArray(leaf) && leaf[0] === from ? [to, ...(leaf as unknown[]).slice(1)] : leaf
  );
}

/** Tolerates any shape a stored record can hold. */
export function withSnapshotUnderDeclaredKeys<T>(record: T): T {
  if (!isBag(record)) return record;
  let next: Bag = withCurrentVersionSnapshot(record);
  for (const [name, other] of spellingsDeclared(record['resourceType'], record['properties'])) {
    const snapshot = next['observedProperties'];
    if (isBag(snapshot) && Object.hasOwn(snapshot, other)) {
      const bag = renamed(snapshot, other, name);
      if (bag === snapshot) continue;
      next = { ...next, ['observedProperties']: bag };
    }
    // Without a snapshot too: the positions are where the next capture masks a kept secret.
    const leaves = next['observedMaskedLeaves'];
    if (Array.isArray(leaves) && leaves.some((leaf) => Array.isArray(leaf) && leaf[0] === other)) {
      next = { ...next, observedMaskedLeaves: repointed(leaves, other, name) };
    }
  }
  return next as T;
}

/** A template that switched a key's spelling removed no block, so a removed secret is sought under the new name. */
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
    const snapshot = next['observedProperties'];
    if (isBag(snapshot)) next['observedProperties'] = renamed(snapshot, other, name);
    for (const field of ['noEchoLeaves', 'observedMaskedLeaves']) {
      if (next[field] !== undefined) next[field] = repointed(next[field], other, name);
    }
  }
  return next as T;
}

/** In place. */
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
