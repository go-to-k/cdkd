import {
  type DescribeTableCommandOutput,
  ResourceNotFoundException,
} from '@aws-sdk/client-dynamodb';
import { withRetry } from '../deployment/retry.js';
import {
  describeAwsFailure,
  verbosePointerSentence,
  verbosePointerTail,
} from '../utils/aws-failure-text.js';
import { sendAfterTableTags } from './dynamodb-tag-conflict.js';
import { startInterruptWatch } from './interrupt-watch.js';
import { RecordedIdentityError } from './recorded-identity.js';
import type { ProtectionFlipRecord } from './providers/dynamodb-delete-budget.js';
import {
  deadlineRetrySleep,
  deadlineSleep,
  enclosingDeadlineRemainingMs,
  throwIfDeadlineExpired,
} from '../deployment/resource-deadline.js';
import { markNonRetryable } from '../deployment/retryable-errors.js';
import type { Logger } from '../types/config.js';
import { safeMsg } from '../utils/display-safe.js';
import { isTransientReadFailure } from './status-read-again.js';

/** Mask `name` as a value first: a short secret-derived name is below the masker's substring floor. */
export function maskedLogger(
  logger: Logger,
  maskSecrets: ((text: string) => string) | undefined,
  name?: string
): Logger {
  if (maskSecrets === undefined) return logger;
  const maskedName = name === undefined || name === '' ? name : maskSecrets(name);
  const mask = (text: string): string =>
    maskSecrets(
      name === undefined || name === '' || maskedName === name
        ? text
        : text.split(name).join(maskedName)
    );
  const args = (rest: unknown[]): unknown[] =>
    rest.map((arg) => (typeof arg === 'string' ? mask(arg) : arg));
  return {
    debug: (message, ...rest) => logger.debug(mask(message), ...args(rest)),
    info: (message, ...rest) => logger.info(mask(message), ...args(rest)),
    warn: (message, ...rest) => logger.warn(mask(message), ...args(rest)),
    error: (message, ...rest) => logger.error(mask(message), ...args(rest)),
  };
}

/**
 * Test transitional values, not `!== 'ACTIVE'`: an absent status must not stall a healthy table. A
 * dropped index reports DELETING until gone.
 */
export const INDEX_TRANSITIONAL_STATUSES = new Set(['CREATING', 'UPDATING', 'DELETING']);

export function hasTransitionalIndex(
  indexes: ReadonlyArray<{ readonly IndexStatus?: string | undefined }> | undefined
): boolean {
  return (indexes ?? []).some((gsi) => INDEX_TRANSITIONAL_STATUSES.has(gsi.IndexStatus ?? ''));
}

/** Vector indexes transition like GSIs and AWS's refusal says just "indexes", so check both. */
export function hasTransitionalTableIndex(
  table:
    | {
        readonly GlobalSecondaryIndexes?:
          | ReadonlyArray<{ readonly IndexStatus?: string | undefined }>
          | undefined;
        readonly VectorIndexes?:
          | ReadonlyArray<{ readonly IndexStatus?: string | undefined }>
          | undefined;
      }
    | undefined
): boolean {
  return (
    hasTransitionalIndex(table?.GlobalSecondaryIndexes) ||
    hasTransitionalIndex(table?.VectorIndexes)
  );
}

/**
 * An UpdateTable moves the table and its indexes to UPDATING, and the table can turn ACTIVE up to a
 * second before them; AWS refuses the next UpdateTable in between. A CREATING index is not waited
 * for: a backfill can take hours.
 */
export function hasUpdatingTableIndex(
  table: Parameters<typeof hasTransitionalTableIndex>[0]
): boolean {
  return [...(table?.GlobalSecondaryIndexes ?? []), ...(table?.VectorIndexes ?? [])].some(
    (index) => index.IndexStatus === 'UPDATING'
  );
}

export const GSI_INDEX_NOUN = 'a global secondary index';
export const TABLE_INDEX_NOUN = 'a global secondary index or vector index';

/** Match the message, not ResourceInUseException: that name also covers terminal conflicts. */
export const INDEX_BUSY_DELETE_MESSAGE = /cannot delete table while indexes are being/i;

export function isIndexBusyDeleteError(message: string): boolean {
  return INDEX_BUSY_DELETE_MESSAGE.test(message);
}

/**
 * The SDK sends an accepted DeleteTable again when its answer is lost, and AWS then refuses it: the
 * delete is under way.
 */
export async function acceptResentTableDelete(send: () => Promise<unknown>): Promise<void> {
  try {
    await send();
  } catch (error) {
    const { name, message } = error as { name?: unknown; message?: unknown };
    if (name !== 'ResourceInUseException' || !/table is being deleted/i.test(String(message)))
      throw error;
  }
}

/**
 * Do not copy AWS's sentence here: the dynamodb-gsi-update integ greps for it to prove AWS
 * refused.
 */
export function relayedIndexBusyDelete(
  withheldText: string,
  indexNoun: string = GSI_INDEX_NOUN
): string {
  return isIndexBusyDeleteError(withheldText)
    ? ` AWS reports that ${indexNoun} is still being created, updated or ` +
        'deleted; re-running the destroy succeeds once the index is ACTIVE.'
    : '';
}

/**
 * Each retry costs a re-arm (~72s) plus backoff; the loop and prior waits must fit the 30-min
 * per-resource deadline, which does not cancel.
 */
export const TABLE_DELETE_INDEX_BUSY_MAX_RETRIES = 14;

/**
 * GlobalTable stays at 8: its ~18-min pre-delete gate plus a larger budget would overrun the
 * 30-min deadline.
 */
export const GLOBAL_TABLE_DELETE_INDEX_BUSY_MAX_RETRIES = 8;

/**
 * Keep this refusal out of RETRYABLE_ERROR_MESSAGE_PATTERNS: the outer delete retry would multiply
 * the budget past the deadline.
 */
export const DELETE_INDEX_BUSY_REARM_MAX_ATTEMPTS = 60;

export const VECTOR_INDEX_BUSY_REARM_MAX_ATTEMPTS = 900;

export const INDEX_SETTLE_POLL_INTERVAL_MS = 1_000;

export const DELETE_INDEX_WAIT_PROCEED_NOTE = `the DeleteTable goes ahead anyway and AWS's own refusal stays the backstop.`;

/** On timeout warn and return: throwing would strand a resource on the delete path. */
export async function waitForIndexesSettled(opts: {
  tableName: string;
  logicalId: string;
  logger: Logger;
  describeTable: () => Promise<DescribeTableCommandOutput>;
  maxAttempts: number;
  proceedNote: string;
  /**
   * Structural type to avoid an import cycle. Re-checked every poll because the grant is only a
   * prediction.
   */
  budgetWait?: {
    nextPoll(): boolean;
    readonly pollsRun: number;
    note(shownCap?: number): string;
  };
  shortCapUnlessVectorBusy?: number;
}): Promise<void> {
  const { tableName, logicalId, logger, describeTable, maxAttempts, proceedNote } = opts;
  const budgetWait = opts.budgetWait;
  const shortCap = opts.shortCapUnlessVectorBusy;
  let vectorOnlyBusy = false;
  let stoppedAtShortCap = false;
  let announced = false;
  const effectiveCap = (): number =>
    shortCap !== undefined && !vectorOnlyBusy ? Math.min(shortCap, maxAttempts) : maxAttempts;
  const watch = startInterruptWatch(`index settle wait on ${tableName}`);
  let attempt = 0;
  try {
    for (;;) {
      // Checked before `nextPoll()`, which counts the poll it grants.
      if (shortCap !== undefined && attempt >= shortCap && !vectorOnlyBusy) {
        stoppedAtShortCap = true;
        break;
      }
      if (!(budgetWait ? budgetWait.nextPoll() : attempt < maxAttempts)) break;
      attempt += 1;
      if (watch.isInterrupted()) {
        logger.debug(
          `Interrupted while waiting for indexes on ${tableName} (${logicalId}) after ` +
            `${attempt - 1} DescribeTable polls; ${proceedNote}`
        );
        return;
      }
      try {
        const response = await describeTable();
        if (!hasTransitionalTableIndex(response.Table)) {
          // An integ test reads this line to prove a vector build outlasted the short cap.
          if (attempt > 1) {
            logger.debug(
              safeMsg`Indexes on ${tableName} (${logicalId}) settled after ${attempt} DescribeTable polls`
            );
          }
          return;
        }
        const gsiBusy = hasTransitionalIndex(response.Table?.GlobalSecondaryIndexes);
        const vectorBusy = hasTransitionalIndex(response.Table?.VectorIndexes);
        vectorOnlyBusy = vectorBusy && !gsiBusy;
        if (!announced) {
          announced = true;
          const busyKinds = gsiBusy
            ? vectorBusy
              ? 'a global secondary index and a vector index'
              : 'a global secondary index'
            : 'a vector index';
          logger.debug(
            safeMsg`Index settle wait on ${tableName} (${logicalId}): ${busyKinds} still transitioning (poll ${attempt})`
          );
        }
      } catch (err) {
        const message = describeAwsFailure(err).detail;
        if (isTransientReadFailure(err)) {
          logger.debug(
            `DescribeTable got no answer while waiting for indexes on ${tableName} ` +
              `(attempt ${attempt}/${effectiveCap()}); still waiting: ${message}`
          );
          await deadlineRetrySleep(INDEX_SETTLE_POLL_INTERVAL_MS, err);
          continue;
        }
        if (err instanceof ResourceNotFoundException) {
          logger.debug(
            `Table ${tableName} (${logicalId}) no longer exists while waiting for indexes`
          );
          return;
        }
        // AWS's raw message can name the account, role and session: debug only, error class at
        // warn.
        const errorName = err instanceof Error ? err.name : typeof err;
        logger.debug(
          `DescribeTable failed while waiting for indexes on ${tableName} (${logicalId}): ${message}`
        );
        logger.warn(
          `DescribeTable failed (${errorName}) while waiting for indexes on ${tableName} ` +
            `(${logicalId}), so cdkd stopped waiting; ${proceedNote}${verbosePointerTail()}`
        );
        return;
      }
      await deadlineSleep(INDEX_SETTLE_POLL_INTERVAL_MS);
    }
  } finally {
    watch.dispose();
  }
  const pollSeconds = INDEX_SETTLE_POLL_INTERVAL_MS / 1000;
  const pollsRun = budgetWait ? budgetWait.pollsRun : attempt;
  logger.warn(
    `Indexes on ${tableName} (${logicalId}) did not all reach ACTIVE within ` +
      `${pollsRun} DescribeTable polls (~${pollSeconds}s apart, so a little over ` +
      `${pollsRun * pollSeconds}s of wall clock).${stoppedAtShortCap ? '' : (budgetWait?.note(shortCap !== undefined && !vectorOnlyBusy ? shortCap : undefined) ?? '')} ${proceedNote}`
  );
}

/** Must not quote AWS's refusal: the dynamodb-globaltable integ greps for it to prove AWS refused. */
export function indexBusyRetryWarning(opts: {
  typeLabel: string;
  logicalId: string;
  physicalId: string;
  attemptNumber: number;
  maxRetries: number;
  indexNoun?: string;
}): string {
  const remainingAttempts = Math.max(0, 1 + opts.maxRetries - opts.attemptNumber);
  const settleFloorMinutes = Math.max(
    1,
    Math.round(
      ((remainingAttempts + 1) *
        DELETE_INDEX_BUSY_REARM_MAX_ATTEMPTS *
        INDEX_SETTLE_POLL_INTERVAL_MS) /
        60_000
    )
  );
  const pollSeconds = INDEX_SETTLE_POLL_INTERVAL_MS / 1000;
  return (
    `DynamoDB ${opts.typeLabel} ${opts.logicalId}: AWS refused DeleteTable on ${opts.physicalId} ` +
    `because ${opts.indexNoun ?? GSI_INDEX_NOUN} is still being created, updated or ` +
    `deleted — application auto-scaling can start an index capacity change at ` +
    `any moment, including during this destroy. Waiting for the index to settle ` +
    `and retrying (this attempt plus up to ${remainingAttempts} more attempts; ` +
    `each one first waits up to ${DELETE_INDEX_BUSY_REARM_MAX_ATTEMPTS} ` +
    `DescribeTable polls ~${pollSeconds}s apart before its DeleteTable, so cdkd ` +
    `will not give up for at least ~${settleFloorMinutes} more minutes while those ` +
    `settle waits run). Nothing is ` +
    `wrong with the table; a large index backfill can outlast this budget, in ` +
    `which case the destroy fails on AWS's refusal${verbosePointerSentence() ? " (re-run with --verbose for AWS's own message)" : ''} ` +
    `and re-running it succeeds once the index is ACTIVE.`
  );
}

/**
 * Retried here because this text is not self-clearing on create/update. `sleepSeam.sleep` is read
 * per sleep so a test can install it mid-delete.
 */
export async function deleteTableWithIndexBusyRetry(opts: {
  logicalId: string;
  physicalId: string;
  typeLabel: string;
  logger: Logger;
  deleteTable: () => Promise<void>;
  reArm: () => Promise<void>;
  sleepSeam: { sleep?: (ms: number) => Promise<void> };
  maxRetries: number;
  shouldKeepRetrying?: () => boolean;
  tagWaitRemainingMs?: () => number;
  confirmTagRetry?: () => Promise<void>;
  protectionFlip?: ProtectionFlipRecord;
  indexNoun?: string;
  retryWarning?: () => string;
}): Promise<void> {
  let deleteAttempts = 0;
  // Kept across the outer loop: a final exit that could restore protection still needs the
  // identity check.
  let tagRefusal: Error | undefined;
  let indexRefusal: Error | undefined;
  const watch = startInterruptWatch(`DynamoDB ${opts.typeLabel} ${opts.logicalId} delete`);
  try {
    await withRetry(
      async () => {
        if (deleteAttempts++ > 0) {
          if (deleteAttempts === 2) {
            opts.logger.warn(
              opts.retryWarning?.() ??
                indexBusyRetryWarning({
                  typeLabel: opts.typeLabel,
                  logicalId: opts.logicalId,
                  physicalId: opts.physicalId,
                  attemptNumber: deleteAttempts,
                  maxRetries: opts.maxRetries,
                  ...(opts.indexNoun !== undefined && { indexNoun: opts.indexNoun }),
                })
            );
          }
          await opts.reArm();
          if (tagRefusal) {
            await opts.confirmTagRetry?.();
            if (watch.isInterrupted()) throw watch.onInterrupted();
            if (
              Math.min(opts.tagWaitRemainingMs?.() ?? Infinity, enclosingDeadlineRemainingMs()) <= 0
            )
              throw markNonRetryable(indexRefusal ?? tagRefusal);
          }
        }
        throwIfDeadlineExpired(indexRefusal ?? tagRefusal);
        await sendAfterTableTags(
          opts.deleteTable,
          (message) => opts.logger.warn(message),
          opts.tagWaitRemainingMs,
          opts.confirmTagRetry,
          (error) => {
            tagRefusal = error;
          }
        );
      },
      opts.logicalId,
      {
        stopAtResourceDeadline: true,
        maxRetries: opts.maxRetries,
        isRetryable: (message, error) => {
          if (!isIndexBusyDeleteError(message)) return false;
          if (error instanceof Error) indexRefusal = error;
          return opts.shouldKeepRetrying?.() ?? true;
        },
        logger: opts.logger,
        isInterrupted: watch.isInterrupted,
        onInterrupted: watch.onInterrupted,
        sleep: (ms: number) =>
          opts.sleepSeam.sleep ? opts.sleepSeam.sleep(ms) : deadlineSleep(ms),
      }
    );
  } catch (error) {
    const flip = opts.protectionFlip;
    if (
      tagRefusal &&
      flip?.flippedOffByThisRun &&
      !flip.deleteAccepted &&
      !(error instanceof ResourceNotFoundException) &&
      !(error instanceof RecordedIdentityError) &&
      opts.confirmTagRetry
    ) {
      // A by-name recovery write needs the same proof as a retry, even on an interrupt or timeout
      // exit.
      try {
        await opts.confirmTagRetry();
      } catch {
        flip.flippedOffByThisRun = false;
        opts.logger.warn(
          'Could not confirm the table after waiting for tags. Check deletion protection on the table you keep.'
        );
      }
    }
    throw error;
  } finally {
    watch.dispose();
  }
}
