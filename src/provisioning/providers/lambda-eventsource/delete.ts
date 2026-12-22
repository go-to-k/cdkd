import {
  DeleteEventSourceMappingCommand,
  GetEventSourceMappingCommand,
  ResourceNotFoundException,
  type GetEventSourceMappingCommandOutput,
} from '@aws-sdk/client-lambda';
import type { LambdaEventSourceMappingProvider } from '../lambda-eventsource-provider.js';
import { ProvisioningError } from '../../../utils/error-handler.js';
import { safeMsg } from '../../../utils/display-safe.js';
import { assertRegionMatch, type DeleteContext } from '../../region-check.js';
import { isInterruptedWaitError, startInterruptWatch } from '../../interrupt-watch.js';
import {
  resolvedResourceTimeoutMs,
  halfTimeoutWaitCapMs,
} from '../../resource-timeout-registry.js';
import { waitForGoneAfterDelete } from '../../delete-gone-wait.js';
import { KIND_HAS_VPC_INTERFACES, noteMappingDelete } from '../../esm-role-interface-wait.js';
import { classifyEventSource } from './shared.js';
import { deadlineSleep, throwIfDeadlineExpired } from '../../../deployment/resource-deadline.js';

const TRANSITIONAL_STATES: ReadonlySet<string> = new Set([
  'Creating',
  'Updating',
  'Enabling',
  'Disabling',
  'Deleting',
]);

export const IN_USE_SETTLE_BUDGET_MS = 5 * 60_000;
export const IN_USE_POLL_INTERVAL_MS = 3_000;

/** DELETE_GONE_MAX_WAIT_MS must stay under the default 30-minute resource deadline. */
export const DELETE_GONE_POLL_INTERVAL_MS = 3_000;
export const DELETE_GONE_MAX_WAIT_MS = 15 * 60_000;

function goneWaitBudgetMs(resourceType: string, spentMs: number): number {
  const userTimeoutMs = resolvedResourceTimeoutMs(resourceType);
  if (userTimeoutMs === undefined) return DELETE_GONE_MAX_WAIT_MS;
  return Math.max(0, userTimeoutMs / 2 - spentMs);
}

export const DELETE_GONE_CONSEQUENCE =
  'Lambda finishes the delete on its side. Until it does, a mapping in a VPC keeps its network ' +
  "interfaces, which Lambda removes only while the function's execution role still exists: " +
  'deleting that role now can leave them behind, and they block the delete of their security ' +
  'group and subnets.';

function isInUse(error: unknown): boolean {
  return (error as { name?: unknown } | null)?.name === 'ResourceInUseException';
}

/**
 * Not redundant with the callers' delete() retries: they wait under a minute, and a mapping can
 * stay transitional for minutes.
 */
async function deleteWhenSettled(
  this: LambdaEventSourceMappingProvider,
  logicalId: string,
  physicalId: string,
  resourceType: string
): Promise<void> {
  const budgetMs = halfTimeoutWaitCapMs(resourceType, IN_USE_SETTLE_BUDGET_MS);
  const deadline = Date.now() + budgetMs;
  for (;;) {
    throwIfDeadlineExpired();
    try {
      await this.lambdaClient.send(new DeleteEventSourceMappingCommand({ UUID: physicalId }));
      return;
    } catch (error) {
      if (!isInUse(error)) throw error;
      let state: string | undefined;
      try {
        state = (
          await this.lambdaClient.send(new GetEventSourceMappingCommand({ UUID: physicalId }))
        ).State;
      } catch (readError) {
        if (readError instanceof ResourceNotFoundException) throw readError;
        throw error;
      }
      if (!TRANSITIONAL_STATES.has(state ?? '') || Date.now() >= deadline) throw error;
    }
    this.logger.debug(
      safeMsg`Event source mapping ${logicalId} is still settling; waiting before retrying the delete`
    );
    const watch = startInterruptWatch(`event source mapping ${logicalId} delete wait`);
    try {
      for (;;) {
        await deadlineSleep(IN_USE_POLL_INTERVAL_MS);
        if (watch.isInterrupted()) throw watch.onInterrupted();
        let current;
        try {
          current = await this.lambdaClient.send(
            new GetEventSourceMappingCommand({ UUID: physicalId })
          );
        } catch (readError) {
          if (readError instanceof ResourceNotFoundException) throw readError;
          break;
        }
        if (!TRANSITIONAL_STATES.has(current.State ?? '') || Date.now() >= deadline) break;
      }
    } finally {
      watch.dispose();
    }
  }
}

async function readMappingStateForDelete(
  this: LambdaEventSourceMappingProvider,
  physicalId: string
): Promise<string | undefined> {
  try {
    const mapping = await this.lambdaClient.send(
      new GetEventSourceMappingCommand({ UUID: physicalId })
    );
    return mapping.State ?? 'unknown';
  } catch (error) {
    if (error instanceof ResourceNotFoundException) return undefined;
    throw error;
  }
}

async function noteMappingDeleteForRoles(
  this: LambdaEventSourceMappingProvider,
  logicalId: string,
  mapping: GetEventSourceMappingCommandOutput
): Promise<void> {
  if (!KIND_HAS_VPC_INTERFACES[classifyEventSource(mapping)]) return;
  noteMappingDelete(await this.lambdaClient.config.region(), logicalId);
}

export async function deleteImpl(
  this: LambdaEventSourceMappingProvider,
  logicalId: string,
  physicalId: string,
  resourceType: string,
  properties?: Record<string, unknown>,
  context?: DeleteContext
): Promise<void> {
  this.logger.debug(`Deleting event source mapping ${logicalId}: ${physicalId}`);

  try {
    let mapping: GetEventSourceMappingCommandOutput;
    try {
      mapping = await this.lambdaClient.send(
        new GetEventSourceMappingCommand({ UUID: physicalId })
      );
    } catch (error) {
      if (error instanceof ResourceNotFoundException) {
        const clientRegion = await this.lambdaClient.config.region();
        assertRegionMatch(
          clientRegion,
          context?.expectedRegion,
          resourceType,
          logicalId,
          physicalId
        );
        this.logger.debug(`Event source mapping ${physicalId} does not exist, skipping deletion`);
        return;
      }
      throw error;
    }

    await noteMappingDeleteForRoles.call(this, logicalId, mapping);
    const startedAt = Date.now();
    await deleteWhenSettled.call(this, logicalId, physicalId, resourceType);
    // Wait until gone: if the execution role is deleted first, Lambda never removes the mapping's
    // VPC network interfaces.
    await waitForGoneAfterDelete({
      what: `Event source mapping ${logicalId}`,
      resourceType,
      describe: () => readMappingStateForDelete.call(this, physicalId),
      consequence: DELETE_GONE_CONSEQUENCE,
      // Keep the masked sinks: AWS's read-failure text can quote the function's name.
      logger: this.operationSinks(context?.maskSecrets, properties ?? {}),
      pollIntervalMs: DELETE_GONE_POLL_INTERVAL_MS,
      maxWaitMs: goneWaitBudgetMs(resourceType, Date.now() - startedAt),
    });
    this.logger.debug(`Successfully deleted event source mapping ${logicalId}`);
  } catch (error) {
    if (error instanceof ResourceNotFoundException) {
      const clientRegion = await this.lambdaClient.config.region();
      assertRegionMatch(clientRegion, context?.expectedRegion, resourceType, logicalId, physicalId);
      this.logger.debug(`Event source mapping ${physicalId} does not exist, skipping deletion`);
      return;
    }
    if (isInterruptedWaitError(error)) throw error;
    const cause = error instanceof Error ? error : undefined;
    throw this.wrapMaskedError(
      this.operationSinks(context?.maskSecrets, properties ?? {}),
      error,
      (text) =>
        new ProvisioningError(
          `Failed to delete event source mapping ${logicalId}: ${text}`,
          resourceType,
          logicalId,
          physicalId,
          cause
        )
    );
  }
}
