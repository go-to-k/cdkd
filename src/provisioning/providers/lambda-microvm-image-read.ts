/**
 * go-to-k/cdkd#8510: the `AWS::Lambda::MicrovmImage` build configuration as
 * `cdkd drift` reads it back. `GetMicrovmImage` returns only the image's name,
 * state and versions; `GetMicrovmImageVersion` on the image's
 * `latestActiveImageVersion` returns every build member (an out-of-band
 * `UpdateMicrovmImage` builds a new version that becomes the active one).
 *
 * Measured (us-east-1, 2026-12-17): a `CreateMicrovmImage` naming only the
 * required members reads back with `baseImageVersion` resolved (`4.3`),
 * `logging.cloudWatch.logGroup` defaulted, the `INTERNET_EGRESS` connector,
 * `ARM_64` and `2048` MiB filled in; a declared `baseImageVersion: '4'` reads
 * back `4.3`. Every other member reads back as sent.
 *
 * go-to-k/cdkd#8527: the read reports every member it finds, the ones AWS
 * filled in included, so an observed baseline records them and drift compares
 * them; a template baseline, and one captured before, lack them, and drift
 * compares no top-level key a baseline lacks (declared-only, as
 * CloudFormation). The members AWS never fills
 * ({@link MICROVM_READ_WHENEVER_SET_KEYS}) are the provider's read-back keys.
 */

import type { GetMicrovmImageVersionOutput } from '@aws-sdk/client-lambda-microvms';
import { DescribeKeyCommand, KMSClient } from '@aws-sdk/client-kms';
import { coerceCfnBoolean } from '../config-shape.js';
import { projectDeclaredDriftPair } from '../drift-declared-projection.js';
import {
  isMaskLeaf,
  mentionsDynamicReference,
} from '../../deployment/secret-redaction/recorded-secrecy.js';
import { ambientCredentialConfig, clientDefaultsFor } from '../../utils/ambient-client-defaults.js';
import { describeAwsFailure } from '../../utils/aws-failure-text.js';
import { getLogger } from '../../utils/logger.js';
import { safeMsg } from '../../utils/display-safe.js';

type Bag = Record<string, unknown>;

/** The build members `GetMicrovmImageVersion` returns, by CloudFormation name. */
export const MICROVM_BUILD_CFN_KEYS = [
  'BaseImageArn',
  'BaseImageVersion',
  'BuildRoleArn',
  'Description',
  'CodeArtifact',
  'Logging',
  'EgressNetworkConnectors',
  'CpuConfigurations',
  'Resources',
  'AdditionalOsCapabilities',
  'Hooks',
  'EnvironmentVariables',
  'KmsKeyIdentifier',
] as const;

/**
 * go-to-k/cdkd#8527: the optional members AWS leaves unset when a build omits
 * them, which `GetMicrovmImageVersion` returns exactly while set (measured
 * us-east-1, 2026-12-17: absent from a version built without them, present on
 * one built with them, absent again from the next version built without them).
 * The other optional members (`BaseImageVersion`, `Logging`,
 * `EgressNetworkConnectors`, `CpuConfigurations`, `Resources`) AWS fills in,
 * and they are read only once a version is: a capture of an image mid-build
 * lacks them although they are set, so they are no read-back keys.
 */
export const MICROVM_READ_WHENEVER_SET_KEYS = [
  'Description',
  'AdditionalOsCapabilities',
  'Hooks',
  'EnvironmentVariables',
  'KmsKeyIdentifier',
] as const;

/**
 * The provider's read-back keys (go-to-k/cdkd#8234): `Name`, `Tags` and
 * {@link MICROVM_READ_WHENEVER_SET_KEYS}. A capture whose read holds no
 * `BaseImageArn` (a required member every version read returns) read no
 * version (the image mid-build, an out-of-band `UPDATING` included), so it
 * could not have seen the build keys: they are withheld from its unset list,
 * and drift compares them on that record only after a capture that read one.
 */
export function microvmReadbackKeys(observed?: Readonly<Bag>): readonly string[] {
  if (observed !== undefined && !declares(observed, 'BaseImageArn')) return ['Name', 'Tags'];
  return ['Name', 'Tags', ...MICROVM_READ_WHENEVER_SET_KEYS];
}

function isBag(value: unknown): value is Bag {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function declares(declared: Bag, key: string): boolean {
  return Object.hasOwn(declared, key) && declared[key] !== undefined && declared[key] !== null;
}

/**
 * The build members of `version` in CloudFormation shape; an AWS-filled one
 * the template (`declared`) declares is projected onto that declaration.
 */
export function microvmBuildConfigFromVersion(
  version: GetMicrovmImageVersionOutput,
  declared: Bag
): Bag {
  const read: Bag = {};
  const put = (key: string, value: unknown): void => {
    if (value === undefined) return;
    // An empty list is no configuration: reported only where the template
    // declares one, so a revert never sends a `[]` the record never held.
    if (Array.isArray(value) && value.length === 0) {
      const want = declared[key];
      if (!Array.isArray(want) || want.length > 0) return;
    }
    read[key] = value;
  };
  put('BaseImageArn', version.baseImageArn);
  put('BaseImageVersion', baseImageVersionRead(version.baseImageVersion, declared));
  put('BuildRoleArn', version.buildRoleArn);
  put('Description', version.description);
  const uri = version.codeArtifact?.uri;
  put('CodeArtifact', uri === undefined ? undefined : { Uri: uri });
  put('Logging', loggingRead(version.logging, declared['Logging']));
  put('EgressNetworkConnectors', version.egressNetworkConnectors?.slice());
  put(
    'CpuConfigurations',
    version.cpuConfigurations?.map((c) => ({ Architecture: c.architecture }))
  );
  put(
    'Resources',
    version.resources?.map((r) => ({ MinimumMemoryInMiB: r.minimumMemoryInMiB }))
  );
  put('AdditionalOsCapabilities', version.additionalOsCapabilities?.slice());
  put('Hooks', hooksRead(version.hooks, declared['Hooks']));
  put(
    'EnvironmentVariables',
    environmentRead(version.environmentVariables, declared['EnvironmentVariables'])
  );
  put('KmsKeyIdentifier', version.kmsKeyIdentifier);
  return read;
}

/**
 * AWS resolves a declared major version (`4`) to the minor it built on
 * (`4.3`), and keeps it until the next build: that is the declared value. A
 * declared major means "any minor of it", so a rebuild on another minor of the
 * same major is not reported. Any other live value reads back as its major,
 * the only spelling `UpdateMicrovmImage` accepts (measured: `4.3` is refused).
 */
function baseImageVersionRead(live: string | undefined, declared: Bag): string | undefined {
  if (live === undefined) return undefined;
  const want = declared['BaseImageVersion'];
  if (typeof want === 'string' && want !== '' && live.startsWith(`${want}.`)) return want;
  // Otherwise the major alone: UpdateMicrovmImage refuses a minor ("Expected
  // a single major version number"), and a revert sends what was read.
  return live.split('.')[0];
}

/**
 * The live logging in CloudFormation shape, projected onto what the template
 * declares: a `CloudWatch` block's undeclared members are AWS's defaults, and
 * a declared `Logging` that names neither `Disabled: true` nor a `CloudWatch`
 * block (`{}`, `Disabled: false`) builds on the default log group, so it reads
 * back as declared while the image logs to CloudWatch: a template baseline,
 * and a baseline completed from it, compare equal. A switch to another log
 * group under such a declaration is not reported (declared shape only); a
 * switch to `Disabled` is (`canonicalizeMicrovmDriftPair` spells a baseline
 * `{}` as `{Disabled: false}` against a disabled readback).
 */
function loggingRead(live: GetMicrovmImageVersionOutput['logging'], declared: unknown): unknown {
  if (live === undefined) return undefined;
  if (live.disabled !== undefined) {
    // `Disabled: true` wins over a declared `CloudWatch` block (`mapLogging`).
    return isBag(declared) && coerceCfnBoolean(declared['Disabled']) === true
      ? structuredClone(declared)
      : { Disabled: true };
  }
  const cloudWatch = live.cloudWatch;
  if (cloudWatch === undefined) return undefined;
  const full: Bag = {};
  if (cloudWatch.logGroup !== undefined) full['LogGroup'] = cloudWatch.logGroup;
  if (cloudWatch.logStream !== undefined) full['LogStream'] = cloudWatch.logStream;
  if (!isBag(declared) || coerceCfnBoolean(declared['Disabled']) === true) {
    return { CloudWatch: full };
  }
  const declaredCloudWatch = declared['CloudWatch'];
  if (!isBag(declaredCloudWatch)) return structuredClone(declared);
  const projected: Bag = {};
  for (const key of ['LogGroup', 'LogStream']) {
    if (declaredCloudWatch[key] !== undefined && declaredCloudWatch[key] !== null) {
      if (full[key] !== undefined) projected[key] = full[key];
    }
  }
  return { CloudWatch: projected };
}

/**
 * The live variables (a map) as the CloudFormation `[{Key, Value}]` list: in
 * the template's order, then any other key by name. None live reads back as
 * the template's empty list when it declares one, else not at all.
 */
function environmentRead(
  live: Record<string, string> | undefined,
  declared: unknown
): Array<{ Key: string; Value: string }> | undefined {
  const entries = Object.entries(live ?? {});
  if (entries.length === 0) {
    return Array.isArray(declared) && declared.length === 0 ? [] : undefined;
  }
  const order = new Map<string, number>();
  if (Array.isArray(declared)) {
    declared.forEach((e, i) => {
      if (isBag(e) && typeof e['Key'] === 'string' && !order.has(e['Key'])) order.set(e['Key'], i);
    });
  }
  const rank = (key: string): number => order.get(key) ?? Number.MAX_SAFE_INTEGER;
  return entries
    .sort(([a], [b]) => rank(a) - rank(b) || (a < b ? -1 : a > b ? 1 : 0))
    .map(([Key, Value]) => ({ Key, Value }));
}

/**
 * The live hooks in CloudFormation shape. AWS fills an undeclared hook group
 * in as `{}` (measured: `microvmHooks: {}` beside a declared
 * `microvmImageHooks`), which reads back only where the template declares it.
 */
function hooksRead(live: GetMicrovmImageVersionOutput['hooks'], declared: unknown): unknown {
  if (live === undefined) return undefined;
  const read = upperFirstKeysDeep(live) as Bag;
  for (const group of ['MicrovmHooks', 'MicrovmImageHooks']) {
    const value = read[group];
    if (isBag(value) && Object.keys(value).length === 0) {
      if (!isBag(declared) || declared[group] === undefined || declared[group] === null) {
        delete read[group];
      }
    }
  }
  return read;
}

function upperFirstKeysDeep(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(upperFirstKeysDeep);
  if (isBag(value)) {
    const out: Bag = {};
    for (const [k, v] of Object.entries(value)) {
      out[k.charAt(0).toUpperCase() + k.slice(1)] = upperFirstKeysDeep(v);
    }
    return out;
  }
  return value;
}

/**
 * go-to-k/cdkd#8510: `baseline` completed at each build member it lacks with
 * the template's value, where the template declares one: a baseline captured
 * before the read returned the build configuration lacks every member, and
 * drift compares no top-level key the baseline lacks. `projectDeclaredDriftPair`
 * does it (a declared value holding a `{{resolve:` reference or a mask takes
 * the readback's value instead); only its baseline is used, the readback being
 * projected by the read itself.
 *
 * A `KmsKeyIdentifier` alias ARN (completed here, or held by a template-born
 * baseline) reads back as the key ARN it names (measured us-east-1,
 * 2026-12-17), so it is resolved with a read-only `kms:DescribeKey` when the
 * readback holds a key ARN; a failed lookup keeps the alias, so the
 * difference stays visible.
 *
 * A readback without `BaseImageArn` (a required member every version read
 * returns) read no version: the image was mid-build, had no active version,
 * or its version vanished. Each build member the baseline holds is then given
 * to the readback too, so nothing is compared on that read and no revert
 * rebuilds an image still building. Returns both inputs by identity when
 * nothing applies; never mutates either.
 */
export async function canonicalizeMicrovmDriftPair(
  owner: object,
  resourceType: string,
  baseline: Bag,
  aws: Bag,
  properties: Bag | undefined
): Promise<{ baseline: Bag; aws: Bag }> {
  if (resourceType !== 'AWS::Lambda::MicrovmImage') return { baseline, aws };
  let out = await withMicrovmBuildBaseline(owner, baseline, aws, properties ?? {});
  // A baseline `Logging: {}` (logging on, the default group) against a live
  // `Disabled: true`: the comparator walks only the baseline's members, so
  // the `{}` is spelled `{Disabled: false}` to report the switch.
  const logging = out['Logging'];
  const liveLogging = aws['Logging'];
  if (
    isBag(logging) &&
    Object.keys(logging).length === 0 &&
    isBag(liveLogging) &&
    coerceCfnBoolean(liveLogging['Disabled']) === true
  ) {
    out = { ...out, Logging: { Disabled: false } };
  }
  if (declares(aws, 'BaseImageArn')) return { baseline: out, aws };
  let unread = aws;
  for (const key of MICROVM_BUILD_CFN_KEYS) {
    if (!declares(out, key) || Object.hasOwn(aws, key)) continue;
    if (unread === aws) unread = { ...aws };
    unread[key] = structuredClone(out[key]);
  }
  return { baseline: out, aws: unread };
}

async function withMicrovmBuildBaseline(
  owner: object,
  baseline: Bag,
  aws: Bag,
  properties: Bag
): Promise<Bag> {
  const env = legacyEnvironmentBaseline(baseline, aws, properties);
  const seeded = env === undefined ? baseline : { ...baseline, EnvironmentVariables: env };
  let out = projectDeclaredDriftPair(MICROVM_BUILD_CFN_KEYS, seeded, aws, properties).baseline;
  const recorded = out['KmsKeyIdentifier'];
  const live = aws['KmsKeyIdentifier'];
  if (
    typeof recorded === 'string' &&
    recorded === properties['KmsKeyIdentifier'] &&
    KMS_ALIAS_ARN.test(recorded) &&
    typeof live === 'string' &&
    KMS_KEY_ARN.test(live)
  ) {
    const key = await resolveAliasKeyArn(owner, recorded);
    if (key !== undefined) out = { ...out, KmsKeyIdentifier: key };
  }
  return out;
}

/**
 * A legacy baseline's `EnvironmentVariables` from the template, entry by entry
 * (`Key`): a declared value holding a `{{resolve:` reference or a mask takes
 * the live value of that variable (dropped when none is live), every other
 * entry the declared one, so a change to a plain variable is still reported.
 * `undefined` when the baseline holds the key or no entry needs the live
 * value (`projectDeclaredDriftPair` completes the rest).
 */
function legacyEnvironmentBaseline(
  baseline: Bag,
  aws: Bag,
  properties: Bag
): unknown[] | undefined {
  const declared = properties['EnvironmentVariables'];
  if (Object.hasOwn(baseline, 'EnvironmentVariables') || !Array.isArray(declared)) return undefined;
  const unsent = (v: unknown): boolean =>
    typeof v === 'string' && (isMaskLeaf(v) || mentionsDynamicReference(v));
  if (!declared.some((e) => isBag(e) && unsent(e['Value']))) return undefined;
  const live = new Map<unknown, unknown>();
  if (Array.isArray(aws['EnvironmentVariables'])) {
    for (const e of aws['EnvironmentVariables']) if (isBag(e)) live.set(e['Key'], e['Value']);
  }
  return declared.flatMap((e) => {
    if (!isBag(e) || !unsent(e['Value'])) return [structuredClone(e)];
    return live.has(e['Key']) ? [{ ...e, Value: live.get(e['Key']) }] : [];
  });
}

/** A KMS key ARN, the spelling `GetMicrovmImageVersion` reads back. */
const KMS_KEY_ARN = /^arn:[^:]+:kms:[^:]*:[^:]*:key\/./;
/** A KMS alias ARN, the other spelling `CreateMicrovmImage` accepts. */
const KMS_ALIAS_ARN = /^arn:[^:]+:kms:[a-z0-9-]+:[^:]*:alias\/./;

/** Per provider instance: alias ARN -> the lookup of the key it names. */
const aliasLookups = new WeakMap<object, Map<string, Promise<string | undefined>>>();

/**
 * The key ARN an alias ARN names, by a read-only `DescribeKey` in the alias's
 * region, looked up once per alias per provider; `undefined` when it cannot
 * be read, which is warned.
 */
function resolveAliasKeyArn(owner: object, aliasArn: string): Promise<string | undefined> {
  let lookups = aliasLookups.get(owner);
  if (lookups === undefined) {
    lookups = new Map();
    aliasLookups.set(owner, lookups);
  }
  let lookup = lookups.get(aliasArn);
  if (lookup === undefined) {
    lookup = describeAliasKeyArn(aliasArn);
    lookups.set(aliasArn, lookup);
  }
  return lookup;
}

async function describeAliasKeyArn(aliasArn: string): Promise<string | undefined> {
  const region = /^arn:[^:]+:kms:([a-z0-9-]+):/.exec(aliasArn)?.[1];
  if (region === undefined) return undefined;
  const client = new KMSClient({ ...clientDefaultsFor(ambientCredentialConfig()), region });
  try {
    const out = await client.send(new DescribeKeyCommand({ KeyId: aliasArn }));
    const arn = out.KeyMetadata?.Arn;
    return typeof arn === 'string' && KMS_KEY_ARN.test(arn) ? arn : undefined;
  } catch (error) {
    getLogger().warn(
      safeMsg`Could not resolve the KMS alias ${aliasArn} that a MicroVM image's KmsKeyIdentifier declares (kms:DescribeKey: ${describeAwsFailure(error).summary}); drift compares the alias itself, so it reports the key the image holds as different until the lookup succeeds.`
    );
    return undefined;
  } finally {
    client.destroy();
  }
}
