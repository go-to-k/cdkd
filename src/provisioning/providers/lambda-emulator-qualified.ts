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
import { sdkWaitCapMs } from '../resource-timeout-registry.js';
import { deadlineSleep } from '../../deployment/resource-deadline.js';

/**
 * What the emulator-only `AWS::Lambda::Version` and `AWS::Lambda::Alias`
 * providers share (go-to-k/cdkd#8357): the qualified ARN both record as their
 * physical id, and the provisioned concurrency each can declare on its
 * qualifier.
 */

/** A qualified function ARN split at its LAST `:`, or `undefined` for anything else. */
export function splitQualifiedArn(
  arn: string
): { functionArn: string; qualifier: string } | undefined {
  const match = /^(arn:[^:]+:lambda:[^:]+:[^:]*:function:[^:]+):([^:]+)$/.exec(arn);
  return match ? { functionArn: match[1]!, qualifier: match[2]! } : undefined;
}

/**
 * Refuses (non-retryable) a qualified ARN naming another region than the
 * client's: the call would miss it, and a not-found there reads as deleted.
 */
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

/**
 * The bag a create or update RECORDS when a state-borne block was unusable and
 * skipped: each skipped key takes the value AWS still holds for it (`kept`,
 * the previous record's on an update) or is left out (a create sent nothing).
 * `undefined` when nothing was skipped (record the desired bag).
 */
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

/**
 * `ProvisionedConcurrencyConfig.ProvisionedConcurrentExecutions` as a number,
 * or `undefined` when the block is absent. A malformed block is refused: the
 * caller decides whether that throws (template) or warns (a state record).
 */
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

/**
 * A failed status, AWS's reason at `debug` and its code plus the `--verbose`
 * pointer in the message (go-to-k/cdkd#2319: a thrown message is persisted).
 */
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

/** The operation's `maskSecrets`: a qualifier or function name may be secret-derived. */
export type Mask = (text: string) => string;
const identity: Mask = (text) => text;
const defaultSleep = (ms: number): Promise<void> => deadlineSleep(ms);

/**
 * A qualified ARN for a message, its function name and qualifier each masked
 * as a WHOLE value first: the masker's substring arm skips a secret shorter
 * than its floor, which only the whole-value arm catches.
 */
export function maskedQualifiedArn(arn: string, mask: Mask): string {
  const split = splitQualifiedArn(arn);
  if (!split) return mask(arn);
  const cut = split.functionArn.lastIndexOf(':');
  const name = split.functionArn.slice(cut + 1);
  return mask(`${split.functionArn.slice(0, cut + 1)}${mask(name)}:${mask(split.qualifier)}`);
}

/** The poll interval while provisioned concurrency is allocated, or a version settles. */
export const PROVISIONED_CONCURRENCY_POLL_MS = 1_000;
/** How long either may take before the create or update fails. */
export const PROVISIONED_CONCURRENCY_WAIT_MS = 15 * 60_000;

/**
 * Puts provisioned concurrency on the qualifier and waits until it is
 * `READY`, as CloudFormation's handlers do; `FAILED` throws with AWS's reason.
 */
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
    // go-to-k/cdkd#8731: an explicit larger --resource-timeout raises it.
    const deadline =
      Date.now() + sdkWaitCapMs('AWS::Lambda::Alias', PROVISIONED_CONCURRENCY_WAIT_MS);
    for (;;) {
      const out = await client.send(
        new GetProvisionedConcurrencyConfigCommand({
          FunctionName: functionName,
          Qualifier: qualifier,
        })
      );
      if (out.Status === 'READY') return;
      if (out.Status === 'FAILED') {
        throw wrapStatusReasonError(
          mask,
          `provisioned concurrency on ${shown} FAILED`,
          out.StatusReason
        );
      }
      if (watch.isInterrupted()) throw watch.onInterrupted();
      if (Date.now() >= deadline) {
        throw new Error(
          mask(
            `provisioned concurrency on ${shown} was not READY after ${sdkWaitCapMs('AWS::Lambda::Alias', PROVISIONED_CONCURRENCY_WAIT_MS) / 60_000} minutes (status ${out.Status ?? 'unknown'}).`
          )
        );
      }
      await sleep(PROVISIONED_CONCURRENCY_POLL_MS);
    }
  } finally {
    watch.dispose();
  }
}

/**
 * Waits until a published version leaves `Pending` and no update is in
 * progress on it, as CloudFormation's handler does after `PublishVersion` and
 * `PutFunctionScalingConfig`; `Failed` throws with AWS's reason.
 */
export async function waitForVersionSettled(
  client: LambdaClient,
  versionArn: string,
  mask: Mask = identity,
  sleep: (ms: number) => Promise<void> = defaultSleep
): Promise<void> {
  const shown = maskedQualifiedArn(versionArn, mask);
  const watch = startInterruptWatch(mask(`version ${shown}`));
  try {
    // go-to-k/cdkd#8731: an explicit larger --resource-timeout raises it.
    const deadline =
      Date.now() + sdkWaitCapMs('AWS::Lambda::Version', PROVISIONED_CONCURRENCY_WAIT_MS);
    for (;;) {
      const cfg = await client.send(
        new GetFunctionConfigurationCommand({ FunctionName: versionArn })
      );
      if (cfg.State === 'Failed' || cfg.LastUpdateStatus === 'Failed') {
        throw wrapStatusReasonError(
          mask,
          `version ${shown} is Failed`,
          cfg.State === 'Failed' ? cfg.StateReason : cfg.LastUpdateStatusReason,
          cfg.State === 'Failed' ? cfg.StateReasonCode : cfg.LastUpdateStatusReasonCode
        );
      }
      if (cfg.State !== 'Pending' && cfg.LastUpdateStatus !== 'InProgress') return;
      if (watch.isInterrupted()) throw watch.onInterrupted();
      if (Date.now() >= deadline) {
        throw new Error(
          mask(
            `version ${shown} did not settle within ${sdkWaitCapMs('AWS::Lambda::Version', PROVISIONED_CONCURRENCY_WAIT_MS) / 60_000} minutes (State ${cfg.State ?? 'unknown'}).`
          )
        );
      }
      await sleep(PROVISIONED_CONCURRENCY_POLL_MS);
    }
  } finally {
    watch.dispose();
  }
}

/** Removes the qualifier's provisioned concurrency; none held is already done. */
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

/** The qualifier's provisioned concurrency in the CloudFormation shape, or `undefined` when it has none. */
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
