import { isDeepStrictEqual } from 'node:util';
import {
  POLICIES_SUB_KEYS,
  sendsPoliciesSubKey,
  POLICIES_SUB_KEY_ANNOUNCEMENT,
  mfaPreflightNeedsLiveSignInPolicy,
  mfaMayNeedToPrecedeUpdateUserPool,
  narrowMfaConfiguration,
} from './mfa-preflight.js';
import {
  KEPT_ON_REMOVAL_MEMBERS,
  declaresMember,
  sendsKeptMember,
  createTimeOnlyChanges,
  isEmptyObjectPlaceholder,
  withPreviousCreateTimeOnly,
  STANDARD_USER_POOL_ATTRIBUTES,
  customAcrLevels,
} from './shared.js';
import { sendWithSystemTags } from '../../system-tags.js';
import { sendWithOnePasswordValidity } from './password-validity-send.js';
import { safeMsg } from '../../../utils/display-safe.js';
import { deployReplaceCommand } from '../../../utils/pasteable-command.js';
import type { UpdateContext, ResourceUpdateResult } from '../../../types/resource.js';
import {
  readDeclaredMfaConfiguration,
  hasMfaConfigProps,
  classifyDeclaredMfaConfiguration,
  clearsRemovedMfaConfig,
  withoutOffFactorEchoes,
  withOffEmailOtpCleared,
} from './mfa-request.js';
import {
  ProvisioningError,
  ResourceUpdateNotSupportedError,
} from '../../../utils/error-handler.js';
import { describeAwsFailure } from '../../../utils/aws-failure-text.js';
import {
  type UpdateUserPoolCommandInput,
  UpdateUserPoolCommand,
  type LambdaConfigType,
  type VerifiedAttributeType,
  type UserPoolMfaType,
  type UserPoolType,
  type AdminCreateUserConfigType,
  type AccountRecoverySettingType,
  type DeletionProtectionType,
  type UserAttributeUpdateSettingsType,
  type EmailConfigurationType,
  type SmsConfigurationType,
  type VerificationMessageTemplateType,
  type DeviceConfigurationType,
  type UserPoolAddOnsType,
  type UserPoolTierType,
  type KeyConfigurationType,
  type IssuerConfigurationType,
  type DcrConfigurationType,
  type SchemaAttributeType,
  DescribeUserPoolCommand,
  UntagResourceCommand,
  AddCustomAttributesCommand,
} from '@aws-sdk/client-cognito-identity-provider';
import { derivePartitionAndUrlSuffix } from '../../../utils/aws-partition.js';
import { tagMapAsList, readTagList, compareTagLists } from '../../tag-list.js';
import { protectedReplacementAdvice } from '../../replacement-protection-advice.js';
import { coerceCfnBoolean } from '../../config-shape.js';
import { dynamicReferenceTokens, SECRET_MASK } from '../../../deployment/secret-redaction.js';
import type { CognitoUserPoolProvider } from '../cognito-provider.js';

/**
 * UpdateUserPool and CloudFormation both keep an omitted Policies sub-key, so warn rather than
 * send a reset.
 */
export function warnOnUnremovablePoliciesSubKeys(
  this: CognitoUserPoolProvider,
  physicalId: string,
  properties: Record<string, unknown>,
  previousProperties: Record<string, unknown>
): void {
  for (const subKey of POLICIES_SUB_KEYS) {
    if (!sendsPoliciesSubKey(previousProperties, subKey)) continue;
    if (sendsPoliciesSubKey(properties, subKey)) continue;
    const { label, reset } = POLICIES_SUB_KEY_ANNOUNCEMENT[subKey];
    this.logger.warn(
      `UserPool ${physicalId}: the desired configuration no longer declares ` +
        `Policies.${subKey}, and no UpdateUserPool input can express that removal — ` +
        `omitting the sub-key PRESERVES the live value, ` +
        `so the pool keeps its current ${label}. CloudFormation is the ` +
        `same no-op on the identical template edit, ` +
        `so cdkd deliberately sends no reset. To change the live value, ` +
        `declare Policies.${subKey} explicitly with the intended configuration (${reset}).`
    );
  }
}

/**
 * AWS refuses the '' unset placeholder, so a member holding '' must be left out of the request
 * just like an absent one.
 */
export function sendsMessageMember(value: unknown): boolean {
  return value !== undefined && value !== '';
}

export function warnOnKeptRemovedMembers(
  this: CognitoUserPoolProvider,
  logicalId: string,
  physicalId: string,
  properties: Record<string, unknown>,
  previousProperties: Record<string, unknown>,
  previousIsLiveReadback = false
): void {
  for (const [member, unset] of Object.entries(KEPT_ON_REMOVAL_MEMBERS)) {
    if (!declaresMember(previousProperties[member], unset)) continue;
    if (sendsKeptMember(member, properties[member])) continue;
    this.logger.warn(
      safeMsg`Cognito User Pool ${logicalId} (${physicalId}): the template no longer declares ` +
        safeMsg`${member}, and UpdateUserPool keeps a member it omits, so the pool keeps its ` +
        safeMsg`current ${member}. CloudFormation keeps it on the same edit too, so cdkd sends ` +
        safeMsg`no reset. To change it, declare ${member} with the value you want.`
    );
  }
  // Not on `drift --revert`: its previous side is the live readback, which fills WebAuthn keys
  // from any live block.
  if (previousIsLiveReadback || hasMfaConfigProps(properties)) return;
  const keptWebAuthn = WEB_AUTHN_PROPERTIES.filter((key) => !!previousProperties[key]);
  if (keptWebAuthn.length === 0) return;
  const kept = keptWebAuthn.join(', ');
  this.logger.warn(
    safeMsg`Cognito User Pool ${logicalId} (${physicalId}): the template no longer declares ` +
      safeMsg`${kept}, and with no MFA property left cdkd sends no WebAuthn change, so the pool ` +
      safeMsg`keeps its current WebAuthn configuration. To change it, declare the WebAuthn ` +
      safeMsg`properties with the values you want.`
  );
}

const WEB_AUTHN_PROPERTIES = [
  'WebAuthnRelyingPartyID',
  'WebAuthnUserVerification',
  'WebAuthnFactorConfiguration',
] as const;

/**
 * A sent block replaces the live one; omitting keeps it; `{}` means Enabled. So removal sends
 * Disabled, as CloudFormation does (needed for LITE downgrade).
 */
export function dcrConfigurationUpdate(
  properties: Record<string, unknown>,
  previousProperties: Record<string, unknown>
): DcrConfigurationType | undefined {
  if (properties['DcrConfiguration']) {
    return properties['DcrConfiguration'] as DcrConfigurationType;
  }
  if (previousProperties['DcrConfiguration']) return { EnableStatus: 'Disabled' };
  return undefined;
}

export async function update(
  this: CognitoUserPoolProvider,
  logicalId: string,
  physicalId: string,
  resourceType: string,
  properties: Record<string, unknown>,
  previousProperties: Record<string, unknown>,
  context?: UpdateContext
): Promise<ResourceUpdateResult> {
  this.logger.debug(`Updating Cognito User Pool ${logicalId}: ${physicalId}`);
  // The SMS echo is dropped only from what is sent; the email-OTP echo is cleared on AWS, so the
  // record drops it too.
  const receivedProperties = properties;
  let recordedProperties = properties;
  if (context?.desiredFromAwsReadback === true) {
    recordedProperties = withOffEmailOtpCleared(properties);
    properties = withoutOffFactorEchoes(properties);
    previousProperties = withoutOffFactorEchoes(previousProperties, { keepEmailOtp: true });
  }

  // Rollback and `drift --revert` only warn: the template cannot fix their bag, and refusing would
  // leave the pool un-rollbackable.
  const stateBorneDesired =
    context?.replayingState === true || context?.desiredFromAwsReadback === true;
  let mfaConfiguration: string;
  try {
    mfaConfiguration = readDeclaredMfaConfiguration(
      properties['MfaConfiguration'],
      stateBorneDesired ? { onUnusable: (message) => this.logger.warn(message) } : {}
    );
  } catch (error) {
    throw new ProvisioningError(
      `${describeAwsFailure(error).detail}. Nothing was applied to user pool ${physicalId}`,
      resourceType,
      logicalId,
      physicalId,
      error instanceof Error ? error : undefined
    );
  }
  this.warnOnBlankMfaConfiguration(properties['MfaConfiguration']);

  // Nothing is sent for these, so effectiveProperties must record the previous values, not the
  // desired ones.
  const createTimeOnly = createTimeOnlyChanges(properties, previousProperties);
  const keptCreateTimeOnly = stateBorneDesired ? createTimeOnly : [];
  if (createTimeOnly.length > 0) {
    const changed = createTimeOnly.join(', ');
    if (stateBorneDesired) {
      this.logger.warn(
        safeMsg`Cognito User Pool ${logicalId} (${physicalId}): ${changed} cannot be changed in place ` +
          safeMsg`(UpdateUserPool has no such member), so the pool keeps its current value and cdkd ` +
          safeMsg`records that value.`
      );
    } else {
      throw new ResourceUpdateNotSupportedError(
        resourceType,
        logicalId,
        `${changed} cannot be changed on an existing user pool — UpdateUserPool has no such ` +
          `member, and CloudFormation refuses the same change ("Updates are not allowed for ` +
          `property"). Nothing was applied to user pool ${physicalId}. ` +
          this.replacementRemedy(physicalId, previousProperties['DeletionProtection'] === 'ACTIVE')
      );
    }
  }

  // Must run before any write: an MFA refusal after UpdateUserPool leaves a partial update with no
  // unwind.
  const liveFirstAuthFactors = mfaPreflightNeedsLiveSignInPolicy(properties, mfaConfiguration)
    ? await this.readLiveAllowedFirstAuthFactors(physicalId)
    : undefined;
  this.assertMfaCombinationApplicable(
    logicalId,
    resourceType,
    physicalId,
    properties,
    mfaConfiguration,
    liveFirstAuthFactors
  );

  // Must run before any write. `drift --revert` still refuses: its live-readback Schema would make
  // heldSchema wrong.
  const schemaPlan = await planSchemaAgainstPool.call(
    this,
    logicalId,
    physicalId,
    resourceType,
    properties['Schema'] as SchemaAttributeType[] | undefined,
    previousProperties['Schema'] as SchemaAttributeType[] | undefined,
    context
  );
  let keptSchema: SchemaAttributeType[] | undefined;
  if (schemaPlan.immutableChanges.length > 0) {
    const changes = schemaPlan.immutableChanges.join('; ');
    if (context?.replayingState === true) {
      this.logger.warn(
        safeMsg`Cognito User Pool ${logicalId} (${physicalId}): the Schema change (${changes}) ` +
          safeMsg`cannot be made in place (AWS can only ADD custom attributes), so the pool keeps ` +
          safeMsg`those attributes and cdkd records them.`
      );
      keptSchema = schemaPlan.heldSchema;
    } else {
      throw new ResourceUpdateNotSupportedError(
        resourceType,
        logicalId,
        `the Schema change (${changes}) is immutable on AWS — AWS can only ADD custom ` +
          `attributes in place, so removing or modifying an attribute requires recreating the ` +
          `pool. Nothing was applied to the user pool. ` +
          this.replacementRemedy(physicalId, previousProperties['DeletionProtection'] === 'ACTIVE')
      );
    }
  }

  // Must read the live MFA configuration before UpdateUserPool can change it.
  const liveMfa =
    mfaConfiguration === '' && hasMfaConfigProps(properties)
      ? await this.readLiveMfaConfiguration(physicalId)
      : undefined;

  this.warnOnUnremovablePoliciesSubKeys(physicalId, properties, previousProperties);
  this.warnOnKeptRemovedMembers(
    logicalId,
    physicalId,
    properties,
    previousProperties,
    context?.desiredFromAwsReadback === true
  );

  // Dropping MfaConfiguration and all factors sends no MFA member, leaving MFA on; CloudFormation
  // turns it off only after a declared factor.
  const removedMfa = this.removedMfaToTurnOff(
    logicalId,
    physicalId,
    properties,
    previousProperties,
    context
  );
  const clearRemovedMfa = clearsRemovedMfaConfig(properties, previousProperties, mfaConfiguration);

  const mfaFirstPrior = mfaMayNeedToPrecedeUpdateUserPool(properties, mfaConfiguration)
    ? await this.readMfaFirstPrior(physicalId)
    : undefined;

  try {
    const updateParams: UpdateUserPoolCommandInput = {
      UserPoolId: physicalId,
    };

    if (typeof properties['UserPoolName'] === 'string' && properties['UserPoolName'] !== '') {
      updateParams.PoolName = properties['UserPoolName'];
    }

    if (properties['Policies']) {
      const sdkPolicies = this.toSdkUserPoolPolicies(
        properties['Policies'] as Record<string, unknown>
      );
      if (sdkPolicies) {
        updateParams.Policies = sdkPolicies;
      }
    }
    if (properties['LambdaConfig']) {
      updateParams.LambdaConfig = properties['LambdaConfig'] as LambdaConfigType;
    }
    if (properties['AutoVerifiedAttributes']) {
      updateParams.AutoVerifiedAttributes = properties[
        'AutoVerifiedAttributes'
      ] as VerifiedAttributeType[];
    }
    // AWS rejects ON / OPTIONAL here unless a factor is already enabled; applyMfaConfig sets it
    // afterwards.
    if (mfaConfiguration && !hasMfaConfigProps(properties)) {
      updateParams.MfaConfiguration = mfaConfiguration as UserPoolMfaType;
    }
    if (properties['AdminCreateUserConfig']) {
      updateParams.AdminCreateUserConfig = properties[
        'AdminCreateUserConfig'
      ] as AdminCreateUserConfigType;
    }
    if (properties['AccountRecoverySetting']) {
      updateParams.AccountRecoverySetting = properties[
        'AccountRecoverySetting'
      ] as AccountRecoverySettingType;
    }
    if (properties['UserPoolTags']) {
      updateParams.UserPoolTags = properties['UserPoolTags'] as Record<string, string>;
    }
    if (properties['DeletionProtection']) {
      updateParams.DeletionProtection = properties['DeletionProtection'] as DeletionProtectionType;
    }
    if (properties['UserAttributeUpdateSettings']) {
      updateParams.UserAttributeUpdateSettings = properties[
        'UserAttributeUpdateSettings'
      ] as UserAttributeUpdateSettingsType;
    }
    if (properties['EmailConfiguration']) {
      updateParams.EmailConfiguration = properties['EmailConfiguration'] as EmailConfigurationType;
    }
    if (
      properties['SmsConfiguration'] &&
      !isEmptyObjectPlaceholder(properties['SmsConfiguration'])
    ) {
      updateParams.SmsConfiguration = properties['SmsConfiguration'] as SmsConfigurationType;
    }
    if (properties['VerificationMessageTemplate']) {
      updateParams.VerificationMessageTemplate = properties[
        'VerificationMessageTemplate'
      ] as VerificationMessageTemplateType;
    }
    // AWS stores `{}` as "always remember"; a state-borne `{}` means none.
    const device = properties['DeviceConfiguration'];
    if (device && !(stateBorneDesired && isEmptyObjectPlaceholder(device))) {
      updateParams.DeviceConfiguration = device as DeviceConfigurationType;
    }
    if (properties['UserPoolAddOns'] && !isEmptyObjectPlaceholder(properties['UserPoolAddOns'])) {
      updateParams.UserPoolAddOns = properties['UserPoolAddOns'] as UserPoolAddOnsType;
    }
    if (sendsMessageMember(properties['EmailVerificationMessage'])) {
      updateParams.EmailVerificationMessage = properties['EmailVerificationMessage'] as string;
    }
    if (sendsMessageMember(properties['EmailVerificationSubject'])) {
      updateParams.EmailVerificationSubject = properties['EmailVerificationSubject'] as string;
    }
    if (sendsMessageMember(properties['SmsAuthenticationMessage'])) {
      updateParams.SmsAuthenticationMessage = properties['SmsAuthenticationMessage'] as string;
    }
    if (sendsMessageMember(properties['SmsVerificationMessage'])) {
      updateParams.SmsVerificationMessage = properties['SmsVerificationMessage'] as string;
    }
    if (properties['UserPoolTier']) {
      updateParams.UserPoolTier = properties['UserPoolTier'] as UserPoolTierType;
    }
    if (properties['KeyConfiguration']) {
      updateParams.KeyConfiguration = properties['KeyConfiguration'] as KeyConfigurationType;
    }
    if (properties['IssuerConfiguration']) {
      updateParams.IssuerConfiguration = properties[
        'IssuerConfiguration'
      ] as IssuerConfigurationType;
    }
    const dcr = dcrConfigurationUpdate(properties, previousProperties);
    if (dcr) updateParams.DcrConfiguration = dcr;
    const acr = customAcrLevels(properties['AcrConfiguration']);
    if (acr) updateParams.AcrConfiguration = acr;

    const mfaOptions = {
      ...(liveMfa?.value !== undefined ? { liveMfaConfiguration: liveMfa.value } : {}),
      ...(liveMfa?.failed === true ? { liveReadFailed: true } : {}),
      declaredKind: classifyDeclaredMfaConfiguration(properties['MfaConfiguration']),
      ...(context?.maskSecrets && { maskSecrets: context.maskSecrets }),
    };

    const replacedByRevert = stateBorneDesired ? previousProperties : undefined;

    if (mfaFirstPrior) {
      await this.applyMfaConfig(physicalId, properties, mfaConfiguration, mfaOptions);
      try {
        await sendUserPoolUpdate.call(this, updateParams, replacedByRevert);
      } catch (updateError) {
        await this.restoreMfaConfig(physicalId, mfaFirstPrior);
        throw updateError;
      }
    } else {
      await sendUserPoolUpdate.call(this, updateParams, replacedByRevert);
    }

    await this.reconcileSchemaCustomAttributes(physicalId, schemaPlan.addedCustom);

    if (!mfaFirstPrior) {
      await this.applyMfaConfig(physicalId, properties, mfaConfiguration, mfaOptions);
    }
    const describeResponse = await this.getClient().send(
      new DescribeUserPoolCommand({ UserPoolId: physicalId })
    );

    const userPool = describeResponse.UserPool;
    await this.untagRemovedUserPoolTags(
      logicalId,
      physicalId,
      resourceType,
      userPool?.Arn,
      properties['UserPoolTags'],
      previousProperties['UserPoolTags']
    );
    // Must stay after the untag: if the untag fails, MFA stays on rather than state recording an
    // MFA the pool no longer has.
    if (removedMfa.level !== '') {
      await this.turnOffRemovedMfa(logicalId, physicalId, removedMfa.level, removedMfa.restoring);
    } else if (clearRemovedMfa && !removedMfa.kept) {
      // A skipped reset leaves the email block, so the record keeps it.
      const reset = await this.resetMfaConfigOff(logicalId, physicalId, 'skip');
      if (!reset) recordedProperties = receivedProperties;
    }

    this.logger.debug(`Successfully updated Cognito User Pool ${logicalId}`);
    const region = await this.getClient().config.region();
    // Suffix derivation must match the create path's.
    const { urlSuffix } = derivePartitionAndUrlSuffix(region);
    const providerName = `cognito-idp.${region}.${urlSuffix}/${physicalId}`;
    const providerUrl = `https://cognito-idp.${region}.${urlSuffix}/${physicalId}`;

    const narrowed = withPreviousCreateTimeOnly(
      narrowMfaConfiguration(recordedProperties),
      previousProperties,
      keptCreateTimeOnly
    );
    const effectiveProperties =
      keptSchema === undefined ? narrowed : { ...narrowed, Schema: keptSchema };

    return {
      physicalId,
      wasReplaced: false,
      attributes: {
        Arn: userPool?.Arn,
        ProviderName: providerName,
        ProviderURL: providerUrl,
        UserPoolId: physicalId,
      },
      ...(effectiveProperties !== receivedProperties ? { effectiveProperties } : {}),
    };
  } catch (error) {
    // Do not wrap these: the engine's --replace fallback catches the typed error.
    if (error instanceof ResourceUpdateNotSupportedError || error instanceof ProvisioningError) {
      throw error;
    }
    const cause = error instanceof Error ? error : undefined;
    throw this.wrapCaughtError(
      context?.maskSecrets,
      error,
      (text) =>
        new ProvisioningError(
          `Failed to update Cognito User Pool ${logicalId}: ${text}`,
          resourceType,
          logicalId,
          physicalId,
          cause
        )
    );
  }
}

async function sendUserPoolUpdate(
  this: CognitoUserPoolProvider,
  params: UpdateUserPoolCommandInput,
  replacedByRevert?: Record<string, unknown>
): Promise<void> {
  const readLive = async (): Promise<UserPoolType> => {
    const command = new DescribeUserPoolCommand({ UserPoolId: params.UserPoolId });
    return (await this.getClient().send(command)).UserPool ?? {};
  };
  if (replacedByRevert) {
    await sendWithOnePasswordValidity(
      params,
      replacedByRevert,
      (one) => sendUserPoolUpdate.call(this, one),
      async () => (await readLive()).Policies
    );
    return;
  }
  await sendWithSystemTags(
    async (system) => {
      const UserPoolTags = { ...params.UserPoolTags, ...Object.fromEntries(system) };
      await this.getClient().send(
        new UpdateUserPoolCommand(system.length === 0 ? params : { ...params, UserPoolTags })
      );
    },
    async () => Object.entries((await readLive()).UserPoolTags ?? {})
  );
}

/** UpdateUserPool keeps omitted tags but CloudFormation removes them. Never untag `aws:` keys. */
export async function untagRemovedUserPoolTags(
  this: CognitoUserPoolProvider,
  logicalId: string,
  physicalId: string,
  resourceType: string,
  poolArn: string | undefined,
  desiredTags: unknown,
  previousTags: unknown
): Promise<void> {
  if (previousTags === undefined || previousTags === null) return;
  const desired = tagMapAsList(desiredTags ?? {});
  if (readTagList(desired, 'desired').kind !== 'tags') return;
  const plan = compareTagLists(tagMapAsList(previousTags), desired);
  if (plan.recordedUnreadable) {
    this.logger.warn(
      safeMsg`The recorded UserPoolTags of ${resourceType} ${logicalId} is not a map cdkd can ` +
        safeMsg`read, so cdkd removed no tag. Untag any key the template no longer names yourself.`
    );
    return;
  }
  if (plan.recordedHidden > 0) {
    this.logger.warn(
      safeMsg`The recorded UserPoolTags of ${resourceType} ${logicalId} holds ` +
        safeMsg`${plan.recordedHidden} key(s) derived from a dynamic reference or its mask, which ` +
        safeMsg`cdkd cannot name, so it removed none of them. Untag any such key the template no ` +
        safeMsg`longer names yourself.`
    );
  }
  const removed = plan.remove.filter((key) => !key.startsWith('aws:'));
  if (removed.length === 0) return;
  if (poolArn === undefined || poolArn === '') {
    this.logger.warn(
      safeMsg`Cognito User Pool ${logicalId} (${physicalId}): the template no longer declares ` +
        safeMsg`${removed.length} UserPoolTags key(s), but DescribeUserPool returned no ARN to ` +
        safeMsg`untag them with, so they stay on the pool. Remove them with ` +
        safeMsg`aws cognito-idp untag-resource.`
    );
    return;
  }
  await this.getClient().send(new UntagResourceCommand({ ResourceArn: poolArn, TagKeys: removed }));
}

export function planSchemaCustomAttributes(
  logicalId: string,
  physicalId: string,
  resourceType: string,
  newSchema: SchemaAttributeType[] | undefined,
  oldSchema: SchemaAttributeType[] | undefined
): {
  addedCustom: SchemaAttributeType[];
  immutableChanges: string[];
  heldSchema: SchemaAttributeType[];
} {
  const newAttrs = newSchema ?? [];
  const oldAttrs = oldSchema ?? [];

  for (const attr of newAttrs) {
    if (attr.Name === undefined) {
      throw new ProvisioningError(
        `Cognito User Pool ${logicalId} has a Schema attribute with no Name — every Schema entry must have a Name`,
        resourceType,
        logicalId,
        physicalId
      );
    }
  }

  const byName = (attrs: SchemaAttributeType[]): Map<string, SchemaAttributeType> => {
    const map = new Map<string, SchemaAttributeType>();
    for (const attr of attrs) {
      if (attr.Name !== undefined) map.set(attr.Name, attr);
    }
    return map;
  };
  const oldByName = byName(oldAttrs);
  const newByName = byName(newAttrs);

  const added: SchemaAttributeType[] = [];
  const modified: string[] = [];
  for (const [name, attr] of newByName) {
    const prev = oldByName.get(name);
    if (!prev) {
      added.push(attr);
    } else if (!isDeepStrictEqual(prev, attr)) {
      modified.push(name);
    }
  }
  const removed = [...oldByName.keys()].filter((n) => !newByName.has(n));

  const addedStandard = added
    .filter((a) => a.Name !== undefined && STANDARD_USER_POOL_ATTRIBUTES.has(a.Name))
    .map((a) => a.Name as string);
  const immutableChanges = [
    ...removed.map((n) => `removed attribute '${n}'`),
    ...modified.map((n) => `modified attribute '${n}'`),
    ...addedStandard.map((n) => `added standard attribute '${n}'`),
  ];
  const addedCustom = added.filter(
    (a) => a.Name !== undefined && !STANDARD_USER_POOL_ATTRIBUTES.has(a.Name)
  );
  return { addedCustom, immutableChanges, heldSchema: [...oldAttrs, ...addedCustom] };
}

/** A pool can hold `custom:x` and `dev:custom:x` at once. */
const poolAttributeName = (attr: SchemaAttributeType): string =>
  /^(?:dev:)?custom:/.test(attr.Name ?? '')
    ? attr.Name!
    : `${coerceCfnBoolean(attr.DeveloperOnlyAttribute) === true ? 'dev:' : ''}custom:${attr.Name}`;

function poolHoldsAttribute(declared: SchemaAttributeType, live: SchemaAttributeType): boolean {
  const constraints = (attr: SchemaAttributeType): string =>
    JSON.stringify(
      [attr.StringAttributeConstraints, attr.NumberAttributeConstraints].map((members) =>
        Object.entries(members ?? {})
          .filter(([, value]) => value != null)
          .map(([key, value]) => `${key}=${String(value)}`)
          .sort()
      )
    );
  // What AWS gives an attribute that omits them.
  const wanted = { Mutable: true, Required: false, DeveloperOnlyAttribute: false, ...declared };
  return (
    (['AttributeDataType', 'Mutable', 'Required', 'DeveloperOnlyAttribute'] as const).every(
      (key) => (coerceCfnBoolean(wanted[key]) ?? wanted[key]) === live[key]
    ) && constraints(declared) === constraints(live)
  );
}

/**
 * The recorded Schema, corrected to the custom attributes the pool has. Only a restored definition
 * may replace the recorded one: a template's change to an attribute must still be refused.
 */
export function schemaHeldByPool(
  newSchema: readonly SchemaAttributeType[],
  oldSchema: readonly SchemaAttributeType[],
  liveSchema: readonly SchemaAttributeType[],
  restoring: boolean
): SchemaAttributeType[] {
  const live = new Map(liveSchema.map((attr) => [attr.Name, attr]));
  const desired = new Map(newSchema.map((attr) => [attr.Name, attr]));
  const held = oldSchema.flatMap((attr) => {
    if (attr.Name === undefined || STANDARD_USER_POOL_ATTRIBUTES.has(attr.Name)) return [attr];
    const have = live.get(poolAttributeName(attr));
    if (have === undefined) {
      const unread =
        attr.Name.includes(SECRET_MASK) || dynamicReferenceTokens(attr.Name).length > 0;
      return unread ? [attr] : [];
    }
    const want = desired.get(attr.Name);
    if (!restoring) return [attr];
    if (want === undefined) return poolHoldsAttribute(attr, have) ? [attr] : [];
    return [poolHoldsAttribute(want, have) ? want : attr];
  });
  const recorded = new Set(held.map((attr) => attr.Name));
  const unrecorded = newSchema.filter((attr) => {
    const have = attr.Name === undefined ? undefined : live.get(poolAttributeName(attr));
    return have !== undefined && !recorded.has(attr.Name) && poolHoldsAttribute(attr, have);
  });
  return [...held, ...unrecorded];
}

/**
 * The previous side can name attributes the pool never got (a failed update that is being
 * reverted) or lack ones it has (a failed update that was not), so a change is planned on a read.
 */
async function planSchemaAgainstPool(
  this: CognitoUserPoolProvider,
  logicalId: string,
  physicalId: string,
  resourceType: string,
  newSchema: SchemaAttributeType[] | undefined,
  oldSchema: SchemaAttributeType[] | undefined,
  context: UpdateContext | undefined
): Promise<ReturnType<typeof planSchemaCustomAttributes>> {
  const planFrom = (
    recorded: SchemaAttributeType[] | undefined
  ): ReturnType<typeof planSchemaCustomAttributes> =>
    planSchemaCustomAttributes(logicalId, physicalId, resourceType, newSchema, recorded);
  const plan = planFrom(oldSchema);
  if (plan.addedCustom.length === 0 && plan.immutableChanges.length === 0) return plan;
  if (context?.desiredFromAwsReadback === true) return plan;
  // A completed update's record is certain, and a lagging read must not contradict it.
  const replaying = context?.replayingState === true;
  if (replaying && context?.previousIsAttempted === undefined) return plan;
  let live: SchemaAttributeType[] | undefined;
  try {
    const response = await this.getClient().send(
      new DescribeUserPoolCommand({ UserPoolId: physicalId })
    );
    live = response.UserPool?.SchemaAttributes;
  } catch (error) {
    this.logger.debug(
      safeMsg`Could not read the Schema of user pool ${physicalId}: ${describeAwsFailure(error).summary}`
    );
  }
  // Every pool lists its standard attributes, so an empty list is no answer.
  if (live !== undefined && live.length > 0) {
    return planFrom(schemaHeldByPool(newSchema ?? [], oldSchema ?? [], live, replaying));
  }
  if (!replaying) return plan;
  // Recording too little is safe: the next deploy that adds the attribute reads the pool again.
  this.logger.warn(
    safeMsg`Cognito User Pool ${logicalId} (${physicalId}): the pool could not be read, so cdkd ` +
      safeMsg`records the restored Schema. The pool may also have custom attributes the failed update added.`
  );
  return { ...plan, immutableChanges: [] };
}

export async function reconcileSchemaCustomAttributes(
  this: CognitoUserPoolProvider,
  physicalId: string,
  addedCustom: SchemaAttributeType[]
): Promise<void> {
  if (addedCustom.length === 0) return;

  this.logger.debug(
    `Adding ${addedCustom.length} custom attribute(s) to ${physicalId}: ` +
      addedCustom.map((a) => a.Name).join(', ')
  );
  await this.getClient().send(
    new AddCustomAttributesCommand({
      UserPoolId: physicalId,
      CustomAttributes: addedCustom,
    })
  );
}

export function replacementRemedy(
  this: CognitoUserPoolProvider,
  physicalId: string,
  deletionProtected: boolean
): string {
  const replaceFlags = deployReplaceCommand(true);
  return deletionProtected
    ? protectedReplacementAdvice({
        evidence: "cdkd's properties for this user pool carry DeletionProtection: ACTIVE",
        replaceFlags,
        disable: {
          before: 'aws cognito-idp update-user-pool --user-pool-id',
          identifier: physicalId,
          after: '--deletion-protection INACTIVE',
          caveat:
            'Note UpdateUserPool resets some members a call omits (self sign-up, Lambda triggers, advanced security, AutoVerifiedAttributes and a customer-managed KeyConfiguration among them), so send your complete pool configuration alongside that flag rather than the flag alone.',
        },
      })
    : `AWS::Cognito::UserPool is a stateful type, so re-run with ${replaceFlags} to recreate it (this deletes all users in the pool).`;
}
