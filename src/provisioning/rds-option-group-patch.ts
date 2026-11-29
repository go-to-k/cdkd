import { isDeepStrictEqual } from 'node:util';
import type { JsonPatchOp } from './json-patch-generator.js';
import { ambientClientDefaults } from '../utils/ambient-client-defaults.js';

const OPTION_GROUP_TYPE = 'AWS::RDS::OptionGroup';

/**
 * Per option name, the setting names `DescribeOptionGroupOptions` reports
 * `IsModifiable: false` for one engine and major version.
 */
export type NonModifiableOptionSettings = ReadonlyMap<string, ReadonlySet<string>>;

/** Reads {@link NonModifiableOptionSettings}; `undefined` when it cannot be read. */
export type NonModifiableOptionSettingsReader = (
  engineName: string,
  majorEngineVersion: string
) => Promise<NonModifiableOptionSettings | undefined>;

/**
 * {@link NonModifiableOptionSettings} from RDS `DescribeOptionGroupOptions`
 * (every page) in `region`, which the caller pins to the Cloud Control
 * client's: the option group lives there. Throws on an RDS failure.
 */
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

/**
 * The drift comparison's unordered arrays for an option group
 * (go-to-k/cdkd#7238): RDS answers `OptionConfigurations`, each option's
 * `OptionSettings` and its security group memberships in its own order, and
 * reorders the settings after any `ModifyOptionGroup`, so a positional compare
 * reported every modified group drifted, and `drift --revert` reported its
 * revert "not applied by AWS". Every other type: none.
 */
export function rdsOptionGroupDriftUnorderedPaths(resourceType: string): string[] {
  return resourceType === OPTION_GROUP_TYPE ? ['OptionConfigurations'] : [];
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

// The read model spells a valueless setting without the `Value` key (measured);
// an empty-string `Value` was never observed and counts as a value.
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

/** Whether rule (b) prunes `setting`: no `Value`, and the live model holds it without one. */
function isValuelessEcho(setting: Record<string, unknown>, live: unknown): boolean {
  const echo = liveSetting(live, setting['Name']);
  return !hasValue(setting) && echo !== undefined && !hasValue(echo);
}

/** Whether `setting` has a `Value` equal to the live model's (a rule (a) candidate). */
function equalsLive(setting: Record<string, unknown>, live: unknown): boolean {
  const echo = liveSetting(live, setting['Name']);
  return (
    hasValue(setting) && echo !== undefined && isDeepStrictEqual(echo['Value'], setting['Value'])
  );
}

/**
 * Prune the read-back option settings `ModifyOptionGroup` refuses from an
 * `AWS::RDS::OptionGroup` Cloud Control update patch (go-to-k/cdkd#7238).
 *
 * Cloud Control's read model of an option group lists EVERY setting of each
 * option, not only the declared ones, and `cdkd drift --revert` replaces
 * `/OptionConfigurations` with that recorded snapshot. RDS refuses two kinds
 * of member in it, where CloudFormation sends the template's settings only:
 *
 * - (a) a setting `DescribeOptionGroupOptions` reports `IsModifiable: false`
 *   for the group's engine and major version ("The setting:
 *   SERVER_AUDIT_LOGGING cannot be modified."), even at its current value;
 * - (b) a setting with no `Value` ("Value cannot be empty for setting:
 *   SERVER_AUDIT_INCL_USERS").
 *
 * In an `add` / `replace` op on `/OptionConfigurations` (the patch generator
 * writes top-level ops only), each option is matched to the live model's by
 * `OptionName`, and a setting is dropped when it is (a) non-modifiable AND
 * equal (`Name` + `Value`) to the live model's, or (b) valueless where the
 * live model also holds it without a value. Every other setting is kept:
 * dropping a MODIFIABLE setting the template never declared resets it to its
 * default (measured), so the revert must still send it. A non-modifiable
 * setting whose value differs from the live one is kept, and RDS's refusal
 * names it. An option left with no setting loses its `OptionSettings` key, as
 * a template declaring none spells it.
 *
 * `readLiveModel` is called only when the patch writes `/OptionConfigurations`,
 * and `readNonModifiable` only when an op setting is a rule (a) candidate; an
 * unreadable live model leaves the patch as written, and an unreadable
 * `DescribeOptionGroupOptions` (`undefined`) skips rule (a) only, so the
 * refusal surfaces rather than a guess. Every other type returns the same
 * array with no call.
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
