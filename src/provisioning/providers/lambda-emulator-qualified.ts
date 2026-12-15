import {
  DeleteProvisionedConcurrencyConfigCommand,
  GetFunctionConfigurationCommand,
  GetProvisionedConcurrencyConfigCommand,
  PutProvisionedConcurrencyConfigCommand,
  type LambdaClient,
} from '@aws-sdk/client-lambda';
import { configIntegerRefusal, coerceCfnInteger } from '../config-shape.js';
import { startInterruptWatch } from '../interrupt-watch.js';
import { errorNamed } from '../resource-absence.js';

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
  sleep: (ms: number) => Promise<void> = (ms) => new Promise((r) => setTimeout(r, ms))
): Promise<void> {
  await client.send(
    new PutProvisionedConcurrencyConfigCommand({
      FunctionName: functionName,
      Qualifier: qualifier,
      ProvisionedConcurrentExecutions: executions,
    })
  );
  const watch = startInterruptWatch(`provisioned concurrency on ${qualifier}`);
  try {
    const deadline = Date.now() + PROVISIONED_CONCURRENCY_WAIT_MS;
    for (;;) {
      const out = await client.send(
        new GetProvisionedConcurrencyConfigCommand({
          FunctionName: functionName,
          Qualifier: qualifier,
        })
      );
      if (out.Status === 'READY') return;
      if (out.Status === 'FAILED') {
        throw new Error(
          `provisioned concurrency on ${qualifier} FAILED: ${out.StatusReason ?? 'no reason given'}`
        );
      }
      if (watch.isInterrupted()) throw watch.onInterrupted();
      if (Date.now() >= deadline) {
        throw new Error(
          `provisioned concurrency on ${qualifier} was not READY after ${PROVISIONED_CONCURRENCY_WAIT_MS / 60_000} minutes (status ${out.Status ?? 'unknown'}).`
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
  sleep: (ms: number) => Promise<void> = (ms) => new Promise((r) => setTimeout(r, ms))
): Promise<void> {
  const watch = startInterruptWatch(`version ${versionArn}`);
  try {
    const deadline = Date.now() + PROVISIONED_CONCURRENCY_WAIT_MS;
    for (;;) {
      const cfg = await client.send(
        new GetFunctionConfigurationCommand({ FunctionName: versionArn })
      );
      if (cfg.State === 'Failed' || cfg.LastUpdateStatus === 'Failed') {
        throw new Error(
          `version ${versionArn} is Failed: ${cfg.StateReason ?? cfg.LastUpdateStatusReason ?? 'no reason given'}`
        );
      }
      if (cfg.State !== 'Pending' && cfg.LastUpdateStatus !== 'InProgress') return;
      if (watch.isInterrupted()) throw watch.onInterrupted();
      if (Date.now() >= deadline) {
        throw new Error(
          `version ${versionArn} did not settle within ${PROVISIONED_CONCURRENCY_WAIT_MS / 60_000} minutes (State ${cfg.State ?? 'unknown'}).`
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
