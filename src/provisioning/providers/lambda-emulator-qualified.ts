import {
  DeleteProvisionedConcurrencyConfigCommand,
  GetFunctionConfigurationCommand,
  GetProvisionedConcurrencyConfigCommand,
  PutProvisionedConcurrencyConfigCommand,
  type LambdaClient,
} from '@aws-sdk/client-lambda';
import { describeAwsStatusReason } from '../../utils/aws-failure-text.js';
import { safeMsg } from '../../utils/display-safe.js';
import { canonicalizeRegion } from '../../utils/aws-partition.js';
import { markNonRetryable } from '../../deployment/retryable-errors/marks.js';
import { getLogger } from '../../utils/logger.js';
import { configIntegerRefusal, coerceCfnInteger } from '../config-shape.js';
import { startInterruptWatch } from '../interrupt-watch.js';
import { errorNamed } from '../resource-absence.js';
import { waitReads } from '../status-read-again.js';
import { sdkWaitCapMs } from '../resource-timeout-registry.js';
import { deadlineSleep } from '../../deployment/resource-deadline.js';

export function splitQualifiedArn(
  arn: string
): { functionArn: string; qualifier: string } | undefined {
  const match = /^(arn:[^:]+:lambda:[^:]+:[^:]*:function:[^:]+):([^:]+)$/.exec(arn);
  return match ? { functionArn: match[1]!, qualifier: match[2]! } : undefined;
}

/** Refuse another region before calling: a not-found there would read as deleted. */
export async function assertArnInClientRegion(
  client: LambdaClient,
  arn: string,
  what: string
): Promise<void> {
  const arnRegion = canonicalizeRegion(arn.split(':')[3] ?? '');
  const clientRegion = canonicalizeRegion((await client.config.region())?.trim() ?? '');
  if (arnRegion === '' || arnRegion !== clientRegion) {
    throw markNonRetryable(
      new Error(
        `${what} is in region ${arnRegion || 'unknown'}, but this run's Lambda client is in ${clientRegion || 'an unknown region'}, so cdkd cannot address it. Re-run with --region set to the stack's region.`
      )
    );
  }
}

export function recordedWithSkipped(
  desired: Record<string, unknown>,
  skipped: readonly string[],
  kept: Record<string, unknown> = {}
): Record<string, unknown> | undefined {
  if (skipped.length === 0) return undefined;
  const out = { ...desired };
  for (const key of skipped) {
    if (kept[key] !== undefined) out[key] = kept[key];
    else delete out[key];
  }
  return out;
}

export function provisionedConcurrency(value: unknown): number | undefined {
  if (value == null) return undefined;
  const refusal = configIntegerRefusal(
    value,
    'ProvisionedConcurrentExecutions',
    'ProvisionedConcurrencyConfig',
    1
  );
  if (refusal !== undefined) throw new Error(refusal);
  const n = coerceCfnInteger((value as Record<string, unknown>)['ProvisionedConcurrentExecutions']);
  if (n === undefined) {
    throw new Error('ProvisionedConcurrencyConfig needs ProvisionedConcurrentExecutions.');
  }
  return n;
}

/** Thrown messages are persisted: AWS's reason goes to debug only. */
function wrapStatusReasonError(
  mask: Mask,
  head: string,
  reason: string | undefined,
  code?: string
): Error {
  const text = describeAwsStatusReason({ code, message: reason }, 'no reason given');
  if (text.redacted) getLogger().debug(mask(safeMsg`${head}: ${mask(text.detail)}`));
  return new Error(mask(`${head}. ${text.summary}`));
}

export type Mask = (text: string) => string;
const identity: Mask = (text) => text;
const defaultSleep = (ms: number): Promise<void> => deadlineSleep(ms);

/** Mask name and qualifier as whole values first: substring masking skips very short secrets. */
export function maskedQualifiedArn(arn: string, mask: Mask): string {
  const split = splitQualifiedArn(arn);
  if (!split) return mask(arn);
  const cut = split.functionArn.lastIndexOf(':');
  const name = split.functionArn.slice(cut + 1);
  return mask(`${split.functionArn.slice(0, cut + 1)}${mask(name)}:${mask(split.qualifier)}`);
}

export const PROVISIONED_CONCURRENCY_POLL_MS = 1_000;
export const PROVISIONED_CONCURRENCY_WAIT_MS = 15 * 60_000;

export async function putProvisionedConcurrency(
  client: LambdaClient,
  functionName: string,
  qualifier: string,
  executions: number,
  mask: Mask = identity,
  sleep: (ms: number) => Promise<void> = defaultSleep
): Promise<void> {
  await client.send(
    new PutProvisionedConcurrencyConfigCommand({
      FunctionName: functionName,
      Qualifier: qualifier,
      ProvisionedConcurrentExecutions: executions,
    })
  );
  const shown = mask(qualifier);
  const watch = startInterruptWatch(mask(`provisioned concurrency on ${shown}`));
  try {
    const deadline =
      Date.now() + sdkWaitCapMs('AWS::Lambda::Alias', PROVISIONED_CONCURRENCY_WAIT_MS);
    const reads = waitReads(
      getLogger(),
      `provisioned concurrency on ${shown}`,
      'ends-on-interrupt',
      mask
    );
    for (;;) {
      const out = await reads.next(() =>
        client.send(
          new GetProvisionedConcurrencyConfigCommand({
            FunctionName: functionName,
            Qualifier: qualifier,
          })
        )
      );
      if (out?.Status === 'READY') return;
      if (out?.Status === 'FAILED') {
        throw wrapStatusReasonError(
          mask,
          `provisioned concurrency on ${shown} FAILED`,
          out.StatusReason
        );
      }
      if (watch.isInterrupted()) throw watch.onInterrupted();
      if (Date.now() >= deadline) {
        throw markNonRetryable(
          new Error(
            mask(
              `provisioned concurrency on ${shown} was not READY after ${sdkWaitCapMs('AWS::Lambda::Alias', PROVISIONED_CONCURRENCY_WAIT_MS) / 60_000} minutes (status ${out?.Status ?? 'unknown'})${reads.note()}.`
            )
          )
        );
      }
      await sleep(PROVISIONED_CONCURRENCY_POLL_MS);
    }
  } finally {
    watch.dispose();
  }
}

export async function waitForVersionSettled(
  client: LambdaClient,
  versionArn: string,
  mask: Mask = identity,
  sleep: (ms: number) => Promise<void> = defaultSleep
): Promise<void> {
  const shown = maskedQualifiedArn(versionArn, mask);
  const watch = startInterruptWatch(mask(`version ${shown}`));
  try {
    const deadline =
      Date.now() + sdkWaitCapMs('AWS::Lambda::Version', PROVISIONED_CONCURRENCY_WAIT_MS);
    const reads = waitReads(getLogger(), `version ${shown}`, 'ends-on-interrupt', mask);
    for (;;) {
      const cfg = await reads.next(() =>
        client.send(new GetFunctionConfigurationCommand({ FunctionName: versionArn }))
      );
      if (cfg?.State === 'Failed' || cfg?.LastUpdateStatus === 'Failed') {
        throw wrapStatusReasonError(
          mask,
          `version ${shown} is Failed`,
          cfg.State === 'Failed' ? cfg.StateReason : cfg.LastUpdateStatusReason,
          cfg.State === 'Failed' ? cfg.StateReasonCode : cfg.LastUpdateStatusReasonCode
        );
      }
      if (cfg && cfg.State !== 'Pending' && cfg.LastUpdateStatus !== 'InProgress') return;
      if (watch.isInterrupted()) throw watch.onInterrupted();
      if (Date.now() >= deadline) {
        throw markNonRetryable(
          new Error(
            mask(
              `version ${shown} did not settle within ${sdkWaitCapMs('AWS::Lambda::Version', PROVISIONED_CONCURRENCY_WAIT_MS) / 60_000} minutes (State ${cfg?.State ?? 'unknown'})${reads.note()}.`
            )
          )
        );
      }
      await sleep(PROVISIONED_CONCURRENCY_POLL_MS);
    }
  } finally {
    watch.dispose();
  }
}

export async function deleteProvisionedConcurrency(
  client: LambdaClient,
  functionName: string,
  qualifier: string
): Promise<void> {
  try {
    await client.send(
      new DeleteProvisionedConcurrencyConfigCommand({
        FunctionName: functionName,
        Qualifier: qualifier,
      })
    );
  } catch (error) {
    if (errorNamed(error, 'ProvisionedConcurrencyConfigNotFoundException')) return;
    throw error;
  }
}

export async function readProvisionedConcurrency(
  client: LambdaClient,
  functionName: string,
  qualifier: string
): Promise<{ ProvisionedConcurrentExecutions: number } | undefined> {
  try {
    const out = await client.send(
      new GetProvisionedConcurrencyConfigCommand({
        FunctionName: functionName,
        Qualifier: qualifier,
      })
    );
    const n = out.RequestedProvisionedConcurrentExecutions;
    return n === undefined ? undefined : { ProvisionedConcurrentExecutions: n };
  } catch (error) {
    if (errorNamed(error, 'ProvisionedConcurrencyConfigNotFoundException')) return undefined;
    throw error;
  }
}
