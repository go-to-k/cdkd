import { isDeepStrictEqual } from 'node:util';
import type { JsonPatchOp } from './json-patch-generator.js';
import { ambientClientDefaults } from '../utils/ambient-client-defaults.js';

const OPTION_GROUP_TYPE = 'AWS::RDS::OptionGroup';

export type NonModifiableOptionSettings = ReadonlyMap<string, ReadonlySet<string>>;

export type NonModifiableOptionSettingsReader = (
  engineName: string,
  majorEngineVersion: string
) => Promise<NonModifiableOptionSettings | undefined>;

/** `region` must be the Cloud Control client's, where the option group lives. */
export async function describeNonModifiableOptionSettings(
  region: string,
  engineName: string,
  majorEngineVersion: string
): Promise<NonModifiableOptionSettings> {
  const { RDSClient, DescribeOptionGroupOptionsCommand } = await import('@aws-sdk/client-rds');
  const client = new RDSClient({ ...ambientClientDefaults(), region });
  const out = new Map<string, Set<string>>();
  try {
    let marker: string | undefined;
    do {
      const page = await client.send(
        new DescribeOptionGroupOptionsCommand({
          EngineName: engineName,
          MajorEngineVersion: majorEngineVersion,
          ...(marker !== undefined ? { Marker: marker } : {}),
        })
      );
      for (const option of page.OptionGroupOptions ?? []) {
        if (option.Name === undefined) continue;
        const names = out.get(option.Name) ?? new Set<string>();
        for (const setting of option.OptionGroupOptionSettings ?? []) {
          if (setting.IsModifiable === false && setting.SettingName !== undefined) {
            names.add(setting.SettingName);
          }
        }
        out.set(option.Name, names);
      }
      marker = page.Marker;
    } while (marker !== undefined && marker !== '');
  } finally {
    client.destroy();
  }
  return out;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function hasValue(setting: Record<string, unknown>): boolean {
  return setting['Value'] !== undefined && setting['Value'] !== null;
}

function settingsOf(option: unknown): Record<string, unknown>[] {
  if (!isPlainObject(option) || !Array.isArray(option['OptionSettings'])) return [];
  return option['OptionSettings'].filter(isPlainObject);
}

function liveOption(live: unknown, name: unknown): unknown {
  if (!Array.isArray(live) || typeof name !== 'string') return undefined;
  return live.find((o) => isPlainObject(o) && o['OptionName'] === name);
}

function liveSetting(option: unknown, name: unknown): Record<string, unknown> | undefined {
  if (typeof name !== 'string') return undefined;
  return settingsOf(option).find((s) => s['Name'] === name);
}

function isValuelessEcho(setting: Record<string, unknown>, live: unknown): boolean {
  const echo = liveSetting(live, setting['Name']);
  return !hasValue(setting) && echo !== undefined && !hasValue(echo);
}

function equalsLive(setting: Record<string, unknown>, live: unknown): boolean {
  const echo = liveSetting(live, setting['Name']);
  return (
    hasValue(setting) && echo !== undefined && isDeepStrictEqual(echo['Value'], setting['Value'])
  );
}

/**
 * Drop only settings RDS refuses: non-modifiable and equal to live, or valueless in both. Dropping
 * a modifiable one resets it to its default.
 */
export async function withRdsOptionGroupReadBackSettingsPruned(
  resourceType: string,
  patch: JsonPatchOp[],
  readLiveModel: () => Promise<Record<string, unknown> | undefined>,
  readNonModifiable: NonModifiableOptionSettingsReader
): Promise<JsonPatchOp[]> {
  if (resourceType !== OPTION_GROUP_TYPE) return patch;
  const index = patch.findIndex(
    (op) =>
      op.path === '/OptionConfigurations' &&
      (op.op === 'add' || op.op === 'replace') &&
      Array.isArray(op.value)
  );
  if (index === -1) return patch;
  const live = await readLiveModel();
  if (live === undefined) return patch;
  const liveOptions = live['OptionConfigurations'];
  const options = patch[index]!.value as unknown[];

  const needsNonModifiable = options.some((option) =>
    settingsOf(option).some((s) =>
      equalsLive(
        s,
        liveOption(liveOptions, isPlainObject(option) ? option['OptionName'] : undefined)
      )
    )
  );
  let nonModifiable: NonModifiableOptionSettings | undefined;
  const engine = live['EngineName'];
  const major = live['MajorEngineVersion'];
  if (needsNonModifiable && typeof engine === 'string' && typeof major === 'string') {
    nonModifiable = await readNonModifiable(engine, major);
  }

  let changed = false;
  const pruned = options.map((option) => {
    if (!isPlainObject(option) || !Array.isArray(option['OptionSettings'])) return option;
    const name = option['OptionName'];
    const echo = liveOption(liveOptions, name);
    const fixed = typeof name === 'string' ? nonModifiable?.get(name) : undefined;
    const kept = option['OptionSettings'].filter(
      (s) =>
        !isPlainObject(s) ||
        !(
          isValuelessEcho(s, echo) ||
          (fixed !== undefined &&
            typeof s['Name'] === 'string' &&
            fixed.has(s['Name']) &&
            equalsLive(s, echo))
        )
    );
    if (kept.length === option['OptionSettings'].length) return option;
    changed = true;
    if (kept.length > 0) return { ...option, OptionSettings: kept };
    const { OptionSettings: _dropped, ...rest } = option;
    return rest;
  });
  if (!changed) return patch;
  return patch.map((op, i) => (i === index ? { ...op, value: pruned } : op));
}
