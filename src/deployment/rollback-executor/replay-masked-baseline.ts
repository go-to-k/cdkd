import { driftOnlyReadKeysOf } from '../../provisioning/drift-only-read-keys.js';
import { isCapturedEmpty, relistTakenKeys } from '../../provisioning/cc-unset-at-capture.js';
import { stampUndeclaredWrittenKeys } from '../../provisioning/undeclared-unset-recapture.js';
import { unlistReadKeys } from '../../provisioning/unread-keys.js';
import type { ReadCurrentStateContext, ResourceProvider } from '../../types/resource.js';
import type { ResourceState } from '../../types/state.js';
import { hasOwnKey } from '../../utils/own-keys.js';
import { scrubResourceRecord, type RecordedSecretValues } from '../secret-redaction.js';
import { keyOrderFreeJson } from '../deploy-value-equality.js';
import {
  baselineHoldingExpected,
  keysNeverSeeded,
  secretBearingKey,
  setOwn,
} from '../expected-baseline.js';
import { keptUndeclaredKeys } from '../unsent-baseline.js';

type Bag = Record<string, unknown>;

/** Every name and scalar in `value`, as text: a template may spell a number as a string. */
const textsIn = (value: unknown): string[] => {
  if (Array.isArray(value)) return value.flatMap(textsIn);
  if (typeof value === 'object' && value !== null) {
    return Object.entries(value).flatMap(([name, member]) => [name, ...textsIn(member)]);
  }
  return value === undefined ? [] : [String(value)];
};

const UNSET_TEXTS = new Set(['', 0, false, null].map(String));

const pick = (bag: Bag, keys: readonly string[]): Bag =>
  Object.fromEntries(Object.entries(bag).filter(([key]) => keys.includes(key)));

/** What a read answers for a setting nothing holds. */
const isUnset = (value: unknown): boolean =>
  isCapturedEmpty(value) ||
  value === '' ||
  value === 0 ||
  value === false ||
  (typeof value === 'object' && !Array.isArray(value) && Object.values(value ?? {}).every(isUnset));

/**
 * The record of a resource with a NoEcho value after an in-place revert. The read may hold that
 * value in the clear, so the earlier baseline stays, except at a key where AWS is back at the
 * template or holds nothing: only text the record already has is taken from the read.
 */
export async function withRevertedPlainKeys(args: {
  logicalId: string;
  record: ResourceState;
  read: Bag;
  reverted: readonly Bag[];
  /** Keys the failed deploy left a value at, or the read could not answer. */
  keptAsIs: ReadonlySet<string>;
  secrets: RecordedSecretValues;
  provider: ResourceProvider;
  readContext: ReadCurrentStateContext;
}): Promise<ResourceState> {
  const { logicalId, record, read, provider, readContext } = args;
  const earlier = record.observedProperties;
  const declared = record.properties;
  if (earlier === undefined || declared === undefined) return record;
  const skipped = new Set([
    ...keysNeverSeeded(record, read),
    ...driftOnlyReadKeysOf(provider, record.resourceType, declared),
    ...args.keptAsIs,
  ]);
  const at = (bag: Bag, key: string): unknown => (hasOwnKey(bag, key) ? bag[key] : undefined);
  const moved = [...new Set([...Object.keys(earlier), ...Object.keys(declared)])].filter(
    (key) =>
      !skipped.has(key) &&
      keyOrderFreeJson(at(read, key)) !== keyOrderFreeJson(at(earlier, key)) &&
      !secretBearingKey(record, earlier, key) &&
      !secretBearingKey(record, read, key)
  );
  const kept = new Set(keptUndeclaredKeys(record.resourceType, declared));
  const known = (key: string): boolean => {
    const own = new Set([...textsIn(at(declared, key)), ...textsIn(at(earlier, key))]);
    return textsIn(at(read, key)).every((text) => own.has(text) || UNSET_TEXTS.has(text));
  };
  const unset = moved.filter(
    (key) => !hasOwnKey(declared, key) && !kept.has(key) && isUnset(at(read, key)) && known(key)
  );
  const back = new Set(
    moved.filter((key) => hasOwnKey(declared, key) && hasOwnKey(read, key) && known(key))
  );
  const common = { logicalId, record, read, provider, readContext, keys: back };
  for (const verdict of [
    await baselineHoldingExpected({ ...common, against: 'template' }),
    await baselineHoldingExpected({ ...common, unsent: earlier, sentFrom: args.reverted }),
  ]) {
    if (!verdict.compared) back.clear();
    for (const key of [...verdict.seeded, ...verdict.unseeded.map((one) => one.key)]) {
      back.delete(key);
    }
  }
  const candidates = [...unset, ...back];
  const readBag: Bag = {};
  for (const key of candidates) {
    if (hasOwnKey(read, key)) setOwn(readBag, key, structuredClone(read[key]));
  }
  // Nothing here should need the redaction: a value it changes is not taken.
  const scrubbed: Bag =
    scrubResourceRecord(
      {
        resourceType: record.resourceType,
        properties: declared,
        observedProperties: readBag,
      },
      args.secrets,
      undefined,
      undefined,
      { observed: 'same-generation' }
    ).observedProperties ?? {};
  const taken = candidates.filter(
    (key) => keyOrderFreeJson(at(scrubbed, key)) === keyOrderFreeJson(at(read, key))
  );
  if (taken.length === 0) return record;
  const untouched = Object.keys(earlier).filter((key) => !taken.includes(key));
  const baseline = { ...pick(earlier, untouched), ...pick(scrubbed, taken) };
  const settled = { ...record, observedProperties: baseline };
  relistTakenKeys(settled, earlier, taken, provider);
  unlistReadKeys(settled, taken);
  // No mark is added: drift skips a marked key, and here nobody else wrote one.
  const written = record.undeclaredWrittenKeys;
  if (Array.isArray(written)) {
    stampUndeclaredWrittenKeys(
      settled,
      written.filter((key) => !taken.includes(key) || !isCapturedEmpty(at(read, key)))
    );
  }
  return settled;
}
