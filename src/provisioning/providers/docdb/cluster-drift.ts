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
 * DocDB adds zones and fills the secret's key itself: compare these only where declared (key only
 * with ManageMasterUserPassword: true).
 */
const DECLARED_ONLY_CLUSTER_KEYS = [
  'AvailabilityZones',
  'GlobalClusterIdentifier',
  'MasterUserSecretKmsKeyId',
] as const;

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
    return out;
  }
  for (const key of unused) {
    if ((DECLARED_ONLY_CLUSTER_KEYS as readonly string[]).includes(key) && !out.includes(key)) {
      out.push(key);
    }
  }
  return out;
}

/** A failed read must throw: an absent key would read as a detach. */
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

export function globalClusterIdOf(id: string): string {
  return (id.split(':').pop() ?? id).toLowerCase();
}

export function liveZonesNamed(declared: unknown, live: unknown): unknown[] | undefined {
  if (!Array.isArray(declared) || !Array.isArray(live)) return undefined;
  if (!declared.every((zone) => typeof zone === 'string')) return undefined;
  const names = new Set<unknown>(declared);
  const kept = live.filter((zone) => names.has(zone));
  return kept.length === live.length ? undefined : kept;
}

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

export function zonesRevertRefusal(zones: readonly string[]): string {
  return `drift --revert cannot restore AvailabilityZones (${zones.join(', ')}): no call adds a zone to an existing DB cluster. Replace the cluster (for example with a new DBClusterIdentifier), or record the live zones with ${proseQuoted(cdkdRemedy('cdkd drift', '--accept'))}`;
}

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

export const SECRET_KEY_REVERT_REFUSED = `drift --revert cannot restore MasterUserSecretKmsKeyId: DocumentDB does not move an existing managed master user secret to another KMS key. Replace the cluster (for example with a new DBClusterIdentifier), or record the live key with ${proseQuoted(cdkdRemedy('cdkd drift', '--accept'))}`;

export const GLOBAL_CLUSTER_REVERT_REFUSED = `drift --revert cannot restore GlobalClusterIdentifier: cdkd never adds an existing DB cluster to a global cluster, so a cluster detached from it or moved to another out of band keeps its current membership. Replace the cluster (for example with a new DBClusterIdentifier), or record the live membership with ${proseQuoted(cdkdRemedy('cdkd drift', '--accept'))}`;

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
    this.logger.warn(
      safeMsg`Could not resolve the declared KMS alias ${key} of a DocDB cluster's managed secret (kms:DescribeKey: ${describeAwsFailure(error).summary}), so cdkd drift cannot match it to the live key and reports MasterUserSecretKmsKeyId as drifted.`
    );
    return false;
  }
}
