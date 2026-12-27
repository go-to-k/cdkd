import { asRecord } from './capacity.js';
import { isReplicaDriftDefault } from './replica-shape.js';

/** Members AWS fills in under a sent block; any other unsent member must not be held. */
const FILLED_NESTED_DEFAULTS: Readonly<Record<string, unknown>> = {
  'PointInTimeRecoverySpecification.RecoveryPeriodInDays': 35,
};

/**
 * Whether the read shows the `Replicas` cdkd sent, by region and member: the read adds AWS defaults
 * to each replica and never reports an index entry that carries only its `IndexName`. An unsent
 * member counts only at its AWS default, so a removal AWS has not applied stays unshown.
 */
export function replicasSettled(
  desired: Record<string, unknown>,
  live: unknown,
  liveProperties: Record<string, unknown> | undefined
): boolean | undefined {
  const sent = desired['Replicas'];
  if (!Array.isArray(sent) || !Array.isArray(live)) return undefined;
  const liveByRegion = new Map<string, Record<string, unknown>>();
  for (const entry of live) {
    const region = asRecord(entry)?.['Region'];
    if (typeof region !== 'string' || liveByRegion.has(region)) return false;
    liveByRegion.set(region, asRecord(entry)!);
  }
  const indexNames = tableIndexNames(liveProperties);
  const sentRegions = new Set<string>();
  for (const entry of sent) {
    const replica = asRecord(entry);
    const region = replica?.['Region'];
    if (typeof region !== 'string' || sentRegions.has(region)) return false;
    sentRegions.add(region);
    const read = liveByRegion.get(region);
    if (read === undefined || !replicaShown(replica!, read, indexNames)) return false;
  }
  return sentRegions.size === liveByRegion.size;
}

function tableIndexNames(liveProperties: Record<string, unknown> | undefined): Set<string> {
  const names = new Set<string>();
  const indexes = liveProperties?.['GlobalSecondaryIndexes'];
  if (!Array.isArray(indexes)) return names;
  for (const index of indexes) {
    const name = asRecord(index)?.['IndexName'];
    if (typeof name === 'string') names.add(name);
  }
  return names;
}

function replicaShown(
  sent: Record<string, unknown>,
  read: Record<string, unknown>,
  indexNames: ReadonlySet<string>
): boolean {
  for (const key of new Set([...Object.keys(sent), ...Object.keys(read)])) {
    const value = sent[key];
    if (key === 'Tags') {
      if (!tagsShown(value ?? [], read['Tags'])) return false;
    } else if (key === 'GlobalSecondaryIndexes') {
      if (!replicaIndexesShown(value ?? [], read['GlobalSecondaryIndexes'], indexNames)) {
        return false;
      }
    } else if (value === undefined) {
      if (read[key] !== undefined && !isReplicaDriftDefault(key, read[key])) return false;
    } else if (!shown(value, read[key], key)) {
      return false;
    }
  }
  return true;
}

function tagsShown(sent: unknown, read: unknown): boolean {
  if (!Array.isArray(sent)) return false;
  const userTags = (list: unknown[]): Map<string, unknown> | undefined => {
    const out = new Map<string, unknown>();
    for (const tag of list) {
      const key = asRecord(tag)?.['Key'];
      if (typeof key !== 'string' || out.has(key)) return undefined;
      if (!key.startsWith('aws:')) out.set(key, asRecord(tag)!['Value']);
    }
    return out;
  };
  const want = userTags(sent);
  const have = userTags(Array.isArray(read) ? read : []);
  if (want === undefined || have === undefined || want.size !== have.size) return false;
  for (const [key, value] of want) {
    if (!have.has(key) || !shown(value, have.get(key), 'Tags')) return false;
  }
  return true;
}

function replicaIndexesShown(
  sent: unknown,
  read: unknown,
  indexNames: ReadonlySet<string>
): boolean {
  if (!Array.isArray(sent)) return false;
  const readByName = new Map<string, Record<string, unknown>>();
  for (const entry of Array.isArray(read) ? read : []) {
    const name = asRecord(entry)?.['IndexName'];
    if (typeof name !== 'string' || readByName.has(name)) return false;
    readByName.set(name, asRecord(entry)!);
  }
  const sentNames = new Set<string>();
  for (const entry of sent) {
    const index = asRecord(entry);
    const name = index?.['IndexName'];
    if (typeof name !== 'string' || sentNames.has(name)) return false;
    sentNames.add(name);
    const readEntry = readByName.get(name);
    if (readEntry !== undefined) {
      if (!shown(index, readEntry, 'GlobalSecondaryIndexes')) return false;
    } else if (Object.keys(index!).some((key) => key !== 'IndexName') || !indexNames.has(name)) {
      return false;
    }
  }
  return [...readByName.keys()].every((name) => sentNames.has(name));
}

/** Every sent member reads back equal; an unsent one only as a default AWS fills in. */
function shown(sent: unknown, read: unknown, path: string): boolean {
  if (Array.isArray(sent)) {
    return (
      Array.isArray(read) &&
      sent.length === read.length &&
      sent.every((item, i) => shown(item, read[i], path))
    );
  }
  const object = asRecord(sent);
  if (object !== undefined) {
    const readObject = asRecord(read);
    if (readObject === undefined) return false;
    for (const key of new Set([...Object.keys(object), ...Object.keys(readObject)])) {
      // SeedCapacity is write-only: no read returns it.
      if (key === 'SeedCapacity') continue;
      const member = `${path}.${key}`;
      if (object[key] === undefined) {
        if (readObject[key] !== undefined && readObject[key] !== FILLED_NESTED_DEFAULTS[member]) {
          return false;
        }
      } else if (!shown(object[key], readObject[key], member)) {
        return false;
      }
    }
    return true;
  }
  if (sent === read) return true;
  // CloudFormation takes a number or boolean spelled as a string.
  return isScalar(sent) && isScalar(read) && typeof sent !== typeof read && `${sent}` === `${read}`;
}

function isScalar(value: unknown): value is string | number | boolean {
  return typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean';
}
