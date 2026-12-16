/**
 * A Firehose Snowflake destination on the SDK route (go-to-k/cdkd#8458).
 *
 * A template declaring `SnowflakeDestinationConfiguration` routes through
 * Cloud Control (`unhandledByDesign`), so the SDK provider meets one only on a
 * record it already manages: one an earlier `cdkd import` recorded by type
 * alone (go-to-k/cdkd#8468), or a same-named stream re-created out of band. Firehose refuses a
 * destination-type change to or from Snowflake ("Changing the destination
 * type to or from Snowflake is not supported at this time", measured
 * us-east-1 both ways), so the block never appears on a live stream that had
 * another destination.
 *
 * The credentials (`PrivateKey`, `KeyPassphrase`) are in no read: the
 * description never carries them, the mapper names its members one by one,
 * the drift comparison leaves them out of both sides (so `--json` never prints
 * a template's key and `--accept` never records one), and a revert never sends
 * them. An `UpdateDestination` of the same Snowflake destination without
 * `PrivateKey` is taken and changes only the members it names (measured:
 * `Table`, then `User` + `BufferingHints`, then the whole read-shaped block a
 * revert sends); Firehose documents a same-type update as merged into the
 * stored destination, so the stored key is left as it is. Whether the key
 * still authenticates afterwards needs a real Snowflake account: unmeasured.
 */
import { isPlainRecord } from './shared.js';
import { mapS3DescriptionToCfn, pickDefinedDeep } from './describe-to-cfn.js';

export const SNOWFLAKE_KEY = 'SnowflakeDestinationConfiguration';

/** The members of the CloudFormation block that carry a credential. */
export const SNOWFLAKE_CREDENTIAL_MEMBERS: readonly string[] = ['PrivateKey', 'KeyPassphrase'];

/**
 * The `SnowflakeDestinationDescription` members read back, under their
 * CloudFormation names (the SDK description shares them); `S3DestinationDescription`
 * is CloudFormation's `S3Configuration`. A member AWS adds later is not carried.
 */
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

/** Map `SnowflakeDestinationDescription` → CFn `SnowflakeDestinationConfiguration`, member by member. */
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

/**
 * `properties` with the Snowflake block's credential members taken out, or
 * `properties` itself when it holds none. Never mutates. The drift comparison
 * applies it to both sides (`canonicalizeDriftProperties`); a revert's update
 * to both of its bags.
 */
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
