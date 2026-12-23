import type { DataLakeSettings } from '@aws-sdk/client-lakeformation';
import { coerceCfnBoolean } from '../../config-shape.js';

export const DATA_LAKE_SETTINGS_TYPE = 'AWS::LakeFormation::DataLakeSettings';

/** Not a CloudFormation attribute; the ':' keeps any template Fn::GetAtt from colliding with it. */
export const ADDED_SETTINGS_KEY = 'cdkd:AddedSettings';
/** Apart from the rest, so a rollback's own record leaves the reverted deploy's predecessor's in place. */
export const LAST_WRITE_KEY = 'cdkd:LastWriteSettings';

const WIRE_FIELDS = {
  Admins: 'DataLakeAdmins',
  ReadOnlyAdmins: 'ReadOnlyAdmins',
  ExternalDataFilteringAllowList: 'ExternalDataFilteringAllowList',
  AuthorizedSessionTagValueList: 'AuthorizedSessionTagValueList',
  TrustedResourceOwners: 'TrustedResourceOwners',
  CreateDatabaseDefaultPermissions: 'CreateDatabaseDefaultPermissions',
  CreateTableDefaultPermissions: 'CreateTableDefaultPermissions',
} as const satisfies Record<string, keyof DataLakeSettings>;

export const STRING_LISTS: ReadonlySet<string> = new Set([
  'AuthorizedSessionTagValueList',
  'TrustedResourceOwners',
]);
const PRINCIPAL_LISTS: ReadonlySet<string> = new Set([
  'Admins',
  'ReadOnlyAdmins',
  'ExternalDataFilteringAllowList',
]);

export const LIST_KEYS = [
  'Admins',
  'ReadOnlyAdmins',
  'ExternalDataFilteringAllowList',
  'AuthorizedSessionTagValueList',
  'TrustedResourceOwners',
  'CreateDatabaseDefaultPermissions',
  'CreateTableDefaultPermissions',
] as const;
export type ListKey = (typeof LIST_KEYS)[number];

export const BOOLEAN_KEYS = [
  'AllowExternalDataFiltering',
  'AllowFullTableExternalDataAccess',
] as const;
export type BooleanKey = (typeof BOOLEAN_KEYS)[number];

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** One list entry: `id` is what two spellings are compared by, `wire` what the API takes. */
export interface Entry {
  readonly id: string;
  readonly wire: unknown;
}

/** What cdkd put into the settings, as entry ids per list and the booleans it turned on. */
export type AddedSettings = Partial<Record<ListKey | 'Booleans', readonly string[]>>;

export interface LastWrite {
  readonly added: AddedSettings;
  /**
   * The booleans and `Parameters.<name>` it changed; `true` when cdkd had turned that boolean on.
   * Names only: a value can come from a secret.
   */
  readonly changed: Readonly<Record<string, boolean>>;
}

export interface OwnershipRecord {
  /** Everything this resource's writes added and nothing removed since. */
  readonly all: AddedSettings;
  /** What the latest deploy's write alone did: the part a rollback of it takes back. */
  readonly last: LastWrite;
  /** Lists where cdkd added an entry built from a secret, which a record must not name. */
  readonly untracked: readonly string[];
}

function text(value: unknown): string | undefined {
  if (typeof value === 'number') return String(value);
  return typeof value === 'string' && value !== '' ? value : undefined;
}

function entryOf(key: ListKey, raw: unknown): Entry | undefined {
  if (STRING_LISTS.has(key)) {
    const id = text(raw);
    return id === undefined ? undefined : { id, wire: id };
  }
  if (!isPlainObject(raw)) return undefined;
  if (PRINCIPAL_LISTS.has(key)) {
    const id = text(raw['DataLakePrincipalIdentifier']);
    return id === undefined ? undefined : { id, wire: { DataLakePrincipalIdentifier: id } };
  }
  const principal = raw['Principal'];
  const who = isPlainObject(principal) ? text(principal['DataLakePrincipalIdentifier']) : undefined;
  const permissions = raw['Permissions'];
  if (who === undefined || !Array.isArray(permissions)) return undefined;
  const names = permissions.map(text);
  if (names.some((name) => name === undefined)) return undefined;
  return {
    id: `${who}: ${[...new Set(names)].sort((a, b) => (a! < b! ? -1 : 1)).join(',')}`,
    wire: { Principal: { DataLakePrincipalIdentifier: who }, Permissions: names },
  };
}

/** `undefined` for an absent list, `'malformed'` when any entry cannot be read. */
export function declaredEntries(
  properties: Readonly<Record<string, unknown>> | undefined,
  key: ListKey
): Entry[] | 'malformed' | undefined {
  const value = properties?.[key];
  if (value === undefined || value === null) return undefined;
  if (!Array.isArray(value)) return 'malformed';
  const out = new Map<string, Entry>();
  for (const raw of value) {
    const entry = entryOf(key, raw);
    if (entry === undefined) return 'malformed';
    out.set(entry.id, entry);
  }
  return [...out.values()];
}

/** The readable entries only: for a recorded bag, where a malformed list must not stop the caller. */
export function recordedIds(
  properties: Readonly<Record<string, unknown>> | undefined,
  key: ListKey
): Set<string> {
  const value = properties?.[key];
  if (!Array.isArray(value)) return new Set();
  return new Set(
    value.flatMap((raw) => {
      const entry = entryOf(key, raw);
      return entry === undefined ? [] : [entry.id];
    })
  );
}

export function declaredBoolean(
  properties: Readonly<Record<string, unknown>> | undefined,
  key: BooleanKey
): boolean | undefined {
  return coerceCfnBoolean(properties?.[key]);
}

export function declaresBoolean(properties: Readonly<Record<string, unknown>>): boolean {
  return BOOLEAN_KEYS.some((key) => properties[key] != null);
}

export function declaredParameters(
  properties: Readonly<Record<string, unknown>> | undefined
): Record<string, string> | 'malformed' | undefined {
  const value = properties?.['Parameters'];
  if (value === undefined || value === null) return undefined;
  if (!isPlainObject(value)) return 'malformed';
  const out: Record<string, string> = {};
  for (const [name, raw] of Object.entries(value)) {
    if (!['string', 'number', 'boolean'].includes(typeof raw)) return 'malformed';
    out[name] = String(raw as string | number | boolean);
  }
  return out;
}

export function malformedProperty(
  properties: Readonly<Record<string, unknown>>
): string | undefined {
  for (const key of LIST_KEYS) if (declaredEntries(properties, key) === 'malformed') return key;
  if (declaredParameters(properties) === 'malformed') return 'Parameters';
  return BOOLEAN_KEYS.find(
    (key) => properties[key] != null && declaredBoolean(properties, key) === undefined
  );
}

export function isReplaceMode(properties: Readonly<Record<string, unknown>> | undefined): boolean {
  return properties?.['MutationType'] === 'REPLACE';
}

export function liveEntries(live: DataLakeSettings, key: ListKey): Entry[] {
  return ((live[WIRE_FIELDS[key]] as readonly unknown[] | undefined) ?? []).map(
    (raw) => entryOf(key, raw) ?? { id: JSON.stringify(raw), wire: raw }
  );
}

export interface Plan {
  readonly next: DataLakeSettings;
  readonly added: AddedSettings;
  readonly changed: boolean;
  /** The booleans and `Parameters.<name>` that `next` holds another value for. */
  readonly scalars: readonly string[];
  /** The last allow-list entries stay: somebody else's filtering is on and needs one. */
  readonly keptAllowList: boolean;
}

export interface Removal {
  readonly entries: ReadonlyMap<ListKey, ReadonlySet<string>>;
  readonly booleans: ReadonlySet<BooleanKey>;
}

const FILTERING = 'AllowExternalDataFiltering';
const ALLOW_LIST = 'ExternalDataFilteringAllowList';

/**
 * The settings after adding `desired` and taking `removal` out. Everything else the SDK read is
 * sent back, since the API replaces the whole object.
 */
export function planSettings(
  live: DataLakeSettings,
  desired: Readonly<Record<string, unknown>> | undefined,
  removal: Removal,
  owned: AddedSettings
): Plan {
  const next: Record<string, unknown> = { ...live };
  const added: Partial<Record<ListKey | 'Booleans', string[]>> = {};
  let changed = false;
  const scalars: string[] = [];
  let keptAllowList = false;
  let filteringOff = false;
  for (const key of LIST_KEYS) {
    const held = liveEntries(live, key);
    const heldIds = new Set(held.map((entry) => entry.id));
    const declared = declaredEntries(desired, key);
    const want = Array.isArray(declared) ? declared : [];
    const gone = removal.entries.get(key) ?? new Set<string>();
    const add = want.filter((entry) => !heldIds.has(entry.id));
    let keep = held.filter((entry) => !gone.has(entry.id));
    // Lake Formation refuses an empty allow list while filtering is on.
    if (
      key === ALLOW_LIST &&
      held.length > 0 &&
      keep.length + add.length === 0 &&
      !removal.booleans.has(FILTERING) &&
      (declaredBoolean(desired, FILTERING) ?? live[FILTERING]) === true
    ) {
      if (owned.Booleans?.includes(FILTERING)) {
        filteringOff = true;
      } else {
        keep = held;
        keptAllowList = true;
      }
    }
    if (add.length === 0 && keep.length === held.length) continue;
    changed = true;
    next[WIRE_FIELDS[key]] = [...keep, ...add].map((entry) => entry.wire);
    if (add.length > 0) added[key] = add.map((entry) => entry.id);
  }
  for (const key of BOOLEAN_KEYS) {
    const off = removal.booleans.has(key) || (filteringOff && key === FILTERING);
    const want = declaredBoolean(desired, key) ?? (off ? false : undefined);
    if (want === undefined || want === (live[key] ?? false)) continue;
    changed = true;
    scalars.push(key);
    next[key] = want;
    if (want) added.Booleans = [...(added.Booleans ?? []), key];
  }
  const parameters = declaredParameters(desired);
  if (typeof parameters === 'object') {
    for (const [name, value] of Object.entries(parameters)) {
      if (live.Parameters?.[name] === value) continue;
      changed = true;
      scalars.push(`Parameters.${name}`);
      next['Parameters'] = { ...(next['Parameters'] as Record<string, string>), [name]: value };
    }
  }
  return { next: next as DataLakeSettings, added, changed, scalars, keptAllowList };
}

const OWNERSHIP_KEYS: readonly (ListKey | 'Booleans')[] = [...LIST_KEYS, 'Booleans'];

export function unionAdded(a: AddedSettings, b: AddedSettings): AddedSettings {
  const out: Partial<Record<ListKey | 'Booleans', string[]>> = {};
  for (const key of OWNERSHIP_KEYS) {
    const ids = [...new Set([...(a[key] ?? []), ...(b[key] ?? [])])];
    if (ids.length > 0) out[key] = ids;
  }
  return out;
}

export function withoutRemoved(a: AddedSettings, removal: Removal): AddedSettings {
  const out: Partial<Record<ListKey | 'Booleans', string[]>> = {};
  for (const key of OWNERSHIP_KEYS) {
    const gone: ReadonlySet<string> =
      key === 'Booleans' ? removal.booleans : (removal.entries.get(key) ?? new Set());
    const ids = (a[key] ?? []).filter((id) => !gone.has(id));
    if (ids.length > 0) out[key] = ids;
  }
  return out;
}

/** The part of `a` that `b` holds too. */
export function commonAdded(a: AddedSettings, b: AddedSettings): AddedSettings {
  return withoutRemoved(a, removalOf(withoutRemoved(a, removalOf(b))));
}

export function removalOf(added: AddedSettings): Removal {
  return {
    entries: new Map(LIST_KEYS.map((key) => [key, new Set(added[key] ?? [])])),
    booleans: new Set(BOOLEAN_KEYS.filter((key) => added.Booleans?.includes(key))),
  };
}

function readAdded(value: unknown): AddedSettings {
  const out: Partial<Record<ListKey | 'Booleans', string[]>> = {};
  if (!isPlainObject(value)) return out;
  for (const key of OWNERSHIP_KEYS) {
    const ids = value[key];
    if (!Array.isArray(ids)) continue;
    const usable = ids.filter((id): id is string => typeof id === 'string' && id !== '');
    if (usable.length > 0) out[key] = usable;
  }
  return out;
}

function parsedObject(value: unknown): Record<string, unknown> | undefined {
  if (typeof value !== 'string') return undefined;
  try {
    const parsed: unknown = JSON.parse(value);
    return isPlainObject(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

/** Whether a recorded attribute is cdkd's own bookkeeping, which no template may read. */
export function isOwnershipKey(resourceType: string, attribute: string): boolean {
  return (
    resourceType === DATA_LAKE_SETTINGS_TYPE &&
    (attribute === ADDED_SETTINGS_KEY || attribute === LAST_WRITE_KEY)
  );
}

/** `undefined`: an imported or unreadable record, whose entries cdkd cannot claim. */
export function readOwnership(
  attributes: Readonly<Record<string, unknown>> | undefined
): OwnershipRecord | undefined {
  const recorded = parsedObject(attributes?.[ADDED_SETTINGS_KEY]);
  if (recorded === undefined) return undefined;
  const untracked = recorded['untracked'];
  const last = parsedObject(attributes?.[LAST_WRITE_KEY]);
  const changed = last?.['changed'];
  return {
    all: readAdded(recorded['all']),
    last: {
      added: readAdded(last?.['added']),
      changed: isPlainObject(changed)
        ? Object.fromEntries(Object.entries(changed).map(([name, own]) => [name, own === true]))
        : {},
    },
    untracked: Array.isArray(untracked)
      ? untracked.filter((key): key is string => typeof key === 'string')
      : [],
  };
}

/** The bookkeeping of `attributes` as it is, for an operation that changed nothing. */
export function recordedOwnershipKeys(
  attributes: Readonly<Record<string, unknown>> | undefined
): Record<string, unknown> {
  return Object.fromEntries(
    [ADDED_SETTINGS_KEY, LAST_WRITE_KEY].flatMap((key) =>
      attributes !== undefined && Object.hasOwn(attributes, key) ? [[key, attributes[key]]] : []
    )
  );
}

export function ownershipAttributes(
  record: Omit<OwnershipRecord, 'last'> & { readonly last?: LastWrite }
): Record<string, string> {
  const { all, last, untracked } = record;
  return {
    [ADDED_SETTINGS_KEY]: JSON.stringify({ all, ...(untracked.length > 0 && { untracked }) }),
    ...(last !== undefined && { [LAST_WRITE_KEY]: JSON.stringify(last) }),
  };
}

export function isSecretMark(id: string): boolean {
  return ['{{resolve:', '***'].some((mark) => id.includes(mark));
}

/** The declared part of the live settings: what other stacks put there is not this record's drift. */
export function declaredProjection(
  live: DataLakeSettings,
  properties: Readonly<Record<string, unknown>>
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const key of LIST_KEYS) {
    const value = properties[key];
    if (!Array.isArray(value)) continue;
    const held = new Set(liveEntries(live, key).map((entry) => entry.id));
    out[key] = (value as unknown[]).filter((raw) => {
      const entry = entryOf(key, raw);
      if (entry === undefined) return false;
      // An entry built from a secret is recorded as its reference or as the redaction mask, which
      // no live entry spells.
      return held.has(entry.id) || isSecretMark(entry.id);
    });
  }
  for (const key of BOOLEAN_KEYS) if (properties[key] != null) out[key] = live[key] ?? false;
  if (isPlainObject(properties['Parameters'])) {
    out['Parameters'] = Object.fromEntries(
      Object.keys(properties['Parameters']).flatMap((name) => {
        const value = live.Parameters?.[name];
        return value === undefined ? [] : [[name, value]];
      })
    );
  }
  return out;
}
