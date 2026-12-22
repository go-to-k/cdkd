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

export interface ManagedRuleWait {
  pollIntervalMs: number;
  timeoutMs: number;
  sleep: (ms: number) => Promise<void>;
}

export const MANAGED_RULE_WAIT: Omit<ManagedRuleWait, 'sleep'> = {
  pollIntervalMs: 5_000,
  timeoutMs: 120_000,
};

/**
 * Never delete rules on the bus: they may be another owner's; only wait for AWS-managed rules to
 * disappear.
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

function isBusHasRulesRefusal(error: unknown): boolean {
  return (
    error instanceof Error &&
    error.name === 'ValidationException' &&
    /has rules/i.test(error.message)
  );
}
