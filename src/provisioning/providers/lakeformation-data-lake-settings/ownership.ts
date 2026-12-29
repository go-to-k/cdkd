import type { DataLakeSettings } from '@aws-sdk/client-lakeformation';
import { getLogger } from '../../../utils/logger.js';
import { safeMsg } from '../../../utils/display-safe.js';
import type { MaskerFn } from '../../masked-retry-logger.js';
import { getStackRecords } from '../../../deployment/stack-records-scope.js';
import type { ResourceState } from '../../../types/state.js';
import { otherSurvivingRecordsOfType, recordSurvivorMovedId } from '../../surviving-holders.js';
import { namesPrincipal, shownId } from './entry-text.js';
import {
  BOOLEAN_KEYS,
  DATA_LAKE_SETTINGS_TYPE,
  LIST_KEYS,
  STRING_LISTS,
  declaredBoolean,
  declaredParameters,
  isSecretMark,
  liveEntries,
  ownershipAttributes,
  readOwnership,
  recordedIds,
  removalOf,
  unionAdded,
  withoutRemoved,
  type AddedSettings,
  type BooleanKey,
  type ListKey,
  type OwnershipRecord,
  type Plan,
} from './settings-merge.js';

export function catalogOf(physicalId: string): string {
  return physicalId.split('|')[0]!;
}

export function idAttributes(physicalId: string): Record<string, string> {
  const [catalog, unique] = physicalId.split('|');
  return { CatalogId: catalog!, ...(unique !== undefined && { UniqueId: unique }) };
}

export function presentIn(live: DataLakeSettings, added: AddedSettings): AddedSettings {
  const out: Partial<Record<ListKey | 'Booleans', readonly string[]>> = {};
  for (const key of LIST_KEYS) {
    const held = new Set(liveEntries(live, key).map((entry) => entry.id));
    const ids = (added[key] ?? []).filter((id) => held.has(id));
    if (ids.length > 0) out[key] = ids;
  }
  const on = (added.Booleans ?? []).filter((key) => live[key as BooleanKey] === true);
  if (on.length > 0) out.Booleans = on;
  return out;
}

/** The part of `added` that `properties` still names; a boolean counts only while it is on. */
export function declaredPart(
  added: AddedSettings,
  properties: Readonly<Record<string, unknown>> | undefined
): AddedSettings {
  const out: Partial<Record<ListKey | 'Booleans', readonly string[]>> = {};
  for (const key of LIST_KEYS) {
    const named = recordedIds(properties, key);
    const ids = (added[key] ?? []).filter((id) => named.has(id));
    if (ids.length > 0) out[key] = ids;
  }
  const on = (added.Booleans ?? []).filter(
    (key) => declaredBoolean(properties, key as BooleanKey) === true
  );
  if (on.length > 0) out.Booleans = on;
  return out;
}

export function withoutDeclared(
  added: AddedSettings,
  properties: Readonly<Record<string, unknown>>
): AddedSettings {
  return withoutRemoved(added, removalOf(declaredPart(added, properties)));
}

/** Lake Formation checks these against IAM; a tag value or an owner id can spell an ARN too. */
const PRINCIPAL_KEYS = LIST_KEYS.filter((key) => !STRING_LISTS.has(key));

export function declares(properties: Readonly<Record<string, unknown>>, arn: string): boolean {
  return PRINCIPAL_KEYS.some((key) =>
    [...recordedIds(properties, key)].some((id) => namesPrincipal(id, arn))
  );
}

/** Every entry of `owned` that names `arn` as a principal. */
export function entriesOf(owned: AddedSettings, arn: string): AddedSettings {
  return Object.fromEntries(
    PRINCIPAL_KEYS.flatMap((key) => {
      const ids = (owned[key] ?? []).filter((id) => namesPrincipal(id, arn));
      return ids.length > 0 ? [[key, ids]] : [];
    })
  );
}

export function isNamed(added: AddedSettings, arn: string): boolean {
  return Object.keys(entriesOf(added, arn)).length > 0;
}

export function parametersOf(
  properties: Readonly<Record<string, unknown>> | undefined
): Record<string, string> {
  const parameters = declaredParameters(properties);
  return typeof parameters === 'object' ? parameters : {};
}

export interface WrittenScalar {
  readonly value: unknown;
  /** What the settings held just before the write. */
  readonly before: unknown;
}

/** The booleans and `Parameters.<name>` cdkd's own writes changed. */
export type WrittenScalars = ReadonlyMap<string, WrittenScalar>;

const PARAMETER = 'Parameters.';

export function scalarIn(settings: DataLakeSettings, name: string): unknown {
  return name.startsWith(PARAMETER)
    ? settings.Parameters?.[name.slice(PARAMETER.length)]
    : (settings[name as BooleanKey] ?? false);
}

export function writtenScalars(live: DataLakeSettings, { next, scalars }: Plan): WrittenScalars {
  return new Map(
    scalars.map((name) => [name, { value: scalarIn(next, name), before: scalarIn(live, name) }])
  );
}

export function turnedOffForeign(owned: AddedSettings, written: WrittenScalars): BooleanKey[] {
  return BOOLEAN_KEYS.filter((key) => {
    const write = written.get(key);
    return (
      write?.value === false && write.before === true && owned.Booleans?.includes(key) !== true
    );
  });
}

export function ignoredEmptyPermissions(
  properties: Readonly<Record<string, unknown>>,
  live: DataLakeSettings
): ListKey[] {
  return (['CreateDatabaseDefaultPermissions', 'CreateTableDefaultPermissions'] as const).filter(
    (key) => {
      const value = properties[key];
      return Array.isArray(value) && value.length === 0 && liveEntries(live, key).length > 0;
    }
  );
}

/** What `written` replaced, where the settings still hold the value it wrote. */
export function priorScalars(
  live: DataLakeSettings,
  written: WrittenScalars
): Record<string, unknown> {
  const prior: Record<string, unknown> = {};
  const parameters: Record<string, unknown> = {};
  for (const [name, { value, before }] of written) {
    if (before === undefined || scalarIn(live, name) !== value) continue;
    if (name.startsWith(PARAMETER)) parameters[name.slice(PARAMETER.length)] = before;
    else prior[name] = before;
  }
  if (Object.keys(parameters).length > 0) prior['Parameters'] = parameters;
  return prior;
}

export interface HolderShare {
  readonly holder: string;
  readonly share: AddedSettings;
  readonly untracked?: readonly string[];
  readonly changed?: Readonly<Record<string, boolean>>;
}

export interface UndoTarget {
  readonly logicalId: string;
  readonly physicalId: string;
  readonly mask: MaskerFn;
}

/** The records of this stack that stay; with `superseded`, also the copy that replaced this one. */
function holders(logicalId: string, superseded: boolean): Array<readonly [string, ResourceState]> {
  const others = otherSurvivingRecordsOfType(DATA_LAKE_SETTINGS_TYPE, logicalId);
  if (!superseded) return others;
  const own = [...(getStackRecords()?.survivors() ?? [])].filter(
    ([name, record]) => name === logicalId && record.resourceType === DATA_LAKE_SETTINGS_TYPE
  );
  return [...others, ...own];
}

/** Splits off what another record of this stack still declares; that record then answers for it. */
export function splitByHolder(
  added: AddedSettings,
  logicalId: string,
  physicalId: string,
  superseded = false
): { mine: AddedSettings; shares: HolderShare[] } {
  let mine = added;
  const shares: HolderShare[] = [];
  for (const [holder, record] of holders(logicalId, superseded)) {
    if (catalogOf(record.physicalId) !== catalogOf(physicalId)) continue;
    const share = declaredPart(mine, record.properties);
    if (Object.keys(share).length === 0) continue;
    shares.push({ holder, share });
    mine = withoutRemoved(mine, removalOf(share));
  }
  return { mine, shares };
}

/** The part of `added` that a record this operation deletes as well declares. */
export function declaredByLeaving(
  added: AddedSettings,
  logicalId: string,
  physicalId: string
): AddedSettings {
  const view = getStackRecords();
  return [...(view?.live() ?? []), ...(view?.removing?.() ?? [])]
    .filter(
      ([name, record]) =>
        name !== logicalId &&
        record.resourceType === DATA_LAKE_SETTINGS_TYPE &&
        catalogOf(record.physicalId) === catalogOf(physicalId)
    )
    .map(([, record]) => declaredPart(added, record.properties))
    .reduce(unionAdded, {});
}

function holdsScalar(
  properties: Readonly<Record<string, unknown>> | undefined,
  name: string,
  value: unknown
): boolean {
  return name.startsWith(PARAMETER)
    ? parametersOf(properties)[name.slice(PARAMETER.length)] === value
    : declaredBoolean(properties, name as BooleanKey) === value;
}

/**
 * What an undo has to leave, because a settled record of this stack declares it: that record found
 * it there and wrote nothing, so it takes over the entries and the changed names.
 */
export function heldBySiblings(
  added: AddedSettings,
  written: WrittenScalars,
  { logicalId, physicalId, mask }: UndoTarget
): { mine: AddedSettings; own: WrittenScalars; shares: HolderShare[] } {
  const { mine, shares } = splitByHolder(added, logicalId, physicalId);
  const own = new Map(written);
  const out: HolderShare[] = [];
  for (const [holder, { physicalId: id, properties }] of holders(logicalId, false)) {
    if (catalogOf(id) !== catalogOf(physicalId)) continue;
    const names = [...written].filter(([name, { value }]) => holdsScalar(properties, name, value));
    for (const [name] of names) own.delete(name);
    const whole = shares.find((entry) => entry.holder === holder)?.share ?? {};
    // A record names no secret.
    const share = withoutSecrets(whole, mask);
    const untracked = LIST_KEYS.filter((key) => share[key]?.length !== whole[key]?.length);
    const changed = Object.fromEntries(names.map(([name]) => [name, false]));
    if (names.length > 0 || Object.keys(whole).length > 0) {
      out.push({ holder, share, untracked, changed });
    }
  }
  return { mine, own, shares: out };
}

/** An entry gone from the settings is nobody's, so its next holder must not get it. */
export function stillIn(live: DataLakeSettings, shares: readonly HolderShare[]): HolderShare[] {
  return shares.map((entry) => ({ ...entry, share: presentIn(live, entry.share) }));
}

/** The holder's latest write gets it too: a rollback of that write then takes it back. */
export function handOver(
  shares: readonly HolderShare[],
  logicalId: string,
  superseded = false
): void {
  for (const { holder, share, untracked = [], changed = {} } of shares) {
    // Read now: another delete of this run may have handed over since the shares were split.
    const record = holders(logicalId, superseded).find(([name]) => name === holder)?.[1];
    if (record === undefined) continue;
    const theirs = readOwnership(record.attributes);
    const written = recordSurvivorMovedId(
      holder,
      record.physicalId,
      ownershipAttributes({
        all: unionAdded(theirs?.all ?? {}, share),
        untracked: [...new Set([...(theirs?.untracked ?? []), ...untracked])],
        last: {
          added: unionAdded(theirs?.last.added ?? {}, share),
          changed: { ...changed, ...theirs?.last.changed },
        },
      })
    );
    if (!written && getStackRecords()?.retainedLeaving?.(holder) !== true) {
      getLogger().warn(
        safeMsg`DataLakeSettings ${logicalId}: ${holder} declares settings ${logicalId} had added, so they were left in place, but its record could not take them over: a later destroy will not remove them. Remove them by hand once no stack needs them.`
      );
    }
  }
}

/** What a write changed, by name; `true` for a boolean cdkd had turned on before it. */
export function changedBy(written: WrittenScalars, owned: AddedSettings): Record<string, boolean> {
  return Object.fromEntries(
    [...written.keys()].map((name) => [name, owned.Booleans?.includes(name) === true])
  );
}

/**
 * The booleans a reverted update changed that the restored template leaves open and another
 * resource of the stack declares as they are. They stay, and that resource takes over the names,
 * so a rollback of its own update puts them back.
 */
export function booleansLeft(
  live: DataLakeSettings,
  properties: Readonly<Record<string, unknown>>,
  reverted: Readonly<Record<string, unknown>>,
  changed: Readonly<Record<string, boolean>>,
  { logicalId, physicalId }: Pick<UndoTarget, 'logicalId' | 'physicalId'>
): HolderShare[] {
  const names = Object.entries(changed).filter(([name]) => {
    const key = BOOLEAN_KEYS.find((candidate) => candidate === name);
    return (
      key !== undefined &&
      declaredBoolean(properties, key) === undefined &&
      declaredBoolean(reverted, key) === (live[key] ?? false)
    );
  });
  return holders(logicalId, false).flatMap(([holder, record]) => {
    if (catalogOf(record.physicalId) !== catalogOf(physicalId)) return [];
    const held = names.filter(([name]) =>
      holdsScalar(record.properties, name, scalarIn(live, name))
    );
    return held.length > 0 ? [{ holder, share: {}, changed: Object.fromEntries(held) }] : [];
  });
}

/**
 * The booleans and Parameters a reverted update changed, at their values before it. One that now
 * holds another value than that update wrote was changed since, and stays, as does a boolean that
 * another resource of the stack answers for (`shares`).
 */
export function scalarsToRestore(
  live: DataLakeSettings,
  properties: Readonly<Record<string, unknown>>,
  reverted: Readonly<Record<string, unknown>>,
  changed: Readonly<Record<string, boolean>>,
  shares: readonly HolderShare[]
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const key of BOOLEAN_KEYS) {
    const wrote = declaredBoolean(reverted, key);
    if (!Object.hasOwn(changed, key) || wrote === undefined) continue;
    if (shares.some(({ share }) => share.Booleans?.includes(key))) continue;
    if (shares.some((left) => left.changed !== undefined && Object.hasOwn(left.changed, key))) {
      continue;
    }
    // The restored template says the same: the update being reverted is not the recorded one.
    if (declaredBoolean(properties, key) === wrote || (live[key] ?? false) !== wrote) continue;
    out[key] = !wrote;
  }
  const wrote = parametersOf(reverted);
  const parameters = Object.entries(parametersOf(properties)).filter(
    ([name, value]) =>
      Object.hasOwn(changed, `Parameters.${name}`) &&
      wrote[name] !== undefined &&
      wrote[name] !== value &&
      live.Parameters?.[name] === wrote[name]
  );
  if (parameters.length > 0) out['Parameters'] = Object.fromEntries(parameters);
  return out;
}

/**
 * The Parameters a reverted update wrote over a value the restored template does not declare, and
 * that still hold what it wrote. Only names are recorded, so the old value is not known.
 */
export function unrestoredParameters(
  live: DataLakeSettings,
  properties: Readonly<Record<string, unknown>>,
  reverted: Readonly<Record<string, unknown>>,
  changed: Readonly<Record<string, boolean>>
): string[] {
  const declared = parametersOf(properties);
  return Object.entries(parametersOf(reverted)).flatMap(([name, value]) =>
    Object.hasOwn(changed, `${PARAMETER}${name}`) &&
    declared[name] === undefined &&
    live.Parameters?.[name] === value
      ? [`${PARAMETER}${name}`]
      : []
  );
}

/** The names a failed write made that had no value before, so there is none to put back. */
export function leftNew(live: DataLakeSettings, written: WrittenScalars): string[] {
  return [...written].flatMap(([name, { value, before }]) =>
    before === undefined && scalarIn(live, name) === value ? [name] : []
  );
}

/** Parameters the template dropped that still have a value, except those `named` already. */
export function keptParameters(
  properties: Readonly<Record<string, unknown>>,
  previous: Readonly<Record<string, unknown>>,
  live: DataLakeSettings,
  named: readonly string[]
): string[] {
  const declared = parametersOf(properties);
  return Object.keys(parametersOf(previous)).filter(
    (name) =>
      declared[name] === undefined &&
      live.Parameters?.[name] !== undefined &&
      !named.includes(`${PARAMETER}${name}`)
  );
}

export function stillRestorable(
  names: Readonly<Record<string, boolean>>,
  wanted: Readonly<Record<string, unknown>>
): Record<string, boolean> {
  const parameters = parametersOf(wanted);
  return Object.fromEntries(
    Object.entries(names).filter(
      ([name]) =>
        Object.hasOwn(wanted, name) ||
        (name.startsWith(PARAMETER) && Object.hasOwn(parameters, name.slice(PARAMETER.length)))
    )
  );
}

export function allShares(shares: readonly HolderShare[]): AddedSettings {
  return shares.map(({ share }) => share).reduce(unionAdded, {});
}

/** Without the booleans that `properties` declares as `value`. */
export function withoutDeclaredBooleans(
  added: AddedSettings,
  properties: Readonly<Record<string, unknown>>,
  value: boolean
): AddedSettings {
  const gone = BOOLEAN_KEYS.filter((key) => declaredBoolean(properties, key) === value);
  return withoutRemoved(added, removalOf({ Booleans: gone }));
}

export function withoutForeign(
  added: AddedSettings,
  changed: Readonly<Record<string, boolean>>
): AddedSettings {
  const foreign = (added.Booleans ?? []).filter((key) => changed[key] !== true);
  return withoutRemoved(added, removalOf({ Booleans: foreign }));
}

/** The lists that may hold an entry built from a secret, which cannot be looked up in the settings. */
export function secretLists(
  recorded: OwnershipRecord | undefined,
  properties: Readonly<Record<string, unknown>> | undefined
): ListKey[] {
  return LIST_KEYS.filter(
    (key) =>
      recorded?.untracked.includes(key) || [...recordedIds(properties, key)].some(isSecretMark)
  );
}

/** Where the settings differ from what `properties` declares. */
export function differsFrom(
  live: DataLakeSettings,
  properties: Readonly<Record<string, unknown>>
): { missing: Array<[string, readonly string[]]>; differ: string[] } {
  const declared = Object.fromEntries(
    LIST_KEYS.map((key) => [key, [...recordedIds(properties, key)]])
  );
  const missing = Object.entries(withoutRemoved(declared, removalOf(presentIn(live, declared))));
  const differ = [
    ...BOOLEAN_KEYS.filter((key) => {
      const want = declaredBoolean(properties, key);
      return want !== undefined && want !== (live[key] ?? false);
    }),
    ...Object.entries(parametersOf(properties)).flatMap(([name, value]) =>
      live.Parameters?.[name] === value ? [] : [`${PARAMETER}${name}`]
    ),
  ];
  return { missing, differ };
}

export function withoutSecrets(added: AddedSettings, mask: MaskerFn): AddedSettings {
  return Object.fromEntries(
    Object.entries(added).flatMap(([key, ids]) => {
      const kept = ids.filter((id) => shownId(id, mask) === id);
      return kept.length > 0 ? [[key, kept]] : [];
    })
  );
}
