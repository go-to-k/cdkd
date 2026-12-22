/**
 * Snowflake credentials are never read, compared, recorded or sent on revert; UpdateDestination
 * without them keeps the stored key.
 */
import { isPlainRecord } from './shared.js';
import { mapS3DescriptionToCfn, pickDefinedDeep } from './describe-to-cfn.js';

export const SNOWFLAKE_KEY = 'SnowflakeDestinationConfiguration';

export const SNOWFLAKE_CREDENTIAL_MEMBERS: readonly string[] = ['PrivateKey', 'KeyPassphrase'];

const READ_MEMBERS: readonly string[] = [
  'AccountUrl',
  'User',
  'Database',
  'Schema',
  'Table',
  'SnowflakeRoleConfiguration',
  'DataLoadingOption',
  'MetaDataColumnName',
  'ContentColumnName',
  'SnowflakeVpcConfiguration',
  'CloudWatchLoggingOptions',
  'ProcessingConfiguration',
  'RoleARN',
  'RetryOptions',
  'S3BackupMode',
  'SecretsManagerConfiguration',
  'BufferingHints',
];

export function mapSnowflakeDescriptionToCfn(
  desc: Record<string, unknown>
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const member of READ_MEMBERS) {
    const value = pickDefinedDeep(desc[member]);
    if (value !== undefined) out[member] = value;
  }
  if (isPlainRecord(desc['S3DestinationDescription'])) {
    out['S3Configuration'] = mapS3DescriptionToCfn(desc['S3DestinationDescription']);
  }
  return out;
}

export function withoutSnowflakeCredentials(
  properties: Record<string, unknown>
): Record<string, unknown> {
  const block = properties[SNOWFLAKE_KEY];
  if (!isPlainRecord(block)) return properties;
  if (!SNOWFLAKE_CREDENTIAL_MEMBERS.some((member) => Object.hasOwn(block, member))) {
    return properties;
  }
  const stripped: Record<string, unknown> = {};
  for (const [member, value] of Object.entries(block)) {
    if (!SNOWFLAKE_CREDENTIAL_MEMBERS.includes(member)) stripped[member] = value;
  }
  return { ...properties, [SNOWFLAKE_KEY]: stripped };
}
