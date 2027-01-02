import {
  CreateStageCommand,
  DeleteStageCommand,
  GetStageCommand,
  UpdateStageCommand,
  NotFoundException,
  type AccessLogSettings,
  type RouteSettings,
  type UpdateStageCommandInput,
} from '@aws-sdk/client-apigatewayv2';
import {
  ProvisioningError,
  ResourceUpdateNotSupportedError,
} from '../../../utils/error-handler.js';
import { throwIfDeadlineExpired } from '../../../deployment/resource-deadline.js';
import { assertRegionMatch, type DeleteContext } from '../../region-check.js';
import { cdkdRemedy, deployReplaceCommand, proseQuoted } from '../../../utils/pasteable-command.js';
import { markNotGone } from '../../not-gone.js';
import { createMaskedLogSinks, type MaskedLogSinks } from '../../masked-retry-logger.js';
import type {
  CreateContext,
  ResourceCreateResult,
  ResourceUpdateResult,
  ResourceNotFound,
} from '../../../types/resource.js';
import { RESOURCE_NOT_FOUND } from '../../../types/resource.js';
import type { CfnTagEntry } from '../../tag-list.js';
import { unchangedBehindSecretReference } from '../../secret-reference-immutable.js';
import { ApiGatewayV2Provider } from '../apigatewayv2-provider.js';
import { stageTagPath } from './shared.js';

export function stageCreatePreflight(
  logicalId: string,
  resourceType: string,
  properties: Record<string, unknown>,
  _context?: CreateContext
): { apiId: string; stageName: string; tags: CfnTagEntry[] } {
  const apiId = properties['ApiId'] as string;
  const stageName = properties['StageName'] as string;

  if (!apiId || !stageName) {
    throw new ProvisioningError(
      `ApiId and StageName are required for API Gateway V2 Stage ${logicalId}`,
      resourceType,
      logicalId
    );
  }
  const tags = ApiGatewayV2Provider.desiredTags(properties['Tags'], resourceType, logicalId);
  return { apiId, stageName, tags };
}

export async function createStage(
  this: ApiGatewayV2Provider,
  logicalId: string,
  resourceType: string,
  properties: Record<string, unknown>,
  log: MaskedLogSinks
): Promise<ResourceCreateResult> {
  log.debug(`Creating API Gateway V2 Stage ${logicalId}`);

  const { apiId, stageName, tags } = stageCreatePreflight(logicalId, resourceType, properties);

  try {
    await this.getCreateClient().send(
      new CreateStageCommand({
        ApiId: apiId,
        StageName: stageName,
        AutoDeploy: properties['AutoDeploy'] as boolean | undefined,
        Description: properties['Description'] as string | undefined,
        StageVariables: properties['StageVariables'] as Record<string, string> | undefined,
        DefaultRouteSettings: properties['DefaultRouteSettings'] as RouteSettings | undefined,
        AccessLogSettings: properties['AccessLogSettings'] as AccessLogSettings | undefined,
        ClientCertificateId: properties['ClientCertificateId'] as string | undefined,
        DeploymentId: properties['DeploymentId'] as string | undefined,
        RouteSettings: properties['RouteSettings'] as Record<string, RouteSettings> | undefined,
        Tags: ApiGatewayV2Provider.tagRecord(tags),
      })
    );

    log.debug(`Successfully created API Gateway V2 Stage ${logicalId}: ${log.value(stageName)}`);

    return {
      physicalId: stageName,
      attributes: {},
    };
  } catch (error) {
    const cause = error instanceof Error ? error : undefined;
    throw this.wrapMaskedError(
      log,
      error,
      (text) =>
        new ProvisioningError(
          `Failed to create API Gateway V2 Stage ${logicalId}: ${text}`,
          resourceType,
          logicalId,
          undefined,
          cause
        )
    );
  }
}

export async function deleteStage(
  this: ApiGatewayV2Provider,
  logicalId: string,
  physicalId: string,
  resourceType: string,
  properties?: Record<string, unknown>,
  context?: DeleteContext
): Promise<void> {
  this.logger.debug(`Deleting API Gateway V2 Stage ${logicalId}: ${physicalId}`);

  const apiId = properties?.['ApiId'] as string | undefined;
  if (!apiId) {
    throw new ProvisioningError(
      `ApiId is required to delete Stage ${logicalId}`,
      resourceType,
      logicalId,
      physicalId
    );
  }

  try {
    await this.getClient().send(new DeleteStageCommand({ ApiId: apiId, StageName: physicalId }));
    this.logger.debug(`Successfully deleted API Gateway V2 Stage ${logicalId}`);
  } catch (error) {
    if (error instanceof NotFoundException) {
      const clientRegion = await this.getClient().config.region();
      assertRegionMatch(clientRegion, context?.expectedRegion, resourceType, logicalId, physicalId);
      this.logger.debug(`API Gateway V2 Stage ${physicalId} does not exist, skipping deletion`);
      return;
    }

    const cause = error instanceof Error ? error : undefined;
    const thrown = this.wrapMaskedError(
      createMaskedLogSinks(this.logger, context?.maskSecrets),
      error,
      (text) =>
        new ProvisioningError(
          `Failed to delete API Gateway V2 Stage ${logicalId}: ${text}`,
          resourceType,
          logicalId,
          physicalId,
          cause
        )
    );
    throw error instanceof Error && error.name.includes('NotFound') ? markNotGone(thrown) : thrown;
  }
}

export function getStageAttribute(
  this: ApiGatewayV2Provider,
  physicalId: string,
  attributeName: string
): unknown {
  if (attributeName === 'StageName') return physicalId;
  return undefined;
}

export async function readStage(
  this: ApiGatewayV2Provider,
  physicalId: string,
  properties?: Record<string, unknown>
): Promise<Record<string, unknown> | ResourceNotFound | undefined> {
  const apiId = properties?.['ApiId'] as string | undefined;
  if (!apiId) return undefined;

  try {
    const resp = await this.getClient().send(
      new GetStageCommand({ ApiId: apiId, StageName: physicalId })
    );
    const result: Record<string, unknown> = { ApiId: apiId };
    if (resp.StageName !== undefined) result['StageName'] = resp.StageName;
    result['AutoDeploy'] = resp.AutoDeploy ?? false;
    result['Description'] = resp.Description ?? '';

    if (resp.StageVariables !== undefined) result['StageVariables'] = resp.StageVariables;
    if (resp.DefaultRouteSettings !== undefined) {
      result['DefaultRouteSettings'] = resp.DefaultRouteSettings;
    }
    if (resp.AccessLogSettings !== undefined) {
      result['AccessLogSettings'] = resp.AccessLogSettings;
    }
    if (resp.ClientCertificateId !== undefined) {
      result['ClientCertificateId'] = resp.ClientCertificateId;
    }
    // Emit only if declared: AutoDeploy mints new ids, causing phantom drift and `--revert`
    // rolling the stage back.
    if (properties?.['DeploymentId'] !== undefined && resp.DeploymentId !== undefined) {
      result['DeploymentId'] = resp.DeploymentId;
    }
    if (resp.RouteSettings !== undefined) result['RouteSettings'] = resp.RouteSettings;
    result['Tags'] = ApiGatewayV2Provider.observedTags(resp.Tags);
    return result;
  } catch (err) {
    if (err instanceof NotFoundException) return RESOURCE_NOT_FOUND;
    throw err;
  }
}

export async function updateStage(
  this: ApiGatewayV2Provider,
  logicalId: string,
  physicalId: string,
  resourceType: string,
  properties: Record<string, unknown>,
  previousProperties: Record<string, unknown>,
  log: MaskedLogSinks,
  restoreFromAws = false
): Promise<ResourceUpdateResult> {
  const apiId = (properties['ApiId'] ?? previousProperties['ApiId']) as string | undefined;
  if (!apiId) {
    throw new ProvisioningError(
      `ApiId is required to update Stage ${logicalId}`,
      resourceType,
      logicalId,
      physicalId
    );
  }

  if (
    properties['ApiId'] !== undefined &&
    previousProperties['ApiId'] !== undefined &&
    properties['ApiId'] !== previousProperties['ApiId']
  ) {
    throw new ResourceUpdateNotSupportedError(
      resourceType,
      logicalId,
      `ApiId is immutable on AWS::ApiGatewayV2::Stage; re-deploy with ${deployReplaceCommand()}`
    );
  }
  // A secret StageName is recorded as `{{resolve:}}` but passed resolved, so compare against the
  // physical id.
  if (
    properties['StageName'] !== undefined &&
    previousProperties['StageName'] !== undefined &&
    properties['StageName'] !== previousProperties['StageName'] &&
    !(await unchangedBehindSecretReference({
      resourceType,
      key: 'StageName',
      desired: properties['StageName'],
      previous: previousProperties['StageName'],
      physicalName: physicalId,
    }))
  ) {
    throw new ResourceUpdateNotSupportedError(
      resourceType,
      logicalId,
      `StageName is immutable on AWS::ApiGatewayV2::Stage; re-deploy with ${deployReplaceCommand()}`
    );
  }

  const tagDiff = this.planTags(
    properties,
    previousProperties,
    resourceType,
    logicalId,
    physicalId,
    log
  );

  const input: UpdateStageCommandInput = { ApiId: apiId, StageName: physicalId };
  let changed = false;

  // CloudFormation resets a removed `AutoDeploy` to false.
  {
    const r = this.clearableUpdate(
      properties['AutoDeploy'] as boolean | undefined,
      previousProperties['AutoDeploy'] as boolean | undefined,
      false
    );
    if (r.changed) {
      input.AutoDeploy = r.value;
      changed = true;
    }
  }
  // CloudFormation keeps the live `Description` when it is removed, so removal sends nothing.
  if (
    properties['Description'] !== undefined &&
    properties['Description'] !== previousProperties['Description']
  ) {
    input.Description = properties['Description'] as string;
    changed = true;
  }
  // CFn keeps dropped `StageVariables` keys; only a revert clears them, with an empty string.
  if (restoreFromAws) {
    const merged = this.mapWithRemovals(
      properties['StageVariables'],
      previousProperties['StageVariables']
    );
    if (merged !== undefined) {
      input.StageVariables = merged;
      changed = true;
    }
  } else if (
    this.mapEntryAddedOrChanged(properties['StageVariables'], previousProperties['StageVariables'])
  ) {
    input.StageVariables = properties['StageVariables'] as Record<string, string>;
    changed = true;
  }
  if (
    properties['DefaultRouteSettings'] !== undefined &&
    !this.deepEqual(properties['DefaultRouteSettings'], previousProperties['DefaultRouteSettings'])
  ) {
    input.DefaultRouteSettings = properties['DefaultRouteSettings'] as RouteSettings;
    changed = true;
  }
  // UpdateStage merges these blocks; CFn resets them on removal, which needs the dedicated delete
  // APIs.
  if (
    properties['AccessLogSettings'] !== undefined &&
    !this.deepEqual(properties['AccessLogSettings'], previousProperties['AccessLogSettings'])
  ) {
    input.AccessLogSettings = properties['AccessLogSettings'] as AccessLogSettings;
    changed = true;
  }
  const accessLogRemoved =
    properties['AccessLogSettings'] === undefined &&
    previousProperties['AccessLogSettings'] !== undefined;
  if (
    properties['RouteSettings'] !== undefined &&
    !this.deepEqual(properties['RouteSettings'], previousProperties['RouteSettings'])
  ) {
    input.RouteSettings = properties['RouteSettings'] as Record<string, RouteSettings>;
    changed = true;
  }
  // Route settings merge too: a dropped key must be deleted by name.
  const droppedRouteSettingKeys = this.droppedKeys(
    properties['RouteSettings'],
    previousProperties['RouteSettings']
  );
  if (
    properties['ClientCertificateId'] !== undefined &&
    properties['ClientCertificateId'] !== previousProperties['ClientCertificateId']
  ) {
    input.ClientCertificateId = properties['ClientCertificateId'] as string;
    changed = true;
  }
  if (
    properties['DeploymentId'] !== undefined &&
    properties['DeploymentId'] !== previousProperties['DeploymentId']
  ) {
    input.DeploymentId = properties['DeploymentId'] as string;
    changed = true;
  }

  if (!changed) {
    if (accessLogRemoved || droppedRouteSettingKeys.length > 0 || tagDiff.changed) {
      try {
        await this.applyStageRemovals(apiId, physicalId, accessLogRemoved, droppedRouteSettingKeys);
        await this.applyTagDiff(stageTagPath(apiId, physicalId), tagDiff);
      } catch (error) {
        const cause = error instanceof Error ? error : undefined;
        throw this.wrapMaskedError(
          log,
          error,
          (text) =>
            new ProvisioningError(
              `Failed to update API Gateway V2 Stage ${logicalId}: ${text}`,
              resourceType,
              logicalId,
              physicalId,
              cause
            )
        );
      }
      return { physicalId, wasReplaced: false };
    }
    log.debug(`No mutable Stage fields changed for ${logicalId}; skipping UpdateStage`);
    return { physicalId, wasReplaced: false };
  }

  log.debug(`Updating API Gateway V2 Stage ${logicalId}: ${log.value(physicalId)}`);

  try {
    await this.getClient().send(new UpdateStageCommand(input));
    if (restoreFromAws) {
      await resetRouteSettings.call(this, log, apiId, physicalId, properties, previousProperties);
    }
    await this.applyStageRemovals(apiId, physicalId, accessLogRemoved, droppedRouteSettingKeys);
    await this.applyTagDiff(stageTagPath(apiId, physicalId), tagDiff);
    return { physicalId, wasReplaced: false };
  } catch (error) {
    const cause = error instanceof Error ? error : undefined;
    throw this.wrapMaskedError(
      log,
      error,
      (text) =>
        new ProvisioningError(
          `Failed to update API Gateway V2 Stage ${logicalId}: ${text}`,
          resourceType,
          logicalId,
          physicalId,
          cause
        )
    );
  }
}

/**
 * UpdateStage keeps a route's omitted members. Run this only after it accepted the recorded
 * settings, so that a refusal leaves no route without them.
 */
async function resetRouteSettings(
  this: ApiGatewayV2Provider,
  log: MaskedLogSinks,
  apiId: string,
  stageName: string,
  properties: Record<string, unknown>,
  previousProperties: Record<string, unknown>
): Promise<void> {
  const recorded = properties['RouteSettings'] as Record<string, RouteSettings>;
  for (const routeKey of routeKeysWithDroppedMembers(
    recorded,
    previousProperties['RouteSettings']
  )) {
    throwIfDeadlineExpired();
    await this.applyStageRemovals(apiId, stageName, false, [routeKey]);
    // No deadline check before the resend: stopping here leaves the route without its settings.
    try {
      await this.getClient().send(
        new UpdateStageCommand({
          ApiId: apiId,
          StageName: stageName,
          RouteSettings: { [routeKey]: recorded[routeKey]! },
        })
      );
    } catch (error) {
      log.warn(
        `Route "${routeKey}" of stage ${stageName} uses the stage's default settings until its ` +
          `recorded ones are sent again. If this revert fails, run ${proseQuoted(cdkdRemedy('cdkd drift', '--revert'))} again.`
      );
      throw error;
    }
  }
}

function routeKeysWithDroppedMembers(next: unknown, previous: unknown): string[] {
  const settingsOf = (value: unknown): Record<string, unknown> =>
    typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : {};
  const kept = settingsOf(next);
  return Object.entries(settingsOf(previous)).flatMap(([routeKey, live]) => {
    if (!Object.hasOwn(kept, routeKey)) return [];
    const recorded = settingsOf(kept[routeKey]);
    return Object.entries(settingsOf(live)).some(
      ([member, value]) => value !== undefined && recorded[member] === undefined
    )
      ? [routeKey]
      : [];
  });
}
