import type {
  ResourceProvider,
  CreateContext,
  ResourceCreateResult,
  SecretMasker,
  UpdateContext,
  ResourceUpdateResult,
  ResourceNotFound,
  ResourceImportInput,
  ResourceImportResult,
} from '../../types/resource.js';
import {
  CognitoIdentityProviderClient,
  type UserPoolType,
  type UserPoolPolicyType,
  type SetUserPoolMfaConfigCommandInput,
  type GetUserPoolMfaConfigCommandOutput,
  type SchemaAttributeType,
  type DeletionProtectionType,
} from '@aws-sdk/client-cognito-identity-provider';
import { ambientRegion } from '../../utils/stack-aws-scope.js';
import { type ConsoleLogger, getLogger } from '../../utils/logger.js';
import {
  ProtectionFlipRegistry,
  type ProtectionFlipRecord,
} from './deletion-protection-compensation.js';
import { type MaskerFn, maskerOrIdentity, type MaskedLogSinks } from '../masked-retry-logger.js';
import type { ProvisioningError } from '../../utils/error-handler.js';
import { describeAwsFailure } from '../../utils/aws-failure-text.js';
import {
  wrapMaskedAwsError,
  relayedNameCollision,
  markRedactedCause,
} from '../../deployment/retryable-errors.js';
import { isAuxiliaryFailure } from '../auxiliary-failure.js';
import { ambientClientDefaults } from '../../utils/ambient-client-defaults.js';
import { withoutServerErrorRetries, type AmbiguousCreateWindow } from './ambiguous-create.js';
import { pasteableAwsCommand } from '../replacement-protection-advice.js';
import type { DeclaredMfaConfigurationKind } from './cognito/mfa-request.js';
import type { DeleteContext } from '../region-check.js';
import {
  warnOnBlankMfaConfiguration,
  assertMfaCombinationApplicable,
  applyMfaConfig,
  reportMfaConfigurationOff,
  readLiveMfaConfiguration,
  readLiveAllowedFirstAuthFactors,
  readMfaFirstPrior,
  restoreMfaConfig,
  retryOnTransientControlPlane,
  turnOffRemovedMfa,
  removedMfaToTurnOff,
  resetMfaConfigOff,
} from './cognito/mfa-apply.js';
import {
  canonicalizeDesiredProperties,
  canonicalizeDriftPair,
  readCurrentState,
  userPoolAttributes,
  importImpl,
} from './cognito/read-state.js';
import {
  toSdkUserPoolPolicies,
  create,
  createPreflight,
  regionArg,
  reportPossibleOrphanPools,
} from './cognito/create.js';
import {
  warnOnUnremovablePoliciesSubKeys,
  warnOnKeptRemovedMembers,
  update,
  untagRemovedUserPoolTags,
  reconcileSchemaCustomAttributes,
  replacementRemedy,
} from './cognito/update.js';
import {
  deleteImpl,
  reportSettingsResetByBareFlip,
  deleteOnce,
  sendEchoedDeletionProtection,
  disableUserPoolDeletionProtection,
  warnGuardLeftOn,
} from './cognito/delete.js';

export {
  USER_POOL_ECHO_MEMBERS,
  USER_POOL_KEPT_ON_OMISSION,
  userPoolDeletionProtectionUpdate,
  resetUserPoolCreateRetryStateForTests,
  echoesDeveloperEmail,
  REFUSED_ECHO_ERRORS,
  isTransientCognitoFailure,
  isRefusedEcho,
  createTimeOnlyChanges,
} from './cognito/shared.js';

// The other GetUserPoolMfaConfig keys read back as '' while unset, which drift compares already.
const READBACK_KEYS: readonly string[] = [
  'AccountRecoverySetting',
  'AcrConfiguration',
  'AdminCreateUserConfig',
  'AliasAttributes',
  'AutoVerifiedAttributes',
  'DcrConfiguration',
  'DeletionProtection',
  'DeviceConfiguration',
  'EmailConfiguration',
  'EmailVerificationMessage',
  'EmailVerificationSubject',
  'EnabledMfas',
  'IssuerConfiguration',
  'KeyConfiguration',
  'LambdaConfig',
  'MfaConfiguration',
  'Policies',
  'Schema',
  'SmsAuthenticationMessage',
  'SmsConfiguration',
  'SmsVerificationMessage',
  'UserAttributeUpdateSettings',
  'UserPoolAddOns',
  'UserPoolName',
  'UserPoolTags',
  'UserPoolTier',
  'UsernameAttributes',
  'UsernameConfiguration',
  'VerificationMessageTemplate',
];

export class CognitoUserPoolProvider implements ResourceProvider {
  private cognitoClient?: CognitoIdentityProviderClient;
  private cognitoCreateClient?: CognitoIdentityProviderClient;
  private readonly providerRegion: string | undefined;
  logger: ConsoleLogger = getLogger().child('CognitoUserPoolProvider');
  constructor(options?: { region?: string }) {
    this.providerRegion = options?.region ?? ambientRegion();
  }

  readonly protectionFlips = new ProtectionFlipRegistry();
  /**
   * ambiguous=false: the bare write landed and reset settings; true: no clear answer. echoedSince:
   * an echo flip landed later, so no bare re-enable.
   */
  readonly preFlipPools = new WeakMap<
    ProtectionFlipRecord,
    { readonly pool: UserPoolType; ambiguous: boolean; echoedSince?: boolean }
  >();

  /**
   * SES sender reset by a flip-off: 'definite' landed, 'ambiguous' unknown. Never downgrade
   * 'definite'.
   */
  readonly emailOmittedFlips = new WeakMap<ProtectionFlipRecord, 'definite' | 'ambiguous'>();

  /** build must pass error as cause and be side-effect free: it runs twice. */
  wrapCaughtError(
    mask: MaskerFn | undefined,
    error: unknown,
    build: (text: string) => ProvisioningError
  ): ProvisioningError {
    const failure = describeAwsFailure(error);
    const m = maskerOrIdentity(mask);
    if (!failure.redacted) return wrapMaskedAwsError(m, error, build);
    this.logger.debug(m(build(m(failure.detail)).message));
    const relay = isAuxiliaryFailure(error) ? '' : relayedNameCollision(failure.detail);
    const wrapped = build(`${m(failure.summary)}${relay}`);
    return error instanceof Error ? markRedactedCause(wrapped) : wrapped;
  }

  handledProperties = new Map<string, ReadonlySet<string>>([
    [
      'AWS::Cognito::UserPool',
      new Set([
        'UserPoolName',
        'AutoVerifiedAttributes',
        'UsernameAttributes',
        'AliasAttributes',
        'Policies',
        'Schema',
        'LambdaConfig',
        'MfaConfiguration',
        'UserPoolTags',
        'AdminCreateUserConfig',
        'AccountRecoverySetting',
        'UserAttributeUpdateSettings',
        'DeletionProtection',
        'EmailConfiguration',
        'SmsConfiguration',
        'VerificationMessageTemplate',
        'UsernameConfiguration',
        'DeviceConfiguration',
        'UserPoolAddOns',
        'EmailVerificationMessage',
        'EmailVerificationSubject',
        'SmsAuthenticationMessage',
        'SmsVerificationMessage',
        'UserPoolTier',
        'KeyConfiguration',
        'IssuerConfiguration',
        'DcrConfiguration',
        'AcrConfiguration',
        'EnabledMfas',
        'EmailAuthenticationMessage',
        'EmailAuthenticationSubject',
        'WebAuthnRelyingPartyID',
        'WebAuthnUserVerification',
        'WebAuthnFactorConfiguration',
      ]),
    ],
  ]);

  unhandledByDesign = new Map<string, ReadonlyMap<string, string>>();

  warnOnBlankMfaConfiguration(raw: unknown): void {
    return warnOnBlankMfaConfiguration.call(this, raw);
  }

  assertMfaCombinationApplicable(
    logicalId: string,
    resourceType: string,
    target: string,
    properties: Record<string, unknown>,
    declaredMfaConfiguration: string,
    liveFirstAuthFactors?: readonly string[]
  ): void {
    return assertMfaCombinationApplicable.call(
      this,
      logicalId,
      resourceType,
      target,
      properties,
      declaredMfaConfiguration,
      liveFirstAuthFactors
    );
  }

  canonicalizeDesiredProperties(
    resourceType: string,
    properties: Record<string, unknown>
  ): Record<string, unknown> {
    return canonicalizeDesiredProperties.call(this, resourceType, properties);
  }

  canonicalizeDriftPair(
    resourceType: string,
    baseline: Record<string, unknown>,
    aws: Record<string, unknown>,
    properties?: Record<string, unknown>
  ): Promise<{ baseline: Record<string, unknown>; aws: Record<string, unknown> }> {
    return canonicalizeDriftPair.call(this, resourceType, baseline, aws, properties);
  }

  getClient(): CognitoIdentityProviderClient {
    if (!this.cognitoClient) {
      this.cognitoClient = new CognitoIdentityProviderClient({
        ...ambientClientDefaults(),
        ...(this.providerRegion ? { region: this.providerRegion } : {}),
      });
    }
    return this.cognitoClient;
  }

  getCreateClient(): CognitoIdentityProviderClient {
    if (!this.cognitoCreateClient) {
      this.cognitoCreateClient = withoutServerErrorRetries(
        new CognitoIdentityProviderClient({
          ...ambientClientDefaults(),
          ...(this.providerRegion ? { region: this.providerRegion } : {}),
        })
      );
    }
    return this.cognitoCreateClient;
  }

  toSdkUserPoolPolicies(policies: Record<string, unknown>): UserPoolPolicyType | undefined {
    return toSdkUserPoolPolicies.call(this, policies);
  }

  refuseCreate(
    logicalId: string,
    resourceType: string,
    properties: Record<string, unknown>,
    context?: CreateContext
  ): ReturnType<typeof createPreflight> {
    return createPreflight.call(this, logicalId, resourceType, properties, context);
  }

  create(
    logicalId: string,
    resourceType: string,
    properties: Record<string, unknown>,
    context?: CreateContext
  ): Promise<ResourceCreateResult> {
    return create.call(this, logicalId, resourceType, properties, context);
  }

  regionArg(
    aws: ReturnType<typeof pasteableAwsCommand>
  ): Promise<ReturnType<ReturnType<typeof pasteableAwsCommand>>> {
    return regionArg.call(this, aws);
  }

  reportPossibleOrphanPools(
    logicalId: string,
    poolName: string,
    window: AmbiguousCreateWindow,
    log: MaskedLogSinks,
    returnedId?: string
  ): Promise<void> {
    return reportPossibleOrphanPools.call(this, logicalId, poolName, window, log, returnedId);
  }

  applyMfaConfig(
    physicalId: string,
    properties: Record<string, unknown>,
    declaredMfaConfiguration: string,
    options: {
      liveMfaConfiguration?: string;
      liveReadFailed?: boolean;
      declaredKind?: DeclaredMfaConfigurationKind;
      maskSecrets?: SecretMasker;
    } = {}
  ): Promise<void> {
    return applyMfaConfig.call(this, physicalId, properties, declaredMfaConfiguration, options);
  }

  reportMfaConfigurationOff(
    physicalId: string,
    request: SetUserPoolMfaConfigCommandInput,
    declaredMfaConfiguration: string,
    options: {
      liveMfaConfiguration?: string;
      liveReadFailed?: boolean;
      declaredKind?: DeclaredMfaConfigurationKind;
    }
  ): void {
    return reportMfaConfigurationOff.call(
      this,
      physicalId,
      request,
      declaredMfaConfiguration,
      options
    );
  }

  readLiveMfaConfiguration(physicalId: string): Promise<{ value?: string; failed: boolean }> {
    return readLiveMfaConfiguration.call(this, physicalId);
  }

  readLiveAllowedFirstAuthFactors(physicalId: string): Promise<readonly string[] | undefined> {
    return readLiveAllowedFirstAuthFactors.call(this, physicalId);
  }

  readMfaFirstPrior(physicalId: string): Promise<GetUserPoolMfaConfigCommandOutput | undefined> {
    return readMfaFirstPrior.call(this, physicalId);
  }

  restoreMfaConfig(physicalId: string, prior: GetUserPoolMfaConfigCommandOutput): Promise<void> {
    return restoreMfaConfig.call(this, physicalId, prior);
  }

  retryOnTransientControlPlane<T>(
    fn: () => Promise<T>,
    label: string,
    maxAttempts = 3
  ): Promise<T> {
    return (retryOnTransientControlPlane<T>).call(this, fn, label, maxAttempts);
  }

  warnOnUnremovablePoliciesSubKeys(
    physicalId: string,
    properties: Record<string, unknown>,
    previousProperties: Record<string, unknown>
  ): void {
    return warnOnUnremovablePoliciesSubKeys.call(this, physicalId, properties, previousProperties);
  }

  warnOnKeptRemovedMembers(
    logicalId: string,
    physicalId: string,
    properties: Record<string, unknown>,
    previousProperties: Record<string, unknown>,
    previousIsLiveReadback = false
  ): void {
    return warnOnKeptRemovedMembers.call(
      this,
      logicalId,
      physicalId,
      properties,
      previousProperties,
      previousIsLiveReadback
    );
  }

  turnOffRemovedMfa(
    logicalId: string,
    physicalId: string,
    previousMfaConfiguration: string,
    restoring?: boolean
  ): Promise<void> {
    return turnOffRemovedMfa.call(this, logicalId, physicalId, previousMfaConfiguration, restoring);
  }

  removedMfaToTurnOff(
    logicalId: string,
    physicalId: string,
    properties: Record<string, unknown>,
    previousProperties: Record<string, unknown>,
    context: UpdateContext | undefined
  ): { level: string; restoring: boolean; kept: boolean } {
    return removedMfaToTurnOff.call(
      this,
      logicalId,
      physicalId,
      properties,
      previousProperties,
      context
    );
  }

  resetMfaConfigOff(
    logicalId: string,
    physicalId: string,
    onReadFailure: 'bare' | 'skip'
  ): Promise<boolean> {
    return resetMfaConfigOff.call(this, logicalId, physicalId, onReadFailure);
  }

  update(
    logicalId: string,
    physicalId: string,
    resourceType: string,
    properties: Record<string, unknown>,
    previousProperties: Record<string, unknown>,
    context?: UpdateContext
  ): Promise<ResourceUpdateResult> {
    return update.call(
      this,
      logicalId,
      physicalId,
      resourceType,
      properties,
      previousProperties,
      context
    );
  }

  untagRemovedUserPoolTags(
    logicalId: string,
    physicalId: string,
    resourceType: string,
    poolArn: string | undefined,
    desiredTags: unknown,
    previousTags: unknown
  ): Promise<void> {
    return untagRemovedUserPoolTags.call(
      this,
      logicalId,
      physicalId,
      resourceType,
      poolArn,
      desiredTags,
      previousTags
    );
  }

  reconcileSchemaCustomAttributes(
    physicalId: string,
    addedCustom: SchemaAttributeType[]
  ): Promise<void> {
    return reconcileSchemaCustomAttributes.call(this, physicalId, addedCustom);
  }

  replacementRemedy(physicalId: string, deletionProtected: boolean): string {
    return replacementRemedy.call(this, physicalId, deletionProtected);
  }

  delete(
    logicalId: string,
    physicalId: string,
    resourceType: string,
    _properties?: Record<string, unknown>,
    context?: DeleteContext
  ): Promise<void> {
    return deleteImpl.call(this, logicalId, physicalId, resourceType, _properties, context);
  }

  reportSettingsResetByBareFlip(
    physicalId: string,
    before: UserPoolType,
    kind: 'reset' | 'earlier' | 'unclear',
    mask: MaskerFn
  ): void {
    return reportSettingsResetByBareFlip.call(this, physicalId, before, kind, mask);
  }

  deleteOnce(
    logicalId: string,
    physicalId: string,
    resourceType: string,
    context: DeleteContext | undefined,
    flip: ProtectionFlipRecord
  ): Promise<void> {
    return deleteOnce.call(this, logicalId, physicalId, resourceType, context, flip);
  }

  sendEchoedDeletionProtection(
    physicalId: string,
    pool: UserPoolType,
    value: DeletionProtectionType,
    opts: { readonly emailFallback?: boolean; readonly mask?: MaskerFn } = {}
  ): Promise<'echoed' | 'without-email'> {
    return sendEchoedDeletionProtection.call(this, physicalId, pool, value, opts);
  }

  disableUserPoolDeletionProtection(
    physicalId: string,
    pool: UserPoolType,
    flip: ProtectionFlipRecord,
    mask: MaskerFn
  ): Promise<void> {
    return disableUserPoolDeletionProtection.call(this, physicalId, pool, flip, mask);
  }

  warnGuardLeftOn(
    physicalId: string,
    pool: UserPoolType,
    mask: MaskerFn,
    error: unknown,
    echoError?: unknown
  ): void {
    return warnGuardLeftOn.call(this, physicalId, pool, mask, error, echoError);
  }

  readCurrentState(
    physicalId: string,
    _logicalId: string,
    resourceType: string
  ): Promise<Record<string, unknown> | ResourceNotFound | undefined> {
    return readCurrentState.call(this, physicalId, _logicalId, resourceType);
  }

  getDriftReadbackKeys(_resourceType: string): readonly string[] {
    return READBACK_KEYS;
  }

  userPoolAttributes(
    userPoolId: string,
    arn: string | undefined
  ): Promise<Record<string, unknown>> {
    return userPoolAttributes.call(this, userPoolId, arn);
  }

  import(input: ResourceImportInput): Promise<ResourceImportResult | null> {
    return importImpl.call(this, input);
  }
}
