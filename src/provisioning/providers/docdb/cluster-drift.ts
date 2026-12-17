import type { DocDBProvider } from '../docdb-provider.js';
import { DescribeGlobalClustersCommand } from '@aws-sdk/client-docdb';
import { DescribeKeyCommand, KMSClient } from '@aws-sdk/client-kms';
import { coerceCfnBoolean } from '../../config-shape.js';
import { ambientClientDefaults } from '../../../utils/ambient-client-defaults.js';
import { describeAwsFailure } from '../../../utils/aws-failure-text.js';
import { safeMsg } from '../../../utils/display-safe.js';
import { cdkdRemedy, proseQuoted } from '../../../utils/pasteable-command.js';
import type { UpdateContext } from '../../../types/resource.js';
import { kmsKeyText, readDocDBClusterRestore, sameKmsKey, unusedRestoreKeys } from './shared.js';

/**
 * go-to-k/cdkd#8510: DBCluster members the SDK read returns that drift
 * compares only where the template declares them. DocDB adds a zone to a
 * declared list (a third to a declared two, measured) and fills the managed
 * secret's key (`aws/secretsmanager`) on its own; a CDK `GlobalCluster` made
 * from the cluster makes it a member its template never names. The secret's
 * key counts as declared only beside `ManageMasterUserPassword: true`: no
 * secret exists otherwise.
 */
const DECLARED_ONLY_CLUSTER_KEYS = [
  'AvailabilityZones',
  'GlobalClusterIdentifier',
  'MasterUserSecretKmsKeyId',
] as const;

/**
 * The {@link DECLARED_ONLY_CLUSTER_KEYS} a bag does not declare (absent,
 * blank, or an empty zone list, which the create sends as nothing), plus
 * those a restore recorded in the bag does not apply (`unusedRestoreKeys`:
 * the restored cluster never held them). No bag (the post-update proof):
 * every one.
 */
export function undeclaredDocDBClusterKeys(properties?: Record<string, unknown>): string[] {
  if (properties === undefined || Object.keys(properties).length === 0) {
    return [...DECLARED_ONLY_CLUSTER_KEYS];
  }
  const out: string[] = DECLARED_ONLY_CLUSTER_KEYS.filter((key) => {
    const value = properties[key];
    return value == null || value === '' || (Array.isArray(value) && value.length === 0);
  });
  if (
    !out.includes('MasterUserSecretKmsKeyId') &&
    coerceCfnBoolean(properties['ManageMasterUserPassword']) !== true
  ) {
    out.push('MasterUserSecretKmsKeyId');
  }
  let unused: string[];
  try {
    unused = unusedRestoreKeys(properties, readDocDBClusterRestore(properties, '', ''));
  } catch {
    // A malformed restore key: no deploy recorded one, so nothing to narrow.
    return out;
  }
  for (const key of unused) {
    if ((DECLARED_ONLY_CLUSTER_KEYS as readonly string[]).includes(key) && !out.includes(key)) {
      out.push(key);
    }
  }
  return out;
}

/**
 * go-to-k/cdkd#8510: the global cluster `clusterArn` is a member of, by its
 * bare id (DescribeGlobalClusters; DocDB's DescribeDBClusters model has no
 * such member). `undefined` when none holds it. A failed read throws: an
 * absent key would read as a detach.
 */
export async function readDocDBGlobalClusterOf(
  this: DocDBProvider,
  clusterArn: string
): Promise<string | undefined> {
  let marker: string | undefined;
  do {
    const page = await this.getClient().send(
      new DescribeGlobalClustersCommand({ ...(marker !== undefined && { Marker: marker }) })
    );
    const holder = (page.GlobalClusters ?? []).find((global) =>
      (global.GlobalClusterMembers ?? []).some((member) => member.DBClusterArn === clusterArn)
    );
    if (holder !== undefined) return holder.GlobalClusterIdentifier;
    marker = page.Marker;
  } while (marker);
  return undefined;
}

/** A global cluster id in any spelling AWS takes: an ARN ends in it, and case does not count. */
export function globalClusterIdOf(id: string): string {
  return (id.split(':').pop() ?? id).toLowerCase();
}

/**
 * go-to-k/cdkd#8510: the live zone list narrowed to the zones `declared`
 * names, or `undefined` when there is nothing to narrow. AWS adds zones to a
 * declared list (DocDB and Neptune both added a third to a declared two,
 * measured), so only a declared zone the cluster lacks still reads as drift.
 */
export function liveZonesNamed(declared: unknown, live: unknown): unknown[] | undefined {
  if (!Array.isArray(declared) || !Array.isArray(live)) return undefined;
  if (!declared.every((zone) => typeof zone === 'string')) return undefined;
  const names = new Set<unknown>(declared);
  const kept = live.filter((zone) => names.has(zone));
  return kept.length === live.length ? undefined : kept;
}

/**
 * go-to-k/cdkd#8510: the declared zones a `drift --revert` asks for that the
 * live cluster does not hold. The zones are create-only (no Modify call has
 * them), so a revert of one is refused before any write. Empty for any other
 * caller or a malformed side, which the update leaves as it was.
 */
export function unrestorableZones(
  properties: Record<string, unknown>,
  previousProperties: Record<string, unknown>,
  context: UpdateContext | undefined
): string[] {
  if (context?.desiredFromAwsReadback !== true) return [];
  const desired = properties['AvailabilityZones'];
  const live = previousProperties['AvailabilityZones'];
  if (!Array.isArray(desired) || !desired.every((zone) => typeof zone === 'string')) return [];
  if (!Array.isArray(live)) return [];
  return (desired as string[]).filter((zone) => !live.includes(zone));
}

/** The refusal text for {@link unrestorableZones}, naming the revert's remedies. */
export function zonesRevertRefusal(zones: readonly string[]): string {
  return `drift --revert cannot restore AvailabilityZones (${zones.join(', ')}): no call adds a zone to an existing DB cluster. Replace the cluster (for example with a new DBClusterIdentifier), or record the live zones with ${proseQuoted(cdkdRemedy('cdkd drift', '--accept'))}`;
}

/**
 * go-to-k/cdkd#8510: whether a `drift --revert` asks for a managed secret key
 * the live cluster's secret is not under. DocumentDB refuses a key change on a
 * managed secret ("You can't change an existing master user secret KMS key",
 * measured), and turning management off needs a password no revert holds, so
 * the revert is refused before any write. The previous side is the live read;
 * an equal key in another spelling never reaches here (drift reads it clean,
 * so the revert bag carries the live value).
 */
export function secretKeyUnrestorable(
  properties: Record<string, unknown>,
  previousProperties: Record<string, unknown>,
  context: UpdateContext | undefined
): boolean {
  if (context?.desiredFromAwsReadback !== true) return false;
  const desired = properties['MasterUserSecretKmsKeyId'];
  const live = previousProperties['MasterUserSecretKmsKeyId'];
  return (
    typeof desired === 'string' &&
    desired !== '' &&
    typeof live === 'string' &&
    !sameKmsKey(desired, live)
  );
}

/** The refusal for {@link secretKeyUnrestorable}, naming the revert's remedies. */
export const SECRET_KEY_REVERT_REFUSED = `drift --revert cannot restore MasterUserSecretKmsKeyId: DocumentDB does not move an existing managed master user secret to another KMS key. Replace the cluster (for example with a new DBClusterIdentifier), or record the live key with ${proseQuoted(cdkdRemedy('cdkd drift', '--accept'))}`;

/** The refusal `planGlobalClusterUpdate` throws on a revert of a membership the live cluster does not hold. */
export const GLOBAL_CLUSTER_REVERT_REFUSED = `drift --revert cannot restore GlobalClusterIdentifier: cdkd never adds an existing DB cluster to a global cluster, so a cluster detached from it or moved to another out of band keeps its current membership. Replace the cluster (for example with a new DBClusterIdentifier), or record the live membership with ${proseQuoted(cdkdRemedy('cdkd drift', '--accept'))}`;

/**
 * go-to-k/cdkd#8510: a DBCluster's {@link DECLARED_ONLY_CLUSTER_KEYS}, on the
 * AWS side only (`drift --revert` sends the baseline this returns). A baseline
 * captured before `readCurrentState` read them lacks these top-level keys,
 * and the observed comparison walks the baseline's own keys, so it reports
 * none of them until the next capture records them (go-to-k/cdkd#8456).
 *
 * - The live zone list keeps the zones the baseline names
 *   ({@link liveZonesNamed}).
 * - The global cluster is one id in any case or as an ARN.
 * - The secret's key is one key as an ARN, a bare id or, through a read-only
 *   KMS `DescribeKey`, an alias. A failed lookup completes nothing, so the
 *   difference stays visible.
 *
 * The AWS side then takes the baseline's spelling.
 */
export async function canonicalizeDocDBClusterPair(
  this: DocDBProvider,
  baseline: Record<string, unknown>,
  aws: Record<string, unknown>,
  properties?: Record<string, unknown>
): Promise<{ baseline: Record<string, unknown>; aws: Record<string, unknown> }> {
  let live = aws;
  const setLive = (key: string, value: unknown): void => {
    live = live === aws ? { ...aws } : live;
    live[key] = value;
  };
  const zones = liveZonesNamed(baseline['AvailabilityZones'], aws['AvailabilityZones']);
  if (zones !== undefined) setLive('AvailabilityZones', zones);
  const globalId = baseline['GlobalClusterIdentifier'];
  const liveGlobalId = aws['GlobalClusterIdentifier'];
  if (
    typeof globalId === 'string' &&
    typeof liveGlobalId === 'string' &&
    globalId !== liveGlobalId &&
    globalClusterIdOf(globalId) === globalClusterIdOf(liveGlobalId)
  ) {
    setLive('GlobalClusterIdentifier', globalId);
  }
  const key = baseline['MasterUserSecretKmsKeyId'];
  const liveKey = aws['MasterUserSecretKmsKeyId'];
  // Only a key drift compares (declared beside ManageMasterUserPassword: true)
  // is worth a KMS lookup, or a warning about it.
  if (
    typeof key === 'string' &&
    typeof liveKey === 'string' &&
    key !== liveKey &&
    !undeclaredDocDBClusterKeys(properties).includes('MasterUserSecretKmsKeyId')
  ) {
    if (sameKmsKey(key, liveKey) || (await this.resolvesToKmsKey(key, liveKey))) {
      setLive('MasterUserSecretKmsKeyId', key);
    }
  }
  return { baseline, aws: live };
}

/**
 * Whether the declared alias `key` names the key `liveKey` (an ARN or id),
 * through KMS `DescribeKey`. A key that is not an alias, or a failed lookup,
 * answers `false`.
 */
export async function resolvesToKmsKey(
  this: DocDBProvider,
  key: string,
  liveKey: string
): Promise<boolean> {
  if (!kmsKeyText(key).startsWith('alias/')) return false;
  try {
    if (this.kmsClient === undefined) {
      const region = await this.getClient().config.region();
      this.kmsClient = new KMSClient({ ...ambientClientDefaults(), region });
    }
    const { KeyMetadata: meta } = await this.kmsClient.send(new DescribeKeyCommand({ KeyId: key }));
    return meta?.Arn !== undefined && sameKmsKey(meta.Arn, liveKey);
  } catch (error) {
    // Fail closed, but say why: the alias reads as drift (and a revert is
    // refused) until KMS answers.
    this.logger.warn(
      safeMsg`Could not resolve the declared KMS alias ${key} of a DocDB cluster's managed secret (kms:DescribeKey: ${describeAwsFailure(error).summary}), so cdkd drift cannot match it to the live key and reports MasterUserSecretKmsKeyId as drifted.`
    );
    return false;
  }
}
