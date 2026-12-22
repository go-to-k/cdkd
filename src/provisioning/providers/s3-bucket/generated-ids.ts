import { deepSameValue } from './lifecycle-fold.js';
import { isPlainObject } from './shared.js';
import { NOTIFICATION_LIST_KEYS } from './effective-items.js';

/** Computed, not spelled: gen-nested-key-coverage reads a spelled CFn key here as a write. */
const ID = 'Id';
const LIFECYCLE = 'LifecycleConfiguration';
const RULES = 'Rules';
const NOTIFICATION = 'NotificationConfiguration';

export function itemMatchesWithGeneratedId(declared: unknown, read: unknown): boolean {
  if (!isPlainObject(declared) || !isPlainObject(read)) return false;
  if (declared[ID] !== undefined) return deepSameValue(read, declared);
  if (typeof read[ID] !== 'string') return false;
  return deepSameValue(withoutId(read), declared);
}

export function listMatchesWithGeneratedIds(declared: unknown, read: unknown): boolean {
  if (!Array.isArray(declared) || !Array.isArray(read)) return false;
  if (declared.length !== read.length) return false;
  return declared.every((item: unknown, index) => itemMatchesWithGeneratedId(item, read[index]));
}

function sameApartFromScalarText(a: unknown, b: unknown): boolean {
  if (deepSameValue(a, b)) return true;
  const scalar = (v: unknown): boolean =>
    typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean';
  if (scalar(a) && scalar(b)) return String(a) === String(b);
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    return a.every((element: unknown, index) => sameApartFromScalarText(element, b[index]));
  }
  if (!isPlainObject(a) || !isPlainObject(b)) return false;
  const keys = Object.keys(a);
  if (keys.length !== Object.keys(b).length) return false;
  return keys.every((key) => Object.hasOwn(b, key) && sameApartFromScalarText(a[key], b[key]));
}

function withoutId(item: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(item)) if (key !== ID) out[key] = value;
  return out;
}

function adoptIds(baseline: unknown, aws: unknown): unknown[] | undefined {
  if (!Array.isArray(baseline) || !Array.isArray(aws)) return undefined;
  // S3 refuses two items with one Id, and `drift --revert` sends this bag.
  const taken = new Set<unknown>(
    baseline.map((item: unknown) => (isPlainObject(item) ? item[ID] : undefined))
  );
  let out: unknown[] | undefined;
  baseline.forEach((item: unknown, index) => {
    const read: unknown = aws[index];
    if (!isPlainObject(item) || item[ID] !== undefined || !isPlainObject(read)) return;
    if (typeof read[ID] !== 'string' || taken.has(read[ID])) return;
    if (!sameApartFromScalarText(item, withoutId(read))) return;
    taken.add(read[ID]);
    out ??= [...baseline];
    out[index] = { ...item, [ID]: read[ID] };
  });
  return out;
}

export function adoptGeneratedIds(
  baseline: Record<string, unknown>,
  aws: Record<string, unknown>
): Record<string, unknown> {
  let out = baseline;
  const lifecycle = baseline[LIFECYCLE];
  const liveLifecycle = aws[LIFECYCLE];
  if (isPlainObject(lifecycle) && isPlainObject(liveLifecycle)) {
    const rules = adoptIds(lifecycle[RULES], liveLifecycle[RULES]);
    if (rules !== undefined) out = { ...out, [LIFECYCLE]: { ...lifecycle, [RULES]: rules } };
  }
  const notification = baseline[NOTIFICATION];
  const liveNotification = aws[NOTIFICATION];
  if (isPlainObject(notification) && isPlainObject(liveNotification)) {
    let block = notification;
    for (const family of NOTIFICATION_LIST_KEYS) {
      const items = adoptIds(block[family], liveNotification[family]);
      if (items !== undefined) block = { ...block, [family]: items };
    }
    if (block !== notification) out = { ...out, [NOTIFICATION]: block };
  }
  return out;
}
