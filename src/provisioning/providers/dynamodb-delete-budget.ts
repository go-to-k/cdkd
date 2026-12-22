import { INDEX_SETTLE_POLL_INTERVAL_MS } from '../dynamodb-index-busy-delete.js';
import { ElapsedBudget, monotonicNowMs } from '../../utils/elapsed-budget.js';
import type { Logger } from '../../types/config.js';
import { injectiveKey } from '../../state/record-keys.js';
import { resolvedResourceTimeoutMs, sdkWaitPolls } from '../resource-timeout-registry.js';
import { pasteableAwsCommand } from '../replacement-protection-advice.js';
import {
  compensateProtectionFlip,
  type ProtectionCompensationOutcome,
  type ProtectionFlipRecord,
} from './deletion-protection-compensation.js';

export const DYNAMODB_DELETE_POLL_RTT_MS = 200;

export const DYNAMODB_DELETE_POLL_COST_MS =
  INDEX_SETTLE_POLL_INTERVAL_MS + DYNAMODB_DELETE_POLL_RTT_MS;

/**
 * Must stay under the per-resource deadline so the delete fails with AWS's own error, not a
 * generic timeout.
 */
export const DYNAMODB_DELETE_BUDGET_MS = 26 * 60_000;

export const DYNAMODB_DELETE_DEADLINE_MARGIN_MS = 4 * 60_000;

export const DYNAMODB_DELETE_MIN_RESOURCE_TIMEOUT_MS =
  DYNAMODB_DELETE_BUDGET_MS + DYNAMODB_DELETE_DEADLINE_MARGIN_MS;

export const dynamoDbDeleteBudgetOverride: { totalMs?: number; clock?: () => number } = {};

export function resolveDynamoDbDeleteBudgetMs(resourceType?: string): number {
  const override = dynamoDbDeleteBudgetOverride.totalMs;
  if (override !== undefined && override > 0) return override;
  const explicit = resourceType === undefined ? undefined : resolvedResourceTimeoutMs(resourceType);
  return Math.max(DYNAMODB_DELETE_BUDGET_MS, (explicit ?? 0) - DYNAMODB_DELETE_DEADLINE_MARGIN_MS);
}

export function deleteBudgetReuseWindowMs(resourceType: string): number {
  return resolveDynamoDbDeleteBudgetMs(resourceType) + DYNAMODB_DELETE_DEADLINE_MARGIN_MS;
}

export function resolveDynamoDbDeleteBudgetClock(): () => number {
  return dynamoDbDeleteBudgetOverride.clock ?? monotonicNowMs;
}

export function deleteBudgetKey(physicalId: string, region: string | undefined): string {
  // Encode, don't join with a separator: both parts come from unvalidated state.
  return injectiveKey(region ?? '', physicalId);
}

export interface DeleteBudgetPolls {
  readonly attempts: number;
  readonly cap: number;
  readonly clampedByBudget: boolean;
}

export function pollsWithinDeleteBudget(
  cap: number,
  budget: ElapsedBudget | undefined
): DeleteBudgetPolls {
  if (!budget) return { attempts: cap, cap, clampedByBudget: false };
  const attempts = budget.attemptsWithin(cap, DYNAMODB_DELETE_POLL_COST_MS);
  return { attempts, cap, clampedByBudget: attempts < cap };
}

export const DELETE_SHORT_WAIT_POLLS = 60;

/**
 * Consult the allowance on every poll: throttled polls run far longer than priced, so the granted
 * count is no time bound.
 */
export interface DeleteWait {
  readonly cap: number;
  readonly grantedPolls: number;
  readonly pollsRun: number;
  readonly endedByBudget: boolean;
  readonly cutShort: boolean;
  nextPoll(): boolean;
  note(shownCap?: number): string;
}

class DeleteWaitImpl implements DeleteWait {
  readonly cap: number;
  readonly grantedPolls: number;
  private ran = 0;
  private brokeEarly = false;
  private readonly entryClamped: boolean;
  private readonly budget: ElapsedBudget | undefined;

  constructor(cap: number, budget: ElapsedBudget | undefined, resourceType?: string) {
    const polls = pollsWithinDeleteBudget(raisedCap(cap, budget, resourceType), budget);
    this.cap = polls.cap;
    this.grantedPolls = polls.attempts;
    this.entryClamped = polls.clampedByBudget;
    this.budget = budget;
  }

  nextPoll(): boolean {
    if (this.ran >= this.grantedPolls) return false;
    // Always allow one probe, even on a spent allowance.
    if (this.ran >= 1 && this.budget?.isExhausted() === true) {
      this.brokeEarly = true;
      return false;
    }
    this.ran += 1;
    return true;
  }

  get pollsRun(): number {
    return this.ran;
  }

  get endedByBudget(): boolean {
    return this.brokeEarly || this.entryClamped;
  }

  get cutShort(): boolean {
    return this.endedByBudget && this.ran < DELETE_SHORT_WAIT_POLLS;
  }

  note(shownCap?: number): string {
    if (!this.endedByBudget) return '';
    const cap = shownCap ?? this.cap;
    const minutes = Math.max(1, Math.round((this.budget?.totalMs ?? 0) / 60_000));
    if (this.cutShort) {
      return (
        ` — cdkd's shared ~${minutes}-minute delete allowance was already spent, so this wait ` +
        `made only ${this.ran} of its ${cap} polls and AWS was not given a real wait. ` +
        `Nothing is necessarily wrong with the table; re-run the destroy.`
      );
    }
    return (
      ` (cdkd's shared ~${minutes}-minute delete allowance capped this wait at ${this.ran} of ` +
      `its ${cap} polls.)`
    );
  }
}

export function beginDeleteWait(
  cap: number,
  budget: ElapsedBudget | undefined,
  resourceType?: string
): DeleteWait {
  return new DeleteWaitImpl(cap, budget, resourceType);
}

function raisedCap(
  cap: number,
  budget: ElapsedBudget | undefined,
  resourceType: string | undefined
): number {
  if (budget !== undefined) {
    return budget.totalMs > DYNAMODB_DELETE_BUDGET_MS
      ? Math.max(cap, Math.floor(budget.totalMs / DYNAMODB_DELETE_POLL_COST_MS))
      : cap;
  }
  return resourceType === undefined
    ? cap
    : sdkWaitPolls(resourceType, cap, DYNAMODB_DELETE_POLL_COST_MS);
}

/**
 * A drained budget must still attempt each teardown call once: a surviving scalable target is
 * inherited by a same-named table.
 */
export function autoScalingRetriesWithinDeleteBudget(
  budget: ElapsedBudget | undefined,
  defaultMaxRetries: number
): number {
  if (!budget) return defaultMaxRetries;
  const surplusMs = budget.remainingMs() - AUTO_SCALING_TEARDOWN_RESERVE_MS;
  if (surplusMs <= 0) return 0;
  return Math.max(
    0,
    Math.min(defaultMaxRetries, Math.floor(surplusMs / AUTO_SCALING_RETRY_STEP_MS))
  );
}

const AUTO_SCALING_TEARDOWN_RESERVE_MS = 20 * 60_000;

/** Must match `withRetry`'s `maxDelayMs`. */
const AUTO_SCALING_RETRY_STEP_MS = 8_000;

/** Must match `withRetry`'s default `maxRetries`. */
export const AUTO_SCALING_TEARDOWN_MAX_RETRIES = 8;

export {
  ProtectionFlipRegistry,
  isTerminalDeleteFailure,
  type ProtectionCompensationOutcome,
  type ProtectionFlipRecord,
} from './deletion-protection-compensation.js';

export interface ProtectionCompensationOptions {
  readonly flip: ProtectionFlipRecord;
  readonly error: unknown;
  readonly logicalId: string;
  readonly physicalId: string;
  readonly typeLabel: string;
  readonly logger: Logger;
  readonly region?: string | undefined;
  readonly reEnable: () => Promise<void>;
  readonly mask?: ((text: string) => string) | undefined;
}

/**
 * `ResourceNotFoundException` from `UpdateTable` can hit a live table that is not ACTIVE; it does
 * not prove the table is gone.
 */
export async function compensateRemovedDeletionProtection(
  opts: ProtectionCompensationOptions
): Promise<ProtectionCompensationOutcome> {
  return compensateProtectionFlip({
    flip: opts.flip,
    error: opts.error,
    logicalId: opts.logicalId,
    physicalId: opts.physicalId,
    logger: opts.logger,
    mask: opts.mask,
    reEnable: opts.reEnable,
    site: {
      subject: `DynamoDB ${opts.typeLabel}`,
      guardName: 'DeletionProtectionEnabled',
      noun: 'table',
      isNotFound: isResourceNotFoundError,
      notFoundMeaning:
        'DynamoDB answered ResourceNotFound. That most commonly means the table is ' +
        'gone or its status is not ACTIVE, and it can also mean the table is not in ' +
        'this region or account.',
      commands: () => {
        const aws = pasteableAwsCommand();
        const regionArg = opts.region ? aws` --region ${opts.region}` : aws``;
        return {
          check:
            aws`aws dynamodb describe-table --table-name ${opts.physicalId}${regionArg}`.render(),
          restoreAfterNotFound:
            aws`aws dynamodb update-table --table-name ${opts.physicalId}${regionArg} --deletion-protection-enabled`.render(),
          restoreLive:
            pasteableAwsCommand()`aws dynamodb update-table --table-name ${opts.physicalId} --deletion-protection-enabled`.render(),
        };
      },
    },
  });
}

/**
 * Match on `name`, not `instanceof`: no SDK import needed, and other copies of the class still
 * match.
 */
// If `reEnable` moves to a per-replica client, ResourceNotFound can mean "wrong region", making
// the `warn` downgrade unsafe.
function isResourceNotFoundError(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    (error as { name?: unknown }).name === 'ResourceNotFoundException'
  );
}
