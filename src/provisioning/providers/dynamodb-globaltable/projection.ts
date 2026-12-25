import { AsyncLocalStorage } from 'node:async_hooks';
import { isUsableAttemptedName } from '../../../state/unsettled-properties.js';
import { maskDeep } from '../../masked-retry-logger.js';
import type { SecretMasker } from '../../../types/resource.js';

export function isTableName(id: string): boolean {
  return /^[A-Za-z0-9_.-]{3,255}$/.test(id);
}

export const DRIFT_STRIPPED_INDEX_MEMBERS: ReadonlyArray<{ listKey: string; member: string }> = [
  { listKey: 'GlobalSecondaryIndexes', member: 'WarmThroughput' },
];

/**
 * Mask leaves and keys BEFORE JSON.stringify: escaping can hide a secret from a mask of the
 * finished line.
 */
export function maskLeafValue(value: unknown, maskSecrets: SecretMasker): unknown {
  return maskDeep(value, maskSecrets);
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

const IDENTITY_KEYS = ['Region', 'IndexName', 'AttributeName'] as const;

function identityKeyOf(...lists: unknown[][]): { key: string } | 'ambiguous' | undefined {
  const entries = lists.flat();
  if (entries.length === 0) return undefined;
  const key = IDENTITY_KEYS.find((candidate) =>
    entries.every((entry) => isPlainObject(entry) && typeof entry[candidate] === 'string')
  );
  if (key !== undefined) return { key };
  const partial = entries.some(
    (entry) =>
      isPlainObject(entry) &&
      IDENTITY_KEYS.some((candidate) => typeof entry[candidate] === 'string')
  );
  return partial ? 'ambiguous' : undefined;
}

const POSITIONAL_LIST_KEYS: ReadonlySet<string> = new Set(['KeySchema']);

export interface UnnamedLiveEntry {
  identity: string;
  value: string;
  path: string;
  ambiguous?: true;
}

/**
 * Never remove or reset what neither the record (own) nor the template (wanted) names; Tags keep
 * the record's value.
 */
export function projectNamed(
  live: unknown,
  own: unknown,
  wanted: unknown,
  path: string,
  unnamed: UnnamedLiveEntry[],
  attempted: ReadonlyMap<string, ReadonlySet<string>> = new Map()
): unknown {
  const attemptedAt = (at: string): ReadonlySet<string> =>
    new Set([...(attempted.get(at) ?? [])].filter(isUsableAttemptedName));
  if (isPlainObject(live) && (isPlainObject(own) || isPlainObject(wanted))) {
    const ownBag = isPlainObject(own) ? own : undefined;
    const wantedBag = isPlainObject(wanted) ? wanted : undefined;
    const out: Record<string, unknown> = {};
    for (const key of IDENTITY_KEYS) if (Object.hasOwn(live, key)) out[key] = live[key];
    const named = new Set([...Object.keys(ownBag ?? {}), ...Object.keys(wantedBag ?? {})]);
    if (attemptedAt(`${path}.Tags`).size > 0) named.add('Tags');
    for (const key of named) {
      if ((IDENTITY_KEYS as readonly string[]).includes(key)) continue;
      if (key === 'Tags') {
        if (ownBag !== undefined && Object.hasOwn(ownBag, 'Tags')) out['Tags'] = ownBag['Tags'];
        const withAttempted = withAttemptedReplicaTags(
          ownBag?.['Tags'],
          wantedBag?.['Tags'],
          live['Tags'],
          attemptedAt(`${path}.Tags`)
        );
        if (withAttempted !== undefined) out['Tags'] = withAttempted;
        continue;
      }
      if (!Object.hasOwn(live, key) || live[key] === undefined) continue;
      out[key] = POSITIONAL_LIST_KEYS.has(key)
        ? live[key]
        : projectNamed(
            live[key],
            ownBag?.[key],
            wantedBag?.[key],
            `${path}.${key}`,
            unnamed,
            attempted
          );
    }
    return out;
  }
  if (Array.isArray(live)) {
    const ownList = Array.isArray(own) ? own : [];
    const wantedList = Array.isArray(wanted) ? wanted : [];
    const identity = identityKeyOf(live, ownList, wantedList);
    if (identity === undefined) return live;
    if (identity === 'ambiguous') {
      unnamed.push({ identity: 'unkeyed entries', value: 'some', path, ambiguous: true });
      return own;
    }
    const id = identity.key;
    const byId = (list: unknown[]): Map<string, Record<string, unknown>> =>
      new Map(
        list.map((entry) => [
          (entry as Record<string, string>)[id]!,
          entry as Record<string, unknown>,
        ])
      );
    const ownById = byId(ownList);
    const wantedById = byId(wantedList);
    return live.flatMap((entry) => {
      const value = (entry as Record<string, string>)[id]!;
      const ownEntry = ownById.get(value);
      const wantedEntry = wantedById.get(value);
      if (ownEntry === undefined && wantedEntry === undefined) {
        if (attemptedAt(path).has(value)) return [entry];
        unnamed.push({ identity: id, value, path });
        return [];
      }
      return [projectNamed(entry, ownEntry, wantedEntry, `${path}[${value}]`, unnamed, attempted)];
    });
  }
  return live;
}

function withAttemptedReplicaTags(
  recorded: unknown,
  desired: unknown,
  live: unknown,
  attempted: ReadonlySet<string>
): unknown[] | undefined {
  if (attempted.size === 0 || !Array.isArray(live)) return undefined;
  const keysOf = (value: unknown): Set<string> | undefined => {
    if (value === undefined || value === null) return new Set();
    if (!Array.isArray(value)) return undefined;
    const keys = new Set<string>();
    for (const entry of value) {
      const key = (entry as { Key?: unknown } | null)?.Key;
      if (typeof key !== 'string') return undefined;
      keys.add(key);
    }
    return keys;
  };
  const recordedKeys = keysOf(recorded);
  const desiredKeys = keysOf(desired);
  if (recordedKeys === undefined || desiredKeys === undefined) return undefined;
  const removable = live.filter((entry) => {
    const key = (entry as { Key?: unknown } | null)?.Key;
    return (
      typeof key === 'string' &&
      attempted.has(key) &&
      !recordedKeys.has(key) &&
      !desiredKeys.has(key)
    );
  });
  if (removable.length === 0) return undefined;
  return [...((recorded as unknown[] | undefined) ?? []), ...removable];
}

/**
 * Best-effort reads must throw in this scope: an omitted key would converge the setting to "not
 * set".
 */
export const strictReadScope = new AsyncLocalStorage<ReadonlySet<string>>();

export function strictFor(key: string): boolean {
  return strictReadScope.getStore()?.has(key) === true;
}

/**
 * A replica AWS is not serving stays tolerant, so its regional errors never block the deploy that
 * recovers it.
 */
export function replicaStrictness(status: string | undefined): ReadonlySet<string> {
  const current = strictReadScope.getStore() ?? new Set<string>();
  if (status === undefined || status === 'ACTIVE' || status === 'UPDATING') return current;
  return new Set([...current].filter((key) => key !== 'Replicas'));
}

export const unsettledScope = new AsyncLocalStorage<{
  mark: (key: string) => void;
  unsettled: ReadonlySet<string>;
  attempted?: (path: string, items: readonly string[]) => void;
  left?: { names: Set<string>; items: Map<string, Set<string>> };
  /** The items an earlier update left, which this one was given. */
  given?: ReadonlyMap<string, ReadonlySet<string>> | undefined;
}>();

export const REGION_SEGMENT = /^[a-z]{2}(-[a-z]+)+-\d+$/;

/** Call only after AWS accepts the send; a send that throws added nothing. */
export function markAttemptedItems(path: string, items: readonly string[]): void {
  const scope = unsettledScope.getStore();
  if (scope?.attempted === undefined || items.length === 0) return;
  scope.attempted(path, items);
}

/** Call immediately before the send that changes these keys. */
export function markUnsettled(...keys: string[]): void {
  const scope = unsettledScope.getStore();
  if (scope === undefined) return;
  for (const key of keys) scope.mark(key);
}

/** For a refusal the update only warns about: it succeeds, and the next deploy tries again. */
export function leaveUnsettled(key: string, path?: string, items: readonly string[] = []): void {
  const left = unsettledScope.getStore()?.left;
  if (left === undefined) return;
  left.names.add(key);
  if (path === undefined) return;
  left.items.set(path, new Set([...(left.items.get(path) ?? []), ...items]));
  // Said at once too: past `--resource-timeout` the record is saved before this update ends.
  markUnsettled(key);
  markAttemptedItems(path, items);
}

/** This update tries `path` itself, so only what it leaves there stays recorded. */
export function settleItems(path: string): void {
  const items = unsettledScope.getStore()?.left?.items;
  if (items !== undefined && !items.has(path)) items.set(path, new Set());
}

export function wasLeft(path: string, item: string): boolean {
  return unsettledScope.getStore()?.given?.get(path)?.has(item) === true;
}

export function isUnsettled(key: string): boolean {
  return unsettledScope.getStore()?.unsettled.has(key) === true;
}

export function sentence(text: string): string {
  return text.endsWith('.') ? text : `${text}.`;
}
