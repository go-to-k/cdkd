import { isServiceManagedTagKey } from '../cli/commands/drift/revert-merge.js';
import { isPlainRecord } from './bag-leaves.js';
import { isIntrinsic } from './expected-baseline.js';

export function withOwnTagsOnly(
  read: Record<string, unknown>,
  declared: Record<string, unknown>
): Record<string, unknown> {
  const [live, sent] = [read['Tags'], declared['Tags']];
  const keys = Array.isArray(sent)
    ? (sent as unknown[]).map((tag) => (isPlainRecord(tag) ? tag['Key'] : undefined))
    : isPlainRecord(sent) && !isIntrinsic(sent)
      ? Object.keys(sent)
      : undefined;
  // A key only a deploy knows can be any of AWS's.
  if (keys?.every((key) => typeof key === 'string') !== true) return read;
  const own = new Set<unknown>(keys);
  if (isPlainRecord(live)) {
    const kept = Object.entries(live).filter(
      ([key]) => own.has(key) || isServiceManagedTagKey(key)
    );
    return kept.length === Object.keys(live).length
      ? read
      : { ...read, Tags: Object.fromEntries(kept) };
  }
  if (!Array.isArray(live)) return read;
  const isOwn = (tag: unknown): boolean => {
    const key = isPlainRecord(tag) ? tag['Key'] : undefined;
    return typeof key !== 'string' || own.has(key) || isServiceManagedTagKey(key);
  };
  return { ...read, Tags: live.filter(isOwn) };
}
