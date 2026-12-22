import {
  DescribeDBProxyTargetsCommand,
  type DBProxyTarget,
  type RDSClient,
} from '@aws-sdk/client-rds';
import { startInterruptWatch } from '../../interrupt-watch.js';
import {
  isThrottlingError,
  isTransientServerError,
  markNonRetryable,
} from '../../../deployment/retryable-errors.js';
import {
  enclosingDeadlineRemainingMs,
  sleepWithinDeadline,
} from '../../../deployment/resource-deadline.js';
import { describeAwsStatusReason } from '../../../utils/aws-failure-text.js';
import type { MaskedLogSinks } from '../../masked-retry-logger.js';

/**
 * UNUSED counts as settled (a resting state). Failures the wait itself decides are non-retryable:
 * a retry would register the targets again.
 */

export interface ProxyTargetsWaitOptions {
  readonly pollMs?: number;
  readonly maxPolls?: number;
}

export const PROXY_TARGETS_POLL_MS = 3000;
export const PROXY_TARGETS_POLLS = 300;
export const PROXY_TARGET_FAILURE_GRACE_POLLS = 3;

const FAILURE_REASONS: ReadonlySet<string> = new Set([
  'CONNECTION_FAILED',
  'AUTH_FAILURE',
  'INVALID_REPLICATION_STATE',
]);

export interface RegisteredProxyTargets {
  readonly clusters: readonly string[];
  readonly instances: readonly string[];
}

/** A cluster is judged by its member rows (TrackedClusterId), never its TRACKED_CLUSTER row. */
function rowsFor(targets: readonly DBProxyTarget[], kind: 'cluster' | 'instance', id: string) {
  return targets.filter((t) =>
    kind === 'cluster'
      ? t.Type !== 'TRACKED_CLUSTER' && t.TrackedClusterId === id
      : t.Type !== 'TRACKED_CLUSTER' && !t.TrackedClusterId && t.RdsResourceId === id
  );
}

const healthOf = (t: DBProxyTarget): string =>
  [t.TargetHealth?.State ?? 'no state', t.TargetHealth?.Reason].filter(Boolean).join('/');

export async function waitForProxyTargetsAvailable(
  client: RDSClient,
  logicalId: string,
  dbProxyName: string,
  targetGroupName: string,
  registered: RegisteredProxyTargets,
  log: MaskedLogSinks,
  wrapReadError: (error: unknown) => Error,
  opts: ProxyTargetsWaitOptions = {}
): Promise<void> {
  const what = `the targets of DB proxy target group ${logicalId} to read AVAILABLE`;
  if (registered.clusters.length === 0 && registered.instances.length === 0) return;
  if (process.env['CDKD_NO_WAIT'] === 'true') {
    log.debug(`Skipping the wait for ${what} (CDKD_NO_WAIT=true)`);
    return;
  }
  const pollMs = opts.pollMs ?? PROXY_TARGETS_POLL_MS;
  const maxPolls = opts.maxPolls ?? PROXY_TARGETS_POLLS;
  const watched = [
    ...registered.clusters.map((id) => ({ kind: 'cluster' as const, id })),
    ...registered.instances.map((id) => ({ kind: 'instance' as const, id })),
  ];
  let last = 'none read';
  let failingPolls = 0;
  const watch = startInterruptWatch(log.mask(what));
  try {
    for (let poll = 1; poll <= maxPolls; poll++) {
      if (watch.isInterrupted()) throw watch.onInterrupted();
      // The engine's deadline does not cancel this call chain, so check it here.
      if (enclosingDeadlineRemainingMs() <= 0) {
        throw markNonRetryable(
          new Error(
            log.mask(
              `The resource timeout expired while waiting for ${what} (last read: ${last}); ` +
                `the registration is not confirmed`
            )
          )
        );
      }
      let targets: DBProxyTarget[] | undefined;
      try {
        targets = await readTargets(client, dbProxyName, targetGroupName);
      } catch (error) {
        if (!(isThrottlingError(error) || isTransientServerError(error))) {
          throw wrapReadError(error);
        }
        log.debug(
          `A read while waiting for ${what} was throttled or failed server-side; reading again`
        );
      }
      if (targets !== undefined) {
        const pending: string[] = [];
        let failure: { id: string; row: DBProxyTarget } | undefined;
        for (const { kind, id } of watched) {
          const rows = rowsFor(targets, kind, id);
          if (rows.length === 0) {
            pending.push(`${log.value(id)} not listed`);
            continue;
          }
          for (const row of rows) {
            const state = row.TargetHealth?.State;
            if (state === 'AVAILABLE' || state === 'UNUSED') continue;
            pending.push(`${log.value(row.RdsResourceId ?? id)} ${healthOf(row)}`);
            if (
              failure === undefined &&
              row.TargetHealth?.State === 'UNAVAILABLE' &&
              FAILURE_REASONS.has(row.TargetHealth.Reason ?? '')
            ) {
              failure = { id: row.RdsResourceId ?? id, row };
            }
          }
        }
        if (pending.length === 0) return;
        last = pending.join(', ');
        failingPolls = failure === undefined ? 0 : failingPolls + 1;
        if (failure !== undefined && failingPolls >= PROXY_TARGET_FAILURE_GRACE_POLLS) {
          const reason = failure.row.TargetHealth?.Reason ?? '';
          const head =
            `DB proxy target group ${logicalId}: target ${log.value(failure.id)} of proxy ` +
            `${log.value(dbProxyName)} reads UNAVAILABLE (${reason}), expected AVAILABLE`;
          const text = describeAwsStatusReason(
            { code: reason, message: failure.row.TargetHealth?.Description },
            ''
          );
          if (text.redacted) log.debug(`${head}: ${text.detail}`);
          throw markNonRetryable(
            new Error(log.mask(text.redacted ? `${head}. ${text.summary}` : head))
          );
        }
      }
      if (poll === maxPolls) break;
      await sleepWithinDeadline(Math.max(0, Math.min(pollMs, enclosingDeadlineRemainingMs())));
    }
  } finally {
    watch.dispose();
  }
  throw markNonRetryable(
    new Error(
      log.mask(
        `Timed out waiting for ${what}: still ${last} after ${(maxPolls * pollMs) / 1000} ` +
          `seconds; the registration is not confirmed`
      )
    )
  );
}

/** More pages of DescribeDBProxyTargets than any target group returns. */
const MAX_TARGET_PAGES = 100;

async function readTargets(
  client: RDSClient,
  dbProxyName: string,
  targetGroupName: string
): Promise<DBProxyTarget[] | undefined> {
  const out: DBProxyTarget[] = [];
  const seen = new Set<string>();
  let marker: string | undefined;
  // Bounded on its own (go-to-k/cdkd#8837): a marker repeated, or more pages
  // than a target group can hold, ends the read as unreadable. A deadline
  // passed between pages ends it unread (`undefined`): the poll reports it.
  for (let page = 0; page < MAX_TARGET_PAGES; page++) {
    if (page > 0 && enclosingDeadlineRemainingMs() <= 0) return undefined;
    const response = await client.send(
      new DescribeDBProxyTargetsCommand({
        DBProxyName: dbProxyName,
        TargetGroupName: targetGroupName,
        ...(marker ? { Marker: marker } : {}),
      })
    );
    out.push(...(response.Targets ?? []));
    marker = response.Marker;
    if (!marker) return out;
    if (seen.has(marker)) break;
    seen.add(marker);
  }
  throw new Error(`DescribeDBProxyTargets did not finish paging within ${MAX_TARGET_PAGES} pages`);
}
