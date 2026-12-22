import { enclosingDeadlineRemainingMs } from '../../../deployment/resource-deadline.js';
import { ProvisioningError } from '../../../utils/error-handler.js';
import { waitForGoneAfterDelete } from '../../delete-gone-wait.js';
import { sdkWaitCapMs } from '../../resource-timeout-registry.js';
import { createMaskedLogSinks } from '../../masked-retry-logger.js';
import { markWaitAbandoned } from '../../wait-abandoned.js';
import type { InterruptWatch } from '../../interrupt-watch.js';

export const POLL_INTERVAL_MS = 5000;
export const POLL_TIMEOUT_MS = 30 * 60 * 1000;

/** Margin so a poll's own timeout error fails the resource before the enclosing deadline does. */
export const DEADLINE_MARGIN_MS = 30_000;

export async function pauseBeforeNextPoll(
  deadline: number,
  watch: InterruptWatch
): Promise<boolean> {
  if (watch.isInterrupted()) throw watch.onInterrupted();
  const left = Math.min(deadline - Date.now(), enclosingDeadlineRemainingMs() - DEADLINE_MARGIN_MS);
  if (left <= 0) return false;
  let remaining = Math.min(POLL_INTERVAL_MS, left);
  while (remaining > 0) {
    const step = Math.min(1_000, remaining);
    await new Promise((resolve) => setTimeout(resolve, step));
    remaining -= step;
    if (watch.isInterrupted()) throw watch.onInterrupted();
  }
  return true;
}

/**
 * Cap, Ctrl-C or an unreadable status warns and returns; throw, keeping state, if it left
 * `deleting` or never read it and last read another status.
 */
export async function waitForDBProxyDeleteGone(opts: {
  what: string;
  resourceType: string;
  logicalId: string;
  physicalId: string;
  readStatus: () => Promise<string | undefined>;
  logger: { debug(message: string): void; warn(message: string): void };
  mask: (text: string) => string;
}): Promise<void> {
  const what = opts.mask(opts.what);
  let sawDeleting = false;
  let gone = false;
  let lastStatus: string | undefined;
  const wrapRecordKeptError = (text: string): Error =>
    markWaitAbandoned(
      new ProvisioningError(
        opts.mask(
          `${opts.what} ${text}. The state record is kept: check it, then re-run once it is gone or settled.`
        ),
        opts.resourceType,
        opts.logicalId,
        opts.physicalId
      )
    );
  await waitForGoneAfterDelete({
    what,
    resourceType: opts.resourceType,
    describe: async () => {
      const status = await opts.readStatus();
      if (status === undefined) gone = true;
      else if (status !== 'unknown') lastStatus = status;
      return status;
    },
    consequence:
      'Until AWS finishes the delete, a create of the same name can be refused, and the ' +
      'subnets and security groups it uses stay in use.',
    failedStatus: (status) => {
      if (status === 'deleting') {
        sawDeleting = true;
        return undefined;
      }
      if (!sawDeleting || status === 'unknown') return undefined;
      return wrapRecordKeptError(
        `left the deleting state for ${status} after its delete was accepted, so AWS is not removing it`
      );
    },
    logger: createMaskedLogSinks(opts.logger, opts.mask),
    pollIntervalMs: POLL_INTERVAL_MS,
    maxWaitMs: Math.max(
      0,
      Math.min(
        sdkWaitCapMs(opts.resourceType, POLL_TIMEOUT_MS),
        enclosingDeadlineRemainingMs() - DEADLINE_MARGIN_MS
      )
    ),
  });
  if (!gone && !sawDeleting && lastStatus !== undefined) {
    throw wrapRecordKeptError(
      `still read ${lastStatus}, never deleting, when cdkd stopped waiting after its delete was ` +
        'accepted, so AWS may not be removing it'
    );
  }
}

/** ModifyDBProxy keeps any setting it is not sent, so removing these leaves the live value. */
export const RETAINED_ON_REMOVAL: readonly string[] = [
  'Auth',
  'DefaultAuthScheme',
  'RequireTLS',
  'IdleClientTimeout',
  'DebugLogging',
  'VpcSecurityGroupIds',
];

/**
 * Only properties measured to be kept by CloudFormation on removal; CloudFormation does send an
 * Auth removal.
 */
export const CFN_KEEPS_ON_REMOVAL: ReadonlySet<string> = new Set([
  'RequireTLS',
  'IdleClientTimeout',
  'DebugLogging',
  'VpcSecurityGroupIds',
]);

/**
 * AWS requires Auth while DefaultAuthScheme is NONE or unset, so CloudFormation's update fails on
 * its removal.
 */
export const authRemovalRefused = (
  properties: Record<string, unknown>,
  previousProperties: Record<string, unknown>
): boolean =>
  // A removed DefaultAuthScheme is not sent, so the proxy keeps the previous one.
  authRequired({
    DefaultAuthScheme:
      properties['DefaultAuthScheme'] !== undefined
        ? properties['DefaultAuthScheme']
        : previousProperties['DefaultAuthScheme'],
  });

export const leavesProxyWithoutAuth = (
  properties: Record<string, unknown>,
  previousProperties: Record<string, unknown>
): boolean => {
  const desired = properties['Auth'];
  const declaredEmpty = desired === null || (Array.isArray(desired) && desired.length === 0);
  const switchesToNone =
    properties['DefaultAuthScheme'] === 'NONE' &&
    previousProperties['DefaultAuthScheme'] !== 'NONE';
  if (switchesToNone && (desired === undefined || declaredEmpty)) return true;
  return (
    declaredEmpty &&
    JSON.stringify(desired) !== JSON.stringify(previousProperties['Auth']) &&
    authRemovalRefused(properties, previousProperties)
  );
};

export const authRequired = (properties: Record<string, unknown>): boolean => {
  const scheme = properties['DefaultAuthScheme'];
  return scheme === undefined || scheme === 'NONE';
};
