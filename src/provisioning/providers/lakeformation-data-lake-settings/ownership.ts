import type { DataLakeSettings } from '@aws-sdk/client-lakeformation';
import type { MaskerFn } from '../../masked-retry-logger.js';
import { otherSurvivingRecordsOfType, recordSurvivorMovedId } from '../../surviving-holders.js';
import {
  BOOLEAN_KEYS,
  DATA_LAKE_SETTINGS_TYPE,
  LIST_KEYS,
  declaredBoolean,
  declaredParameters,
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
  type Plan,
} from './settings-merge.js';

export function catalogOf(physicalId: string): string {
  return physicalId.split('|')[0]!;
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

export function declares(properties: Readonly<Record<string, unknown>>, arn: string): boolean {
  return LIST_KEYS.some((key) => recordedIds(properties, key).has(arn));
}

export function deadEntry(owned: AddedSettings, arn: string): AddedSettings {
  return Object.fromEntries(
    LIST_KEYS.filter((key) => owned[key]?.includes(arn)).map((key) => [key, [arn]])
  );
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
}

/** Splits off what another record of this stack still declares; that record then answers for it. */
export function splitByHolder(
  added: AddedSettings,
  logicalId: string,
  physicalId: string
): { mine: AddedSettings; shares: HolderShare[] } {
  let mine = added;
  const shares: HolderShare[] = [];
  for (const [holder, record] of otherSurvivingRecordsOfType(DATA_LAKE_SETTINGS_TYPE, logicalId)) {
    if (catalogOf(record.physicalId) !== catalogOf(physicalId)) continue;
    const share = declaredPart(mine, record.properties);
    if (Object.keys(share).length === 0) continue;
    shares.push({ holder, share });
    mine = withoutRemoved(mine, removalOf(share));
  }
  return { mine, shares };
}

/** An entry gone from the settings is nobody's, so its next holder must not get it. */
export function stillIn(live: DataLakeSettings, shares: readonly HolderShare[]): HolderShare[] {
  return shares.map(({ holder, share }) => ({ holder, share: presentIn(live, share) }));
}

export function handOver(shares: readonly HolderShare[], logicalId: string): void {
  for (const { holder, share } of shares) {
    // Read now: another delete of this run may have handed over since the shares were split.
    const record = otherSurvivingRecordsOfType(DATA_LAKE_SETTINGS_TYPE, logicalId).find(
      ([name]) => name === holder
    )?.[1];
    if (record === undefined) continue;
    const theirs = readOwnership(record.attributes);
    recordSurvivorMovedId(
      holder,
      record.physicalId,
      ownershipAttributes({
        all: unionAdded(theirs?.all ?? {}, share),
        untracked: theirs?.untracked ?? [],
      })
    );
  }
}

/** What a write changed, by name; `true` for a boolean cdkd had turned on before it. */
export function changedBy(written: WrittenScalars, owned: AddedSettings): Record<string, boolean> {
  return Object.fromEntries(
    [...written.keys()].map((name) => [name, owned.Booleans?.includes(name) === true])
  );
}

/**
 * The booleans and Parameters a reverted update changed, at their values before it. One that now
 * holds another value than that update wrote was changed since, and stays, as does a boolean that
 * another resource of the stack declares.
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

export function withoutSecrets(added: AddedSettings, mask: MaskerFn): AddedSettings {
  return Object.fromEntries(
    Object.entries(added).flatMap(([key, ids]) => {
      const kept = ids.filter((id) => mask(id) === id);
      return kept.length > 0 ? [[key, kept]] : [];
    })
  );
}
