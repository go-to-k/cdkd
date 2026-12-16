import { DescribeKeyCommand, KMSClient } from '@aws-sdk/client-kms';
import {
  ambientCredentialConfig,
  clientDefaultsFor,
} from '../../../utils/ambient-client-defaults.js';
import { describeAwsFailure } from '../../../utils/aws-failure-text.js';
import { getLogger } from '../../../utils/logger.js';
import { safeMsg } from '../../../utils/display-safe.js';

/**
 * go-to-k/cdkd#7885: `readCurrentState` reads two members it used to leave
 * out, `DurableConfig.KMSKeyArn` and `FileSystemConfigs[].S3FilesConfig`. An
 * `observedProperties` baseline captured before that lacks them, so the first
 * `cdkd drift` after upgrading reported each as added out of band, and
 * `drift --revert` sent the baseline's absence as a removal: a reset of the
 * durable-state key to an AWS-owned one.
 *
 * {@link completeLegacyReadbackBaseline} is the provider's
 * `canonicalizeDriftPair`: it completes such a baseline, and only where the
 * baseline's shape proves it legacy (the contract on `canonicalizeDriftPair`):
 *
 * - `DurableConfig.KMSKeyArn`: the template declares a key, which every
 *   capture since the fix holds. It is completed with the declared key's ARN,
 *   so a key removed or swapped live stays drift. A declared alias ARN reads
 *   back resolved to its key ARN (measured us-west-2, 2026-12-09), so it is
 *   resolved first with a read-only `kms:DescribeKey`; a template-born
 *   baseline (no `observedProperties`) holding the alias takes the resolved
 *   key ARN too. When the lookup fails, the declared alias is used: the
 *   difference stays visible, and `drift --revert` sends the alias, which
 *   Lambda resolves, never an absent key. Known limit: `drift --accept` of a
 *   live removal of a declared key drops the path from the baseline, which
 *   then reads as legacy, so the removal stays reported (accept warns that it
 *   will) until the next deploy captures the function again.
 * - `FileSystemConfigs[i].S3FilesConfig`: AWS reports it on an S3 Files mount,
 *   declared or not (`{DirectS3Read: 'AUTO'}` when omitted, go-to-k/cdkd#7683
 *   batch 7), so a current capture of the same mount (same `Arn` and
 *   `LocalMountPath`) holds it whenever the live element does. A baseline
 *   element lacking it beside such a live element is completed with the
 *   declared `DirectS3Read`, else the live one.
 * - `Code.SourceKMSKeyArn` (go-to-k/cdkd#8439): read when set, as declared. A
 *   baseline lacking it beside a live one is completed with the declared key,
 *   so a key swapped live stays drift.
 *
 * Nothing is dropped from the readback, and both inputs come back by identity
 * when nothing applies.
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

  const code = completedSourceKey(baseline['Code'], aws['Code'], properties['Code']);
  if (code !== undefined) completed = { ...completed, Code: code };

  return { baseline: completed, aws };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** A KMS key ARN (not an alias ARN): the spelling `DurableConfig` reads back. */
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
  // A template-born baseline (a record with no `observedProperties`) holds the
  // declared spelling itself; one that is already a key ARN compares as is.
  if (recorded != null && (recorded !== declaredKey || KMS_KEY_ARN.test(declaredKey))) {
    return undefined;
  }
  const key = KMS_KEY_ARN.test(declaredKey)
    ? declaredKey
    : ((await resolveKeyArn(owner, declaredKey)) ?? declaredKey);
  return key === recorded ? undefined : { ...baseline, KMSKeyArn: key };
}

/** Per provider instance: alias ARN -> the lookup of the key it names. */
const aliasLookups = new WeakMap<object, Map<string, Promise<string | undefined>>>();

/**
 * The key ARN an alias ARN names, by a read-only `DescribeKey` in the alias's
 * own region, looked up once per alias per provider (a drift, its revert and
 * the re-detections after it ask again); `undefined` when it cannot be read,
 * which is warned once.
 */
function resolveKeyArn(owner: object, aliasArn: string): Promise<string | undefined> {
  let lookups = aliasLookups.get(owner);
  if (lookups === undefined) {
    lookups = new Map();
    aliasLookups.set(owner, lookups);
  }
  let lookup = lookups.get(aliasArn);
  if (lookup === undefined) {
    lookup = describeKeyArn(aliasArn);
    lookups.set(aliasArn, lookup);
  }
  return lookup;
}

async function describeKeyArn(aliasArn: string): Promise<string | undefined> {
  const region = /^arn:[^:]+:kms:([a-z0-9-]+):/.exec(aliasArn)?.[1];
  if (region === undefined) return undefined;
  const client = new KMSClient({ ...clientDefaultsFor(ambientCredentialConfig()), region });
  try {
    const out = await client.send(new DescribeKeyCommand({ KeyId: aliasArn }));
    const arn = out.KeyMetadata?.Arn;
    return typeof arn === 'string' && KMS_KEY_ARN.test(arn) ? arn : undefined;
  } catch (error) {
    getLogger().warn(
      safeMsg`Could not resolve the KMS alias ${aliasArn} that a Lambda DurableConfig declares (kms:DescribeKey: ${describeAwsFailure(error).summary}); drift compares the alias itself, so it reports the key the function holds as different until the lookup succeeds.`
    );
    return undefined;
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

function completedSourceKey(
  baseline: unknown,
  aws: unknown,
  declared: unknown
): Record<string, unknown> | undefined {
  if (baseline !== undefined && !isRecord(baseline)) return undefined;
  if (!isRecord(aws) || aws['SourceKMSKeyArn'] === undefined || !isRecord(declared))
    return undefined;
  if (baseline?.['SourceKMSKeyArn'] !== undefined) return undefined;
  const key = declared['SourceKMSKeyArn'];
  if (typeof key !== 'string' || key === '') return undefined;
  return { ...baseline, SourceKMSKeyArn: key };
}
