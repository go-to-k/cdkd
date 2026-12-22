import {
  type UserPoolPolicyType,
  type PasswordPolicyType,
  type SignInPolicyType,
  type CreateUserPoolCommandInput,
  type VerifiedAttributeType,
  type UsernameAttributeType,
  type SchemaAttributeType,
  type LambdaConfigType,
  type UserPoolMfaType,
  type AdminCreateUserConfigType,
  type AccountRecoverySettingType,
  type UserAttributeUpdateSettingsType,
  type DeletionProtectionType,
  type AliasAttributeType,
  type EmailConfigurationType,
  type SmsConfigurationType,
  type VerificationMessageTemplateType,
  type UsernameConfigurationType,
  type DeviceConfigurationType,
  type UserPoolAddOnsType,
  type UserPoolTierType,
  type KeyConfigurationType,
  type IssuerConfigurationType,
  type DcrConfigurationType,
  type CreateUserPoolCommandOutput,
  CreateUserPoolCommand,
  type UserPoolType,
  DeleteUserPoolCommand,
  ListUserPoolsCommand,
} from '@aws-sdk/client-cognito-identity-provider';
import type { CreateContext, ResourceCreateResult } from '../../../types/resource.js';
import { generatedNameFor } from '../../resource-name.js';
import { readDeclaredMfaConfiguration, hasMfaConfigProps } from './mfa-request.js';
import { replayWarn } from '../../config-shape.js';
import { ProvisioningError } from '../../../utils/error-handler.js';
import { describeAwsFailure } from '../../../utils/aws-failure-text.js';
import {
  createUserPoolLatch,
  userPoolsCreatedByThisProcess,
  MAX_USER_POOL_LIST_PAGES,
  MAX_REPORTED_ORPHAN_POOLS,
  customAcrLevels,
} from './shared.js';
import {
  createMaskedLogSinks,
  maskerOrIdentity,
  type MaskedLogSinks,
} from '../../masked-retry-logger.js';
import { reportCreatedResource, retractCreatedResource } from '../../created-resource-sink.js';
import {
  replayedSendWindow,
  type AmbiguousCreateWindow,
  ambiguousAttemptLead,
  isInsideWindow,
} from '../ambiguous-create.js';
import { derivePartitionAndUrlSuffix } from '../../../utils/aws-partition.js';
import { narrowMfaConfiguration } from './mfa-preflight.js';
import { markAuxiliaryFailure, markCreatedBeforeFailure } from '../../auxiliary-failure.js';
import { markNonRetryable } from '../../../deployment/retryable-errors.js';
import { pasteableAwsCommand } from '../../replacement-protection-advice.js';
import type { CognitoUserPoolProvider } from '../cognito-provider.js';
import { continueAfterDeadline } from '../../../deployment/resource-deadline.js';

/**
 * Omitting a Policies sub-key keeps the live value, as in CloudFormation: do not add a reset on
 * removal.
 */
export function toSdkUserPoolPolicies(
  this: CognitoUserPoolProvider,
  policies: Record<string, unknown>
): UserPoolPolicyType | undefined {
  const result: UserPoolPolicyType = {};
  if (policies['PasswordPolicy']) {
    result.PasswordPolicy = policies['PasswordPolicy'] as PasswordPolicyType;
  }
  if (policies['SignInPolicy']) {
    result.SignInPolicy = policies['SignInPolicy'] as SignInPolicyType;
  }
  return Object.keys(result).length > 0 ? result : undefined;
}

/** Must make no AWS call: it also runs before a replacement's delete. */
export function createPreflight(
  this: CognitoUserPoolProvider,
  logicalId: string,
  resourceType: string,
  properties: Record<string, unknown>,
  context?: CreateContext
): { poolName: string; mfaConfiguration: string } {
  const poolName =
    (properties['UserPoolName'] as string | undefined) ||
    generatedNameFor('AWS::Cognito::UserPool', logicalId);

  // A malformed MfaConfiguration would silently deploy MFA OFF; refuse it (warn on state replay),
  // outside create()'s try.
  let mfaConfiguration: string;
  try {
    mfaConfiguration = readDeclaredMfaConfiguration(
      properties['MfaConfiguration'],
      replayWarn(this.logger, context)
    );
  } catch (error) {
    throw new ProvisioningError(
      describeAwsFailure(error).detail,
      resourceType,
      logicalId,
      poolName,
      error instanceof Error ? error : undefined
    );
  }

  // Keep before CreateUserPool and outside create()'s try, so a refusal is not re-wrapped as an
  // AWS failure.
  this.assertMfaCombinationApplicable(
    logicalId,
    resourceType,
    poolName,
    properties,
    mfaConfiguration
  );
  return { poolName, mfaConfiguration };
}

export async function create(
  this: CognitoUserPoolProvider,
  logicalId: string,
  resourceType: string,
  properties: Record<string, unknown>,
  context?: CreateContext
): Promise<ResourceCreateResult> {
  this.logger.debug(`Creating Cognito User Pool ${logicalId}`);

  this.warnOnBlankMfaConfiguration(properties['MfaConfiguration']);
  const { poolName, mfaConfiguration } = createPreflight.call(
    this,
    logicalId,
    resourceType,
    properties,
    context
  );

  let createdUserPoolId: string | undefined;

  try {
    const createParams: CreateUserPoolCommandInput = {
      PoolName: poolName,
    };

    if (properties['AutoVerifiedAttributes']) {
      createParams.AutoVerifiedAttributes = properties[
        'AutoVerifiedAttributes'
      ] as VerifiedAttributeType[];
    }
    if (properties['UsernameAttributes']) {
      createParams.UsernameAttributes = properties['UsernameAttributes'] as UsernameAttributeType[];
    }
    if (properties['Policies']) {
      const sdkPolicies = this.toSdkUserPoolPolicies(
        properties['Policies'] as Record<string, unknown>
      );
      if (sdkPolicies) {
        createParams.Policies = sdkPolicies;
      }
    }
    if (properties['Schema']) {
      createParams.Schema = properties['Schema'] as SchemaAttributeType[];
    }
    if (properties['LambdaConfig']) {
      createParams.LambdaConfig = properties['LambdaConfig'] as LambdaConfigType;
    }
    // With MFA factors, SetUserPoolMfaConfig owns MfaConfiguration: AWS rejects ON/OPTIONAL here
    // before a factor is enabled.
    if (mfaConfiguration && !hasMfaConfigProps(properties)) {
      createParams.MfaConfiguration = mfaConfiguration as UserPoolMfaType;
    }
    if (properties['UserPoolTags']) {
      createParams.UserPoolTags = properties['UserPoolTags'] as Record<string, string>;
    }
    if (properties['AdminCreateUserConfig']) {
      createParams.AdminCreateUserConfig = properties[
        'AdminCreateUserConfig'
      ] as AdminCreateUserConfigType;
    }
    if (properties['AccountRecoverySetting']) {
      createParams.AccountRecoverySetting = properties[
        'AccountRecoverySetting'
      ] as AccountRecoverySettingType;
    }
    if (properties['UserAttributeUpdateSettings']) {
      createParams.UserAttributeUpdateSettings = properties[
        'UserAttributeUpdateSettings'
      ] as UserAttributeUpdateSettingsType;
    }
    if (properties['DeletionProtection']) {
      createParams.DeletionProtection = properties['DeletionProtection'] as DeletionProtectionType;
    }
    if (properties['AliasAttributes']) {
      createParams.AliasAttributes = properties['AliasAttributes'] as AliasAttributeType[];
    }
    if (properties['EmailConfiguration']) {
      createParams.EmailConfiguration = properties['EmailConfiguration'] as EmailConfigurationType;
    }
    if (properties['SmsConfiguration']) {
      createParams.SmsConfiguration = properties['SmsConfiguration'] as SmsConfigurationType;
    }
    if (properties['VerificationMessageTemplate']) {
      createParams.VerificationMessageTemplate = properties[
        'VerificationMessageTemplate'
      ] as VerificationMessageTemplateType;
    }
    if (properties['UsernameConfiguration']) {
      createParams.UsernameConfiguration = properties[
        'UsernameConfiguration'
      ] as UsernameConfigurationType;
    }
    if (properties['DeviceConfiguration']) {
      createParams.DeviceConfiguration = properties[
        'DeviceConfiguration'
      ] as DeviceConfigurationType;
    }
    if (properties['UserPoolAddOns']) {
      createParams.UserPoolAddOns = properties['UserPoolAddOns'] as UserPoolAddOnsType;
    }
    if (properties['EmailVerificationMessage']) {
      createParams.EmailVerificationMessage = properties['EmailVerificationMessage'] as string;
    }
    if (properties['EmailVerificationSubject']) {
      createParams.EmailVerificationSubject = properties['EmailVerificationSubject'] as string;
    }
    if (properties['SmsAuthenticationMessage']) {
      createParams.SmsAuthenticationMessage = properties['SmsAuthenticationMessage'] as string;
    }
    if (properties['SmsVerificationMessage']) {
      createParams.SmsVerificationMessage = properties['SmsVerificationMessage'] as string;
    }
    if (properties['UserPoolTier']) {
      createParams.UserPoolTier = properties['UserPoolTier'] as UserPoolTierType;
    }
    if (properties['KeyConfiguration']) {
      createParams.KeyConfiguration = properties['KeyConfiguration'] as KeyConfigurationType;
    }
    if (properties['IssuerConfiguration']) {
      createParams.IssuerConfiguration = properties[
        'IssuerConfiguration'
      ] as IssuerConfigurationType;
    }
    // Truthy on purpose: AWS reads `{}` as dynamic client registration turned ON.
    if (properties['DcrConfiguration']) {
      createParams.DcrConfiguration = properties['DcrConfiguration'] as DcrConfigurationType;
    }
    // Send only custom ACR level names: a LITE pool refuses even the default names.
    const acr = customAcrLevels(properties['AcrConfiguration']);
    if (acr) createParams.AcrConfiguration = acr;

    const orphanWindow = createUserPoolLatch.take(logicalId);
    if (orphanWindow !== undefined) {
      await this.reportPossibleOrphanPools(
        logicalId,
        poolName,
        orphanWindow,
        createMaskedLogSinks(this.logger, context?.maskSecrets)
      );
    }

    let created: CreateUserPoolCommandOutput;
    const attemptStartMs = Date.now();
    try {
      created = await this.getCreateClient().send(new CreateUserPoolCommand(createParams));
    } catch (error) {
      createUserPoolLatch.noteFailure(logicalId, error, attemptStartMs, orphanWindow);
      throw error;
    }
    const userPool: Pick<UserPoolType, 'Id' | 'Arn'> | undefined = created.UserPool;
    if (!userPool?.Id) {
      throw new Error('CreateUserPool did not return UserPool.Id');
    }

    const userPoolId = userPool.Id;
    createdUserPoolId = userPoolId;
    reportCreatedResource(logicalId, resourceType, userPoolId);
    // Exclude the returned pool by id but don't record it yet: if rollback fails, a later lookup
    // must still name it.
    const replayWindow = replayedSendWindow(created, attemptStartMs);
    if (replayWindow !== undefined) {
      await this.reportPossibleOrphanPools(
        logicalId,
        poolName,
        replayWindow,
        createMaskedLogSinks(this.logger, context?.maskSecrets),
        userPoolId
      );
    }
    const userPoolArn = userPool.Arn;
    const region = await this.getClient().config.region();
    const { urlSuffix } = derivePartitionAndUrlSuffix(region);
    const providerName = `cognito-idp.${region}.${urlSuffix}/${userPoolId}`;
    const providerUrl = `https://cognito-idp.${region}.${urlSuffix}/${userPoolId}`;

    await this.applyMfaConfig(userPoolId, properties, mfaConfiguration, {
      ...(context?.maskSecrets && { maskSecrets: context.maskSecrets }),
    });

    this.logger.debug(`Successfully created Cognito User Pool ${logicalId}: ${userPoolId}`);
    userPoolsCreatedByThisProcess.add(userPoolId);

    const effectiveProperties = narrowMfaConfiguration(properties);

    return {
      physicalId: userPoolId,
      attributes: {
        Arn: userPoolArn,
        ProviderName: providerName,
        ProviderURL: providerUrl,
        UserPoolId: userPoolId,
      },
      ...(effectiveProperties !== properties ? { effectiveProperties } : {}),
    };
  } catch (error) {
    let poolLeftBehind = false;
    if (createdUserPoolId) {
      markAuxiliaryFailure(error, logicalId);
      try {
        const createdUserPoolIdNow = createdUserPoolId;
        await continueAfterDeadline(async () => {
          await this.getClient().send(
            new DeleteUserPoolCommand({ UserPoolId: createdUserPoolIdNow })
          );
          retractCreatedResource(logicalId, resourceType, createdUserPoolIdNow);
          this.logger.debug(
            `Rolled back partially-created Cognito User Pool ${createdUserPoolIdNow}`
          );
        });
      } catch (rollbackError) {
        poolLeftBehind = true;
        const rollbackFailure = describeAwsFailure(rollbackError);
        if (rollbackFailure.redacted) {
          this.logger.debug(
            maskerOrIdentity(context?.maskSecrets)(
              `Rollback of partially-created Cognito User Pool ${createdUserPoolId} failed: ${rollbackFailure.detail}`
            )
          );
        }
        this.logger.warn(
          maskerOrIdentity(context?.maskSecrets)(
            `Failed to roll back partially-created Cognito User Pool ${createdUserPoolId}: ${rollbackFailure.summary}`
          )
        );
      }
    }
    const cause = error instanceof Error ? error : undefined;
    const thrown = this.wrapCaughtError(
      context?.maskSecrets,
      error,
      (text) =>
        new ProvisioningError(
          `Failed to create Cognito User Pool ${logicalId}: ${text}`,
          resourceType,
          logicalId,
          poolName,
          cause
        )
    );
    if (poolLeftBehind && createdUserPoolId) {
      markCreatedBeforeFailure(thrown, logicalId, resourceType, createdUserPoolId);
      // Terminal: CreateUserPool sends no token and names may repeat, so a retry would make
      // another pool.
      markNonRetryable(thrown);
    }
    throw thrown;
  }
}

/** Build with the caller's `aws` tag: a fragment from another tag withholds the command. */
export async function regionArg(
  this: CognitoUserPoolProvider,
  aws: ReturnType<typeof pasteableAwsCommand>
): Promise<ReturnType<ReturnType<typeof pasteableAwsCommand>>> {
  let region: string | undefined;
  try {
    region = await this.getClient().config.region();
  } catch {
    region = undefined;
  }
  return region ? aws` --region ${region}` : aws``;
}

/**
 * Detection only, never adopt or delete: pool names are not unique, and a same-named pool may be
 * another deploy's.
 */
export async function reportPossibleOrphanPools(
  this: CognitoUserPoolProvider,
  logicalId: string,
  poolName: string,
  window: AmbiguousCreateWindow,
  log: MaskedLogSinks,
  returnedId?: string
): Promise<void> {
  const { value: v } = log;
  const since = new Date(window.floorMs).toISOString();
  const until = new Date(window.ceilingMs).toISOString();
  const lead = ambiguousAttemptLead('CreateUserPool', logicalId, window);
  const replayed = window.replayedInSend === true;

  const candidates: string[] = [];
  let truncated = false;
  try {
    let nextToken: string | undefined;
    let pages = 0;
    do {
      const page = await this.getClient().send(
        new ListUserPoolsCommand({ MaxResults: 60, ...(nextToken && { NextToken: nextToken }) })
      );
      for (const pool of page.UserPools ?? []) {
        if (
          pool.Id &&
          pool.Name === poolName &&
          isInsideWindow(pool.CreationDate, window) &&
          pool.Id !== returnedId &&
          !userPoolsCreatedByThisProcess.has(pool.Id)
        ) {
          candidates.push(pool.Id);
        }
      }
      nextToken = page.NextToken;
      pages++;
    } while (nextToken && pages < MAX_USER_POOL_LIST_PAGES);
    truncated = nextToken !== undefined;
  } catch (error) {
    const failure = describeAwsFailure(error);
    log.debug(`ListUserPools failed with: ${v(failure.detail)}`);
    log.warn(
      `${lead}, so Cognito may have created a user pool named ${v(poolName)} that no cdkd state records, and cdkd could not look for it (ListUserPools: ${failure.summary}). ${replayed ? 'Check' : 'Creating a new pool; check'} for a pool of that name created between ${since} and ${until}.`
    );
    return;
  }
  const incomplete = truncated
    ? ` The search was incomplete: the pool list was cut at ${MAX_USER_POOL_LIST_PAGES} pages.`
    : '';

  if (candidates.length === 0) {
    const line = `No listed user pool named ${v(poolName)} was created between ${since} and ${until}, where the ${replayed ? 'replayed' : 'earlier ambiguous'} CreateUserPool attempt for ${logicalId} ran.${incomplete}`;
    if (truncated) {
      log.warn(line);
    } else {
      log.debug(line);
    }
    return;
  }

  const shown = candidates.slice(0, MAX_REPORTED_ORPHAN_POOLS);
  const aws = pasteableAwsCommand(log.mask);
  const region = await this.regionArg(aws);
  const inspect = shown
    .map((id) => aws`aws cognito-idp describe-user-pool --user-pool-id ${id}${region}`.render())
    .join(' ; ');
  const deletion = shown
    .map((id) => aws`aws cognito-idp delete-user-pool --user-pool-id ${id}${region}`.render())
    .join(' ; ');
  log.warn(
    `${lead}, and Cognito may have created a pool then that no cdkd state records. ${candidates.length} user pool(s) named ${v(poolName)} were created between ${since} and ${until}: ${shown.join(', ')}${candidates.length > shown.length ? ', ...' : ''}. cdkd does not adopt or delete them: a pool name does not prove which deploy created it. ${replayed ? `The pool the create returned and the candidate(s) above are ALL named ${v(poolName)}` : `Creating a new pool now, so the new pool and the candidate(s) above will ALL be named ${v(poolName)}`} -- Cognito allows duplicate names. First inspect each candidate (its user count, creation date and tags): ${inspect}. Only after confirming a pool is this deploy's orphan and not another deploy's, delete it: ${deletion}.${incomplete}`
  );
}
