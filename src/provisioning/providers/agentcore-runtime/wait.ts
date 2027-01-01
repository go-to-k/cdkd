import {
  DeleteAgentRuntimeCommand,
  GetAgentRuntimeCommand,
  ResourceNotFoundException,
  type BedrockAgentCoreControlClient,
  type GetAgentRuntimeCommandOutput,
} from '@aws-sdk/client-bedrock-agentcore-control';
import { halfTimeoutWaitCapMs, sdkWaitPolls } from '../../resource-timeout-registry.js';
import { startInterruptWatch } from '../../interrupt-watch.js';
import { ProvisioningError } from '../../../utils/error-handler.js';
import {
  isRetryableTransientError,
  markNonRetryable,
} from '../../../deployment/retryable-errors.js';
import { describeAwsFailure, describeAwsStatusReason } from '../../../utils/aws-failure-text.js';
import type { MaskerFn } from '../../masked-retry-logger.js';
import { pasteableAwsCommand } from '../../replacement-protection-advice.js';
import { failedReadNote, isTransientReadFailure } from '../../status-read-again.js';
import { waitForGoneAfterDelete } from '../../delete-gone-wait.js';

export const RUNTIME_WAIT_POLL_MS = 5_000;
export const RUNTIME_WAIT_MAX_POLLS = 360;

const IN_FLIGHT: ReadonlySet<string> = new Set(['CREATING', 'UPDATING']);

export interface RuntimeWaitDeps {
  client: Pick<BedrockAgentCoreControlClient, 'send'>;
  sleep: (ms: number) => Promise<void>;
  debug: (message: string) => void;
}

/**
 * Failures must be non-retryable: an engine retry re-sends the create and collides on the name.
 * AWS's failureReason is masked, debug only.
 */
export async function waitForRuntimeReady(
  deps: RuntimeWaitDeps,
  agentRuntimeId: string,
  logicalId: string,
  resourceType: string,
  operation: 'create' | 'update',
  mask: MaskerFn
): Promise<GetAgentRuntimeCommandOutput> {
  deps.debug(
    `Waiting for BedrockAgentCore Runtime ${agentRuntimeId} to be READY after ${operation}`
  );
  const failure = (text: string): ProvisioningError =>
    new ProvisioningError(
      `BedrockAgentCore Runtime ${logicalId} (${agentRuntimeId}) ${text}`,
      resourceType,
      logicalId,
      agentRuntimeId
    );
  const watch = startInterruptWatch(`BedrockAgentCore Runtime ${logicalId} ${operation} wait`);
  try {
    let status: string | undefined;
    let unanswered: unknown;
    const maxPolls = sdkWaitPolls(
      'AWS::BedrockAgentCore::Runtime',
      RUNTIME_WAIT_MAX_POLLS,
      RUNTIME_WAIT_POLL_MS
    );
    for (let poll = 1; poll <= maxPolls; poll++) {
      if (watch.isInterrupted()) throw watch.onInterrupted();
      let runtime: GetAgentRuntimeCommandOutput;
      try {
        runtime = (await deps.client.send(
          new GetAgentRuntimeCommand({ agentRuntimeId })
        )) as GetAgentRuntimeCommandOutput;
      } catch (error) {
        const failed = describeAwsFailure(error);
        if (
          isTransientReadFailure(error) ||
          isRetryableTransientError(error, error instanceof Error ? error.message : '')
        ) {
          unanswered = error;
          deps.debug(
            mask(
              `Status read of runtime ${agentRuntimeId} failed transiently (${failed.detail}); polling on`
            )
          );
          await deps.sleep(RUNTIME_WAIT_POLL_MS);
          continue;
        }
        throw markNonRetryable(
          new ProvisioningError(
            `BedrockAgentCore Runtime ${logicalId} (${agentRuntimeId}) could not be read while cdkd waited for READY after ${operation}: ${failed.summary}`,
            resourceType,
            logicalId,
            agentRuntimeId,
            error instanceof Error ? error : undefined
          )
        );
      }
      unanswered = undefined;
      status = runtime.status;
      if (status === 'READY') return runtime;
      if (status === 'CREATE_FAILED' || status === 'UPDATE_FAILED') {
        // A failed create is deleted right after this throw, so the message must not point the
        // user to GetAgentRuntime.
        const reason = describeAwsStatusReason(
          { message: runtime.failureReason },
          'AWS reported no failureReason.'
        );
        if (reason.redacted) {
          deps.debug(mask(`Runtime ${agentRuntimeId} failureReason: ${reason.detail}`));
        }
        throw markNonRetryable(failure(`entered ${status} during ${operation}. ${reason.summary}`));
      }
      if (status === undefined || !IN_FLIGHT.has(status)) {
        throw markNonRetryable(
          failure(
            `reported status ${status ?? '(none)'} while cdkd waited for READY after ${operation}`
          )
        );
      }
      deps.debug(`Runtime ${agentRuntimeId} is ${status} (poll ${poll}/${maxPolls})`);
      await deps.sleep(RUNTIME_WAIT_POLL_MS);
    }
    throw markNonRetryable(
      failure(
        `was still ${status ?? 'unreadable'} ${(maxPolls * RUNTIME_WAIT_POLL_MS) / 1000}s after the ${operation}${failedReadNote(unanswered)}; ` +
          `re-run once it is READY, or pass --no-wait to return without waiting`
      )
    );
  } finally {
    watch.dispose();
  }
}

/**
 * Best effort: read failures and timeouts return so the delete still runs; only an interrupt
 * throws.
 */
export async function waitForRuntimeSettledBeforeDelete(
  deps: RuntimeWaitDeps,
  agentRuntimeId: string,
  logicalId: string
): Promise<void> {
  const watch = startInterruptWatch(`BedrockAgentCore Runtime ${logicalId} pre-delete wait`);
  try {
    // A soft wait before the delete, deliberately kept at its own cap.
    const maxPolls = RUNTIME_WAIT_MAX_POLLS;
    for (let poll = 1; poll <= maxPolls; poll++) {
      if (watch.isInterrupted()) throw watch.onInterrupted();
      let status: string | undefined;
      try {
        status = (
          (await deps.client.send(
            new GetAgentRuntimeCommand({ agentRuntimeId })
          )) as GetAgentRuntimeCommandOutput
        ).status;
      } catch (error) {
        deps.debug(
          `Pre-delete read of runtime ${agentRuntimeId} failed (${describeAwsFailure(error).summary}); deleting without waiting`
        );
        return;
      }
      if (status === undefined || !IN_FLIGHT.has(status)) return;
      deps.debug(
        `Runtime ${agentRuntimeId} is ${status}; waiting before the delete (poll ${poll}/${maxPolls})`
      );
      await deps.sleep(RUNTIME_WAIT_POLL_MS);
    }
    deps.debug(`Runtime ${agentRuntimeId} is still in flight; deleting anyway`);
  } finally {
    watch.dispose();
  }
}

/** AWS denies the delete of a missing runtime, to an administrator too; only a read tells. */
export async function runtimeReadsAsGone(
  deps: RuntimeWaitDeps,
  agentRuntimeId: string
): Promise<boolean> {
  try {
    await deps.client.send(new GetAgentRuntimeCommand({ agentRuntimeId }));
    return false;
  } catch (error) {
    return error instanceof ResourceNotFoundException;
  }
}

export const RUNTIME_DELETE_MAX_WAIT_MS = 10 * 60_000;

/**
 * A DELETING runtime still holds its name (~3 min). `DELETE_FAILED` must throw, or the record of a
 * live runtime is dropped.
 */
export async function waitForRuntimeGoneAfterDelete(
  deps: RuntimeWaitDeps & { logger: { debug(message: string): void; warn(message: string): void } },
  agentRuntimeId: string,
  logicalId: string,
  resourceType: string
): Promise<void> {
  let failureReason: string | undefined;
  await waitForGoneAfterDelete({
    what: `BedrockAgentCore Runtime ${agentRuntimeId}`,
    resourceType,
    describe: async () => {
      try {
        const runtime = (await deps.client.send(
          new GetAgentRuntimeCommand({ agentRuntimeId })
        )) as GetAgentRuntimeCommandOutput;
        failureReason = runtime.failureReason;
        return runtime.status ?? 'DELETING';
      } catch (error) {
        if (error instanceof ResourceNotFoundException) return undefined;
        throw error;
      }
    },
    failedStatus: (status) => {
      if (status !== 'DELETE_FAILED') return undefined;
      const reason = describeAwsStatusReason(
        { message: failureReason },
        'AWS reported no failureReason.'
      );
      if (reason.redacted) {
        deps.debug(`Runtime ${agentRuntimeId} failureReason: ${reason.detail}`);
      }
      return new ProvisioningError(
        `BedrockAgentCore Runtime ${logicalId} (${agentRuntimeId}) reached DELETE_FAILED after ` +
          `its delete was accepted; AWS will not finish the delete on its own, so cdkd keeps its record. ` +
          reason.summary,
        resourceType,
        logicalId,
        agentRuntimeId
      );
    },
    logger: deps.logger,
    pollIntervalMs: RUNTIME_WAIT_POLL_MS,
    maxWaitMs: halfTimeoutWaitCapMs(resourceType, RUNTIME_DELETE_MAX_WAIT_MS),
    sleep: deps.sleep,
  });
}

/**
 * Safe to delete only without a template `ClientToken`: with one, AWS may return an existing
 * runtime this deploy does not own.
 */
export async function retireFailedRuntimeCreate(
  deps: RuntimeWaitDeps,
  agentRuntimeId: string,
  region: string | undefined,
  mask: MaskerFn
): Promise<string> {
  try {
    await deps.client.send(new DeleteAgentRuntimeCommand({ agentRuntimeId }));
    deps.debug(`Deleted runtime ${agentRuntimeId} left by the failed create`);
    return '';
  } catch (cleanupError) {
    if (cleanupError instanceof ResourceNotFoundException) return '';
    const failed = describeAwsFailure(cleanupError);
    deps.debug(
      mask(`Delete of runtime ${agentRuntimeId} after the failed create failed: ${failed.detail}`)
    );
    return (
      ` The runtime ${agentRuntimeId} it created could not be deleted (${failed.summary}); ` +
      `delete it with: ${deleteRuntimeCommand(agentRuntimeId, region, mask)}`
    );
  }
}

export function keptIdempotentRuntimeNote(
  agentRuntimeId: string,
  region: string | undefined,
  mask: MaskerFn
): string {
  return (
    ` The template declares a ClientToken, so AWS may have returned an existing runtime ` +
    `for it: cdkd left runtime ${agentRuntimeId} in place. If this deploy created it, ` +
    `delete it with: ${deleteRuntimeCommand(agentRuntimeId, region, mask)}`
  );
}

function deleteRuntimeCommand(
  agentRuntimeId: string,
  region: string | undefined,
  mask: MaskerFn
): string {
  const aws = pasteableAwsCommand(mask);
  const regionArg = region ? aws` --region ${region}` : aws``;
  return aws`aws bedrock-agentcore-control delete-agent-runtime --agent-runtime-id ${agentRuntimeId}${regionArg}`.render();
}
