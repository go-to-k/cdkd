/**
 * DynamoDB and Secrets Manager tag reads lag a separate tag call: a stale first answer must not
 * become the drift baseline.
 */
import { memberReadFailure } from './settle-after-own-write.js';
import { readTagList } from './tag-list.js';
import { takeOncePerCapture } from './taken-write-notes.js';
import { deadlineSleep } from '../deployment/resource-deadline.js';

export const TAGS_BASELINE_REREAD_DELAYS_MS: readonly number[] = [500, 1000, 2000, 4000];

export interface ReadTag {
  Key: string;
  Value: string;
}

export interface TagWrite {
  set: Map<string, string>;
  removed: Set<string>;
}

/**
 * Process-wide: the tag write and the capture can run on different client objects (GlobalTable
 * replica regional client).
 */
const tagWrites = new Map<string, Map<string, TagWrite>>();

export function recordTagWrite(
  resourceType: string,
  id: string,
  set: ReadonlyArray<readonly [string, string]>,
  removed: readonly string[]
): void {
  let byId = tagWrites.get(resourceType);
  if (byId === undefined) {
    byId = new Map();
    tagWrites.set(resourceType, byId);
  }
  const write = byId.get(id) ?? { set: new Map<string, string>(), removed: new Set<string>() };
  for (const key of removed) {
    write.set.delete(key);
    write.removed.add(key);
  }
  for (const [key, value] of set) {
    write.removed.delete(key);
    write.set.set(key, value);
  }
  byId.set(id, write);
}

export function takeTagWrite(resourceType: string, id: string): TagWrite | undefined {
  return takeOncePerCapture('tags', resourceType, id, () => {
    const byId = tagWrites.get(resourceType);
    const write = byId?.get(id);
    byId?.delete(id);
    return write;
  });
}

/**
 * Each update must call this before any write: an earlier update that threw can leave a stale
 * note.
 */
export function clearTagWrites(resourceType: string, owned: (id: string) => boolean): void {
  const byId = tagWrites.get(resourceType);
  if (byId === undefined) return;
  for (const id of byId.keys()) {
    if (owned(id)) byId.delete(id);
  }
}

export function isDynamoDBTableArnIn(
  arn: string,
  tableName: string,
  regions: ReadonlySet<string>
): boolean {
  const parts = arn.split(':');
  return (
    parts.length === 6 &&
    parts[2] === 'dynamodb' &&
    regions.has(parts[3] ?? '') &&
    parts[5] === `table/${tableName}`
  );
}

export function tagsShowWrite(read: unknown, write: TagWrite): boolean {
  if (!Array.isArray(read)) return false;
  const live = new Map<string, unknown>();
  for (const entry of read) {
    if (typeof entry !== 'object' || entry === null) return false;
    const { Key: key, Value: value } = entry as Record<string, unknown>;
    if (typeof key !== 'string') return false;
    live.set(key, value);
  }
  for (const [key, value] of write.set) if (live.get(key) !== value) return false;
  for (const key of write.removed) if (live.has(key)) return false;
  return true;
}

export function overlayTagWrite(read: readonly ReadTag[], write: TagWrite): ReadTag[] {
  const seen = new Set<string>();
  const out: ReadTag[] = [];
  for (const tag of read) {
    if (write.removed.has(tag.Key) || seen.has(tag.Key)) continue;
    seen.add(tag.Key);
    const value = write.set.get(tag.Key);
    out.push(value === undefined ? tag : { Key: tag.Key, Value: value });
  }
  for (const [Key, Value] of write.set) if (!seen.has(Key)) out.push({ Key, Value });
  return out;
}

export async function settleWrittenTags<T>(
  first: () => Promise<T | ReadTag[]>,
  reRead: () => Promise<T | ReadTag[]>,
  write: TagWrite,
  delaysMs: readonly number[],
  onUnsettled: () => void,
  terminal: (answer: T | ReadTag[]) => boolean = () => false
): Promise<T | ReadTag[]> {
  let newest: ReadTag[] | undefined;
  let firstError: unknown;
  let answered = false;
  const take = (answer: T | ReadTag[]): boolean => {
    if (terminal(answer) || tagsShowWrite(answer, write)) return true;
    newest = answer as ReadTag[];
    return false;
  };
  try {
    const answer = await first();
    answered = true;
    if (take(answer)) return answer;
  } catch (err) {
    if (memberReadFailure(err) === 'refused') throw err;
    firstError = err;
  }
  for (const delayMs of delaysMs) {
    await deadlineSleep(delayMs);
    let answer: T | ReadTag[];
    try {
      answer = await reRead();
    } catch (err) {
      if (!answered && memberReadFailure(err) === 'failed') continue;
      break;
    }
    answered = true;
    if (take(answer)) return answer;
  }
  if (newest === undefined) throw firstError;
  onUnsettled();
  return overlayTagWrite(newest, write);
}

export function declaredTagsReadback(desired: unknown): ReadTag[] | undefined {
  const read = readTagList(desired, 'desired');
  if (read.kind !== 'tags') return undefined;
  const byKey = new Map<string, string>();
  for (const tag of read.tags) byKey.set(tag.Key, tag.Value);
  return [...byKey]
    .filter(([key]) => !key.startsWith('aws:'))
    .map(([Key, Value]) => ({ Key, Value }));
}

export function tagsMatchDeclared(read: unknown, declared: readonly ReadTag[]): boolean {
  if (!Array.isArray(read)) return false;
  const live = new Map<string, unknown>();
  for (const entry of read) {
    if (typeof entry !== 'object' || entry === null) return false;
    const { Key: key, Value: value } = entry as Record<string, unknown>;
    if (typeof key !== 'string') return false;
    if (!key.startsWith('aws:')) live.set(key, value);
  }
  const want = declared.filter((t) => !t.Key.startsWith('aws:'));
  return live.size === want.length && want.every((t) => live.get(t.Key) === t.Value);
}
