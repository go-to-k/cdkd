import { STSClient, type AssumeRoleCommandInput } from '@aws-sdk/client-sts';
import type { MissingContext } from '../../types/assembly.js';
import type { AwsCredentials } from '../../utils/role-arn.js';
import { sendableAssumeRoleCommand } from '../../utils/role-arn.js';
import { ambientClientDefaults } from '../../utils/ambient-client-defaults.js';
import { describeAwsFailure, verboseAwareText } from '../../utils/aws-failure-text.js';
import {
  displayAwsMessage,
  displayIdent,
  ROLE_ARN_MAX_CODE_POINTS,
} from '../../utils/display-safe.js';
import { producerLookupRoleArn } from '../../deployment/intrinsic-resolver/cdk-cross-account-ref.js';
import type { ContextProviderAwsConfig } from './index.js';

export type LookupCredentials = Pick<
  AwsCredentials,
  'accessKeyId' | 'secretAccessKey' | 'sessionToken'
>;

export function lookupClientConfig(
  props: Record<string, unknown>,
  awsConfig: ContextProviderAwsConfig | undefined,
  credentials: LookupCredentials | undefined
) {
  const region = (props['region'] as string) || awsConfig?.region;
  return {
    ...ambientClientDefaults(),
    ...(region && { region }),
    ...(credentials && { credentials }),
  };
}

/**
 * Credentials for a lookup in another account than the caller's: the stack's lookup role, or an
 * error. The caller's own account must never answer for another one.
 */
export async function lookupCredentials(
  props: MissingContext['props'],
  callerAccount: string | undefined,
  assumed: Map<string, Promise<LookupCredentials>>
): Promise<LookupCredentials | undefined> {
  const { account } = props;
  if (!/^\d{12}$/.test(account) || account === callerAccount) return undefined;
  if (callerAccount === undefined) {
    throw new Error(
      `the lookup is for account ${account}, but cdkd could not tell which account the current ` +
        `credentials are for: sts:GetCallerIdentity failed${verboseAwareText(' (re-run with --verbose for the cause)', '')}`
    );
  }
  const roleArn = producerLookupRoleArn(props.lookupRoleArn, props.region, account);
  const need =
    `the lookup is for account ${account}, but the current credentials are for account ` +
    `${callerAccount}`;
  if (roleArn === undefined) {
    throw new Error(
      `${need}, and the stack names no lookup role in account ${account}. ` +
        `Run cdkd with credentials for account ${account}`
    );
  }
  const externalId = props['lookupRoleExternalId'];
  const options = props['assumeRoleAdditionalOptions'];
  const cacheKey = JSON.stringify([roleArn, externalId, options]);
  let credentials = assumed.get(cacheKey);
  if (credentials === undefined) {
    credentials = assumeLookupRole(roleArn, externalId, options, props.region, need);
    assumed.set(cacheKey, credentials);
  }
  return credentials;
}

async function assumeLookupRole(
  roleArn: string,
  externalId: unknown,
  options: unknown,
  region: string | undefined,
  need: string
): Promise<LookupCredentials> {
  const shownRole = displayIdent(roleArn, { maxCodePoints: ROLE_ARN_MAX_CODE_POINTS });
  const additional: Partial<AssumeRoleCommandInput> =
    options !== null && typeof options === 'object' && !Array.isArray(options) ? options : {};
  const sts = new STSClient({ ...ambientClientDefaults(), ...(region && { region }) });
  try {
    const { Credentials } = await sts.send(
      sendableAssumeRoleCommand({
        // The CDK CLI's precedence: a trust policy may be conditioned on any of these.
        RoleSessionName: process.env['CDK_ROLE_SESSION_NAME'] || `cdkd-lookup-${Date.now()}`,
        ...(typeof externalId === 'string' && { ExternalId: externalId }),
        ...additional,
        ...(additional.Tags && { TransitiveTagKeys: additional.Tags.map((tag) => tag.Key!) }),
        RoleArn: roleArn,
      })
    );
    if (!Credentials?.AccessKeyId || !Credentials.SecretAccessKey || !Credentials.SessionToken) {
      throw new Error('STS returned no credentials');
    }
    return {
      accessKeyId: Credentials.AccessKeyId,
      secretAccessKey: Credentials.SecretAccessKey,
      sessionToken: Credentials.SessionToken,
    };
  } catch (error) {
    throw new Error(
      `${need}, and assuming the lookup role ${shownRole} failed: ` +
        `${displayAwsMessage(describeAwsFailure(error).detail)}. Bootstrap that account with ` +
        `'cdk bootstrap --trust-for-lookup <the current account>', or run cdkd with its credentials`
    );
  } finally {
    sts.destroy();
  }
}
