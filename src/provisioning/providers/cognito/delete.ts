import { markDeleteChangedNothing } from '../../delete-started.js';
import { type DeleteContext, assertRegionMatch } from '../../region-check.js';
import {
  type ProtectionFlipRecord,
  deleteWithProtectionCompensation,
  protectionFlipKey,
  userPoolProtectionSite,
  observeThenDisableProtection,
} from '../deletion-protection-compensation.js';
import {
  type UserPoolType,
  DescribeUserPoolCommand,
  UpdateUserPoolCommand,
  InvalidParameterException,
  ResourceNotFoundException,
  DeleteUserPoolCommand,
  type DeletionProtectionType,
} from '@aws-sdk/client-cognito-identity-provider';
import {
  reportKind,
  echoesDeveloperEmail,
  EMAIL_RESET_CLAUSE,
  isRefusedEcho,
  echoesCustomerManagedKey,
  bareFlipResets,
  isTransientCognitoFailure,
  userPoolDeletionProtectionUpdate,
  EMAIL_RESET_BEFORE_DELETE_CLAUSE,
  sentWithoutEmail,
  isAmbiguousWriteFailure,
  echoesUnusedAccountValidityDays,
  isUnusedAccountValidityRefusal,
} from './shared.js';
import { maskerOrIdentity, type MaskerFn } from '../../masked-retry-logger.js';
import { safeMsg } from '../../../utils/display-safe.js';
import {
  describeAwsFailure,
  safeStringify,
  isAwsAuthoredFailure,
} from '../../../utils/aws-failure-text.js';
import { ProvisioningError } from '../../../utils/error-handler.js';
import { markNotGone } from '../../not-gone.js';
import type { CognitoUserPoolProvider } from '../cognito-provider.js';

export async function deleteImpl(
  this: CognitoUserPoolProvider,
  logicalId: string,
  physicalId: string,
  resourceType: string,
  _properties?: Record<string, unknown>,
  context?: DeleteContext
): Promise<void> {
  let flipRecord: ProtectionFlipRecord | undefined;
  await deleteWithProtectionCompensation({
    registry: this.protectionFlips,
    key: protectionFlipKey(resourceType, physicalId, context?.expectedRegion),
    run: (flip) => {
      flipRecord = flip;
      return this.deleteOnce(logicalId, physicalId, resourceType, context, flip);
    },
    compensation: {
      logicalId,
      physicalId,
      logger: this.logger,
      mask: context?.maskSecrets,
      site: userPoolProtectionSite(physicalId, context?.expectedRegion),
      // Always echo, even if the read says ACTIVE (reads lag). A bare write resets settings: use
      // it only if they are already reset and the echo is refused.
      reEnable: async () => {
        const bareFlip = flipRecord ? this.preFlipPools.get(flipRecord) : undefined;
        let pool: UserPoolType | undefined;
        try {
          pool = (
            await this.getClient().send(new DescribeUserPoolCommand({ UserPoolId: physicalId }))
          ).UserPool;
        } catch (readError) {
          if (bareFlip)
            this.reportSettingsResetByBareFlip(
              physicalId,
              bareFlip.pool,
              reportKind(bareFlip),
              maskerOrIdentity(context?.maskSecrets)
            );
          throw readError;
        }
        if (!pool) {
          if (bareFlip)
            this.reportSettingsResetByBareFlip(
              physicalId,
              bareFlip.pool,
              reportKind(bareFlip),
              maskerOrIdentity(context?.maskSecrets)
            );
          throw new Error(`DescribeUserPool returned no pool for ${physicalId}`);
        }
        if (bareFlip && pool.DeletionProtection !== 'ACTIVE') bareFlip.ambiguous = false;
        const resetConfirmed = bareFlip !== undefined && !bareFlip.ambiguous;
        if (bareFlip)
          this.reportSettingsResetByBareFlip(
            physicalId,
            bareFlip.pool,
            reportKind(bareFlip),
            maskerOrIdentity(context?.maskSecrets)
          );
        if (
          flipRecord &&
          this.emailOmittedFlips.has(flipRecord) &&
          !echoesDeveloperEmail(pool) &&
          !(bareFlip && echoesDeveloperEmail(bareFlip.pool))
        ) {
          this.logger.error(
            safeMsg`Cognito User Pool ${physicalId} is LIVE with its SES email configuration reset: ` +
              safeMsg`--remove-protection turned DeletionProtection off with an UpdateUserPool that left ` +
              safeMsg`out its DEVELOPER EmailConfiguration (sending it was refused), and the delete then ` +
              safeMsg`failed. The pool's email configuration was ${EMAIL_RESET_CLAUSE}`
          );
        }
        const bareLicensed = resetConfirmed && bareFlip.echoedSince !== true;
        const readOn = pool.DeletionProtection === 'ACTIVE';
        try {
          // A write without the SES sender resets it: not worth it when the guard reads ON, unless
          // already definitely reset.
          const emailAlreadyReset =
            flipRecord !== undefined && this.emailOmittedFlips.get(flipRecord) === 'definite';
          await this.sendEchoedDeletionProtection(physicalId, pool, 'ACTIVE', {
            emailFallback: !readOn || emailAlreadyReset,
            mask: maskerOrIdentity(context?.maskSecrets),
          });
        } catch (echoError) {
          let failure: unknown = echoError;
          if (bareLicensed && isRefusedEcho(echoError)) {
            try {
              await this.getClient().send(
                new UpdateUserPoolCommand({
                  UserPoolId: physicalId,
                  DeletionProtection: 'ACTIVE',
                })
              );
              return readOn ? 'already-on' : undefined;
            } catch (bareError) {
              failure = bareError;
            }
          }
          if (readOn && !(failure instanceof ResourceNotFoundException)) {
            const mask = maskerOrIdentity(context?.maskSecrets);
            this.logger.debug(
              mask(
                safeMsg`Writing DeletionProtection back on ${mask(physicalId)} failed: ${mask(describeAwsFailure(failure).detail)}`
              )
            );
            return 'read-on-write-failed';
          }
          throw failure;
        }
        return readOn ? 'already-on' : undefined;
      },
    },
  });
}

/** Mask the values: a template-authored ARN can come from a dynamic reference. */
export function reportSettingsResetByBareFlip(
  this: CognitoUserPoolProvider,
  physicalId: string,
  before: UserPoolType,
  kind: 'reset' | 'earlier' | 'unclear',
  mask: MaskerFn
): void {
  const held: string[] = [];
  const adminOnly = before.AdminCreateUserConfig?.AllowAdminCreateUserOnly;
  if (adminOnly !== undefined) held.push(`AllowAdminCreateUserOnly=${String(adminOnly)}`);
  const lambdaConfig = (before.LambdaConfig ?? {}) as Record<string, unknown>;
  for (const [trigger, value] of Object.entries(lambdaConfig)) {
    // Skip KMSKeyID (not a trigger) and a legacy trigger key whose *Config form is present (same
    // slot).
    if (trigger === 'KMSKeyID') continue;
    if (lambdaConfig[`${trigger}Config`] !== undefined) continue;
    const arn =
      typeof value === 'string'
        ? value
        : value && typeof value === 'object' && 'LambdaArn' in value
          ? String((value as { LambdaArn?: unknown }).LambdaArn)
          : undefined;
    if (arn) held.push(`LambdaConfig.${trigger}=${arn}`);
  }
  const mode = before.UserPoolAddOns?.AdvancedSecurityMode;
  if (mode) held.push(`AdvancedSecurityMode=${mode}`);
  // Name only the sending account: SourceArn embeds an email address.
  if (echoesDeveloperEmail(before))
    held.push('EmailConfiguration.EmailSendingAccount=DEVELOPER (SES)');
  if (echoesCustomerManagedKey(before)) {
    held.push(`KeyConfiguration.KmsKeyArn=${String(before.KeyConfiguration?.KmsKeyArn)}`);
  }
  const heldText =
    held.length > 0 ? held.map((entry) => mask(entry)).join(', ') : 'none of these settings';
  const what = bareFlipResets(before);
  const state =
    kind === 'unclear'
      ? safeMsg`is LIVE and its ${what} MAY have been reset: ` +
        safeMsg`--remove-protection sent UpdateUserPool with DeletionProtection alone (the pool's own ` +
        safeMsg`configuration was refused) and got no clear answer, and the delete then failed. Check it ` +
        safeMsg`with aws cognito-idp describe-user-pool.`
      : kind === 'earlier'
        ? safeMsg`is LIVE; its ${what} were reset by an ` +
          safeMsg`earlier UpdateUserPool that --remove-protection sent with DeletionProtection alone (the ` +
          safeMsg`pool's own configuration was refused); they may have been restored since. Check it with ` +
          safeMsg`aws cognito-idp describe-user-pool.`
        : safeMsg`is LIVE with its ${what} reset: ` +
          safeMsg`--remove-protection had to turn DeletionProtection off with UpdateUserPool alone (the ` +
          safeMsg`pool's own configuration was refused), and the delete then failed.`;
  this.logger.error(
    mask(
      safeMsg`Cognito User Pool ${physicalId} ` +
        state +
        safeMsg` Before that write the pool held: ${heldText}. Put them back with ` +
        safeMsg`aws cognito-idp update-user-pool, sending the pool's complete configuration -- a ` +
        safeMsg`cdkd deploy will NOT restore them, because its recorded properties still match the template.`
    )
  );
}

export async function deleteOnce(
  this: CognitoUserPoolProvider,
  logicalId: string,
  physicalId: string,
  resourceType: string,
  context: DeleteContext | undefined,
  flip: ProtectionFlipRecord
): Promise<void> {
  this.logger.debug(`Deleting Cognito User Pool ${logicalId}: ${physicalId}`);

  try {
    if (context?.removeProtection === true) {
      // Read the live flag, not state; restore only a guard observed on. Never flip an unreadable
      // pool: the bare write resets settings.
      let observed: string | undefined;
      let observedPool: UserPoolType | undefined;
      let observeError: unknown;
      let transientReadError: unknown;
      try {
        await observeThenDisableProtection({
          flip,
          logger: this.logger,
          physicalId,
          mask: context?.maskSecrets,
          guardName: 'DeletionProtection',
          observe: async () => {
            const describeResponse = await this.getClient()
              .send(new DescribeUserPoolCommand({ UserPoolId: physicalId }))
              .catch((error: unknown) => {
                observeError = error;
                throw error;
              });
            observedPool = describeResponse.UserPool;
            observed = observedPool?.DeletionProtection;
            return observed === 'ACTIVE';
          },
          disable: async () => {
            if (observed !== undefined && observed !== 'ACTIVE') {
              const earlier = this.preFlipPools.get(flip);
              if (earlier?.ambiguous) earlier.ambiguous = false;
              return;
            }
            if (!observedPool) {
              if (observeError instanceof ResourceNotFoundException) return;
              if (observeError !== undefined && isTransientCognitoFailure(observeError)) {
                transientReadError = observeError;
                return;
              }
              const reason =
                observeError === undefined
                  ? 'DescribeUserPool returned no pool'
                  : maskerOrIdentity(context?.maskSecrets)(
                      describeAwsFailure(observeError).summary
                    );
              this.logger.warn(
                safeMsg`Cognito User Pool ${physicalId}: DeletionProtection was left on, because ` +
                  safeMsg`the pool could not be read first (${reason}) and turning it off without ` +
                  safeMsg`that read resets the pool's self sign-up, Lambda triggers and advanced ` +
                  safeMsg`security. The delete will be refused while it is on; re-run once the pool ` +
                  safeMsg`can be read (cognito-idp:DescribeUserPool is the permission it needs).`
              );
              return;
            }
            this.logger.debug(
              `Disabling DeletionProtection on Cognito User Pool ${physicalId} before deletion (--remove-protection)`
            );
            await this.disableUserPoolDeletionProtection(
              physicalId,
              observedPool,
              flip,
              maskerOrIdentity(context?.maskSecrets)
            );
          },
        });
      } catch (flipError) {
        if (isTransientCognitoFailure(flipError)) throw flipError;
        this.logger.debug(
          maskerOrIdentity(context?.maskSecrets)(
            `Could not disable DeletionProtection for ${physicalId}: ${describeAwsFailure(flipError).detail}`
          )
        );
      }
      if (transientReadError !== undefined) throw transientReadError;
    }

    await this.getClient().send(new DeleteUserPoolCommand({ UserPoolId: physicalId }));
    flip.deleteAccepted = true;
    this.logger.debug(`Successfully deleted Cognito User Pool ${logicalId}`);
  } catch (error) {
    if (error instanceof ResourceNotFoundException) {
      const clientRegion = await this.getClient().config.region();
      assertRegionMatch(clientRegion, context?.expectedRegion, resourceType, logicalId, physicalId);
      this.logger.debug(`Cognito User Pool ${physicalId} does not exist, skipping deletion`);
      return;
    }
    const cause = error instanceof Error ? error : undefined;
    const domainAdvice = await attachedDomainAdvice.call(
      this,
      physicalId,
      error,
      maskerOrIdentity(context?.maskSecrets)
    );
    const thrown = this.wrapCaughtError(
      context?.maskSecrets,
      error,
      (text) =>
        new ProvisioningError(
          `Failed to delete Cognito User Pool ${logicalId}: ${text}${domainAdvice}`,
          resourceType,
          logicalId,
          physicalId,
          cause
        )
    );
    if (domainAdvice !== '') markDeleteChangedNothing(thrown);
    // Only the typed not-found means the pool is gone; delete classifiers would read a NotFound
    // class name in the message as already deleted.
    throw error instanceof Error && error.name.includes('NotFound') ? markNotGone(thrown) : thrown;
  }
}

/** AWS refuses to delete a pool that has a domain with a bare InvalidParameterException. */
async function attachedDomainAdvice(
  this: CognitoUserPoolProvider,
  physicalId: string,
  error: unknown,
  mask: MaskerFn
): Promise<string> {
  if (!(error instanceof InvalidParameterException)) return '';
  try {
    const { UserPool: pool } = await this.getClient().send(
      new DescribeUserPoolCommand({ UserPoolId: physicalId })
    );
    const domains = [pool?.Domain, pool?.CustomDomain]
      .filter((domain): domain is string => typeof domain === 'string' && domain !== '')
      .map((domain) => mask(domain));
    if (domains.length === 0) return '';
    return (
      safeMsg` The pool still has the domain ${domains.join(', ')}, and AWS does not delete a pool ` +
      `that has one. Remove the domain first: to replace the pool, take the domain out of the app ` +
      `and deploy, replace the pool, then add the domain back.`
    );
  } catch {
    return '';
  }
}

/** A re-send without the DEVELOPER EmailConfiguration resets it to COGNITO_DEFAULT. */
export async function sendEchoedDeletionProtection(
  this: CognitoUserPoolProvider,
  physicalId: string,
  pool: UserPoolType,
  value: DeletionProtectionType,
  opts: { readonly emailFallback?: boolean; readonly mask?: MaskerFn } = {}
): Promise<'echoed' | 'without-email'> {
  const mask = maskerOrIdentity(opts.mask);
  let withoutUnusedAccountValidityDays = false;
  const echo = async (withoutDeveloperEmail: boolean): Promise<void> => {
    const build = (): UpdateUserPoolCommand =>
      new UpdateUserPoolCommand(
        userPoolDeletionProtectionUpdate(physicalId, pool, value, {
          withoutDeveloperEmail,
          withoutUnusedAccountValidityDays,
        })
      );
    try {
      await this.getClient().send(build());
    } catch (error) {
      if (
        withoutUnusedAccountValidityDays ||
        !echoesUnusedAccountValidityDays(pool) ||
        !isUnusedAccountValidityRefusal(error)
      ) {
        throw error;
      }
      this.logger.debug(
        safeMsg`UpdateUserPool refused the deprecated UnusedAccountValidityDays of ${mask(physicalId)}; ` +
          safeMsg`re-sending without it (the pool's PasswordPolicy holds the value)`
      );
      withoutUnusedAccountValidityDays = true;
      await this.getClient().send(build());
    }
  };
  try {
    await echo(false);
    return 'echoed';
  } catch (echoError) {
    if (!echoesDeveloperEmail(pool) || !isRefusedEcho(echoError)) throw echoError;
    if (opts.emailFallback === false) throw echoError;
    const resetClause = value === 'ACTIVE' ? EMAIL_RESET_CLAUSE : EMAIL_RESET_BEFORE_DELETE_CLAUSE;
    this.logger.debug(
      safeMsg`UpdateUserPool refused the SES EmailConfiguration of ${mask(physicalId)}: ${mask(describeAwsFailure(echoError).summary)}`
    );
    try {
      await echo(true);
    } catch (resendError) {
      if (typeof resendError === 'object' && resendError !== null) {
        sentWithoutEmail.add(resendError);
      }
      if (
        isAmbiguousWriteFailure(resendError) &&
        (value === 'ACTIVE' || isTransientCognitoFailure(resendError))
      ) {
        this.logger.warn(
          safeMsg`Cognito User Pool ${physicalId}: UpdateUserPool refused the write carrying the ` +
            safeMsg`pool's SES EmailConfiguration (${mask(describeAwsFailure(echoError).summary)}), and the ` +
            safeMsg`write re-sent without it answered ${mask(describeAwsFailure(resendError).summary)}. If ` +
            safeMsg`that write landed, the pool's email configuration was ${resetClause}`
        );
      }
      throw resendError;
    }
    this.logger.warn(
      safeMsg`Cognito User Pool ${physicalId}: UpdateUserPool refused the write (possibly the ` +
        safeMsg`pool's SES EmailConfiguration, ${mask(describeAwsFailure(echoError).summary)}), so ` +
        safeMsg`DeletionProtection was set to ${value} with the pool's other settings but without ` +
        safeMsg`that EmailConfiguration. The pool's email configuration was ${resetClause}`
    );
    return 'without-email';
  }
}

/**
 * UpdateUserPool resets omitted members, so fall back to the bare flip only when AWS refuses the
 * echo on validation.
 */
export async function disableUserPoolDeletionProtection(
  this: CognitoUserPoolProvider,
  physicalId: string,
  pool: UserPoolType,
  flip: ProtectionFlipRecord,
  mask: MaskerFn
): Promise<void> {
  // ACTIVE proves an earlier ambiguous bare write did not land: forget it, or a later INACTIVE
  // read falsely proves a reset.
  if (this.preFlipPools.get(flip)?.ambiguous) this.preFlipPools.delete(flip);
  const observedOn = pool.DeletionProtection === 'ACTIVE';
  try {
    const sent = await this.sendEchoedDeletionProtection(physicalId, pool, 'INACTIVE', { mask });
    if (sent === 'without-email') this.emailOmittedFlips.set(flip, 'definite');
    else if (echoesDeveloperEmail(pool)) this.emailOmittedFlips.delete(flip);
    const earlier = this.preFlipPools.get(flip);
    if (earlier) earlier.echoedSince = true;
    return;
  } catch (echoError) {
    if (echoError instanceof ResourceNotFoundException) throw echoError;
    if (
      typeof echoError === 'object' &&
      echoError !== null &&
      sentWithoutEmail.has(echoError) &&
      isAmbiguousWriteFailure(echoError) &&
      !this.emailOmittedFlips.has(flip)
    ) {
      this.emailOmittedFlips.set(flip, 'ambiguous');
    }
    if (observedOn && isAmbiguousWriteFailure(echoError)) flip.flippedOffByThisRun = true;
    if (isTransientCognitoFailure(echoError)) throw echoError;
    if (!isRefusedEcho(echoError)) {
      this.warnGuardLeftOn(physicalId, pool, mask, echoError);
      throw echoError;
    }
    try {
      await this.getClient().send(
        new UpdateUserPoolCommand({ UserPoolId: physicalId, DeletionProtection: 'INACTIVE' })
      );
    } catch (bareError) {
      if (bareError instanceof ResourceNotFoundException) throw bareError;
      if (isAmbiguousWriteFailure(bareError)) {
        if (observedOn) flip.flippedOffByThisRun = true;
        if (!this.preFlipPools.has(flip)) this.preFlipPools.set(flip, { pool, ambiguous: true });
      }
      if (isTransientCognitoFailure(bareError)) {
        if (isAmbiguousWriteFailure(bareError)) {
          this.logger.warn(
            safeMsg`Cognito User Pool ${physicalId}: UpdateUserPool with DeletionProtection alone ` +
              safeMsg`(the pool's own configuration was refused) answered ${mask(describeAwsFailure(bareError).summary)}; ` +
              safeMsg`if that write landed, the pool's ${bareFlipResets(pool)} were reset. Retrying the delete.`
          );
        }
        throw bareError;
      }
      this.warnGuardLeftOn(physicalId, pool, mask, bareError, echoError);
      throw bareError;
    }
    const kept = this.preFlipPools.get(flip);
    if (!kept) this.preFlipPools.set(flip, { pool, ambiguous: false });
    else {
      kept.ambiguous = false;
      kept.echoedSince = false;
    }
    this.logger.debug(
      mask(
        safeMsg`UpdateUserPool refused the echoed configuration of ${mask(physicalId)}: ${mask(describeAwsFailure(echoError).detail)}`
      )
    );
    this.logger.warn(
      safeMsg`Cognito User Pool ${physicalId}: UpdateUserPool refused the pool's own configuration ` +
        safeMsg`echoed back (${mask(describeAwsFailure(echoError).summary)}), so DeletionProtection was ` +
        safeMsg`turned off alone. That write resets the settings it omits -- ${bareFlipResets(pool)} ` +
        safeMsg`among them -- which stays that way if the delete fails.`
    );
  }
}

export function warnGuardLeftOn(
  this: CognitoUserPoolProvider,
  physicalId: string,
  pool: UserPoolType,
  mask: MaskerFn,
  error: unknown,
  echoError?: unknown
): void {
  const name =
    typeof error === 'object' && error !== null
      ? safeStringify((error as { name?: unknown }).name)
      : '';
  const accessHint = /AccessDenied|NotAuthorized|Unauthorized/.test(name)
    ? ' The caller needs cognito-idp:UpdateUserPool.'
    : '';
  const echoClause =
    echoError === undefined
      ? ''
      : safeMsg`; the pool's own settings sent back were refused first (${mask(describeAwsFailure(echoError).summary)})`;
  this.logger.debug(
    mask(
      safeMsg`UpdateUserPool did not turn DeletionProtection off on ${mask(physicalId)}: ${mask(describeAwsFailure(error).detail)}`
    )
  );
  const refused = error instanceof Error && isAwsAuthoredFailure(error);
  this.logger.warn(
    refused
      ? safeMsg`Cognito User Pool ${physicalId}: DeletionProtection was left on, because UpdateUserPool ` +
          safeMsg`refused to turn it off (${mask(describeAwsFailure(error).summary)})` +
          echoClause +
          safeMsg`. The delete will be refused while it is on.${accessHint}`
      : safeMsg`Cognito User Pool ${physicalId}: UpdateUserPool failed without an answer from AWS ` +
          safeMsg`(${mask(describeAwsFailure(error).summary)})` +
          echoClause +
          (echoError === undefined
            ? typeof error === 'object' && error !== null && sentWithoutEmail.has(error)
              ? safeMsg`, so whether DeletionProtection was turned off is unknown. Its other settings were ` +
                safeMsg`not reset, except the SES EmailConfiguration, which that write omitted: if it ` +
                safeMsg`landed, the pool's email configuration was ${EMAIL_RESET_BEFORE_DELETE_CLAUSE}`
              : safeMsg`, so whether DeletionProtection was turned off is unknown. Its other settings were ` +
                safeMsg`not reset.`
            : safeMsg`, so whether DeletionProtection was turned off ALONE is unknown; if it was, the ` +
              safeMsg`pool's ${bareFlipResets(pool)} were reset.`) +
          safeMsg` If the delete then fails, cdkd turns the guard back on. Check the pool with ` +
          safeMsg`aws cognito-idp describe-user-pool.`
  );
}
