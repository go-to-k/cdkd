import { DescribeKeyCommand, KMSClient } from '@aws-sdk/client-kms';
import { ambientClientDefaults } from '../../../utils/ambient-client-defaults.js';
import { describeAwsFailure } from '../../../utils/aws-failure-text.js';
import { safeMsg } from '../../../utils/display-safe.js';
import type { RDSProvider } from '../rds-provider.js';
import { kmsKeyText, sameKmsKey } from '../docdb/shared.js';
import { driftLookupsBarred } from '../../drift-lookup-scope.js';

const KEY = 'AutomaticBackupReplicationKmsKeyId';

/** The region a KMS key or alias ARN names; `undefined` for a bare id or alias name. */
export function kmsKeyArnRegion(key: string): string | undefined {
  return /^arn:[^:]+:kms:([^:]+):/.exec(key)?.[1];
}

/**
 * go-to-k/cdkd#8510: an instance's replicated-backup KMS key, on the AWS side
 * only. RDS reports the key ARN in the destination region; a template may name
 * the same key by its bare id, or an alias, which a read-only KMS
 * `DescribeKey` in that region resolves (only when the spellings differ, so an
 * ordinary drift run makes no call). An equal key takes the baseline's
 * spelling; a failed lookup completes nothing and warns, so the difference
 * stays visible. A key in another region than the live replication is never
 * the same key.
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
  const client = new KMSClient({ ...ambientClientDefaults(), region });
  try {
    const { KeyMetadata: meta } = await client.send(new DescribeKeyCommand({ KeyId: declared }));
    return meta?.Arn !== undefined && sameKmsKey(meta.Arn, live)
      ? { ...aws, [KEY]: declared }
      : aws;
  } catch (error) {
    this.logger.warn(
      safeMsg`Could not resolve the declared KMS alias ${declared} of a DB instance's automated backup replication in ${region} (kms:DescribeKey: ${describeAwsFailure(error).summary}), so cdkd drift cannot match it to the live key and reports ${KEY} as drifted.`
    );
    return aws;
  } finally {
    client.destroy();
  }
}
