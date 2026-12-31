import { DescribeClustersCommand, type Cluster, type ECSClient } from '@aws-sdk/client-ecs';
import { isDeepStrictEqual } from 'node:util';
import { ProvisioningError } from '../../../utils/error-handler.js';
import { markNonRetryable } from '../../../deployment/retryable-errors.js';
import {
  deadlineSleep,
  enclosingDeadlineRemainingMs,
  isResourceDeadlineStop,
  sleepWithinDeadline,
  throwIfDeadlineExpired,
} from '../../../deployment/resource-deadline.js';
import { describeAwsStatusReason } from '../../../utils/aws-failure-text.js';
import { logicalIdShown } from '../../composite-id.js';
import { commandHole } from '../../../utils/pasteable-command.js';
import { resolvedResourceTimeoutMs } from '../../resource-timeout-registry.js';
import { startInterruptWatch } from '../../interrupt-watch.js';
import type { MaskedLogSinks } from '../../masked-retry-logger.js';
import { failedReadNote, isTransientReadFailure, waitReads } from '../../status-read-again.js';

/**
 * ECS refuses the next cluster write while PutClusterCapacityProviders attachments are
 * UPDATE_IN_PROGRESS.
 */

export const clusterAttachmentsWait = {
  sleep: (ms: number) => deadlineSleep(ms),
  now: () => Date.now(),
};

const CLUSTER_TYPE = 'AWS::ECS::Cluster';
const IN_PROGRESS = 'UPDATE_IN_PROGRESS';

const BUSY_ERROR_NAMES = new Set(['UpdateInProgressException', 'ServerException']);

/**
 * Any difference, including an absent previous key, must send the Put so rollback and `drift
 * --revert` restore providers.
 */
export function capacityProvidersChanged(
  properties: Record<string, unknown>,
  previousProperties: Record<string, unknown>
): boolean {
  return (
    !isDeepStrictEqual(
      previousProperties['CapacityProviders'] ?? null,
      properties['CapacityProviders'] ?? null
    ) ||
    !isDeepStrictEqual(
      previousProperties['DefaultCapacityProviderStrategy'] ?? null,
      properties['DefaultCapacityProviderStrategy'] ?? null
    )
  );
}

export function heldCapacityProviders(previousProperties: Record<string, unknown>): boolean {
  const held = (value: unknown): boolean => Array.isArray(value) && value.length > 0;
  return (
    held(previousProperties['CapacityProviders']) ||
    held(previousProperties['DefaultCapacityProviderStrategy'])
  );
}

async function describeAttachments(
  client: ECSClient,
  cluster: string
): Promise<Cluster | undefined> {
  const out = await client.send(
    new DescribeClustersCommand({ clusters: [cluster], include: ['ATTACHMENTS'] })
  );
  return out?.clusters?.[0];
}

async function attachmentsStatus(client: ECSClient, cluster: string): Promise<string | undefined> {
  return (await describeAttachments(client, cluster))?.attachmentsStatus;
}

function attachmentsLimit(logicalId: string, cluster: string) {
  const maxWaitSeconds = Math.max(600, (resolvedResourceTimeoutMs(CLUSTER_TYPE) ?? 0) / 1000);
  return {
    deadline: clusterAttachmentsWait.now() + maxWaitSeconds * 1000,
    // Non-retryable: an engine retry would re-run this same wait.
    attachmentsTimeout: (note: string): ProvisioningError =>
      markNonRetryable(
        new ProvisioningError(
          `ECS cluster ${logicalIdShown(logicalId)}'s capacity provider attachments were still ${IN_PROGRESS} after ${maxWaitSeconds}s${note}. ` +
            `Re-run once they settle, or raise the limit with --resource-timeout ${CLUSTER_TYPE}=${commandHole('duration')}.`,
          CLUSTER_TYPE,
          logicalId,
          cluster
        )
      ),
  };
}

export async function waitForClusterAttachments(
  client: ECSClient,
  logicalId: string,
  cluster: string,
  log: MaskedLogSinks
): Promise<Cluster | undefined> {
  const { deadline, attachmentsTimeout } = attachmentsLimit(logicalId, cluster);
  const watch = startInterruptWatch(`ECS cluster ${logicalId} attachments wait`);
  const reads = waitReads(log, `ECS cluster ${logicalId} attachments`, 'ends-on-interrupt');
  let delay = 1_000;
  try {
    for (;;) {
      const read = await reads.answer(() => describeAttachments(client, cluster));
      if (read && read.value?.attachmentsStatus !== IN_PROGRESS) return read.value;
      if (clusterAttachmentsWait.now() >= deadline) {
        throw attachmentsTimeout(reads.note());
      }
      if (watch.isInterrupted()) throw watch.onInterrupted();
      log.debug(`ECS cluster ${log.value(cluster)} attachments ${IN_PROGRESS}; waiting ${delay}ms`);
      await clusterAttachmentsWait.sleep(delay);
      if (watch.isInterrupted()) throw watch.onInterrupted();
      delay = Math.min(delay * 2, 5_000);
    }
  } finally {
    watch.dispose();
  }
}

export async function sendWhenAttachmentsSettle<T>(
  client: ECSClient,
  logicalId: string,
  cluster: string,
  log: MaskedLogSinks,
  write: () => Promise<T>
): Promise<T> {
  let lastRefusal: unknown;
  for (let attempt = 1; ; attempt++) {
    throwIfDeadlineExpired(lastRefusal);
    try {
      return await write();
    } catch (error) {
      const name = error instanceof Error ? error.name : undefined;
      if (attempt >= 3 || name === undefined || !BUSY_ERROR_NAMES.has(name)) throw error;
      lastRefusal = error;
      const status = await attachmentsStatus(client, cluster).catch(() => undefined);
      if (status !== IN_PROGRESS) throw error;
      log.debug(
        `ECS cluster ${log.value(cluster)} refused a write with ${name} while its attachments update; waiting`
      );
      try {
        await waitForClusterAttachments(client, logicalId, cluster, log);
      } catch (waitError) {
        if (isResourceDeadlineStop(waitError)) throwIfDeadlineExpired(error);
        throw waitError;
      }
    }
  }
}

const OWN_PUT_GRACE_READS = 3;

const FAILED_ATTACHMENT = /^(CREATE|UPDATE|DELETE)_FAILED$|^FAILED$/;

/**
 * UPDATE_FAILED counts only if this Put was seen UPDATE_IN_PROGRESS; otherwise it is stale: warn,
 * don't throw.
 */
export async function waitForOwnCapacityProviderPut(
  client: ECSClient,
  logicalId: string,
  cluster: string,
  log: MaskedLogSinks,
  putCluster: Cluster | undefined
): Promise<void> {
  let sawInProgress = putCluster?.attachmentsStatus === IN_PROGRESS;
  if (!sawInProgress) {
    const watch = startInterruptWatch(`ECS cluster ${logicalId} attachments wait`);
    try {
      const reads = waitReads(log, `ECS cluster ${logicalId} attachments`, 'ends-on-interrupt');
      const { deadline, attachmentsTimeout } = attachmentsLimit(logicalId, cluster);
      for (let read = 0; ;) {
        const answer = await reads.answer(() => attachmentsStatus(client, cluster));
        const status = answer?.value;
        if (status === IN_PROGRESS) {
          sawInProgress = true;
          break;
        }
        if (answer === undefined) {
          if (clusterAttachmentsWait.now() >= deadline) throw attachmentsTimeout(reads.note());
        } else if (status !== 'UPDATE_FAILED') {
          return;
        } else if (read++ >= OWN_PUT_GRACE_READS) {
          log.warn(
            `ECS cluster ${log.value(cluster)} still reports UPDATE_FAILED attachments from before this update's PutClusterCapacityProviders, which never showed UPDATE_IN_PROGRESS; continuing`
          );
          return;
        }
        if (watch.isInterrupted()) throw watch.onInterrupted();
        await clusterAttachmentsWait.sleep(1_000);
        if (watch.isInterrupted()) throw watch.onInterrupted();
      }
    } finally {
      watch.dispose();
    }
  }
  const settled = await waitForClusterAttachments(client, logicalId, cluster, log);
  if (settled?.attachmentsStatus !== 'UPDATE_FAILED') return;
  // A Put can create an attachment its response omits, so fall back to all failed ones when no
  // touched one failed.
  const touched = new Set(
    (putCluster?.attachments ?? []).map((a) => a.id).filter((id): id is string => Boolean(id))
  );
  const failedAll = (settled.attachments ?? []).filter((a) =>
    FAILED_ATTACHMENT.test(a.status ?? '')
  );
  const failedTouched = failedAll.filter((a) => a.id !== undefined && touched.has(a.id));
  const shown = failedTouched.length > 0 ? failedTouched : failedAll;
  const named = shown.map((a) =>
    `${a.type ?? 'attachment'} ${a.id ?? ''} ${a.status ?? ''}`.trim()
  );
  const details = shown
    .map((a) => (a.details ?? []).map((d) => `${d.name ?? '?'}=${d.value ?? ''}`).join(', '))
    .filter((d) => d !== '');
  const reason = describeAwsStatusReason({ message: details.join('; ') }, '');
  if (reason.redacted) {
    log.debug(`ECS cluster ${log.value(cluster)} failed attachment details: ${reason.detail}`);
  }
  const list = named.length > 0 ? `: ${log.mask(named.join('; '))}` : '';
  throw markNonRetryable(
    new ProvisioningError(
      `ECS cluster ${logicalIdShown(logicalId)} (${log.value(cluster)}): PutClusterCapacityProviders ended with the capacity provider attachments UPDATE_FAILED${list}${reason.redacted ? `. ${reason.summary.trim().replace(/\.$/, '')}` : ''}. ` +
        'Check the capacity providers the template names (an Auto Scaling group provider needs its group and the ECS service-linked role), fix them, then re-run.',
      CLUSTER_TYPE,
      logicalId,
      cluster
    )
  );
}

export const CLUSTER_SETTLE_POLL_MS = 1000;
export const CLUSTER_SETTLE_POLLS = 600;
export const CLUSTER_STALE_READ_GRACE_POLLS = 3;

const CLUSTER_NOT_VISIBLE_GRACE_POLLS = 5;

export interface ClusterSettleOptions {
  readonly staleReadGracePolls?: number;
  readonly pollMs?: number;
  readonly maxPolls?: number;
}

function settling(cluster: Cluster | undefined): boolean {
  return cluster?.status === 'PROVISIONING' || cluster?.attachmentsStatus === IN_PROGRESS;
}

export function clusterWriteNeedsSettle(
  sentServiceConnect: boolean,
  answered: Cluster | undefined
): boolean {
  return sentServiceConnect || settling(answered);
}

/** DeleteCluster fails with UpdateInProgressException while the Service Connect namespace settles. */
export async function waitForClusterSettled(
  client: ECSClient,
  logicalId: string,
  cluster: string,
  log: MaskedLogSinks,
  answered: Cluster | undefined,
  opts: ClusterSettleOptions = {}
): Promise<void> {
  const pollMs = opts.pollMs ?? CLUSTER_SETTLE_POLL_MS;
  const maxPolls = opts.maxPolls ?? CLUSTER_SETTLE_POLLS;
  const gracePolls = opts.staleReadGracePolls ?? CLUSTER_STALE_READ_GRACE_POLLS;
  const what = `ECS cluster ${logicalId} to settle`;
  if (process.env['CDKD_NO_WAIT'] === 'true') {
    log.debug(`Skipping the wait for ${what} (CDKD_NO_WAIT=true)`);
    return;
  }
  const clusterSettleFailure = (head: string, failed: Cluster | undefined): Error => {
    const attachments = (failed?.attachments ?? [])
      .filter((a) => FAILED_ATTACHMENT.test(a.status ?? ''))
      .map((a) => {
        const details = (a.details ?? [])
          .map((d) => `${d.name ?? '?'}=${d.value ?? ''}`)
          .join(', ');
        return `${a.type ?? 'attachment'} ${a.id ?? ''} ${a.status ?? ''}${details ? ` (${details})` : ''}`.trim();
      });
    const reason = describeAwsStatusReason({ message: attachments.join('; ') }, '');
    if (reason.redacted) log.debug(`${head}: ${reason.detail}`);
    return markNonRetryable(
      new ProvisioningError(
        log.mask(reason.redacted ? `${head}. ${reason.summary}` : head),
        CLUSTER_TYPE,
        logicalId,
        cluster
      )
    );
  };
  const describeLast = (c: Cluster | undefined): string =>
    c === undefined
      ? 'none read'
      : `${c.status ?? 'unknown'} / attachments ${c.attachmentsStatus ?? 'none'}`;
  let seenSettling = gracePolls === 0 || settling(answered);
  const watch = startInterruptWatch(log.mask(what));
  let last: Cluster | undefined;
  let unanswered: unknown;
  try {
    for (let poll = 1; poll <= maxPolls; poll++) {
      if (watch.isInterrupted()) throw watch.onInterrupted();
      // The engine's deadline does not cancel this call chain, so the loop must check it.
      if (enclosingDeadlineRemainingMs() <= 0) {
        throw markNonRetryable(
          new Error(
            log.mask(
              `The resource timeout expired while waiting for ${what} (last status: ` +
                `${describeLast(last)})${failedReadNote(unanswered)}; the change is not confirmed`
            )
          )
        );
      }
      let read = false;
      try {
        last = await describeAttachments(client, cluster);
        read = true;
        unanswered = undefined;
      } catch (error) {
        if (!isTransientReadFailure(error)) throw error;
        unanswered = error;
        log.debug(
          `A read while waiting for ${what} was throttled or failed server-side; reading again`
        );
      }
      if (read) {
        if (last === undefined) {
          if (poll > CLUSTER_NOT_VISIBLE_GRACE_POLLS) {
            throw clusterSettleFailure(
              `ECS cluster ${logicalIdShown(logicalId)} (${log.value(cluster)}) could not be read back while settling`,
              undefined
            );
          }
        } else if (last.status === 'FAILED') {
          throw clusterSettleFailure(
            `ECS cluster ${logicalIdShown(logicalId)} (${log.value(cluster)}) settled as ` +
              `${describeLast(last)}, expected ACTIVE / attachments UPDATE_COMPLETE`,
            last
          );
        } else if (settling(last)) {
          seenSettling = true;
        } else if (!seenSettling && poll <= gracePolls) {
          // During the grace polls this read may still show the cluster from before the call, so
          // keep polling.
        } else if (
          last.status === 'ACTIVE' &&
          (last.attachmentsStatus === undefined || last.attachmentsStatus === 'UPDATE_COMPLETE')
        ) {
          return;
        } else if (
          last.status === 'ACTIVE' &&
          last.attachmentsStatus === 'UPDATE_FAILED' &&
          !seenSettling
        ) {
          log.warn(
            `ECS cluster ${log.value(cluster)} still reports UPDATE_FAILED attachments from before this update, which never showed UPDATE_IN_PROGRESS; continuing`
          );
          return;
        } else {
          throw clusterSettleFailure(
            `ECS cluster ${logicalIdShown(logicalId)} (${log.value(cluster)}) settled as ` +
              `${describeLast(last)}, expected ACTIVE / attachments UPDATE_COMPLETE`,
            last
          );
        }
      }
      if (poll === maxPolls) break;
      await sleepWithinDeadline(
        Math.max(0, Math.min(pollMs, enclosingDeadlineRemainingMs())),
        (ms) => clusterAttachmentsWait.sleep(ms)
      );
    }
  } finally {
    watch.dispose();
  }
  throw markNonRetryable(
    new Error(
      log.mask(
        `Timed out waiting for ${what}: still ${describeLast(last)} after ` +
          `${(maxPolls * pollMs) / 1000} seconds${failedReadNote(unanswered)}; the change is not confirmed`
      )
    )
  );
}
