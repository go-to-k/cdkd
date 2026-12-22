/** UpdateTimeToLive needs an AttributeName even to disable TTL, though CFn requires only `Enabled`. */

import {
  deadlineRetrySleep,
  enclosingDeadlineRemainingMs,
  throwIfDeadlineExpired,
} from '../deployment/resource-deadline.js';
import { describeAwsFailure } from '../utils/aws-failure-text.js';
import { startInterruptWatch } from './interrupt-watch.js';

export function readTtlSpec(spec: unknown): {
  enabled: boolean;
  attributeName: string | undefined;
} {
  if (spec === undefined || spec === null) {
    return { enabled: false, attributeName: undefined };
  }
  const s = spec as Record<string, unknown>;
  const rawName = s['AttributeName'];
  const attributeName = typeof rawName === 'string' && rawName !== '' ? rawName : undefined;
  // L1 templates can carry "true"/"false" strings, and Boolean("false") is true. Absent `Enabled`
  // defaults to true (CFn).
  const rawEnabled = s['Enabled'];
  const enabled =
    rawEnabled === undefined
      ? true
      : typeof rawEnabled === 'string'
        ? rawEnabled.toLowerCase() === 'true'
        : Boolean(rawEnabled);
  return { enabled, attributeName };
}

// cfn-verdict: ddb-ttl-enable-without-name (dated in scripts/cfn-verdicts.ts, #8006)
export function ttlEnableWithoutNameRefusal(spec: unknown, path: string): string | undefined {
  if (spec === undefined || spec === null) return undefined;
  const desired = readTtlSpec(spec);
  if (!desired.enabled || desired.attributeName !== undefined) return undefined;
  return (
    `${path} enables TimeToLive without an AttributeName, which DynamoDB cannot apply ` +
    `(CloudFormation fails it: "You must specify an attribute name when enabling time ` +
    `to live"). Keep AttributeName naming the TTL attribute, or set Enabled: false to ` +
    `disable TTL`
  );
}

/**
 * `disable-live`: no enabled spec is recorded, so read the live status and disable only if ENABLED
 * / ENABLING; AWS refuses to disable TTL that is not enabled.
 */
export type TtlPlan =
  | { kind: 'none' }
  | { kind: 'enable'; attributeName: string }
  | { kind: 'disable'; attributeName: string }
  | { kind: 'disable-live' };

export function planTimeToLive(
  spec: unknown,
  previousSpec: unknown,
  mode: 'create' | 'update'
): TtlPlan {
  const desired = readTtlSpec(spec);
  if (spec !== undefined && spec !== null && desired.enabled) {
    return desired.attributeName
      ? { kind: 'enable', attributeName: desired.attributeName }
      : { kind: 'none' };
  }

  // Removing the whole block also disables TTL, as CloudFormation does.
  if (mode === 'create') return { kind: 'none' };

  const previousPresent = previousSpec !== undefined && previousSpec !== null;
  const previous = readTtlSpec(previousSpec);
  if (previousPresent && previous.enabled && previous.attributeName) {
    // Disable must name the attribute TTL is active on (the recorded one), not one in the desired
    // spec.
    return { kind: 'disable', attributeName: previous.attributeName };
  }
  // A record saying disabled cannot be trusted (TTL may still be enabled), so read the live
  // status.
  return { kind: 'disable-live' };
}

export function isTtlAlreadyDisabled(awsDetail: string): boolean {
  return /TimeToLive is already disabled/i.test(awsDetail);
}

export function isTtlAlreadyEnabled(awsDetail: string): boolean {
  return /TimeToLive is already enabled/i.test(awsDetail);
}

export function isTtlRateLimited(awsDetail: string): boolean {
  return /Time to live has been modified multiple times/i.test(awsDetail);
}

export const TTL_RATE_LIMIT_RETRY_MS = 60_000;
const TTL_RATE_LIMIT_SLICE_MS = 1_000;

/**
 * AWS refuses another TTL change for up to an hour; re-send until accepted or the resource
 * deadline passes, as CloudFormation does.
 */
export async function sendTtlWaitingOutRateLimit(
  send: () => Promise<unknown>,
  options: {
    what: string;
    announce: () => void;
    retryMs?: number;
  }
): Promise<void> {
  const retryMs = options.retryMs ?? TTL_RATE_LIMIT_RETRY_MS;
  const watch = startInterruptWatch(options.what);
  let announced = false;
  let lastRefusal: unknown;
  try {
    for (;;) {
      throwIfDeadlineExpired(lastRefusal);
      try {
        await send();
        return;
      } catch (error) {
        if (!isTtlRateLimited(describeAwsFailure(error).detail)) throw error;
        lastRefusal = error;
        if (enclosingDeadlineRemainingMs() <= 0) throw error;
        if (!announced) {
          options.announce();
          announced = true;
        }
        const until = Date.now() + Math.min(retryMs, enclosingDeadlineRemainingMs());
        while (Date.now() < until) {
          if (watch.isInterrupted()) throw watch.onInterrupted();
          await deadlineRetrySleep(Math.min(TTL_RATE_LIMIT_SLICE_MS, until - Date.now()), error);
        }
        if (watch.isInterrupted()) throw watch.onInterrupted();
        // Never send past the deadline: TTL would change after the resource was reported failed,
        // while state keeps the old spec.
        if (enclosingDeadlineRemainingMs() <= 0) throw error;
      }
    }
  } finally {
    watch.dispose();
  }
}
