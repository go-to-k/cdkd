import { randomUUID } from 'node:crypto';
import type { ResourceState } from './resource-state.js';

type Holder = { physicalId?: unknown; incarnation?: unknown } | null | undefined;

function entryOf(record: Holder): { id: string; token: string } | undefined {
  const entry = record?.incarnation;
  if (entry === null || typeof entry !== 'object') return undefined;
  const { id, token } = entry as { id?: unknown; token?: unknown };
  return typeof id === 'string' && typeof token === 'string' && token !== ''
    ? { id, token }
    : undefined;
}

/** The token of the reversal that re-created this record's copy, while the record still names it. */
export function recreatedTokenOf(record: Holder): string | undefined {
  const entry = entryOf(record);
  return entry !== undefined && entry.id === record?.physicalId ? entry.token : undefined;
}

export function holdsIncarnation(record: unknown): boolean {
  return (
    record !== null &&
    typeof record === 'object' &&
    (record as { incarnation?: unknown }).incarnation !== undefined
  );
}

export function withoutIncarnation<T extends object>(record: T): T {
  if (!holdsIncarnation(record)) return record;
  const { incarnation: _gone, ...rest } = record as T & { incarnation?: unknown };
  return rest as T;
}

/** A field no longer bound to the record's id names another copy: it is dropped, never kept. */
export function withBoundIncarnation<T extends object>(record: T): T {
  if (!holdsIncarnation(record)) return record;
  return recreatedTokenOf(record as Holder) === undefined ? withoutIncarnation(record) : record;
}

/** A reversal's re-create: a fresh token, whatever the spread record carried. */
export function withMintedIncarnation(
  record: ResourceState,
  from: string | undefined
): ResourceState {
  return {
    ...record,
    incarnation: {
      id: record.physicalId,
      token: randomUUID(),
      ...(typeof from === 'string' && from !== '' && { from }),
    },
  };
}

interface TokenHolder {
  resources?: unknown;
  orphans?: unknown;
  supersededResources?: unknown;
}

function mapStored<T extends TokenHolder>(state: T, map: (record: object) => object): T {
  const fix = (record: unknown): unknown =>
    record !== null && typeof record === 'object' && holdsIncarnation(record)
      ? map(record)
      : record;
  const fixEntry = (entry: unknown): unknown => {
    if (entry === null || typeof entry !== 'object') return entry;
    const inner = (entry as { state?: unknown }).state;
    const fixed = fix(inner);
    return fixed === inner ? entry : { ...entry, state: fixed };
  };
  const resources =
    state.resources !== null && typeof state.resources === 'object'
      ? Object.fromEntries(
          Object.entries(state.resources as Record<string, unknown>).map(([id, r]) => [id, fix(r)])
        )
      : state.resources;
  return {
    ...state,
    resources,
    ...(Array.isArray(state.orphans) && { orphans: state.orphans.map(fixEntry) }),
    ...(Array.isArray(state.supersededResources) && {
      supersededResources: state.supersededResources.map(fixEntry),
    }),
  };
}

export function holdsTokens(state: TokenHolder): boolean {
  const records: unknown[] = [];
  if (state.resources !== null && typeof state.resources === 'object') {
    records.push(...Object.values(state.resources as object));
  }
  for (const list of [state.orphans, state.supersededResources]) {
    if (Array.isArray(list)) {
      for (const entry of list as unknown[]) records.push((entry as { state?: unknown })?.state);
    }
  }
  return records.some(holdsIncarnation);
}

/** Every save drops a field no longer bound to its record's id; a state holding none is as is. */
export function withBoundTokens<T extends TokenHolder>(state: T): T {
  return holdsTokens(state) ? mapStored(state, withBoundIncarnation) : state;
}

/** The save that ends the journal: no link is left for a token to answer. */
export function withoutTokens<T extends TokenHolder>(state: T): T {
  return holdsTokens(state) ? mapStored(state, withoutIncarnation) : state;
}

export function withoutTokensIf<T extends TokenHolder>(drop: boolean, state: T): T {
  return drop ? withoutTokens(state) : state;
}

/** `withoutTokens` in place, for a state other holders already reference. */
export function stripTokensInPlace(state: TokenHolder): void {
  if (!holdsTokens(state)) return;
  if (state.resources !== null && typeof state.resources === 'object') {
    const resources = state.resources as Record<string, unknown>;
    for (const [id, record] of Object.entries(resources)) {
      if (holdsIncarnation(record)) resources[id] = withoutIncarnation(record as object);
    }
  }
  for (const list of [state.orphans, state.supersededResources]) {
    if (!Array.isArray(list)) continue;
    list.forEach((entry: unknown, i) => {
      const inner = (entry as { state?: unknown } | null)?.state;
      if (holdsIncarnation(inner))
        list[i] = { ...(entry as object), state: withoutIncarnation(inner as object) };
    });
  }
}
