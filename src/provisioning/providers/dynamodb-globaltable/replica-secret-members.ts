import { SECRET_MASK } from '../../../deployment/secret-redaction/pairs.js';
import { valueMentionsDynamicReference } from '../../../deployment/secret-redaction/recorded-secrecy.js';
import { asRecord } from './capacity.js';
import { localReplicaEntry } from './replica-shape.js';

type Bag = Record<string, unknown>;

const INDEXES = 'GlobalSecondaryIndexes';

/**
 * A record keeps a secret as a mask or a reference, so a read taken from it cannot tell which index
 * or value is meant, while the capture could.
 */
export function recordHides(value: unknown): boolean {
  const text = JSON.stringify(value) ?? '';
  return text.includes(SECRET_MASK) || valueMentionsDynamicReference(text);
}

export function recordHidesIndexMember(
  properties: Bag | undefined,
  region: unknown,
  member: string
): boolean {
  if (typeof region !== 'string') return false;
  const indexes = localReplicaEntry(properties ?? {}, region)?.[INDEXES];
  return (
    Array.isArray(indexes) &&
    indexes.some((index: unknown) => {
      const { IndexName: name, [member]: spec } = asRecord(index) ?? {};
      return spec !== undefined && spec !== null && recordHides([name, spec]);
    })
  );
}

/** Leaves the member out of a replica's indexes, and an index that held nothing else. */
export function withoutHiddenIndexMember(
  bag: Bag,
  properties: Bag | undefined,
  member: string
): Bag {
  const replicas = bag['Replicas'];
  if (!Array.isArray(replicas)) return bag;
  let changed = false;
  const stripped = replicas.map((replica: unknown) => {
    const entry = asRecord(replica);
    const indexes = entry?.[INDEXES];
    if (!Array.isArray(indexes) || !recordHidesIndexMember(properties, entry?.['Region'], member)) {
      return replica;
    }
    changed = true;
    const kept = indexes
      .map((index: unknown) => {
        const { [member]: _hidden, ...rest } = asRecord(index) ?? {};
        return rest;
      })
      .filter((index) => Object.keys(index).some((key) => key !== 'IndexName'));
    const { [INDEXES]: _indexes, ...rest } = entry!;
    return kept.length > 0 ? { ...rest, [INDEXES]: kept } : rest;
  });
  return changed ? { ...bag, Replicas: stripped } : bag;
}
