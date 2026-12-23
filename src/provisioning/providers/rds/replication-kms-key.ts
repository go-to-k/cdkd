import { DescribeKeyCommand, KMSClient } from '@aws-sdk/client-kms';
import { ambientClientDefaults } from '../../../utils/ambient-client-defaults.js';
import { describeAwsFailure } from '../../../utils/aws-failure-text.js';
import { safeMsg } from '../../../utils/display-safe.js';
import type { RDSProvider } from '../rds-provider.js';
import { kmsKeyText, sameKmsKey } from '../docdb/shared.js';
import { driftLookupsBarred } from '../../drift-lookup-scope.js';

const KEY = 'AutomaticBackupReplicationKmsKeyId';

export function kmsKeyArnRegion(key: string): string | undefined {
  return /^arn:[^:]+:kms:([^:]+):/.exec(key)?.[1];
}

/**
 * RDS reports the key ARN; a template may use a bare id or alias. A key in another region than the
 * live replication is never the same key.
 */
export async function withDeclaredReplicationKey(
  this: RDSProvider,
  baseline: Record<string, unknown>,
  aws: Record<string, unknown>
): Promise<Record<string, unknown>> {
  const declared = baseline[KEY];
  const live = aws[KEY];
  const region = aws['AutomaticBackupReplicationRegion'];
  if (typeof declared !== 'string' || typeof live !== 'string' || declared === live) return aws;
  if (typeof region !== 'string' || region === '') return aws;
  const declaredRegion = kmsKeyArnRegion(declared);
  if (declaredRegion !== undefined && declaredRegion !== region) return aws;
  if (sameKmsKey(declared, live)) return { ...aws, [KEY]: declared };
  if (!kmsKeyText(declared).startsWith('alias/') || driftLookupsBarred()) return aws;
  return (await aliasNamesKey.call(
    this,
    declared,
    live,
    region,
    `a DB instance's automated backup replication in ${region}`,
    KEY
  ))
    ? { ...aws, [KEY]: declared }
    : aws;
}

async function aliasNamesKey(
  this: RDSProvider,
  alias: string,
  live: string,
  region: string,
  owner: string,
  property: string
): Promise<boolean> {
  const client = new KMSClient({ ...ambientClientDefaults(), region });
  try {
    const { KeyMetadata: meta } = await client.send(new DescribeKeyCommand({ KeyId: alias }));
    return meta?.Arn !== undefined && sameKmsKey(meta.Arn, live);
  } catch (error) {
    this.logger.warn(
      safeMsg`Could not resolve the declared KMS alias ${alias} of ${owner} (kms:DescribeKey: ${describeAwsFailure(error).summary}), so cdkd drift cannot match it to the live key and reports ${property} as drifted.`
    );
    return false;
  } finally {
    client.destroy();
  }
}

/** RDS reports the key ARN of a managed master secret; a template may use a bare id or alias. */
export async function withDeclaredMasterSecretKey(
  this: RDSProvider,
  baseline: Record<string, unknown>,
  aws: Record<string, unknown>
): Promise<Record<string, unknown>> {
  const secret = asRecord(aws['MasterUserSecret']);
  const declared = asRecord(baseline['MasterUserSecret'])?.['KmsKeyId'];
  const live = secret?.['KmsKeyId'];
  if (typeof declared !== 'string' || typeof live !== 'string' || declared === live) return aws;
  const region = kmsKeyArnRegion(live);
  if (region === undefined) return aws;
  const declaredRegion = kmsKeyArnRegion(declared);
  if (declaredRegion !== undefined && declaredRegion !== region) return aws;
  const same =
    sameKmsKey(declared, live) ||
    (kmsKeyText(declared).startsWith('alias/') &&
      !driftLookupsBarred() &&
      (await aliasNamesKey.call(
        this,
        declared,
        live,
        region,
        'a managed master user secret',
        'MasterUserSecret.KmsKeyId'
      )));
  return same ? { ...aws, MasterUserSecret: { ...secret, KmsKeyId: declared } } : aws;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}
