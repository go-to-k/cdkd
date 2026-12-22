import type {
  UserPoolType,
  UpdateUserPoolCommandInput,
  DeletionProtectionType,
} from '@aws-sdk/client-cognito-identity-provider';
import { AmbiguousCreateLatch, RecentIdSet } from '../ambiguous-create.js';
import { isThrottlingError, isTransientServerError } from '../../../deployment/retryable-errors.js';
import { isAwsAuthoredFailure, safeStringify } from '../../../utils/aws-failure-text.js';
import { isDeepStrictEqual } from 'node:util';
import { readEnabledMfas } from './mfa-request.js';
import { isDefaultAcrLevel } from '../../cognito-acr-levels.js';

/**
 * UpdateUserPool resets some omitted members; echo only those (plus UserAttributeUpdateSettings),
 * since AWS can refuse any echoed member.
 */
export const USER_POOL_ECHO_MEMBERS = [
  'LambdaConfig',
  'UserPoolAddOns',
  'AdminCreateUserConfig',
  'AutoVerifiedAttributes',
  'UserAttributeUpdateSettings',
  'VerificationMessageTemplate',
  'SmsAuthenticationMessage',
  'DeviceConfiguration',
  'SmsVerificationMessage',
  'EmailVerificationMessage',
  'EmailVerificationSubject',
  'AcrConfiguration',
] as const satisfies ReadonlyArray<keyof UserPoolType & keyof UpdateUserPoolCommandInput>;

/**
 * Survive omission, so not echoed (re-validation can refuse them); exceptions: DEVELOPER
 * EmailConfiguration and customer-managed KeyConfiguration reset.
 */
export const USER_POOL_KEPT_ON_OMISSION = [
  'Policies',
  'UserPoolTags',
  'AccountRecoverySetting',
  'EmailConfiguration',
  'SmsConfiguration',
  'MfaConfiguration',
  'UserPoolTier',
  'KeyConfiguration',
  'IssuerConfiguration',
  'DcrConfiguration',
] as const satisfies ReadonlyArray<keyof UserPoolType & keyof UpdateUserPoolCommandInput>;

export function userPoolDeletionProtectionUpdate(
  physicalId: string,
  pool: UserPoolType,
  value: DeletionProtectionType,
  opts: {
    readonly withoutDeveloperEmail?: boolean;
    readonly withoutUnusedAccountValidityDays?: boolean;
  } = {}
): UpdateUserPoolCommandInput {
  const input: UpdateUserPoolCommandInput = { UserPoolId: physicalId };
  for (const member of USER_POOL_ECHO_MEMBERS) {
    if (pool[member] !== undefined) Object.assign(input, { [member]: pool[member] });
  }
  if (opts.withoutUnusedAccountValidityDays === true && input.AdminCreateUserConfig) {
    const { UnusedAccountValidityDays: _dropped, ...rest } = input.AdminCreateUserConfig;
    input.AdminCreateUserConfig = rest;
  }
  const acr = customAcrLevels(pool.AcrConfiguration);
  if (acr === undefined) delete input.AcrConfiguration;
  else input.AcrConfiguration = acr;
  if (echoesDeveloperEmail(pool) && opts.withoutDeveloperEmail !== true) {
    input.EmailConfiguration = pool.EmailConfiguration;
  }
  if (echoesCustomerManagedKey(pool)) input.KeyConfiguration = pool.KeyConfiguration;
  input.DeletionProtection = value;
  return input;
}

/**
 * DescribeUserPool merges in default level names and LITE refuses any named level, so send only
 * custom ones. Input may not be a map.
 */
export function customAcrLevels(acr: unknown): UserPoolType['AcrConfiguration'] {
  if (acr === undefined || acr === null) return undefined;
  if (typeof acr !== 'object' || Array.isArray(acr)) {
    return acr as UserPoolType['AcrConfiguration'];
  }
  const custom = Object.fromEntries(
    Object.entries(acr as Record<string, unknown>).filter(
      ([level, cfg]) => !isDefaultAcrLevel(level, cfg)
    )
  );
  return Object.keys(custom).length > 0
    ? (custom as NonNullable<UserPoolType['AcrConfiguration']>)
    : undefined;
}

export const EMAIL_RESET_CLAUSE =
  "reset to Cognito's default sender (EmailSendingAccount COGNITO_DEFAULT), dropping its SES " +
  'SourceArn, and a redeploy will not restore it. Put the SES settings back with an ' +
  "UpdateUserPool that also carries the pool's other settings, since that call resets " +
  'what it omits.';

export const EMAIL_RESET_BEFORE_DELETE_CLAUSE =
  "reset to Cognito's default sender (EmailSendingAccount COGNITO_DEFAULT), dropping its SES " +
  'SourceArn, which stays that way if the delete fails.';

export const sentWithoutEmail = new WeakSet<object>();

/**
 * CreateUserPool has no idempotency token and pool names are not unique. Module-scoped: one
 * process can build several providers.
 */
export const createUserPoolLatch = new AmbiguousCreateLatch('CreateUserPool');

export const userPoolsCreatedByThisProcess = new RecentIdSet();

export const MAX_USER_POOL_LIST_PAGES = 50;

export const MAX_REPORTED_ORPHAN_POOLS = 5;

export function resetUserPoolCreateRetryStateForTests(): void {
  createUserPoolLatch.resetForTests();
  userPoolsCreatedByThisProcess.resetForTests();
}

export function reportKind(record: {
  readonly ambiguous: boolean;
  readonly echoedSince?: boolean;
}): 'reset' | 'earlier' | 'unclear' {
  if (record.ambiguous) return 'unclear';
  return record.echoedSince === true ? 'earlier' : 'reset';
}

export function echoesDeveloperEmail(pool: UserPoolType): boolean {
  return pool.EmailConfiguration?.EmailSendingAccount === 'DEVELOPER';
}

export function echoesUnusedAccountValidityDays(pool: UserPoolType): boolean {
  return pool.AdminCreateUserConfig?.UnusedAccountValidityDays !== undefined;
}

/**
 * Do not omit UnusedAccountValidityDays up front: a pool set only through it accepts the echo, and
 * omitting it resets the value to 7.
 */
export function isUnusedAccountValidityRefusal(error: unknown): boolean {
  return (
    isRefusedEcho(error) &&
    error instanceof Error &&
    error.message.includes('UnusedAccountValidityDays')
  );
}

export function echoesCustomerManagedKey(pool: UserPoolType): boolean {
  return pool.KeyConfiguration?.KeyType === 'CUSTOMER_MANAGED_KEY';
}

export function bareFlipResets(pool: UserPoolType): string {
  const reset = ['self sign-up', 'Lambda triggers', 'advanced security'];
  if (echoesDeveloperEmail(pool)) reset.push('SES email configuration');
  if (echoesCustomerManagedKey(pool)) reset.push('customer-managed key');
  return `${reset.slice(0, -1).join(', ')} and ${reset[reset.length - 1]}`;
}

/**
 * Only AWS validation refusals justify the bare-write fallback; after a throttle or timeout it
 * would reset pool settings for nothing.
 */
export const REFUSED_ECHO_ERRORS: ReadonlySet<string> = new Set([
  'InvalidParameterException',
  'InvalidSmsRoleAccessPolicyException',
  'InvalidSmsRoleTrustRelationshipException',
  'InvalidEmailRoleAccessPolicyException',
]);

/**
 * Not isRetryableTransientError: it matches "not authorized to perform", and a real permission
 * denial must not be retried.
 */
export function isTransientCognitoFailure(error: unknown): boolean {
  return isThrottlingError(error) || isTransientServerError(error);
}

export function isAmbiguousWriteFailure(error: unknown): boolean {
  return !(error instanceof Error && isAwsAuthoredFailure(error)) || isTransientServerError(error);
}

export function isRefusedEcho(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    REFUSED_ECHO_ERRORS.has(safeStringify((error as { name?: unknown }).name))
  );
}

export const STANDARD_USER_POOL_ATTRIBUTES: ReadonlySet<string> = new Set([
  'address',
  'birthdate',
  'email',
  'email_verified',
  'family_name',
  'gender',
  'given_name',
  'locale',
  'middle_name',
  'name',
  'nickname',
  'phone_number',
  'phone_number_verified',
  'picture',
  'preferred_username',
  'profile',
  'sub',
  'updated_at',
  'website',
  'zoneinfo',
]);

/**
 * UpdateUserPool cannot change these, and the CloudFormation schema lists no create-only paths, so
 * a change reaches the update path instead of a replacement.
 */
export function createTimeOnlyChanges(
  properties: Record<string, unknown>,
  previousProperties: Record<string, unknown>
): string[] {
  const pairs: Array<[string, unknown, unknown, 'list' | 'object']> = [
    [
      'UsernameAttributes',
      properties['UsernameAttributes'],
      previousProperties['UsernameAttributes'],
      'list',
    ],
    [
      'AliasAttributes',
      properties['AliasAttributes'],
      previousProperties['AliasAttributes'],
      'list',
    ],
    [
      'UsernameConfiguration',
      properties['UsernameConfiguration'],
      previousProperties['UsernameConfiguration'],
      'object',
    ],
  ];
  return pairs
    .filter(
      ([, desired, previous, shape]) =>
        canonicalCreateTimeOnlyValue(shape, desired) !==
        canonicalCreateTimeOnlyValue(shape, previous)
    )
    .map(([name]) => name);
}

/**
 * Must return `bag` itself when nothing is kept: update() relies on identity to omit
 * effectiveProperties.
 */
export function withPreviousCreateTimeOnly(
  bag: Record<string, unknown>,
  previousProperties: Record<string, unknown>,
  kept: readonly string[]
): Record<string, unknown> {
  if (kept.length === 0) return bag;
  const out: Record<string, unknown> = { ...bag };
  for (const key of kept) {
    if (previousProperties[key] === undefined) delete out[key];
    else out[key] = previousProperties[key];
  }
  return out;
}

function canonicalCreateTimeOnlyValue(shape: 'list' | 'object', declared: unknown): string {
  const value = declared ?? (shape === 'object' ? {} : []);
  if (Array.isArray(value)) {
    return JSON.stringify(value.map((v) => JSON.stringify(v)).sort());
  }
  if (typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, v]) => v !== undefined)
      .map(([k, v]): [string, unknown] => [k, typeof v === 'boolean' ? String(v) : v])
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return JSON.stringify(entries);
  }
  return JSON.stringify(value);
}

/**
 * UpdateUserPool rejects `{}` SmsConfiguration / UserPoolAddOns (required sub-field); the other
 * `{}` placeholders are accepted.
 */
export function isEmptyObjectPlaceholder(value: unknown): boolean {
  return (
    value !== null &&
    typeof value === 'object' &&
    !Array.isArray(value) &&
    Object.keys(value as Record<string, unknown>).length === 0
  );
}

/**
 * Removing these is a no-op in UpdateUserPool and CloudFormation; values are what AWS reports when
 * unset.
 */
export const KEPT_ON_REMOVAL_MEMBERS: Readonly<Record<string, unknown>> = {
  AccountRecoverySetting: undefined,
  SmsConfiguration: undefined,
  UserPoolTier: 'ESSENTIALS',
  DeletionProtection: 'INACTIVE',
  IssuerConfiguration: { Type: 'ORIGINAL' },
};

export function declaresMember(value: unknown, unset: unknown): boolean {
  if (value === undefined || value === null || value === '') return false;
  if (isEmptyObjectPlaceholder(value)) return false;
  return unset === undefined || !isDeepStrictEqual(value, unset);
}

/** Must match the truthiness gates update() uses to build UpdateUserPool. */
export function sendsKeptMember(member: string, value: unknown): boolean {
  if (!value) return false;
  return member !== 'SmsConfiguration' || !isEmptyObjectPlaceholder(value);
}

export function previousMfaOn(previous: Record<string, unknown>): string {
  const declared = previous['MfaConfiguration'];
  if (declared === 'ON' || declared === 'OPTIONAL') return declared;
  if (
    (declared === undefined || declared === null || declared === '') &&
    previousDeclaresMfaFactor(previous)
  ) {
    return 'OPTIONAL';
  }
  return '';
}

export function previousDeclaresMfaFactor(previous: Record<string, unknown>): boolean {
  return (
    readEnabledMfas(previous).declaresFactor ||
    !!(previous['EmailAuthenticationMessage'] as string | undefined) ||
    !!(previous['EmailAuthenticationSubject'] as string | undefined)
  );
}
