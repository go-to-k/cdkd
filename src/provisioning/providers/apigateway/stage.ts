import type { ApiGatewayProvider } from '../apigateway-provider.js';
import {
  CreateStageCommand,
  UpdateStageCommand,
  DeleteStageCommand,
  NotFoundException,
} from '@aws-sdk/client-api-gateway';
import type { CacheClusterSize } from '@aws-sdk/client-api-gateway';
import { describeAwsFailure } from '../../../utils/aws-failure-text.js';
import { refuseMalformedDesiredTags } from '../../tag-list.js';
import { ProvisioningError } from '../../../utils/error-handler.js';
import { generatedNameFor } from '../../resource-name.js';
import { assertRegionMatch, type DeleteContext } from '../../region-check.js';
import { markNotGone } from '../../not-gone.js';
import type {
  CreateContext,
  ResourceCreateResult,
  ResourceUpdateResult,
} from '../../../types/resource.js';
import type { MaskedLogSinks } from '../../masked-retry-logger.js';
import {
  STAGE_KEPT_ON_REMOVAL,
  STAGE_REFERENTS,
  warnKeptMethodSettingFields,
  accessLogFormatClears,
  withKeptAccessLogMembers,
  withKeptOverrides,
  withKeptRemovals,
  type KeepMode,
} from './removal-restore.js';
import { isRedactedRecordedValue } from '../../redacted-delete-address.js';
import { markAuxiliaryFailure, markCreatedBeforeFailure } from '../../auxiliary-failure.js';
import { reportCreatedResource, retractCreatedResource } from '../../created-resource-sink.js';
import {
  type CfnStageAccessLogSetting,
  type CfnStageCanarySetting,
  isPlainObjectBlock,
  normalizeAccessLogDestinationArn,
  toSdkCanarySettings,
  type CfnStageMethodSetting,
  buildMethodSettingsPatchOps,
} from './shared.js';
import { withMovedReferentsKept } from './stage-referent-detach.js';
import { continueAfterDeadline } from '../../../deployment/resource-deadline.js';

/** Must make no AWS call: a destroy-then-create replacement runs it BEFORE deleting the old stage. */
export function createStagePreflight(
  logicalId: string,
  resourceType: string,
  properties: Record<string, unknown>,
  _context?: CreateContext
): {
  desiredTags: ReturnType<typeof refuseMalformedDesiredTags>;
  restApiId: string;
  deploymentId: string;
  stageName: string;
} {
  const desiredTags = refuseMalformedDesiredTags(properties['Tags'], resourceType, logicalId);

  const restApiId = properties['RestApiId'] as string;
  const deploymentId = properties['DeploymentId'] as string;

  if (!restApiId || !deploymentId) {
    throw new ProvisioningError(
      `RestApiId and DeploymentId are required for API Gateway Stage ${logicalId}`,
      resourceType,
      logicalId
    );
  }

  // An omitted StageName is generated, as CloudFormation does; a declared empty one is left for
  // the refusal.
  const stageName =
    (properties['StageName'] as string | undefined) ??
    generatedNameFor('AWS::ApiGateway::Stage', logicalId);
  if (!stageName) {
    throw new ProvisioningError(
      `StageName must not be empty for API Gateway Stage ${logicalId}; omit it to let cdkd generate one`,
      resourceType,
      logicalId
    );
  }

  for (const key of ['AccessLogSetting', 'CanarySetting'] as const) {
    const block = properties[key];
    if (block != null && !isPlainObjectBlock(block)) {
      throw new ProvisioningError(
        `AWS::ApiGateway::Stage ${key} for ${logicalId} must be an object block; got ${Array.isArray(block) ? 'an array' : typeof block}. Fix the template value instead of letting cdkd drop the config.`,
        resourceType,
        logicalId
      );
    }
  }
  return { desiredTags, restApiId, deploymentId, stageName };
}

export async function createStage(
  this: ApiGatewayProvider,
  logicalId: string,
  resourceType: string,
  properties: Record<string, unknown>,
  log: MaskedLogSinks
): Promise<ResourceCreateResult> {
  log.debug(`Creating API Gateway Stage ${logicalId}`);
  const { desiredTags, restApiId, deploymentId, stageName } = createStagePreflight(
    logicalId,
    resourceType,
    properties
  );

  let stageLeftBehind = false;
  try {
    // Unquoted YAML gives the number 0.5, but AWS takes the string enum.
    const rawCacheClusterSize = properties['CacheClusterSize'] as string | number | undefined;
    await this.apiGatewayClient.send(
      new CreateStageCommand({
        restApiId,
        stageName,
        deploymentId,
        description: properties['Description'] as string | undefined,
        tracingEnabled: properties['TracingEnabled'] as boolean | undefined,
        variables: properties['Variables'] as Record<string, string> | undefined,
        tags:
          properties['Tags'] != null
            ? Object.fromEntries(desiredTags.map((t) => [t.Key, t.Value]))
            : undefined,
        cacheClusterEnabled: properties['CacheClusterEnabled'] as boolean | undefined,
        cacheClusterSize:
          rawCacheClusterSize != null
            ? (String(rawCacheClusterSize) as CacheClusterSize)
            : undefined,
        documentationVersion: properties['DocumentationVersion'] as string | undefined,
        canarySettings: toSdkCanarySettings(
          properties['CanarySetting'] as CfnStageCanarySetting | undefined,
          deploymentId
        ),
      })
    );
    // Report the created resource before the post-create patch.
    reportCreatedResource(logicalId, resourceType, stageName);

    // CreateStage accepts none of these; apply them in ONE UpdateStage so the failure cleanup
    // covers all.
    const methodSettings = properties['MethodSettings'] as CfnStageMethodSetting[] | undefined;
    const postCreateOps = buildMethodSettingsPatchOps(undefined, methodSettings);
    const accessLogSetting = properties['AccessLogSetting'] as CfnStageAccessLogSetting | undefined;
    if (accessLogSetting != null) {
      if (accessLogSetting.DestinationArn !== undefined) {
        postCreateOps.push({
          op: 'replace',
          path: '/accessLogSettings/destinationArn',
          value: normalizeAccessLogDestinationArn(String(accessLogSetting.DestinationArn)),
        });
      }
      if (accessLogSetting.Format !== undefined) {
        postCreateOps.push({
          op: 'replace',
          path: '/accessLogSettings/format',
          value: String(accessLogSetting.Format),
        });
      }
    }
    const clientCertificateId = properties['ClientCertificateId'] as string | undefined;
    if (clientCertificateId !== undefined) {
      postCreateOps.push({
        op: 'replace',
        path: '/clientCertificateId',
        value: clientCertificateId,
      });
    }
    if (postCreateOps.length > 0) {
      try {
        await this.apiGatewayClient.send(
          new UpdateStageCommand({
            restApiId,
            stageName,
            patchOperations: postCreateOps,
          })
        );
      } catch (patchError) {
        try {
          await continueAfterDeadline(async () => {
            await this.apiGatewayClient.send(new DeleteStageCommand({ restApiId, stageName }));
            retractCreatedResource(logicalId, resourceType, stageName);
          });
        } catch (cleanupError) {
          stageLeftBehind = true;
          const cleanupFailure = describeAwsFailure(cleanupError);
          const cleanupHead = `Failed to clean up stage ${log.value(stageName)} after a post-create patch failure: `;
          if (cleanupFailure.redacted) log.debug(`${cleanupHead}${cleanupFailure.detail}`);
          log.warn(
            `${cleanupHead}${cleanupFailure.redacted ? cleanupFailure.summary : cleanupFailure.detail}`
          );
        }
        throw markAuxiliaryFailure(patchError, logicalId);
      }
    }

    log.debug(`Successfully created API Gateway Stage ${logicalId}: ${log.value(stageName)}`);

    return {
      physicalId: stageName,
      attributes: {
        StageName: stageName,
      },
    };
  } catch (error) {
    const cause = error instanceof Error ? error : undefined;
    const thrown = this.wrapMaskedError(
      log.mask,
      error,
      (text) =>
        new ProvisioningError(
          `Failed to create API Gateway Stage ${logicalId}: ${text}`,
          resourceType,
          logicalId,
          undefined,
          cause
        )
    );
    if (stageLeftBehind) markCreatedBeforeFailure(thrown, logicalId, resourceType, stageName);
    throw thrown;
  }
}

const CANARY_SCALAR_MEMBERS = ['DeploymentId', 'PercentTraffic', 'UseStageCache'] as const;

/**
 * CloudFormation keeps a dropped canary scalar. Rollback resets it only if AWS held none;
 * DeploymentId has no accepted reset.
 */
function withKeptCanaryMembers(
  canary: CfnStageCanarySetting,
  prevCanary: CfnStageCanarySetting | undefined,
  mode: KeepMode,
  logicalId: string
): CfnStageCanarySetting {
  if (mode.kind === 'readback' || prevCanary == null) return canary;
  const held: Record<string, unknown> = { ...canary };
  const snapshotBag = mode.kind === 'replay' ? mode.restoredObservedProperties : undefined;
  const snapshotCanary = snapshotBag?.['CanarySetting'];
  for (const member of CANARY_SCALAR_MEMBERS) {
    if (held[member] !== undefined || prevCanary[member] === undefined) continue;
    if (mode.kind === 'template') {
      held[member] = prevCanary[member];
      continue;
    }
    if (snapshotBag !== undefined) {
      const heldNone =
        !Object.hasOwn(snapshotBag, 'CanarySetting') ||
        (isPlainObjectBlock(snapshotCanary) && !Object.hasOwn(snapshotCanary, member));
      if (heldNone && member !== 'DeploymentId') continue;
      if (heldNone) {
        mode.warn(
          `${logicalId} (AWS::ApiGateway::Stage): the restored template's CanarySetting declares ` +
            `no DeploymentId and the pre-deploy reading shows none, but API Gateway accepts no ` +
            `empty canary deployment id, so the live one the failed deploy applied stays. ` +
            `Declare CanarySetting.DeploymentId to set it.`
        );
        held[member] = prevCanary[member];
        continue;
      }
      const observed = isPlainObjectBlock(snapshotCanary) ? snapshotCanary[member] : undefined;
      if (
        observed !== undefined &&
        !isRedactedRecordedValue(observed) &&
        STAGE_KEPT_ON_REMOVAL['CanarySetting']?.({ [member]: observed }) === true
      ) {
        held[member] = observed;
        continue;
      }
    }
    mode.warn(
      `${logicalId} (AWS::ApiGateway::Stage): the restored template's CanarySetting declares no ` +
        `${member} and cdkd recorded no usable pre-deploy reading of it, so the live ${member} ` +
        `the failed deploy applied stays. Declare CanarySetting.${member} to set it.`
    );
    held[member] = prevCanary[member];
  }
  return held as CfnStageCanarySetting;
}

export async function updateStage(
  this: ApiGatewayProvider,
  logicalId: string,
  physicalId: string,
  resourceType: string,
  properties: Record<string, unknown>,
  previousProperties: Record<string, unknown>,
  log: MaskedLogSinks,
  keep: KeepMode = { kind: 'template' }
): Promise<ResourceUpdateResult> {
  log.debug(`Updating API Gateway Stage ${logicalId}: ${log.value(physicalId)}`);
  refuseMalformedDesiredTags(properties['Tags'], resourceType, logicalId, physicalId);

  const restApiId = properties['RestApiId'] as string;

  if (!restApiId) {
    throw new ProvisioningError(
      `RestApiId is required to update API Gateway Stage ${logicalId}`,
      resourceType,
      logicalId,
      physicalId
    );
  }

  const patchOperations: Array<{ op: 'replace' | 'remove'; path: string; value?: string }> = [];

  // Removed STAGE_KEPT_ON_REMOVAL settings are kept, as CloudFormation does, except one whose
  // referent this deploy deletes: it is detached while the live stage still holds it.
  let desired = withKeptRemovals(
    STAGE_KEPT_ON_REMOVAL,
    properties,
    previousProperties,
    keep,
    `${logicalId} (${resourceType})`,
    STAGE_REFERENTS
  );
  if (keep.kind === 'template') {
    desired = await withMovedReferentsKept(
      this.apiGatewayClient,
      { restApiId, stageName: physicalId },
      desired,
      previousProperties
    );
  }

  // Must precede `/canarySettings/*` ops: a canary added without DeploymentId takes the stage's
  // deployment when they apply.
  const deploymentId = properties['DeploymentId'] as string | undefined;
  const prevDeploymentId = previousProperties['DeploymentId'] as string | undefined;
  if (deploymentId && deploymentId !== prevDeploymentId) {
    patchOperations.push({ op: 'replace', path: '/deploymentId', value: deploymentId });
  }

  const description = desired['Description'] as string | undefined;
  const prevDescription = previousProperties['Description'] as string | undefined;
  if (description !== prevDescription) {
    patchOperations.push({
      op: 'replace',
      path: '/description',
      value: description ?? '',
    });
  }

  const tracingEnabled = desired['TracingEnabled'] as boolean | undefined;
  const prevTracingEnabled = previousProperties['TracingEnabled'] as boolean | undefined;
  if (tracingEnabled !== prevTracingEnabled) {
    patchOperations.push({
      op: 'replace',
      path: '/tracingEnabled',
      value: String(tracingEnabled ?? false),
    });
  }

  const cacheClusterEnabled = desired['CacheClusterEnabled'] as boolean | undefined;
  const prevCacheClusterEnabled = previousProperties['CacheClusterEnabled'] as boolean | undefined;
  if (cacheClusterEnabled !== prevCacheClusterEnabled) {
    patchOperations.push({
      op: 'replace',
      path: '/cacheClusterEnabled',
      value: String(cacheClusterEnabled ?? false),
    });
  }

  const rawCacheClusterSize = properties['CacheClusterSize'] as string | number | undefined;
  const prevRawCacheClusterSize = previousProperties['CacheClusterSize'] as
    | string
    | number
    | undefined;
  if (
    rawCacheClusterSize != null &&
    (prevRawCacheClusterSize == null ||
      String(rawCacheClusterSize) !== String(prevRawCacheClusterSize))
  ) {
    patchOperations.push({
      op: 'replace',
      path: '/cacheClusterSize',
      value: String(rawCacheClusterSize),
    });
  }

  // `remove` is unsupported here; API Gateway reads an empty-string replace as a detach.
  const clientCertificateId = desired['ClientCertificateId'] as string | undefined;
  const prevClientCertificateId = previousProperties['ClientCertificateId'] as string | undefined;
  if (clientCertificateId !== prevClientCertificateId) {
    patchOperations.push({
      op: 'replace',
      path: '/clientCertificateId',
      value: clientCertificateId ?? '',
    });
  }

  const documentationVersion = desired['DocumentationVersion'] as string | undefined;
  const prevDocumentationVersion = previousProperties['DocumentationVersion'] as string | undefined;
  if (documentationVersion !== prevDocumentationVersion) {
    patchOperations.push({
      op: 'replace',
      path: '/documentationVersion',
      value: documentationVersion ?? '',
    });
  }

  // Warn and skip a malformed desired block: emitting clear patches would disable live config, and
  // refusing would block rollback.
  const rawAccessLog = desired['AccessLogSetting'];
  const accessLogMalformed = rawAccessLog != null && !isPlainObjectBlock(rawAccessLog);
  if (accessLogMalformed) {
    log.warn(
      `AWS::ApiGateway::Stage AccessLogSetting for ${logicalId} is not an object block (got ${Array.isArray(rawAccessLog) ? 'an array' : typeof rawAccessLog}); leaving the live access-log config untouched.`
    );
  }
  const prevAccessLog = previousProperties['AccessLogSetting'] as
    | CfnStageAccessLogSetting
    | undefined;
  const accessLog =
    accessLogMalformed || rawAccessLog == null
      ? undefined
      : (withKeptAccessLogMembers(
          rawAccessLog as Record<string, unknown>,
          prevAccessLog,
          keep,
          logicalId,
          (message) => log.warn(message)
        ) as CfnStageAccessLogSetting);
  if (accessLogMalformed) {
    // Malformed: skip patch and removal.
  } else if (accessLog == null) {
    if (prevAccessLog != null) {
      patchOperations.push({ op: 'remove', path: '/accessLogSettings' });
    }
  } else {
    const clearsFormat = accessLogFormatClears(
      keep,
      rawAccessLog as Record<string, unknown>,
      prevAccessLog
    );
    // AWS refuses removing `format` alone: remove the block and set the destination again in the
    // same request.
    if (clearsFormat) patchOperations.push({ op: 'remove', path: '/accessLogSettings' });
    if (
      accessLog.DestinationArn !== undefined &&
      (clearsFormat || accessLog.DestinationArn !== prevAccessLog?.DestinationArn)
    ) {
      patchOperations.push({
        op: 'replace',
        path: '/accessLogSettings/destinationArn',
        value: normalizeAccessLogDestinationArn(String(accessLog.DestinationArn)),
      });
    }
    if (accessLog.Format !== undefined && accessLog.Format !== prevAccessLog?.Format) {
      patchOperations.push({
        op: 'replace',
        path: '/accessLogSettings/format',
        value: String(accessLog.Format),
      });
    }
  }

  const rawCanary = desired['CanarySetting'];
  const canaryMalformed = rawCanary != null && !isPlainObjectBlock(rawCanary);
  if (canaryMalformed) {
    log.warn(
      `AWS::ApiGateway::Stage CanarySetting for ${logicalId} is not an object block (got ${Array.isArray(rawCanary) ? 'an array' : typeof rawCanary}); leaving the live canary config untouched.`
    );
  }
  const prevCanary = previousProperties['CanarySetting'] as CfnStageCanarySetting | undefined;
  const canary =
    canaryMalformed || rawCanary == null
      ? undefined
      : withKeptCanaryMembers(rawCanary as CfnStageCanarySetting, prevCanary, keep, logicalId);
  if (canaryMalformed) {
    // Malformed: skip patch and removal.
  } else if (canary == null) {
    if (prevCanary != null) {
      patchOperations.push({ op: 'remove', path: '/canarySettings' });
    }
  } else {
    if (canary.PercentTraffic !== prevCanary?.PercentTraffic) {
      patchOperations.push({
        op: 'replace',
        path: '/canarySettings/percentTraffic',
        value: String(canary.PercentTraffic ?? 0),
      });
    }
    if (canary.DeploymentId !== undefined && canary.DeploymentId !== prevCanary?.DeploymentId) {
      patchOperations.push({
        op: 'replace',
        path: '/canarySettings/deploymentId',
        value: canary.DeploymentId,
      });
    } else if (canary.DeploymentId === undefined && prevCanary?.DeploymentId !== undefined) {
      log.warn(
        `${logicalId} (AWS::ApiGateway::Stage): the revert baseline's CanarySetting holds no ` +
          `DeploymentId, but API Gateway accepts no empty canary deployment id, so the live one ` +
          `stays. Declare CanarySetting.DeploymentId to set it.`
      );
    }
    if (canary.UseStageCache !== prevCanary?.UseStageCache) {
      patchOperations.push({
        op: 'replace',
        path: '/canarySettings/useStageCache',
        value: String(canary.UseStageCache ?? false),
      });
    }
    // Unlike `Variables`, CloudFormation keeps a dropped override key.
    const overrides = withKeptOverrides(
      canary.StageVariableOverrides ?? {},
      prevCanary?.StageVariableOverrides ?? {},
      keep,
      logicalId
    );
    const prevOverrides = prevCanary?.StageVariableOverrides ?? {};
    for (const [key, value] of Object.entries(overrides)) {
      if (prevOverrides[key] !== value) {
        patchOperations.push({
          op: 'replace',
          path: `/canarySettings/stageVariableOverrides/${key}`,
          value,
        });
      }
    }
    for (const key of Object.keys(prevOverrides)) {
      // `Object.hasOwn`, not `in`: keys like `constructor` match through the prototype chain.
      if (!Object.hasOwn(overrides, key)) {
        patchOperations.push({
          op: 'remove',
          path: `/canarySettings/stageVariableOverrides/${key}`,
        });
      }
    }
  }

  const variables = (properties['Variables'] as Record<string, string> | undefined) ?? {};
  const prevVariables =
    (previousProperties['Variables'] as Record<string, string> | undefined) ?? {};
  for (const [key, value] of Object.entries(variables)) {
    if (prevVariables[key] !== value) {
      patchOperations.push({ op: 'replace', path: `/variables/${key}`, value });
    }
  }
  for (const key of Object.keys(prevVariables)) {
    if (!Object.hasOwn(variables, key)) {
      patchOperations.push({ op: 'remove', path: `/variables/${key}` });
    }
  }

  const prevMethodSettings = previousProperties['MethodSettings'] as
    | CfnStageMethodSetting[]
    | undefined;
  const methodSettings = properties['MethodSettings'] as CfnStageMethodSetting[] | undefined;
  if (keep.kind === 'replay') {
    warnKeptMethodSettingFields(prevMethodSettings, methodSettings, keep, logicalId);
  }
  patchOperations.push(
    ...buildMethodSettingsPatchOps(prevMethodSettings, methodSettings, keep.kind !== 'readback')
  );

  try {
    if (patchOperations.length > 0) {
      await this.apiGatewayClient.send(
        new UpdateStageCommand({
          restApiId,
          stageName: physicalId,
          patchOperations,
        })
      );
    }

    const stageArn = await this.buildStageArn(restApiId, physicalId);
    if (stageArn) {
      await this.applyTagDiff(
        stageArn,
        resourceType,
        logicalId,
        previousProperties['Tags'],
        properties['Tags'],
        log,
        stageArn.replace(`/restapis/${restApiId}/`, `/restapis/${log.value(restApiId)}/`)
      );
    }

    log.debug(`Successfully updated API Gateway Stage ${logicalId}`);

    return {
      physicalId,
      wasReplaced: false,
      attributes: {
        StageName: physicalId,
      },
    };
  } catch (error) {
    const cause = error instanceof Error ? error : undefined;
    throw this.wrapMaskedError(
      log.mask,
      error,
      (text) =>
        new ProvisioningError(
          `Failed to update API Gateway Stage ${logicalId}: ${text}`,
          resourceType,
          logicalId,
          physicalId,
          cause
        )
    );
  }
}

export async function deleteStage(
  this: ApiGatewayProvider,
  logicalId: string,
  physicalId: string,
  resourceType: string,
  properties?: Record<string, unknown>,
  context?: DeleteContext
): Promise<void> {
  this.logger.debug(`Deleting API Gateway Stage ${logicalId}: ${physicalId}`);

  const restApiId = properties?.['RestApiId'] as string | undefined;

  if (!restApiId) {
    throw new ProvisioningError(
      `RestApiId is required to delete API Gateway Stage ${logicalId}`,
      resourceType,
      logicalId,
      physicalId
    );
  }

  try {
    await this.apiGatewayClient.send(
      new DeleteStageCommand({
        restApiId,
        stageName: physicalId,
      })
    );

    this.logger.debug(`Successfully deleted API Gateway Stage ${logicalId}`);
  } catch (error) {
    if (error instanceof NotFoundException) {
      const clientRegion = await this.apiGatewayClient.config.region();
      assertRegionMatch(clientRegion, context?.expectedRegion, resourceType, logicalId, physicalId);
      this.logger.debug(`API Gateway Stage ${physicalId} does not exist, skipping deletion`);
      return;
    }

    const cause = error instanceof Error ? error : undefined;
    const thrown = this.wrapMaskedError(
      context?.maskSecrets ?? ((text) => text),
      error,
      (text) =>
        new ProvisioningError(
          `Failed to delete API Gateway Stage ${logicalId}: ${text}`,
          resourceType,
          logicalId,
          physicalId,
          cause
        )
    );
    // Only the typed not-found above means gone: `NotFound` text in a wrapped message reads as
    // already deleted.
    throw error instanceof Error && error.name.includes('NotFound') ? markNotGone(thrown) : thrown;
  }
}

export function getStageAttribute(
  this: ApiGatewayProvider,
  physicalId: string,
  attributeName: string
): Promise<unknown> {
  if (attributeName === 'StageName') {
    return Promise.resolve(physicalId);
  }

  return Promise.resolve(undefined);
}
