import type { EventBridgeRuleProvider } from '../eventbridge-rule-provider.js';
import {
  RemoveTargetsCommand,
  DeleteRuleCommand,
  ListTargetsByRuleCommand,
  ResourceNotFoundException,
} from '@aws-sdk/client-eventbridge';
import { ProvisioningError } from '../../../utils/error-handler.js';
import { assertRegionMatch, type DeleteContext } from '../../region-check.js';
import { maskerOrIdentity } from '../../masked-retry-logger.js';
import { markDeleteStarted } from '../../delete-started.js';

export async function deleteImpl(
  this: EventBridgeRuleProvider,
  logicalId: string,
  physicalId: string,
  resourceType: string,
  _properties?: Record<string, unknown>,
  context?: DeleteContext
): Promise<void> {
  this.logger.debug(`Deleting EventBridge rule ${logicalId}: ${physicalId}`);

  const ruleName = this.extractRuleNameFromArn(physicalId);
  // Without EventBusName a custom-bus rule reads as not found, and the delete silently orphans it.
  const busParam = this.busParamFromArn(physicalId);
  let stripped = false;

  try {
    let targetIds: string[] = [];
    try {
      const targetsResponse = await this.eventBridgeClient.send(
        new ListTargetsByRuleCommand({ Rule: ruleName, ...busParam })
      );
      targetIds = (targetsResponse.Targets || [])
        .map((t) => t.Id)
        .filter((id): id is string => id !== undefined);
    } catch (error) {
      if (error instanceof ResourceNotFoundException) {
        const clientRegion = await this.eventBridgeClient.config.region();
        assertRegionMatch(
          clientRegion,
          context?.expectedRegion,
          resourceType,
          logicalId,
          physicalId
        );
        this.logger.debug(`Rule ${ruleName} does not exist, skipping deletion`);
        return;
      }
      throw error;
    }

    if (targetIds.length > 0) {
      await this.eventBridgeClient.send(
        new RemoveTargetsCommand({
          Rule: ruleName,
          Ids: targetIds,
          ...busParam,
        })
      );
      stripped = true;
      this.logger.debug(`Removed ${targetIds.length} targets from rule ${ruleName}`);
    }

    await this.eventBridgeClient.send(new DeleteRuleCommand({ Name: ruleName, ...busParam }));

    this.logger.debug(`Successfully deleted EventBridge rule ${logicalId}`);
  } catch (error) {
    if (error instanceof ResourceNotFoundException) {
      const clientRegion = await this.eventBridgeClient.config.region();
      assertRegionMatch(clientRegion, context?.expectedRegion, resourceType, logicalId, physicalId);
      this.logger.debug(`Rule ${ruleName} does not exist, skipping deletion`);
      return;
    }
    const cause = error instanceof Error ? error : undefined;
    const failure = this.wrapCaughtError(
      maskerOrIdentity(context?.maskSecrets),
      error,
      (text) =>
        new ProvisioningError(
          `Failed to delete EventBridge rule ${logicalId}: ${text}`,
          resourceType,
          logicalId,
          physicalId,
          cause
        )
    );
    throw stripped ? markDeleteStarted(failure) : failure;
  }
}
