import { narrowMfaConfiguration } from './mfa-preflight.js';
import {
  type ResourceNotFound,
  RESOURCE_NOT_FOUND,
  type ResourceImportInput,
  type ResourceImportResult,
} from '../../../types/resource.js';
import {
  DescribeUserPoolCommand,
  ResourceNotFoundException,
  GetUserPoolMfaConfigCommand,
  ListUserPoolsCommand,
} from '@aws-sdk/client-cognito-identity-provider';
import {
  MFA_FACTOR_SMS,
  MFA_FACTOR_SOFTWARE_TOKEN,
  MFA_FACTOR_EMAIL_OTP,
  readEnabledMfas,
} from './mfa-request.js';
import { describeAwsFailure } from '../../../utils/aws-failure-text.js';
import { derivePartitionAndUrlSuffix } from '../../../utils/aws-partition.js';
import { definedAttributes } from '../../attribute-map.js';
import type { CognitoUserPoolProvider } from '../cognito-provider.js';

export function canonicalizeDesiredProperties(
  this: CognitoUserPoolProvider,
  resourceType: string,
  properties: Record<string, unknown>
): Record<string, unknown> {
  if (resourceType !== 'AWS::Cognito::UserPool') return properties;
  return narrowMfaConfiguration(properties);
}

/**
 * Drop leftover token/email-OTP factors from the baseline only, never the readback, so drift
 * reports them and revert clears them.
 */
export function canonicalizeDriftPair(
  this: CognitoUserPoolProvider,
  resourceType: string,
  baseline: Record<string, unknown>,
  aws: Record<string, unknown>,
  properties: Record<string, unknown> = {}
): Promise<{ baseline: Record<string, unknown>; aws: Record<string, unknown> }> {
  const unchanged = Promise.resolve({ baseline, aws });
  if (resourceType !== 'AWS::Cognito::UserPool') return unchanged;
  const declared = properties['MfaConfiguration'];
  if (declared !== undefined && declared !== 'OFF') return unchanged;
  if (readEnabledMfas(properties).declaresFactor) return unchanged;
  if (baseline['MfaConfiguration'] !== 'OFF') return unchanged;
  const recorded = baseline['EnabledMfas'];
  if (!Array.isArray(recorded)) return unchanged;
  const remaining = recorded.filter(
    (factor) => factor !== MFA_FACTOR_SOFTWARE_TOKEN && factor !== MFA_FACTOR_EMAIL_OTP
  );
  if (remaining.length === recorded.length) return unchanged;
  if (remaining.some((factor) => factor !== MFA_FACTOR_SMS)) return unchanged;
  const next: Record<string, unknown> = { ...baseline, EnabledMfas: remaining };
  if (recorded.includes(MFA_FACTOR_EMAIL_OTP)) {
    for (const key of ['EmailAuthenticationMessage', 'EmailAuthenticationSubject']) {
      if (key in baseline) next[key] = '';
    }
  }
  return Promise.resolve({ baseline: next, aws });
}

export async function readCurrentState(
  this: CognitoUserPoolProvider,
  physicalId: string,
  _logicalId: string,
  resourceType: string
): Promise<Record<string, unknown> | ResourceNotFound | undefined> {
  if (resourceType !== 'AWS::Cognito::UserPool') return undefined;

  let resp;
  try {
    resp = await this.getClient().send(new DescribeUserPoolCommand({ UserPoolId: physicalId }));
  } catch (err) {
    if (err instanceof ResourceNotFoundException) return RESOURCE_NOT_FOUND;
    throw err;
  }
  const pool = resp.UserPool;
  if (!pool) return undefined;

  // Emit user-controllable keys with placeholders so a console-side add shows as drift.
  const result: Record<string, unknown> = {};
  if (pool.Name !== undefined) result['UserPoolName'] = pool.Name;
  result['AutoVerifiedAttributes'] = pool.AutoVerifiedAttributes
    ? [...pool.AutoVerifiedAttributes]
    : [];
  result['UsernameAttributes'] = pool.UsernameAttributes ? [...pool.UsernameAttributes] : [];
  result['AliasAttributes'] = pool.AliasAttributes ? [...pool.AliasAttributes] : [];
  result['Policies'] = pool.Policies ?? {};
  if (pool.SchemaAttributes && pool.SchemaAttributes.length > 0) {
    // Emit Schema only when present, to avoid a phantom diff.
    result['Schema'] = pool.SchemaAttributes;
  }
  result['LambdaConfig'] = pool.LambdaConfig ?? {};
  result['MfaConfiguration'] = pool.MfaConfiguration ?? 'OFF';
  result['AdminCreateUserConfig'] = pool.AdminCreateUserConfig ?? {};
  result['AccountRecoverySetting'] = pool.AccountRecoverySetting ?? {};
  result['UserAttributeUpdateSettings'] = pool.UserAttributeUpdateSettings ?? {};
  result['DeletionProtection'] = pool.DeletionProtection ?? 'INACTIVE';
  result['EmailConfiguration'] = pool.EmailConfiguration ?? {};
  result['SmsConfiguration'] = pool.SmsConfiguration ?? {};
  result['VerificationMessageTemplate'] = pool.VerificationMessageTemplate ?? {};
  result['UsernameConfiguration'] = pool.UsernameConfiguration ?? {};
  result['DeviceConfiguration'] = pool.DeviceConfiguration ?? {};
  result['UserPoolAddOns'] = pool.UserPoolAddOns ?? {};
  result['EmailVerificationMessage'] = pool.EmailVerificationMessage ?? '';
  result['EmailVerificationSubject'] = pool.EmailVerificationSubject ?? '';
  result['SmsAuthenticationMessage'] = pool.SmsAuthenticationMessage ?? '';
  result['SmsVerificationMessage'] = pool.SmsVerificationMessage ?? '';
  const userTags: Record<string, string> = {};
  if (pool.UserPoolTags) {
    for (const [k, v] of Object.entries(pool.UserPoolTags)) {
      if (!k.startsWith('aws:')) userTags[k] = v;
    }
  }
  result['UserPoolTags'] = userTags;
  result['UserPoolTier'] = pool.UserPoolTier ?? 'ESSENTIALS';
  // No {} placeholder: UpdateUserPool refuses an empty block, so drift --revert could not send it
  // back.
  if (pool.KeyConfiguration) result['KeyConfiguration'] = pool.KeyConfiguration;
  if (pool.IssuerConfiguration) result['IssuerConfiguration'] = pool.IssuerConfiguration;
  // No {} placeholder: AWS reads an empty DcrConfiguration as registration turned ON.
  if (pool.DcrConfiguration) result['DcrConfiguration'] = pool.DcrConfiguration;
  if (pool.AcrConfiguration) result['AcrConfiguration'] = pool.AcrConfiguration;

  // Only not-found may skip the MFA keys; other errors must throw so drift reports readFailed.
  try {
    const mfa = await this.getClient().send(
      new GetUserPoolMfaConfigCommand({ UserPoolId: physicalId })
    );
    // Fixed order: the drift compare of EnabledMfas is order-sensitive.
    const enabledMfas: string[] = [];
    if (mfa.SmsMfaConfiguration) enabledMfas.push(MFA_FACTOR_SMS);
    if (mfa.SoftwareTokenMfaConfiguration?.Enabled) enabledMfas.push(MFA_FACTOR_SOFTWARE_TOKEN);
    if (mfa.EmailMfaConfiguration) enabledMfas.push(MFA_FACTOR_EMAIL_OTP);
    result['EnabledMfas'] = enabledMfas;
    result['EmailAuthenticationMessage'] = mfa.EmailMfaConfiguration?.Message ?? '';
    result['EmailAuthenticationSubject'] = mfa.EmailMfaConfiguration?.Subject ?? '';
    result['WebAuthnRelyingPartyID'] = mfa.WebAuthnConfiguration?.RelyingPartyId ?? '';
    result['WebAuthnUserVerification'] = mfa.WebAuthnConfiguration?.UserVerification ?? '';
    result['WebAuthnFactorConfiguration'] = mfa.WebAuthnConfiguration?.FactorConfiguration ?? '';
  } catch (mfaErr) {
    if (!(mfaErr instanceof ResourceNotFoundException)) throw mfaErr;
    this.logger.debug(
      `GetUserPoolMfaConfig failed for ${physicalId}, skipping MFA-derived drift keys: ${describeAwsFailure(mfaErr).detail}`
    );
  }
  return result;
}

export async function userPoolAttributes(
  this: CognitoUserPoolProvider,
  userPoolId: string,
  arn: string | undefined
): Promise<Record<string, unknown>> {
  const region = await this.getClient().config.region();
  const { urlSuffix } = derivePartitionAndUrlSuffix(region);
  return definedAttributes({
    Arn: arn,
    ProviderName: `cognito-idp.${region}.${urlSuffix}/${userPoolId}`,
    ProviderURL: `https://cognito-idp.${region}.${urlSuffix}/${userPoolId}`,
    UserPoolId: userPoolId,
  });
}

/** No aws:cdk:path tag lookup: AWS rejects aws:-prefixed tag writes, so the tag never exists. */
export async function importImpl(
  this: CognitoUserPoolProvider,
  input: ResourceImportInput
): Promise<ResourceImportResult | null> {
  if (input.knownPhysicalId) {
    try {
      const resp = await this.getClient().send(
        new DescribeUserPoolCommand({ UserPoolId: input.knownPhysicalId })
      );
      return {
        physicalId: input.knownPhysicalId,
        attributes: await this.userPoolAttributes(input.knownPhysicalId, resp.UserPool?.Arn),
      };
    } catch (err) {
      if (err instanceof ResourceNotFoundException) return null;
      throw err;
    }
  }

  const desiredName =
    typeof input.properties?.['UserPoolName'] === 'string'
      ? input.properties['UserPoolName']
      : undefined;
  if (!desiredName) return null;

  let marker: string | undefined;
  do {
    const list = await this.getClient().send(
      new ListUserPoolsCommand({ MaxResults: 60, ...(marker && { NextToken: marker }) })
    );
    for (const pool of list.UserPools ?? []) {
      if (pool.Id && pool.Name === desiredName) {
        let resp;
        try {
          resp = await this.getClient().send(new DescribeUserPoolCommand({ UserPoolId: pool.Id }));
        } catch (err) {
          if (err instanceof ResourceNotFoundException) return null;
          throw err;
        }
        return {
          physicalId: pool.Id,
          attributes: await this.userPoolAttributes(pool.Id, resp.UserPool?.Arn),
        };
      }
    }
    marker = list.NextToken;
  } while (marker);
  return null;
}
