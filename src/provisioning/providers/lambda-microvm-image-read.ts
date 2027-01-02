import { warnOncePerRun } from '../../utils/log-warning-sink.js';
import { isTransientReadFailure } from '../status-read-again.js';
import { type SharedLookups, sharedLookup } from '../shared-lookup.js';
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
 * Only members AWS never fills in belong here: filled ones are absent from a mid-build capture
 * although set.
 */
export const MICROVM_READ_WHENEVER_SET_KEYS = [
  'Description',
  'AdditionalOsCapabilities',
  'Hooks',
  'EnvironmentVariables',
  'KmsKeyIdentifier',
] as const;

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

export function microvmBuildConfigFromVersion(
  version: GetMicrovmImageVersionOutput,
  declared: Bag
): Bag {
  const read: Bag = {};
  const put = (key: string, value: unknown): void => {
    if (value === undefined) return;
    // Report an empty list only where the template declares one, so a revert never sends a `[]`
    // the record never held.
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

function baseImageVersionRead(live: string | undefined, declared: Bag): string | undefined {
  if (live === undefined) return undefined;
  const want = declared['BaseImageVersion'];
  if (typeof want === 'string' && want !== '' && live.startsWith(`${want}.`)) return want;
  // UpdateMicrovmImage accepts only a major version (`4`, not `4.3`), and a revert sends what was
  // read.
  return live.split('.')[0];
}

/**
 * A declared `Logging` of `{}` or `Disabled: false` logs to the default group, so it reads back as
 * declared.
 */
function loggingRead(live: GetMicrovmImageVersionOutput['logging'], declared: unknown): unknown {
  if (live === undefined) return undefined;
  if (live.disabled !== undefined) {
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

/** AWS fills an undeclared hook group as `{}`; read it back only where the template declares it. */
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

/** A KMS alias ARN reads back as its key ARN, so resolve it before comparing. */
export async function canonicalizeMicrovmDriftPair(
  owner: object,
  resourceType: string,
  baseline: Bag,
  aws: Bag,
  properties: Bag | undefined
): Promise<{ baseline: Bag; aws: Bag }> {
  if (resourceType !== 'AWS::Lambda::MicrovmImage') return { baseline, aws };
  let out = await withMicrovmBuildBaseline(owner, baseline, aws, properties ?? {});
  // The comparator walks only baseline members, so spell `{}` as `{Disabled: false}` to report a
  // switch to disabled.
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

const KMS_KEY_ARN = /^arn:[^:]+:kms:[^:]*:[^:]*:key\/./;
const KMS_ALIAS_ARN = /^arn:[^:]+:kms:[a-z0-9-]+:[^:]*:alias\/./;

const aliasLookups = new WeakMap<object, SharedLookups<string | undefined>>();

function resolveAliasKeyArn(owner: object, aliasArn: string): Promise<string | undefined> {
  let lookups = aliasLookups.get(owner);
  if (lookups === undefined) {
    lookups = new Map();
    aliasLookups.set(owner, lookups);
  }
  return sharedLookup(
    lookups,
    aliasArn,
    () => describeAliasKeyArn(aliasArn),
    (error) => {
      const message = safeMsg`Could not resolve the KMS alias ${aliasArn} that a MicroVM image's KmsKeyIdentifier declares (kms:DescribeKey: ${describeAwsFailure(error).summary}); drift compares the alias itself, so it reports the key the image holds as different until the lookup succeeds.`;
      if (isTransientReadFailure(error)) getLogger().warn(message);
      else warnOncePerRun(getLogger(), message);
      return undefined;
    }
  );
}

async function describeAliasKeyArn(aliasArn: string): Promise<string | undefined> {
  const region = /^arn:[^:]+:kms:([a-z0-9-]+):/.exec(aliasArn)?.[1];
  if (region === undefined) return undefined;
  const client = new KMSClient({ ...clientDefaultsFor(ambientCredentialConfig()), region });
  try {
    const out = await client.send(new DescribeKeyCommand({ KeyId: aliasArn }));
    const arn = out.KeyMetadata?.Arn;
    return typeof arn === 'string' && KMS_KEY_ARN.test(arn) ? arn : undefined;
  } finally {
    client.destroy();
  }
}
