import type { HeldAccessKey, HeldCredentialReaders, StackState } from '../types/state.js';

const ACCESS_KEY = 'AWS::IAM::AccessKey';

type KeyRecord = {
  resourceType?: unknown;
  physicalId?: unknown;
  heldForCredentialReaders?: unknown;
};

function currentKeyRecords(state: Pick<StackState, 'resources'>): Array<[string, KeyRecord]> {
  const resources = state.resources as unknown;
  if (resources === null || typeof resources !== 'object') return [];
  return Object.entries(resources as Record<string, KeyRecord | null>).filter(
    (entry): entry is [string, KeyRecord] =>
      entry[1]?.resourceType === ACCESS_KEY &&
      typeof entry[1].physicalId === 'string' &&
      entry[1].physicalId !== ''
  );
}

function holdOf(entry: unknown): HeldCredentialReaders {
  const held = (entry as { heldForCredentialReaders?: unknown } | null)?.heldForCredentialReaders;
  return held !== null && typeof held === 'object'
    ? (held as HeldCredentialReaders)
    : { holders: [] };
}

function physicalIdOf(entry: unknown): string | undefined {
  const id = (entry as { physicalId?: unknown } | null)?.physicalId;
  return typeof id === 'string' && id !== '' ? id : undefined;
}

/** On load: marks each current key record the stack's list holds, so in-memory readers see it. */
export function applyHeldAccessKeys(state: StackState): void {
  const list = state.heldAccessKeys as unknown;
  if (!Array.isArray(list) || list.length === 0) return;
  const holds = new Map<string, HeldCredentialReaders>();
  for (const entry of list) {
    const id = physicalIdOf(entry);
    if (id !== undefined) holds.set(id, holdOf(entry));
  }
  for (const [, record] of currentKeyRecords(state)) {
    const hold = holds.get(record.physicalId as string);
    if (hold !== undefined && record.heldForCredentialReaders === undefined) {
      record.heldForCredentialReaders = hold;
    }
  }
}

/**
 * On save: record marks move to the stack's list, which every state builder carries. An entry
 * whose key no record holds any longer is dropped; one with no readable id is kept as it is.
 */
export function liftHeldAccessKeys<T extends StackState>(state: T): T {
  const carried = state.heldAccessKeys as unknown;
  const records = currentKeyRecords(state);
  const marked = records.filter(([, record]) => record.heldForCredentialReaders !== undefined);
  if ((!Array.isArray(carried) || carried.length === 0) && marked.length === 0) return state;
  const current = new Set(records.map(([, record]) => record.physicalId as string));
  const byId = new Map<string, unknown>();
  const unreadable: unknown[] = [];
  for (const entry of Array.isArray(carried) ? carried : []) {
    const id = physicalIdOf(entry);
    if (id === undefined) unreadable.push(entry);
    else if (current.has(id)) byId.set(id, entry);
  }
  const resources = { ...state.resources };
  for (const [logicalId, record] of marked) {
    const id = record.physicalId as string;
    const lifted: HeldAccessKey = {
      logicalId,
      physicalId: id,
      heldForCredentialReaders: holdOf(record),
    };
    byId.set(id, lifted);
    const { heldForCredentialReaders: _mark, ...unmarked } = record;
    resources[logicalId] = unmarked as StackState['resources'][string];
  }
  const list = [...byId.values(), ...unreadable] as HeldAccessKey[];
  const { heldAccessKeys: _list, ...rest } = state;
  return { ...rest, resources, ...(list.length > 0 && { heldAccessKeys: list }) } as T;
}
