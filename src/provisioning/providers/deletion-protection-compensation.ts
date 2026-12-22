/**
 * Restores a `--remove-protection` flip after a terminal delete failure. Never annotate the thrown
 * error: retries match its message.
 */

import { describeAwsFailure } from '../../utils/aws-failure-text.js';
import { safeMsg } from '../../utils/display-safe.js';
import type { Logger } from '../../types/config.js';
import { maskerOrIdentity, type MaskerFn } from '../masked-retry-logger.js';
import { pasteableAwsCommand } from '../replacement-protection-advice.js';
import {
  ProtectionFlipRegistry,
  PROTECTION_FLIP_REUSE_WINDOW_MS,
  isTerminalDeleteFailure,
  type ProtectionFlipRecord,
} from './deletion-protection-compensation/flip-record.js';
import { continueAfterDeadline } from '../../deployment/resource-deadline.js';

export type { ProtectionFlipRecord } from './deletion-protection-compensation/flip-record.js';
export {
  ProtectionFlipRegistry,
  protectionFlipKey,
  PROTECTION_FLIP_REUSE_WINDOW_MS,
  runDeleteAttempt,
  isTerminalDeleteFailure,
} from './deletion-protection-compensation/flip-record.js';
export type {
  FlipSettleReading,
  FlipSettleOptions,
} from './deletion-protection-compensation/final-snapshot-wait.js';
export {
  PROTECTION_FLIP_RETRY_WAIT_MS,
  FINAL_SNAPSHOT_SETTLE_WAIT_MS,
  FINAL_SNAPSHOT_COMPENSATION_MARGIN_MS,
  FLIP_TRANSITION_GRACE_MS,
  isProceedDbStatus,
  isTerminalDbStatus,
  isTerminalDbWaitStatus,
  waitForFlipToSettleBeforeFinalSnapshot,
  isFinalSnapshotNotAvailableRefusal,
  deleteAfterProtectionFlipWithFinalSnapshot,
} from './deletion-protection-compensation/final-snapshot-wait.js';

/** On `failed` cdkd still owes the re-enable, so keep the flip record for a later delete. */
export type ProtectionCompensationOutcome = 'not-applicable' | 'restored' | 'failed';

export interface ProtectionGuardSite {
  readonly subject: string;
  readonly guardName: string;
  readonly noun: string;
  readonly isNotFound: (error: unknown) => boolean;
  /** Must not claim the resource is gone: on a region mismatch it can be live elsewhere. */
  readonly notFoundMeaning: string;
  readonly commands: () => {
    readonly check: string;
    readonly restoreAfterNotFound: string;
    readonly restoreLive: string;
  };
  readonly restoreCaveat?: string;
}

export function rdsFamilyProtectionSite(opts: {
  readonly cliService: 'rds' | 'docdb' | 'neptune';
  readonly serviceLabel: string;
  readonly kind: 'cluster' | 'instance';
  readonly physicalId: string;
  readonly region: string | undefined;
  readonly notFoundFault: string;
  readonly isNotFound: (error: unknown) => boolean;
}): ProtectionGuardSite {
  const subject = `${opts.serviceLabel} ${opts.kind === 'cluster' ? 'DBCluster' : 'DBInstance'}`;
  return {
    subject,
    guardName: 'DeletionProtection',
    noun: opts.kind,
    isNotFound: opts.isNotFound,
    notFoundMeaning:
      `${opts.serviceLabel} answered ${opts.notFoundFault}. That most commonly means the ` +
      `${opts.kind} is gone, and it can also mean it is not in this region or account.`,
    commands: () => {
      const aws = pasteableAwsCommand();
      const regionArg = opts.region ? aws` --region ${opts.region}` : aws``;
      const id = opts.physicalId;
      const svc = opts.cliService;
      // The service is a cdkd literal from a closed union, so it is spliced as a nested fragment,
      // not quoted.
      const service = svc === 'rds' ? aws`rds` : svc === 'docdb' ? aws`docdb` : aws`neptune`;
      const check =
        opts.kind === 'cluster'
          ? aws`aws ${service} describe-db-clusters --db-cluster-identifier ${id}${regionArg}`
          : aws`aws ${service} describe-db-instances --db-instance-identifier ${id}${regionArg}`;
      const restore =
        opts.kind === 'cluster'
          ? aws`aws ${service} modify-db-cluster --db-cluster-identifier ${id}${regionArg} --deletion-protection --apply-immediately`
          : aws`aws ${service} modify-db-instance --db-instance-identifier ${id}${regionArg} --deletion-protection --apply-immediately`;
      return {
        check: check.render(),
        restoreAfterNotFound: restore.render(),
        restoreLive: restore.render(),
      };
    },
  };
}

function isResourceNotFoundException(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    (error as { name?: unknown }).name === 'ResourceNotFoundException'
  );
}

export function logGroupProtectionSite(
  physicalId: string,
  region: string | undefined
): ProtectionGuardSite {
  return {
    subject: 'Log group',
    guardName: 'DeletionProtectionEnabled',
    noun: 'log group',
    isNotFound: isResourceNotFoundException,
    notFoundMeaning:
      'CloudWatch Logs answered ResourceNotFoundException. That most commonly means the ' +
      'log group is gone, and it can also mean it is not in this region or account.',
    commands: () => {
      const aws = pasteableAwsCommand();
      const regionArg = region ? aws` --region ${region}` : aws``;
      const restore = aws`aws logs put-log-group-deletion-protection --log-group-identifier ${physicalId}${regionArg} --deletion-protection-enabled`;
      return {
        check:
          aws`aws logs describe-log-groups --log-group-identifiers ${physicalId}${regionArg}`.render(),
        restoreAfterNotFound: restore.render(),
        restoreLive: restore.render(),
      };
    },
  };
}

/**
 * The restore command needs the caveat: `UpdateUserPool` resets omitted members such as
 * `AutoVerifiedAttributes`.
 */
export function userPoolProtectionSite(
  physicalId: string,
  region: string | undefined
): ProtectionGuardSite {
  return {
    subject: 'Cognito User Pool',
    guardName: 'DeletionProtection',
    noun: 'user pool',
    isNotFound: isResourceNotFoundException,
    notFoundMeaning:
      'Cognito answered ResourceNotFoundException. That most commonly means the user pool ' +
      'is gone, and it can also mean it is not in this region or account.',
    commands: () => {
      const aws = pasteableAwsCommand();
      const regionArg = region ? aws` --region ${region}` : aws``;
      const restore = aws`aws cognito-idp update-user-pool --user-pool-id ${physicalId}${regionArg} --deletion-protection ACTIVE`;
      return {
        check:
          aws`aws cognito-idp describe-user-pool --user-pool-id ${physicalId}${regionArg}`.render(),
        restoreAfterNotFound: restore.render(),
        restoreLive: restore.render(),
      };
    },
    restoreCaveat:
      'Note UpdateUserPool resets some members a call omits (self sign-up, Lambda triggers, advanced security, AutoVerifiedAttributes and a customer-managed KeyConfiguration among them), ' +
      'so send your complete pool configuration alongside that flag rather than the flag alone.',
  };
}

export interface ProtectionFlipCompensationOptions {
  readonly flip: ProtectionFlipRecord;
  readonly error: unknown;
  readonly logicalId: string;
  readonly physicalId: string;
  readonly logger: Logger;
  readonly site: ProtectionGuardSite;
  /**
   * `already-on`: read ON and re-sent. `read-on-write-failed`: read ON, write failed; the flip
   * record is kept.
   */
  readonly reEnable: () => Promise<void | 'already-on' | 'read-on-write-failed'>;
  /** AWS failure text can name the caller's role or quote members: debug only, masked. */
  readonly mask?: MaskerFn | undefined;
}

/** Must never throw: it runs in the `catch` that re-throws the delete failure. */
export async function compensateProtectionFlip(
  opts: ProtectionFlipCompensationOptions
): Promise<ProtectionCompensationOutcome> {
  if (!opts.flip.flippedOffByThisRun) return 'not-applicable';
  // Once AWS accepted the delete, a later error is from the wait: never re-enable on a dying
  // resource.
  if (opts.flip.deleteAccepted) return 'not-applicable';
  if (!isTerminalDeleteFailure(opts.error)) return 'not-applicable';

  const { site } = opts;
  try {
    // The restore must finish even after the per-resource deadline fired, or the guard stays down.
    const result = await continueAfterDeadline(() => opts.reEnable());
    if (result === 'read-on-write-failed') {
      opts.logger.warn(
        safeMsg`${site.subject} ${opts.logicalId}: the delete failed after ` +
          safeMsg`--remove-protection tried to turn ${site.guardName} off; ${opts.physicalId} ` +
          safeMsg`read it on afterwards, but writing it back failed, so cdkd cannot confirm ` +
          safeMsg`it. Check with: ${site.commands().check}. The delete failure below is the outcome.`
      );
      return 'failed';
    }
    opts.logger.warn(
      result === 'already-on'
        ? safeMsg`${site.subject} ${opts.logicalId}: the delete failed after ` +
            safeMsg`--remove-protection tried to turn ${site.guardName} off; ${opts.physicalId} ` +
            safeMsg`already read it on, and cdkd wrote it back (AWS accepted the write). The ` +
            safeMsg`delete failure below is the outcome.`
        : safeMsg`${site.subject} ${opts.logicalId}: the delete failed after ` +
            safeMsg`--remove-protection had turned ${site.guardName} off, so it was ` +
            safeMsg`re-enabled on ${opts.physicalId}. The delete failure below is the outcome.`
    );
    return 'restored';
  } catch (reEnableError) {
    const mask = maskerOrIdentity(opts.mask);
    const failure = describeAwsFailure(reEnableError);
    const detail = mask(failure.summary);
    if (failure.redacted) {
      // Mask before `safeMsg` too: flattening control characters can split a secret the outer pass
      // would then miss.
      opts.logger.debug(
        mask(
          safeMsg`${site.subject} ${opts.logicalId}: re-enabling ${site.guardName} on ` +
            safeMsg`${opts.physicalId} failed: ${mask(failure.detail)}`
        )
      );
    }
    const commands = site.commands();
    const caveat = site.restoreCaveat ? ` ${site.restoreCaveat}` : '';
    if (site.isNotFound(reEnableError)) {
      opts.logger.warn(
        safeMsg`${site.subject} ${opts.logicalId}: could not re-enable ` +
          safeMsg`${site.guardName} on ${opts.physicalId} after the delete failed — ` +
          safeMsg`${site.notFoundMeaning} If it still exists, its deletion protection is OFF. ` +
          safeMsg`Check with: ${commands.check} and if it is there, restore it with: ` +
          safeMsg`${commands.restoreAfterNotFound}.${caveat} (${detail})`
      );
      return 'failed';
    }
    opts.logger.error(
      safeMsg`${site.subject} ${opts.logicalId}: could NOT re-enable ` +
        safeMsg`${site.guardName} on ${opts.physicalId} after the delete failed — ` +
        safeMsg`that ${site.noun} is LIVE with its deletion protection still off. Restore it with: ` +
        safeMsg`${commands.restoreLive}.${caveat} (${detail})`
    );
    return 'failed';
  }
}

/**
 * The flip record is latched, never assigned: on re-entry the guard reads off because of the
 * previous attempt.
 */
export async function observeThenDisableProtection(opts: {
  readonly flip: ProtectionFlipRecord;
  readonly observe: () => Promise<boolean>;
  readonly disable: () => Promise<void>;
  readonly logger: Logger;
  readonly physicalId: string;
  readonly guardName: string;
  readonly mask?: MaskerFn | undefined;
}): Promise<void> {
  let observedOn = false;
  try {
    observedOn = await opts.observe();
  } catch (observeError) {
    const mask = maskerOrIdentity(opts.mask);
    opts.logger.debug(
      mask(
        safeMsg`Could not read ${opts.guardName} on ${mask(opts.physicalId)} before disabling it: ${mask(describeAwsFailure(observeError).detail)}`
      )
    );
  }
  await opts.disable();
  if (observedOn) opts.flip.flippedOffByThisRun = true;
}

/** `run` must set `flip.deleteAccepted` as soon as AWS accepts the delete. */
export async function deleteWithProtectionCompensation(opts: {
  readonly registry: ProtectionFlipRegistry;
  readonly key: string;
  readonly reuseWithinMs?: number;
  readonly clock?: () => number;
  readonly run: (flip: ProtectionFlipRecord) => Promise<void>;
  readonly compensation: Omit<ProtectionFlipCompensationOptions, 'flip' | 'error'>;
}): Promise<void> {
  const flip = opts.registry.acquire(
    opts.key,
    opts.reuseWithinMs ?? PROTECTION_FLIP_REUSE_WINDOW_MS,
    opts.clock
  );
  try {
    await opts.run(flip);
  } catch (error) {
    await settleProtectionFlip({
      registry: opts.registry,
      key: opts.key,
      flip,
      error,
      compensation: opts.compensation,
    });
    throw error;
  }
  opts.registry.release(opts.key);
}

export async function settleProtectionFlip(opts: {
  readonly registry: ProtectionFlipRegistry;
  readonly key: string;
  readonly flip: ProtectionFlipRecord;
  readonly error: unknown;
  readonly compensation: Omit<ProtectionFlipCompensationOptions, 'flip' | 'error'>;
}): Promise<boolean> {
  let outcome: ProtectionCompensationOutcome = 'failed';
  try {
    outcome = await compensateProtectionFlip({
      ...opts.compensation,
      flip: opts.flip,
      error: opts.error,
    });
  } catch {
    // If compensation itself throws, `outcome` stays `failed`, so the flip record is kept for a
    // later delete.
  }
  if (isTerminalDeleteFailure(opts.error) && outcome !== 'failed') {
    opts.registry.release(opts.key);
    return true;
  }
  return false;
}
