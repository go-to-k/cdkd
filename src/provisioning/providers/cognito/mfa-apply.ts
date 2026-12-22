import { describeUnsupportedMfaCombination } from './mfa-preflight.js';
import { ProvisioningError } from '../../../utils/error-handler.js';
import {
  type DeclaredMfaConfigurationKind,
  buildMfaConfigRequest,
  classifyDeclaredMfaConfiguration,
  hasMfaConfigProps,
  withoutIgnoredEmailOtpMessage,
  WEB_AUTHN_MULTI_FACTOR,
} from './mfa-request.js';
import { previousDeclaresMfaFactor, previousMfaOn } from './shared.js';
import type { SecretMasker, UpdateContext } from '../../../types/resource.js';
import {
  SetUserPoolMfaConfigCommand,
  type SetUserPoolMfaConfigCommandInput,
  GetUserPoolMfaConfigCommand,
  DescribeUserPoolCommand,
  type GetUserPoolMfaConfigCommandOutput,
  type WebAuthnConfigurationType,
} from '@aws-sdk/client-cognito-identity-provider';
import { safeStringify, describeAwsFailure } from '../../../utils/aws-failure-text.js';
import { pasteableAwsCommand } from '../../replacement-protection-advice.js';
import { safeMsg } from '../../../utils/display-safe.js';
import type { CognitoUserPoolProvider } from '../cognito-provider.js';
import {
  continueAfterDeadline,
  deadlineRetrySleep,
} from '../../../deployment/resource-deadline.js';

/** `.trim()` must match the fold in readDeclaredMfaConfiguration. */
export function warnOnBlankMfaConfiguration(this: CognitoUserPoolProvider, raw: unknown): void {
  if (typeof raw !== 'string' || raw.trim() !== '') return;
  this.logger.warn(
    `AWS::Cognito::UserPool MfaConfiguration is an empty string, which declares no MFA mode ` +
      `and is treated as absent -- a collapsed Fn::Join or an empty String parameter ` +
      `produces this shape. The pool deploys with the default MFA configuration instead; ` +
      `declare ON / OPTIONAL / OFF explicitly, or omit the property, to say which was meant.`
  );
}

export function assertMfaCombinationApplicable(
  this: CognitoUserPoolProvider,
  logicalId: string,
  resourceType: string,
  target: string,
  properties: Record<string, unknown>,
  declaredMfaConfiguration: string,
  liveFirstAuthFactors?: readonly string[]
): void {
  const reason = describeUnsupportedMfaCombination(
    properties,
    declaredMfaConfiguration,
    liveFirstAuthFactors
  );
  if (reason === undefined) return;
  throw new ProvisioningError(reason, resourceType, logicalId, target);
}

export async function applyMfaConfig(
  this: CognitoUserPoolProvider,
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
  const request = buildMfaConfigRequest(
    physicalId,
    properties,
    this.logger,
    declaredMfaConfiguration,
    options.maskSecrets ?? ((text) => text)
  );
  if (!request) return;

  await this.retryOnTransientControlPlane(
    () => this.getClient().send(new SetUserPoolMfaConfigCommand(request)),
    `SetUserPoolMfaConfig(${physicalId})`
  );

  // Report after the call, so a failed SetUserPoolMfaConfig never logs an OFF that did not happen.
  this.reportMfaConfigurationOff(physicalId, request, declaredMfaConfiguration, options);
}

export function reportMfaConfigurationOff(
  this: CognitoUserPoolProvider,
  physicalId: string,
  request: SetUserPoolMfaConfigCommandInput,
  declaredMfaConfiguration: string,
  options: {
    liveMfaConfiguration?: string;
    liveReadFailed?: boolean;
    declaredKind?: DeclaredMfaConfigurationKind;
  }
): void {
  if (declaredMfaConfiguration !== '' || request.MfaConfiguration !== 'OFF') return;

  // '' covers absent, blank and refused declarations; only `refused` emitted a shape-guard
  // warning.
  const kind = options.declaredKind ?? 'absent';
  const cause =
    kind === 'refused'
      ? `the declared MfaConfiguration was refused as malformed (see the warning above), so ` +
        `this update sent MfaConfiguration=OFF instead`
      : kind === 'blank'
        ? `the declared MfaConfiguration is blank, so it is treated as absent and this update ` +
          `sent MfaConfiguration=OFF`
        : `the template declares no MfaConfiguration, so this update sent ` +
          `MfaConfiguration=OFF (CloudFormation's own default)`;
  const remedy = (value: string) =>
    kind === 'absent'
      ? `Declare MfaConfiguration: ${value} in the template to keep it.`
      : `Repair MfaConfiguration to a literal ${value} to keep it.`;

  if (options.liveMfaConfiguration === 'ON' || options.liveMfaConfiguration === 'OPTIONAL') {
    this.logger.warn(
      `UserPool ${physicalId}: ${cause} to a pool whose live value was ` +
        `${options.liveMfaConfiguration} — SetUserPoolMfaConfig is a full replace, so MFA is ` +
        `now OFF. ${remedy(options.liveMfaConfiguration)}`
    );
    return;
  }

  if (options.liveReadFailed !== true) return;

  const declaredClause =
    kind === 'absent'
      ? `the template declares no MfaConfiguration`
      : `the declared MfaConfiguration could not be used`;
  this.logger.warn(
    `UserPool ${physicalId}: ${declaredClause}, so this update sent MfaConfiguration=OFF — ` +
      `and the pool's previous MFA setting could not be read, so cdkd cannot say whether that ` +
      `turned MFA off. Grant cognito-idp:GetUserPoolMfaConfig to the deploy role to have this ` +
      `reported precisely. ${remedy('ON or OPTIONAL')}`
  );
}

/**
 * UpdateUserPool resets some omitted members but keeps MfaConfiguration and Policies;
 * SetUserPoolMfaConfig is a full replace.
 */
export async function readLiveMfaConfiguration(
  this: CognitoUserPoolProvider,
  physicalId: string
): Promise<{ value?: string; failed: boolean }> {
  try {
    const live = await this.getClient().send(
      new GetUserPoolMfaConfigCommand({ UserPoolId: physicalId })
    );
    return live.MfaConfiguration !== undefined
      ? { value: live.MfaConfiguration, failed: false }
      : { failed: false };
  } catch (error) {
    // Debug only: the AWS message names the account, role and session.
    this.logger.debug(
      `GetUserPoolMfaConfig failed for UserPool ${physicalId} ` +
        `(${error instanceof Error ? safeStringify(error.name) : typeof error}): ` +
        `${describeAwsFailure(error).detail}`
    );
    return { failed: true };
  }
}

/** Fails open when the pool is unreadable. An absent list is AWS's default [PASSWORD]. */
export async function readLiveAllowedFirstAuthFactors(
  this: CognitoUserPoolProvider,
  physicalId: string
): Promise<readonly string[] | undefined> {
  try {
    const response = await this.retryOnTransientControlPlane(
      () => this.getClient().send(new DescribeUserPoolCommand({ UserPoolId: physicalId })),
      `DescribeUserPool(${physicalId}) before the MFA pre-flight`
    );
    const factors = response.UserPool?.Policies?.SignInPolicy?.AllowedFirstAuthFactors;
    return Array.isArray(factors) ? factors : [];
  } catch (error) {
    this.logger.debug(
      `DescribeUserPool failed for UserPool ${physicalId} before the MFA pre-flight ` +
        `(${error instanceof Error ? safeStringify(error.name) : typeof error}): ` +
        `${describeAwsFailure(error).detail}`
    );
    return undefined;
  }
}

/**
 * MFA goes first only when live is ON without MULTI_FACTOR_WITH_USER_VERIFICATION: UpdateUserPool
 * then refuses to add WEB_AUTHN.
 */
export async function readMfaFirstPrior(
  this: CognitoUserPoolProvider,
  physicalId: string
): Promise<GetUserPoolMfaConfigCommandOutput | undefined> {
  try {
    const live = await this.retryOnTransientControlPlane(
      () => this.getClient().send(new GetUserPoolMfaConfigCommand({ UserPoolId: physicalId })),
      `GetUserPoolMfaConfig(${physicalId}) for the call order`
    );
    return live.MfaConfiguration === 'ON' &&
      live.WebAuthnConfiguration?.FactorConfiguration !== WEB_AUTHN_MULTI_FACTOR
      ? live
      : undefined;
  } catch (error) {
    this.logger.debug(
      `GetUserPoolMfaConfig failed for UserPool ${physicalId} while choosing the call order ` +
        `(${error instanceof Error ? safeStringify(error.name) : typeof error}): ` +
        `${describeAwsFailure(error).detail}`
    );
    return undefined;
  }
}

/** Best effort: a failed restore must not replace the original error. */
export async function restoreMfaConfig(
  this: CognitoUserPoolProvider,
  physicalId: string,
  prior: GetUserPoolMfaConfigCommandOutput
): Promise<void> {
  // SetUserPoolMfaConfig is a full replace: add any new input member here too, or a restore resets
  // it.
  const request: SetUserPoolMfaConfigCommandInput = {
    UserPoolId: physicalId,
    ...(prior.MfaConfiguration !== undefined && { MfaConfiguration: prior.MfaConfiguration }),
    ...(prior.SmsMfaConfiguration !== undefined && {
      SmsMfaConfiguration: prior.SmsMfaConfiguration,
    }),
    ...(prior.SoftwareTokenMfaConfiguration !== undefined && {
      SoftwareTokenMfaConfiguration: prior.SoftwareTokenMfaConfiguration,
    }),
    ...(prior.EmailMfaConfiguration !== undefined && {
      EmailMfaConfiguration: prior.EmailMfaConfiguration,
    }),
    ...(prior.WebAuthnConfiguration !== undefined && {
      WebAuthnConfiguration: prior.WebAuthnConfiguration,
    }),
  };
  try {
    await continueAfterDeadline(() =>
      this.retryOnTransientControlPlane(
        () => this.getClient().send(new SetUserPoolMfaConfigCommand(request)),
        `SetUserPoolMfaConfig(${physicalId}) restore`
      )
    );
    this.logger.debug(`Restored the previous MFA configuration on UserPool ${physicalId}`);
  } catch (restoreError) {
    const aws = pasteableAwsCommand();
    const region = await this.regionArg(aws);
    this.logger.warn(
      `UserPool ${physicalId}: UpdateUserPool failed after SetUserPoolMfaConfig had already ` +
        `applied the new MFA configuration, and restoring the previous one also failed ` +
        `(${restoreError instanceof Error ? safeStringify(restoreError.name) : typeof restoreError}). The pool ` +
        `may now carry the NEW MFA configuration with its OLD sign-in policy; re-run the deploy, ` +
        `or check it with ${aws`aws cognito-idp get-user-pool-mfa-config --user-pool-id ${physicalId}${region}`.render()}.`
    );
    this.logger.debug(
      `MFA restore failure detail for UserPool ${physicalId}: ` +
        `${describeAwsFailure(restoreError).detail}`
    );
  }
}

/**
 * The default 3 attempts sleep only 1s + 2s; the Cognito SMS-role entry in
 * retryable-errors/patterns.ts depends on that.
 */
export async function retryOnTransientControlPlane<T>(
  this: CognitoUserPoolProvider,
  fn: () => Promise<T>,
  label: string,
  maxAttempts = 3
): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await fn();
    } catch (error) {
      // `.detail`, not `.summary`: the classifier matches AWS's own wording.
      const msg = describeAwsFailure(error).detail;
      const name = error instanceof Error ? error.name : '';
      const transient =
        name === 'ConcurrentModificationException' ||
        /concurrent modification|please retry|try again|in progress/i.test(msg);
      if (!transient || attempt >= maxAttempts) throw error;
      const delayMs = Math.min(1000 * 2 ** (attempt - 1), 4000);
      this.logger.debug(
        `Transient error on "${label}" (attempt ${attempt}/${maxAttempts}): ${msg} — retrying in ${delayMs}ms`
      );
      await deadlineRetrySleep(delayMs, error);
    }
  }
}

/**
 * UpdateUserPool keeps an omitted MfaConfiguration but CloudFormation turns it OFF; AWS refuses a
 * factor block beside OFF.
 */
export async function turnOffRemovedMfa(
  this: CognitoUserPoolProvider,
  logicalId: string,
  physicalId: string,
  previousMfaConfiguration: string,
  restoring = false
): Promise<void> {
  await this.resetMfaConfigOff(logicalId, physicalId, 'bare');
  this.logger.warn(
    restoring
      ? safeMsg`Cognito User Pool ${logicalId} (${physicalId}): cdkd turned MFA OFF (it was ` +
          safeMsg`${previousMfaConfiguration}), the setting observed before the failed deploy.`
      : safeMsg`Cognito User Pool ${logicalId} (${physicalId}): the template no longer declares ` +
          safeMsg`MfaConfiguration or an MFA factor, so cdkd turned MFA OFF (it was ` +
          safeMsg`${previousMfaConfiguration}), as CloudFormation does on the same edit. Declare ` +
          safeMsg`MfaConfiguration and EnabledMfas to keep MFA on.`
  );
}

/**
 * CloudFormation turns MFA OFF only if the previous template declared a factor; otherwise keep it,
 * except a rollback replay restoring an observed OFF.
 */
export function removedMfaToTurnOff(
  this: CognitoUserPoolProvider,
  logicalId: string,
  physicalId: string,
  properties: Record<string, unknown>,
  previousProperties: Record<string, unknown>,
  context: UpdateContext | undefined
): { level: string; restoring: boolean; kept: boolean } {
  if (
    classifyDeclaredMfaConfiguration(properties['MfaConfiguration']) !== 'absent' ||
    hasMfaConfigProps(properties)
  ) {
    return { level: '', restoring: false, kept: false };
  }
  const previous = withoutIgnoredEmailOtpMessage(previousProperties);
  const level = previousMfaOn(previous);
  if (level === '' || previousDeclaresMfaFactor(previous)) {
    return { level, restoring: false, kept: false };
  }
  if (
    context?.replayingState === true &&
    context.restoredObservedProperties?.['MfaConfiguration'] === 'OFF'
  ) {
    return { level, restoring: true, kept: false };
  }
  if (context?.replayingState === true) {
    this.logger.warn(
      safeMsg`Cognito User Pool ${logicalId} (${physicalId}): the restored record observed no ` +
        safeMsg`MfaConfiguration OFF before the failed deploy, so the rollback leaves it and the ` +
        safeMsg`pool keeps MFA ${level}. If MFA was off before, turn it off with ` +
        safeMsg`SetUserPoolMfaConfig (MfaConfiguration OFF) on this pool, in its region.`
    );
  } else {
    this.logger.warn(
      safeMsg`Cognito User Pool ${logicalId} (${physicalId}): the template no longer declares ` +
        safeMsg`MfaConfiguration, and with no MFA factor declared before, the pool keeps MFA ` +
        safeMsg`${level}, as CloudFormation does on the same edit. To turn MFA off, declare ` +
        safeMsg`MfaConfiguration: OFF.`
    );
  }
  // A factor sent for a lone email-OTP message stays: the factor reset would send OFF.
  if (previous !== previousProperties) {
    this.logger.warn(
      safeMsg`Cognito User Pool ${logicalId} (${physicalId}): an email-OTP factor an earlier ` +
        safeMsg`cdkd release enabled from the removed email message stays on the pool.`
    );
  }
  // The caller must send no factor reset either: its OFF would turn MFA off.
  return { level: '', restoring: false, kept: true };
}

/**
 * A bare OFF wipes WebAuthnConfiguration, so carry the live one. On read failure 'bare' still
 * sends OFF; 'skip' sends nothing.
 */
export async function resetMfaConfigOff(
  this: CognitoUserPoolProvider,
  logicalId: string,
  physicalId: string,
  onReadFailure: 'bare' | 'skip'
): Promise<boolean> {
  let webAuthn: WebAuthnConfigurationType | undefined;
  try {
    const live = await this.retryOnTransientControlPlane(
      () => this.getClient().send(new GetUserPoolMfaConfigCommand({ UserPoolId: physicalId })),
      `GetUserPoolMfaConfig(${physicalId}) before the MFA reset`
    );
    webAuthn = live.WebAuthnConfiguration;
  } catch (error) {
    this.logger.debug(
      safeMsg`GetUserPoolMfaConfig failed for UserPool ${physicalId} before the MFA reset ` +
        safeMsg`(${error instanceof Error ? error.name : typeof error}): ` +
        safeMsg`${describeAwsFailure(error).detail}`
    );
    const aws = pasteableAwsCommand();
    const region = await this.regionArg(aws);
    if (onReadFailure === 'bare') {
      this.logger.warn(
        safeMsg`Cognito User Pool ${logicalId} (${physicalId}): cdkd could not read the pool's ` +
          safeMsg`MFA configuration, so turning MFA OFF could not carry a WebAuthn (passkey) ` +
          safeMsg`configuration the pool may hold; check it with ${aws`aws cognito-idp get-user-pool-mfa-config --user-pool-id ${physicalId}${region}`.render()}.`
      );
    } else {
      this.logger.warn(
        safeMsg`Cognito User Pool ${logicalId} (${physicalId}): cdkd could not read the pool's ` +
          safeMsg`MFA configuration, so it did not reset the removed MFA factors (the reset would ` +
          safeMsg`also drop a WebAuthn configuration it could not see). A removed factor such as ` +
          safeMsg`the software token may still be enabled; check it with ${aws`aws cognito-idp get-user-pool-mfa-config --user-pool-id ${physicalId}${region}`.render()}.`
      );
      return false;
    }
  }
  const carriedFields =
    webAuthn === undefined
      ? {}
      : {
          ...(webAuthn.RelyingPartyId !== undefined && { RelyingPartyId: webAuthn.RelyingPartyId }),
          ...(webAuthn.UserVerification !== undefined && {
            UserVerification: webAuthn.UserVerification,
          }),
          ...(webAuthn.FactorConfiguration !== undefined && {
            FactorConfiguration: webAuthn.FactorConfiguration,
          }),
        };
  await this.retryOnTransientControlPlane(
    () =>
      this.getClient().send(
        new SetUserPoolMfaConfigCommand({
          UserPoolId: physicalId,
          MfaConfiguration: 'OFF',
          // Never send an empty block: `{}` is untested on this API.
          ...(Object.keys(carriedFields).length > 0 && { WebAuthnConfiguration: carriedFields }),
        })
      ),
    `SetUserPoolMfaConfig(${physicalId})`
  );
  return true;
}
