import { warnOncePerRun } from '../../../utils/log-warning-sink.js';
import { isTransientReadFailure } from '../../status-read-again.js';
import { type SharedLookups, sharedLookup } from '../../shared-lookup.js';
import { DescribeKeyCommand, KMSClient } from '@aws-sdk/client-kms';
import {
  ambientCredentialConfig,
  clientDefaultsFor,
} from '../../../utils/ambient-client-defaults.js';
import { describeAwsFailure } from '../../../utils/aws-failure-text.js';
import { getLogger } from '../../../utils/logger.js';
import { driftLookupsBarred } from '../../drift-lookup-scope.js';
import { safeMsg } from '../../../utils/display-safe.js';

/**
 * Completes pre-existing baselines lacking DurableConfig.KMSKeyArn (alias reads back as key ARN)
 * or S3FilesConfig, only when provably legacy.
 */
export async function completeLegacyReadbackBaseline(
  this: object,
  _resourceType: string,
  baseline: Record<string, unknown>,
  aws: Record<string, unknown>,
  properties: Record<string, unknown> = {}
): Promise<{ baseline: Record<string, unknown>; aws: Record<string, unknown> }> {
  let completed = baseline;

  const durable = await completedDurableConfig(
    this,
    baseline['DurableConfig'],
    properties['DurableConfig']
  );
  if (durable !== undefined) completed = { ...completed, DurableConfig: durable };

  const mounts = completedFileSystemConfigs(
    baseline['FileSystemConfigs'],
    aws['FileSystemConfigs'],
    properties['FileSystemConfigs']
  );
  if (mounts !== undefined) completed = { ...completed, FileSystemConfigs: mounts };

  return { baseline: completed, aws };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

const KMS_KEY_ARN = /^arn:[^:]+:kms:[^:]*:[^:]*:key\/./;

async function completedDurableConfig(
  owner: object,
  baseline: unknown,
  declared: unknown
): Promise<Record<string, unknown> | undefined> {
  if (!isRecord(baseline) || !isRecord(declared)) return undefined;
  const declaredKey = declared['KMSKeyArn'];
  if (typeof declaredKey !== 'string' || declaredKey === '') return undefined;
  const recorded = baseline['KMSKeyArn'];
  if (recorded != null && (recorded !== declaredKey || KMS_KEY_ARN.test(declaredKey))) {
    return undefined;
  }
  if (!KMS_KEY_ARN.test(declaredKey) && driftLookupsBarred()) return undefined;
  const key = KMS_KEY_ARN.test(declaredKey)
    ? declaredKey
    : ((await resolveKeyArn(owner, declaredKey)) ?? declaredKey);
  return key === recorded ? undefined : { ...baseline, KMSKeyArn: key };
}

const aliasLookups = new WeakMap<object, SharedLookups<string | undefined>>();

function resolveKeyArn(owner: object, aliasArn: string): Promise<string | undefined> {
  let lookups = aliasLookups.get(owner);
  if (lookups === undefined) {
    lookups = new Map();
    aliasLookups.set(owner, lookups);
  }
  return sharedLookup(
    lookups,
    aliasArn,
    () => describeKeyArn(aliasArn),
    (error) => {
      const message = safeMsg`Could not resolve the KMS alias ${aliasArn} that a Lambda DurableConfig declares (kms:DescribeKey: ${describeAwsFailure(error).summary}); drift compares the alias itself, so it reports the key the function holds as different until the lookup succeeds.`;
      if (isTransientReadFailure(error)) getLogger().warn(message);
      else warnOncePerRun(getLogger(), message);
      return undefined;
    }
  );
}

async function describeKeyArn(aliasArn: string): Promise<string | undefined> {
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

function completedFileSystemConfigs(
  baseline: unknown,
  aws: unknown,
  declared: unknown
): unknown[] | undefined {
  if (!Array.isArray(baseline) || !Array.isArray(aws)) return undefined;
  let changed = false;
  const out = baseline.map((element: unknown, i) => {
    const live: unknown = aws[i];
    if (!isRecord(element) || !isRecord(live)) return element;
    if (element['S3FilesConfig'] !== undefined || !isRecord(live['S3FilesConfig'])) return element;
    if (element['Arn'] !== live['Arn'] || element['LocalMountPath'] !== live['LocalMountPath']) {
      return element;
    }
    const declaredElement: unknown = Array.isArray(declared) ? declared[i] : undefined;
    const declaredConfig = isRecord(declaredElement) ? declaredElement['S3FilesConfig'] : undefined;
    const declaredRead = isRecord(declaredConfig) ? declaredConfig['DirectS3Read'] : undefined;
    changed = true;
    return {
      ...element,
      S3FilesConfig:
        typeof declaredRead === 'string' ? { DirectS3Read: declaredRead } : live['S3FilesConfig'],
    };
  });
  return changed ? out : undefined;
}
