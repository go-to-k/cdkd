import {
  DeleteEventBusCommand,
  ListRulesCommand,
  type EventBridgeClient,
} from '@aws-sdk/client-eventbridge';
import { ProvisioningError } from '../../utils/error-handler.js';
import { markNonRetryable } from '../../deployment/retryable-errors.js';
import type { MaskerFn } from '../masked-retry-logger.js';
import { safeMsg } from '../../utils/display-safe.js';
import { startInterruptWatch } from '../interrupt-watch.js';
import { markNotGone } from '../not-gone.js';
import { throwIfDeadlineExpired } from '../../deployment/resource-deadline.js';

/** How long {@link deleteBusOnceManagedRulesClear} waits out rules an AWS service manages. */
export interface ManagedRuleWait {
  pollIntervalMs: number;
  timeoutMs: number;
  sleep: (ms: number) => Promise<void>;
}

/** The default {@link ManagedRuleWait}: every 5 s for up to 2 minutes. */
export const MANAGED_RULE_WAIT: Omit<ManagedRuleWait, 'sleep'> = {
  pollIntervalMs: 5_000,
  timeoutMs: 120_000,
};

/**
 * The delete of an event bus, leaving every rule on the bus alone
 * (go-to-k/cdkd#6479).
 *
 * AWS refuses to delete a bus that still has rules, and so does
 * CloudFormation, so a rule this stack does not own keeps the bus: cdkd
 * refuses, naming the rules, rather than deleting another owner's rules. The
 * stack's own rules reference the bus and are deleted before it.
 *
 * The one wait is for rules an AWS service MANAGES (`ManagedBy`), such as an
 * archive's or a schema discoverer's: their owner is deleted first and AWS
 * removes the rule after it, so the bus is retried until they are gone, up
 * to `wait`. A refusal that ListRules cannot explain (an empty listing, more
 * than once) waits the same way, then refuses.
 *
 * `remove` is the delete itself and `isRefusal` reads its has-rules refusal:
 * `DeleteEventBus` on the SDK route, the Cloud Control delete of a
 * Cloud Control-recorded bus (go-to-k/cdkd#8667), whose handler holds no
 * `events:ListRules` and fails on the first refusal.
 */
export async function deleteBusOnceManagedRulesClear(opts: {
  client: EventBridgeClient;
  logicalId: string;
  busName: string;
  resourceType: string;
  mask: MaskerFn;
  wait: ManagedRuleWait;
  remove?: () => Promise<unknown>;
  isRefusal?: (error: unknown) => boolean;
}): Promise<void> {
  const { client, logicalId, busName, resourceType, mask } = opts;
  const { pollIntervalMs, timeoutMs, sleep } = opts.wait;
  const remove = opts.remove ?? (() => client.send(new DeleteEventBusCommand({ Name: busName })));
  const isRefusal = opts.isRefusal ?? isBusHasRulesRefusal;
  const deadline = Date.now() + timeoutMs;
  const watch = startInterruptWatch(`EventBus ${logicalId} managed-rule wait`);
  // An empty listing right after a has-rules refusal is retried at once ONCE
  // (the last rule went between the two calls); a listing that keeps coming
  // back empty while AWS keeps refusing waits like a managed rule does.
  let retriedEmptyListing = false;
  // go-to-k/cdkd#8837: a re-send past --resource-timeout reports the refusal it waited out.
  let lastRefusal: unknown;
  try {
    for (;;) {
      throwIfDeadlineExpired(lastRefusal);
      try {
        await remove();
        return;
      } catch (error) {
        if (!isRefusal(error)) throw error;
        lastRefusal = error;
      }
      const rules = await listRulesOnBus(client, busName);
      const unmanaged = rules.filter((rule) => !rule.managedBy);
      if (unmanaged.length > 0) {
        throw busHasRulesError(
          logicalId,
          busName,
          resourceType,
          mask,
          `${unmanaged.length} rule(s) this stack does not delete: ` +
            `${unmanaged.map((rule) => rule.name).join(', ')}. Delete or move them, then re-run`
        );
      }
      if (Date.now() >= deadline) {
        const seconds = Math.round(timeoutMs / 1000);
        throw busHasRulesError(
          logicalId,
          busName,
          resourceType,
          mask,
          rules.length === 0
            ? `rules ListRules does not report, ${seconds}s after the first refusal. ` +
                'Check the bus for rules, then re-run'
            : `rule(s) an AWS service manages, still there ${seconds}s later: ` +
                `${rules.map((rule) => `${rule.name} (${rule.managedBy})`).join(', ')}. ` +
                'AWS removes each when the resource that owns it (an archive, a schema ' +
                'discoverer) is deleted; delete that resource if this stack does not own it, ' +
                'then re-run'
        );
      }
      if (watch.isInterrupted()) throw watch.onInterrupted();
      if (rules.length === 0 && !retriedEmptyListing) {
        retriedEmptyListing = true;
        continue;
      }
      await sleep(pollIntervalMs);
    }
  } finally {
    watch.dispose();
  }
}

/** Every rule on the bus, with the service that manages it, if any. */
async function listRulesOnBus(
  client: EventBridgeClient,
  busName: string
): Promise<{ name: string; managedBy?: string }[]> {
  const rules: { name: string; managedBy?: string }[] = [];
  let nextToken: string | undefined;
  do {
    const page = await client.send(
      new ListRulesCommand({ EventBusName: busName, NextToken: nextToken })
    );
    for (const rule of page.Rules ?? []) {
      if (rule.Name)
        rules.push({ name: rule.Name, ...(rule.ManagedBy && { managedBy: rule.ManagedBy }) });
    }
    nextToken = page.NextToken;
  } while (nextToken);
  return rules;
}

/**
 * The refusal for a bus that still has rules. Rule names are the user's, so
 * the already-deleted classifiers must not read one as a not-found
 * (`markNotGone`), and nothing a retry does removes them (`markNonRetryable`).
 */
function busHasRulesError(
  logicalId: string,
  busName: string,
  resourceType: string,
  mask: MaskerFn,
  remaining: string
): ProvisioningError {
  return markNonRetryable(
    markNotGone(
      new ProvisioningError(
        mask(
          safeMsg`Failed to delete EventBus ${logicalId}: AWS refuses to delete an event bus that has rules, and ${busName} still has ${remaining}.`
        ),
        resourceType,
        logicalId,
        busName
      )
    )
  );
}

/**
 * AWS's refusal of a `DeleteEventBus` while rules remain (measured us-east-1:
 * `ValidationException: EventBus can't be deleted since it has rules.`). Keyed
 * on the wording, so a reworded refusal falls through to the plain failure,
 * which still refuses the delete.
 */
function isBusHasRulesRefusal(error: unknown): boolean {
  return (
    error instanceof Error &&
    error.name === 'ValidationException' &&
    /has rules/i.test(error.message)
  );
}
