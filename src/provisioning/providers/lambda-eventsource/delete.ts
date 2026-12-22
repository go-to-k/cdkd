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

/**
 * States a mapping passes through on its own; Lambda refuses a delete with
 * `ResourceInUseException` while the mapping is in one of them.
 */
const TRANSITIONAL_STATES: ReadonlySet<string> = new Set([
  'Creating',
  'Updating',
  'Enabling',
  'Disabling',
  'Deleting',
]);

/** How long a refused delete waits for the mapping to settle, and how often it reads. */
export const IN_USE_SETTLE_BUDGET_MS = 5 * 60_000;
export const IN_USE_POLL_INTERVAL_MS = 3_000;

/**
 * How often, and how long, a delete waits for the mapping to be gone
 * (go-to-k/cdkd#7934). Measured us-west-2: a self-managed Kafka mapping in a
 * VPC read `Deleting` for 118 s and 158 s, an MSK one for 13 s; an SQS one
 * for 7-10 s (us-east-1, #7424). The cap stays under the default 30-minute
 * resource deadline; an explicit `--resource-timeout` lowers it to half.
 */
export const DELETE_GONE_POLL_INTERVAL_MS = 3_000;
export const DELETE_GONE_MAX_WAIT_MS = 15 * 60_000;

/**
 * The gone wait's cap: {@link DELETE_GONE_MAX_WAIT_MS}, and under an explicit
 * `--resource-timeout` what is left of its half after the settle wait spent
 * `spentMs` of it, so the two waits together never outlast the deadline.
 */
function goneWaitBudgetMs(resourceType: string, spentMs: number): number {
  const userTimeoutMs = resolvedResourceTimeoutMs(resourceType);
  if (userTimeoutMs === undefined) return DELETE_GONE_MAX_WAIT_MS;
  // go-to-k/cdkd#8731: half the explicit value, raising the cap as well.
  return Math.max(0, userTimeoutMs / 2 - spentMs);
}

/** What the warning says an early stop leaves behind. */
export const DELETE_GONE_CONSEQUENCE =
  'Lambda finishes the delete on its side. Until it does, a mapping in a VPC keeps its network ' +
  "interfaces, which Lambda removes only while the function's execution role still exists: " +
  'deleting that role now can leave them behind, and they block the delete of their security ' +
  'group and subnets.';

function isInUse(error: unknown): boolean {
  return (error as { name?: unknown } | null)?.name === 'ResourceInUseException';
}

/**
 * `DeleteEventSourceMapping`, waiting out a mapping that is still settling
 * (go-to-k/cdkd#7011). A mapping a create left settling (one whose settle wait
 * was cut short, #7132, or made by an older cdkd) refuses a rollback reversing a
 * replacement seconds later with
 * `ResourceInUseException`. Every caller's retry around `delete()` (the
 * rollback's since go-to-k/cdkd#7532) waits under a minute, and a mapping can stay
 * transitional for minutes, so this wait is not redundant with it. The wait
 * runs only after that refusal and only
 * while AWS reports the mapping in a transitional state, so an ordinary delete
 * makes the same single call as before, and a refusal for another reason (its
 * function being torn down) reaches the caller's own retry unchanged.
 */
async function deleteWhenSettled(
  this: LambdaEventSourceMappingProvider,
  logicalId: string,
  physicalId: string,
  resourceType: string
): Promise<void> {
  // Within half an explicit --resource-timeout, so the outer deadline never
  // abandons a wait that keeps sending calls behind it.
  const budgetMs = halfTimeoutWaitCapMs(resourceType, IN_USE_SETTLE_BUDGET_MS);
  const deadline = Date.now() + budgetMs;
  for (;;) {
    throwIfDeadlineExpired();
    try {
      await this.lambdaClient.send(new DeleteEventSourceMappingCommand({ UUID: physicalId }));
      return;
    } catch (error) {
      if (!isInUse(error)) throw error;
      // A vanished mapping is deleted: ResourceNotFoundException reaches the
      // caller's catch. Any other failed read reports the refusal itself.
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
          // An unreadable poll: let the delete itself answer.
          break;
        }
        if (!TRANSITIONAL_STATES.has(current.State ?? '') || Date.now() >= deadline) break;
      }
    } finally {
      watch.dispose();
    }
  }
}

/** The mapping's state, or `undefined` once Lambda answers not-found. */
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

/**
 * go-to-k/cdkd#7936: tell the role deletes that follow that a mapping able to
 * have VPC interfaces is being deleted in this region, so each role is
 * deleted only once Lambda has removed the interfaces made under it
 * (`esm-role-interface-wait.ts`). No API call: an SQS / Kinesis / DynamoDB
 * mapping registers nothing, and a run without such a mapping costs a role's
 * delete nothing.
 */
async function noteMappingDeleteForRoles(
  this: LambdaEventSourceMappingProvider,
  logicalId: string,
  mapping: GetEventSourceMappingCommandOutput
): Promise<void> {
  if (!KIND_HAS_VPC_INTERFACES[classifyEventSource(mapping)]) return;
  noteMappingDelete(await this.lambdaClient.config.region(), logicalId);
}

/**
 * Delete a Lambda Event Source Mapping
 */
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
    // Check if mapping still exists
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
    // go-to-k/cdkd#7934: the delete returns with the mapping `Deleting`, as
    // CloudFormation's handler does not: it reports the delete complete only
    // once GetEventSourceMapping answers not-found. Returning earlier lets the
    // engine delete the function and its execution role while Lambda still
    // holds the mapping's VPC network interfaces; without the role Lambda
    // never removes them (measured us-west-2, a self-managed Kafka mapping:
    // with the role kept the interface was gone when the mapping was; with it
    // deleted 4 s after the call the interface stayed `available`), and the
    // security group's delete failed on them for 16 minutes. Every source
    // kind waits: the mapping is the only thing the wait reads, so no list
    // of VPC-capable kinds can fall behind Lambda's.
    await waitForGoneAfterDelete({
      what: `Event source mapping ${logicalId}`,
      resourceType,
      describe: () => readMappingStateForDelete.call(this, physicalId),
      consequence: DELETE_GONE_CONSEQUENCE,
      // AWS's read-failure text can quote the function's name.
      logger: this.operationSinks(context?.maskSecrets, properties ?? {}),
      pollIntervalMs: DELETE_GONE_POLL_INTERVAL_MS,
      // One half of an explicit --resource-timeout for both waits: the settle
      // wait above may already have spent part of it.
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
    // Ctrl-C during the settle wait: an interruption, never a resource failure.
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
