import type { ApiGatewayProvider } from '../apigateway-provider.js';
import {
  APIGatewayClient,
  TagResourceCommand,
  UntagResourceCommand,
} from '@aws-sdk/client-api-gateway';
import { describeAwsFailure } from '../../../utils/aws-failure-text.js';
import { planTagDiff, tagPlanWarning } from '../../tag-list.js';
import { ProvisioningError } from '../../../utils/error-handler.js';
import { derivePartitionAndUrlSuffix } from '../../../utils/aws-partition.js';
import type { DeleteContext } from '../../region-check.js';
import type {
  CreateContext,
  ResourceCreateResult,
  ResourceDeleteResult,
  ResourceUpdateResult,
  UpdateContext,
} from '../../../types/resource.js';
import {
  createMaskedLogSinks,
  type MaskedLogSinks,
  type MaskerFn,
} from '../../masked-retry-logger.js';
import {
  markRedactedCause,
  relayedNameCollision,
  wrapMaskedAwsError,
} from '../../../deployment/retryable-errors.js';
import {
  pasteableAwsCommand,
  type PasteableAwsCommand,
} from '../../replacement-protection-advice.js';
import { isAuxiliaryFailure } from '../../auxiliary-failure.js';
import {
  redactedDeleteAddressFields,
  redactedDeleteAddressSkip,
} from '../../redacted-delete-address.js';
import { withRemovalDefaults } from '../../update-removal.js';
import { ambientClientDefaults } from '../../../utils/ambient-client-defaults.js';
import {
  API_GATEWAY_MAX_ATTEMPTS,
  withApiGatewayPacing,
} from '../../../utils/apigateway-pacing.js';
import { withoutServerErrorRetries } from '../ambiguous-create.js';
import { REST_API_ID_ADDRESSED_TYPES, stageSinks } from './shared.js';
import { keepModeOf } from './removal-restore.js';
import { createAuthorizerPreflight } from './authorizer.js';
import { createDeploymentPreflight, createResourcePreflight } from './resource-deployment.js';
import { createStagePreflight } from './stage.js';
import { createMethodPreflight } from './method.js';
import { createRestApiPreflight } from './rest-api.js';
import { deadlineSleep } from '../../../deployment/resource-deadline.js';

/**
 * Only `CreateAuthorizer` and `CreateDeployment` use this client: it skips SDK retry on 5xx and
 * must use the shared client's region.
 */
export function getCreateClient(this: ApiGatewayProvider): Promise<APIGatewayClient> {
  this.createClient ??= this.apiGatewayClient.config.region().then(
    (region) =>
      withoutServerErrorRetries(
        withApiGatewayPacing(
          new APIGatewayClient({
            ...ambientClientDefaults(),
            region,
            maxAttempts: API_GATEWAY_MAX_ATTEMPTS,
          })
        )
      ),
    (error: unknown) => {
      this.createClient = undefined;
      throw error;
    }
  );
  return this.createClient;
}

export async function orphanCommandRegionArg(
  this: ApiGatewayProvider,
  aws: ReturnType<typeof pasteableAwsCommand>
): Promise<PasteableAwsCommand> {
  let region: string | undefined;
  try {
    region = await this.apiGatewayClient.config.region();
  } catch {
    region = undefined;
  }
  return region ? aws` --region ${region}` : aws``;
}

/**
 * Thrown messages are persisted, so AWS error text stays on `cause` only. `build` runs twice (keep
 * it side-effect free) and must pass `error` as `cause`.
 */
export function wrapMaskedError(
  this: ApiGatewayProvider,
  mask: MaskerFn,
  error: unknown,
  build: (maskedText: string) => ProvisioningError
): ProvisioningError {
  const failure = describeAwsFailure(error);
  if (!(error instanceof Error)) return build(mask(failure.detail));
  if (!failure.redacted) return wrapMaskedAwsError(mask, error, build);
  this.logger.debug(mask(build(mask(failure.detail)).message));
  const relay = isAuxiliaryFailure(error) ? '' : relayedNameCollision(failure.detail);
  return markRedactedCause(build(`${mask(failure.summary)}${relay}`));
}

/**
 * Also mask each interpolated bag value raw (`log.value`): short secrets fall below the masker's
 * substring floor.
 */
export async function create(
  this: ApiGatewayProvider,
  logicalId: string,
  resourceType: string,
  properties: Record<string, unknown>,
  context?: CreateContext
): Promise<ResourceCreateResult> {
  const log = createMaskedLogSinks(this.logger, context?.maskSecrets);
  switch (resourceType) {
    case 'AWS::ApiGateway::Account':
      return this.createAccount(logicalId, resourceType, properties, log);
    case 'AWS::ApiGateway::Authorizer':
      return this.createAuthorizer(logicalId, resourceType, properties, log);
    case 'AWS::ApiGateway::Resource':
      return this.createResource(logicalId, resourceType, properties, log);
    case 'AWS::ApiGateway::Deployment':
      return this.createDeployment(logicalId, resourceType, properties, log);
    case 'AWS::ApiGateway::Stage':
      return this.createStage(
        logicalId,
        resourceType,
        properties,
        stageSinks(this.logger, context, [
          [properties['StageName'], properties['StageName'] as string | undefined],
        ])
      );
    case 'AWS::ApiGateway::Method':
      return this.createMethod(logicalId, resourceType, properties, log, context);
    case 'AWS::ApiGateway::RestApi':
      return this.createRestApi(logicalId, resourceType, properties, log);
    default:
      throw new ProvisioningError(
        `Unsupported resource type: ${resourceType}`,
        resourceType,
        logicalId
      );
  }
}

export function refuseCreate(
  this: ApiGatewayProvider,
  logicalId: string,
  resourceType: string,
  properties: Record<string, unknown>,
  context?: CreateContext
): void {
  switch (resourceType) {
    case 'AWS::ApiGateway::Authorizer':
      createAuthorizerPreflight(logicalId, resourceType, properties, context);
      return;
    case 'AWS::ApiGateway::Resource':
      createResourcePreflight(logicalId, resourceType, properties, context);
      return;
    case 'AWS::ApiGateway::Deployment':
      createDeploymentPreflight(logicalId, resourceType, properties, context);
      return;
    case 'AWS::ApiGateway::Stage':
      createStagePreflight(logicalId, resourceType, properties, context);
      return;
    case 'AWS::ApiGateway::Method':
      createMethodPreflight(
        logicalId,
        resourceType,
        properties,
        createMaskedLogSinks(this.logger, context?.maskSecrets),
        context
      );
      return;
    case 'AWS::ApiGateway::RestApi':
      createRestApiPreflight(logicalId, resourceType, properties, context);
      return;
  }
}

export async function update(
  this: ApiGatewayProvider,
  logicalId: string,
  physicalId: string,
  resourceType: string,
  properties: Record<string, unknown>,
  previousProperties: Record<string, unknown>,
  context?: UpdateContext
): Promise<ResourceUpdateResult> {
  const log = createMaskedLogSinks(this.logger, context?.maskSecrets);
  switch (resourceType) {
    case 'AWS::ApiGateway::Account':
      properties = withRemovalDefaults(
        this.removalDefaults,
        resourceType,
        properties,
        previousProperties,
        context
      );
      return this.updateAccount(logicalId, physicalId, resourceType, properties, log);
    case 'AWS::ApiGateway::Authorizer':
      return this.updateAuthorizer(
        logicalId,
        physicalId,
        resourceType,
        properties,
        previousProperties,
        log,
        keepModeOf(context, log.warn)
      );
    case 'AWS::ApiGateway::Resource':
      return this.updateResource(
        logicalId,
        physicalId,
        resourceType,
        properties,
        previousProperties,
        log,
        context?.desiredFromAwsReadback === true,
        context?.beforeReplace
      );
    case 'AWS::ApiGateway::Deployment':
      return this.updateDeployment(
        logicalId,
        physicalId,
        resourceType,
        properties,
        previousProperties,
        log
      );
    case 'AWS::ApiGateway::Stage': {
      // Mask the previous StageName too: state may hold it as `{{resolve:` or `***` while the
      // masker lacks the desired name.
      const sinks = stageSinks(this.logger, context, [
        [properties['StageName'], physicalId],
        [previousProperties['StageName'], physicalId],
      ]);
      return this.updateStage(
        logicalId,
        physicalId,
        resourceType,
        properties,
        previousProperties,
        sinks,
        keepModeOf(context, sinks.warn)
      );
    }
    case 'AWS::ApiGateway::Method':
      return this.updateMethod(
        logicalId,
        physicalId,
        resourceType,
        properties,
        previousProperties,
        log,
        context?.desiredFromAwsReadback === true
      );
    case 'AWS::ApiGateway::RestApi':
      return this.updateRestApi(
        logicalId,
        physicalId,
        resourceType,
        properties,
        previousProperties,
        log,
        context?.changedProperties,
        context?.noEchoOnlyChangedProperties,
        context?.keptNoEchoOnlyProperty,
        keepModeOf(context, log.warn)
      );
    default:
      throw new ProvisioningError(
        `Unsupported resource type: ${resourceType}`,
        resourceType,
        logicalId,
        physicalId
      );
  }
}

export async function deleteImpl(
  this: ApiGatewayProvider,
  logicalId: string,
  physicalId: string,
  resourceType: string,
  properties?: Record<string, unknown>,
  context?: DeleteContext
): Promise<void | ResourceDeleteResult> {
  // A redacted RestApiId answers NotFoundException, which reads as "already deleted" and would
  // drop the record.
  if (REST_API_ID_ADDRESSED_TYPES.has(resourceType)) {
    const skip = redactedDeleteAddressSkip(
      this.logger,
      logicalId,
      resourceType,
      redactedDeleteAddressFields({ RestApiId: properties?.['RestApiId'] }),
      context
    );
    if (skip) return skip;
  }
  switch (resourceType) {
    case 'AWS::ApiGateway::Account':
      return this.deleteAccount(logicalId, physicalId, resourceType, context);
    case 'AWS::ApiGateway::Authorizer':
      return this.deleteAuthorizer(logicalId, physicalId, resourceType, properties, context);
    case 'AWS::ApiGateway::Resource':
      return this.deleteResource(logicalId, physicalId, resourceType, properties, context);
    case 'AWS::ApiGateway::Deployment':
      return this.deleteDeployment(logicalId, physicalId, resourceType, properties, context);
    case 'AWS::ApiGateway::Stage':
      return this.deleteStage(logicalId, physicalId, resourceType, properties, context);
    case 'AWS::ApiGateway::Method':
      return this.deleteMethod(logicalId, physicalId, resourceType, context);
    case 'AWS::ApiGateway::RestApi':
      return this.deleteRestApi(logicalId, physicalId, resourceType, context);
    default:
      throw new ProvisioningError(
        `Unsupported resource type: ${resourceType}`,
        resourceType,
        logicalId,
        physicalId
      );
  }
}

export async function getAttribute(
  this: ApiGatewayProvider,
  physicalId: string,
  resourceType: string,
  attributeName: string
): Promise<unknown> {
  switch (resourceType) {
    case 'AWS::ApiGateway::Account':
      return undefined;
    case 'AWS::ApiGateway::Authorizer':
      return this.getAuthorizerAttribute(physicalId, attributeName);
    case 'AWS::ApiGateway::Resource':
      return this.getResourceAttribute(physicalId, resourceType, attributeName);
    case 'AWS::ApiGateway::Deployment':
      return this.getDeploymentAttribute(physicalId, attributeName);
    case 'AWS::ApiGateway::Stage':
      return this.getStageAttribute(physicalId, attributeName);
    case 'AWS::ApiGateway::Method':
      return this.getMethodAttribute(physicalId, attributeName);
    case 'AWS::ApiGateway::RestApi':
      return this.getRestApiAttribute(physicalId, attributeName);
    default:
      return undefined;
  }
}

/** The `::` is intentional: API Gateway tagging ARNs carry no account id. */
export async function buildStageArn(
  this: ApiGatewayProvider,
  restApiId: string,
  stageName: string
): Promise<string | undefined> {
  try {
    const region = await this.apiGatewayClient.config.region();
    const { partition } = derivePartitionAndUrlSuffix(region);
    return `arn:${partition}:apigateway:${region}::/restapis/${restApiId}/stages/${stageName}`;
  } catch {
    return undefined;
  }
}

export async function applyTagDiff(
  this: ApiGatewayProvider,
  resourceArn: string,
  resourceType: string,
  logicalId: string,
  oldTagsRaw: unknown,
  newTagsRaw: unknown,
  log: MaskedLogSinks,
  displayArn: string
): Promise<void> {
  const plan = planTagDiff(oldTagsRaw, newTagsRaw);
  const tagWarning = tagPlanWarning(plan, resourceType, logicalId);
  if (tagWarning !== undefined) {
    log.warn(tagWarning);
  }
  const tagsToAdd: Record<string, string> = Object.fromEntries(plan.set);
  const tagsToRemove = plan.remove;

  if (tagsToRemove.length > 0) {
    await this.apiGatewayClient.send(
      new UntagResourceCommand({ resourceArn, tagKeys: tagsToRemove })
    );
    log.debug(`Removed ${tagsToRemove.length} tag(s) from API Gateway resource ${displayArn}`);
  }
  if (Object.keys(tagsToAdd).length > 0) {
    await this.apiGatewayClient.send(new TagResourceCommand({ resourceArn, tags: tagsToAdd }));
    log.debug(
      `Added/updated ${Object.keys(tagsToAdd).length} tag(s) on API Gateway resource ${displayArn}`
    );
  }
}

export function sleep(this: ApiGatewayProvider, ms: number): Promise<void> {
  return deadlineSleep(ms);
}
