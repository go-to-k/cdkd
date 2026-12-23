import { ApiGatewayV2Client, GetApiCommand, NotFoundException } from '@aws-sdk/client-apigatewayv2';
import { deployReplaceCommand } from '../../../utils/pasteable-command.js';
import {
  ProvisioningError,
  ResourceUpdateNotSupportedError,
} from '../../../utils/error-handler.js';
import {
  markRedactedCause,
  relayedNameCollision,
  wrapMaskedAwsError,
} from '../../../deployment/retryable-errors.js';
import type { DeleteContext } from '../../region-check.js';
import { resolveExplicitPhysicalId } from '../../import-helpers.js';
import { holdsSecretDerivedEntry } from '../../iam-policy-targets.js';
import { readTagList, tagMapAsList } from '../../tag-list.js';
import { createMaskedLogSinks, type MaskedLogSinks } from '../../masked-retry-logger.js';
import type {
  ResourceCreateResult,
  ResourceDeleteResult,
  ResourceUpdateResult,
  ResourceImportInput,
  ResourceImportResult,
  CreateContext,
  UpdateContext,
  ResourceNotFound,
} from '../../../types/resource.js';
import { ambientClientDefaults } from '../../../utils/ambient-client-defaults.js';
import {
  redactedDeleteAddressFields,
  redactedDeleteAddressSkip,
} from '../../redacted-delete-address.js';
import {
  pasteableAwsCommand,
  type PasteableAwsCommand,
} from '../../replacement-protection-advice.js';
import { apiCreatePreflight } from './api.js';
import { stageCreatePreflight } from './stage.js';
import { integrationCreatePreflight } from './integration.js';
import { routeCreatePreflight } from './route.js';
import { authorizerCreatePreflight } from './authorizer.js';
import { withoutServerErrorRetries } from '../ambiguous-create.js';
import { describeAwsFailure } from '../../../utils/aws-failure-text.js';
import type { ApiGatewayV2Provider } from '../apigatewayv2-provider.js';
import { API_ID_ADDRESSED_TYPES, stageSinks } from './shared.js';

export function getClient(this: ApiGatewayV2Provider): ApiGatewayV2Client {
  if (!this.client) {
    this.client = new ApiGatewayV2Client({
      ...ambientClientDefaults(),
      ...(this.providerRegion ? { region: this.providerRegion } : {}),
    });
  }
  return this.client;
}

export function getCreateClient(this: ApiGatewayV2Provider): ApiGatewayV2Client {
  if (!this.createClient) {
    this.createClient = withoutServerErrorRetries(
      new ApiGatewayV2Client({
        ...ambientClientDefaults(),
        ...(this.providerRegion ? { region: this.providerRegion } : {}),
      })
    );
  }
  return this.createClient;
}

export async function orphanCommandRegionArg(
  this: ApiGatewayV2Provider,
  aws: ReturnType<typeof pasteableAwsCommand>
): Promise<PasteableAwsCommand> {
  let region: string | undefined;
  try {
    region = await this.getClient().config.region();
  } catch {
    region = undefined;
  }
  return region ? aws` --region ${region}` : aws``;
}

/** `build` must pass `error` as `cause` and runs twice, so it must be side-effect free. */
export function wrapMaskedError(
  this: ApiGatewayV2Provider,
  log: MaskedLogSinks,
  error: unknown,
  build: (maskedText: string) => ProvisioningError
): ProvisioningError {
  const failure = describeAwsFailure(error);
  if (!(error instanceof Error)) return build(log.mask(failure.detail));
  if (!failure.redacted) return wrapMaskedAwsError(log.mask, error, build);
  log.debug(build(log.mask(failure.detail)).message);
  return markRedactedCause(
    build(`${log.mask(failure.summary)}${relayedNameCollision(failure.detail)}`)
  );
}

export async function create(
  this: ApiGatewayV2Provider,
  logicalId: string,
  resourceType: string,
  properties: Record<string, unknown>,
  context?: CreateContext
): Promise<ResourceCreateResult> {
  const log =
    resourceType === 'AWS::ApiGatewayV2::Stage'
      ? stageSinks(this.logger, context, [
          [properties['StageName'], properties['StageName'] as string | undefined],
        ])
      : createMaskedLogSinks(this.logger, context?.maskSecrets);
  switch (resourceType) {
    case 'AWS::ApiGatewayV2::Api':
      return this.createApi(logicalId, resourceType, properties, log);
    case 'AWS::ApiGatewayV2::Stage':
      return this.createStage(logicalId, resourceType, properties, log);
    case 'AWS::ApiGatewayV2::Integration':
      return this.createIntegration(logicalId, resourceType, properties, log);
    case 'AWS::ApiGatewayV2::Route':
      return this.createRoute(logicalId, resourceType, properties, log);
    case 'AWS::ApiGatewayV2::Authorizer':
      return this.createAuthorizer(logicalId, resourceType, properties, log);
    default:
      throw new ProvisioningError(
        `Unsupported resource type: ${resourceType}`,
        resourceType,
        logicalId
      );
  }
}

export function refuseCreate(
  this: ApiGatewayV2Provider,
  logicalId: string,
  resourceType: string,
  properties: Record<string, unknown>,
  context?: CreateContext
): void {
  switch (resourceType) {
    case 'AWS::ApiGatewayV2::Api':
      apiCreatePreflight(logicalId, resourceType, properties, context);
      return;
    case 'AWS::ApiGatewayV2::Stage':
      stageCreatePreflight(logicalId, resourceType, properties, context);
      return;
    case 'AWS::ApiGatewayV2::Integration':
      integrationCreatePreflight(logicalId, resourceType, properties, context);
      return;
    case 'AWS::ApiGatewayV2::Route':
      routeCreatePreflight(logicalId, resourceType, properties, context);
      return;
    case 'AWS::ApiGatewayV2::Authorizer':
      authorizerCreatePreflight(logicalId, resourceType, properties, context);
      return;
  }
}

export async function update(
  this: ApiGatewayV2Provider,
  logicalId: string,
  physicalId: string,
  resourceType: string,
  properties: Record<string, unknown>,
  previousProperties: Record<string, unknown>,
  context?: UpdateContext
): Promise<ResourceUpdateResult> {
  const log =
    resourceType === 'AWS::ApiGatewayV2::Stage'
      ? stageSinks(this.logger, context, [
          [properties['StageName'], physicalId],
          [previousProperties['StageName'], physicalId],
        ])
      : createMaskedLogSinks(this.logger, context?.maskSecrets);
  switch (resourceType) {
    case 'AWS::ApiGatewayV2::Api':
      return this.updateApi(
        logicalId,
        physicalId,
        resourceType,
        properties,
        previousProperties,
        log,
        context?.desiredFromAwsReadback === true,
        context?.replayingState === true
      );
    case 'AWS::ApiGatewayV2::Stage':
      return this.updateStage(
        logicalId,
        physicalId,
        resourceType,
        properties,
        previousProperties,
        log,
        context?.desiredFromAwsReadback === true
      );
    case 'AWS::ApiGatewayV2::Integration':
      return this.updateIntegration(
        logicalId,
        physicalId,
        resourceType,
        properties,
        previousProperties,
        log,
        context?.desiredFromAwsReadback === true,
        context
      );
    case 'AWS::ApiGatewayV2::Route':
      return this.updateRoute(
        logicalId,
        physicalId,
        resourceType,
        properties,
        previousProperties,
        log,
        context?.desiredFromAwsReadback === true
      );
    case 'AWS::ApiGatewayV2::Authorizer':
      return this.updateAuthorizer(
        logicalId,
        physicalId,
        resourceType,
        properties,
        previousProperties,
        log,
        context
      );
    default:
      throw new ResourceUpdateNotSupportedError(
        resourceType,
        logicalId,
        `Unsupported API Gateway V2 resource type for in-place update in cdkd; re-deploy with ${deployReplaceCommand()}, or destroy + redeploy the stack.`
      );
  }
}

export async function deleteImpl(
  this: ApiGatewayV2Provider,
  logicalId: string,
  physicalId: string,
  resourceType: string,
  properties?: Record<string, unknown>,
  context?: DeleteContext
): Promise<void | ResourceDeleteResult> {
  if (API_ID_ADDRESSED_TYPES.has(resourceType)) {
    const skip = redactedDeleteAddressSkip(
      this.logger,
      logicalId,
      resourceType,
      redactedDeleteAddressFields({ ApiId: properties?.['ApiId'] }),
      context
    );
    if (skip) return skip;
  }
  switch (resourceType) {
    case 'AWS::ApiGatewayV2::Api':
      return this.deleteApi(logicalId, physicalId, resourceType, context);
    case 'AWS::ApiGatewayV2::Stage':
      return this.deleteStage(logicalId, physicalId, resourceType, properties, context);
    case 'AWS::ApiGatewayV2::Integration':
      return this.deleteIntegration(logicalId, physicalId, resourceType, properties, context);
    case 'AWS::ApiGatewayV2::Route':
      return this.deleteRoute(logicalId, physicalId, resourceType, properties, context);
    case 'AWS::ApiGatewayV2::Authorizer':
      return this.deleteAuthorizer(logicalId, physicalId, resourceType, properties, context);
    default:
      throw new ProvisioningError(
        `Unsupported resource type: ${resourceType}`,
        resourceType,
        logicalId,
        physicalId
      );
  }
}

export function getAttribute(
  this: ApiGatewayV2Provider,
  physicalId: string,
  resourceType: string,
  attributeName: string
): Promise<unknown> {
  switch (resourceType) {
    case 'AWS::ApiGatewayV2::Api':
      return Promise.resolve(this.getApiAttribute(physicalId, attributeName));
    case 'AWS::ApiGatewayV2::Stage':
      return Promise.resolve(this.getStageAttribute(physicalId, attributeName));
    case 'AWS::ApiGatewayV2::Integration':
      return Promise.resolve(this.getIntegrationAttribute(physicalId, attributeName));
    case 'AWS::ApiGatewayV2::Route':
      return Promise.resolve(this.getRouteAttribute(physicalId, attributeName));
    case 'AWS::ApiGatewayV2::Authorizer':
      if (attributeName === 'AuthorizerId') return Promise.resolve(physicalId);
      return Promise.resolve(undefined);
    default:
      return Promise.resolve(undefined);
  }
}

/**
 * AWS silently ignores `TlsConfig` unless VPC_LINK. An empty `properties` bag means unknown, not
 * public.
 */
export function getDriftUnknownPaths(
  this: ApiGatewayV2Provider,
  resourceType: string,
  properties?: Record<string, unknown>
): string[] {
  if (
    resourceType === 'AWS::ApiGatewayV2::Integration' &&
    properties !== undefined &&
    Object.keys(properties).length > 0 &&
    properties['ConnectionType'] !== 'VPC_LINK'
  ) {
    return ['TlsConfig'];
  }
  return [];
}

export async function canonicalizeDriftPair(
  this: ApiGatewayV2Provider,
  resourceType: string,
  baseline: Record<string, unknown>,
  aws: Record<string, unknown>,
  properties: Record<string, unknown> = {}
): Promise<{ baseline: Record<string, unknown>; aws: Record<string, unknown> }> {
  if (resourceType !== 'AWS::ApiGatewayV2::Api' && resourceType !== 'AWS::ApiGatewayV2::Stage') {
    return { baseline, aws };
  }
  const legacy =
    Array.isArray(baseline['Tags']) ||
    (resourceType === 'AWS::ApiGatewayV2::Stage' &&
      !Object.hasOwn(baseline, 'Tags') &&
      properties['Tags'] !== undefined &&
      properties['Tags'] !== null);
  if (!legacy) return { baseline, aws };
  const source = properties['Tags'] ?? baseline['Tags'];
  // Leave secret-derived tags alone: `--revert` would write the literal `{{resolve:}}` or mask,
  // and untag dropped keys.
  if (holdsSecretDerivedEntry(source)) return { baseline, aws };
  const declared = tagMapAsList(source);
  if (!Array.isArray(declared)) return { baseline, aws };
  const read = readTagList(declared, 'recorded');
  if (read.kind !== 'tags' || read.hidden > 0) return { baseline, aws };
  const tags = Object.fromEntries(
    read.tags.filter((t) => !t.Key.startsWith('aws:')).map((t) => [t.Key, t.Value])
  );
  return { baseline: { ...baseline, Tags: tags }, aws };
}

export async function readCurrentState(
  this: ApiGatewayV2Provider,
  physicalId: string,
  _logicalId: string,
  resourceType: string,
  properties?: Record<string, unknown>
): Promise<Record<string, unknown> | ResourceNotFound | undefined> {
  switch (resourceType) {
    case 'AWS::ApiGatewayV2::Api':
      return this.readApi(physicalId);
    case 'AWS::ApiGatewayV2::Stage':
      return this.readStage(physicalId, properties);
    case 'AWS::ApiGatewayV2::Integration':
      return this.readIntegration(physicalId, properties);
    case 'AWS::ApiGatewayV2::Route':
      return this.readRoute(physicalId, properties);
    case 'AWS::ApiGatewayV2::Authorizer':
      return this.readAuthorizer(physicalId, properties);
    default:
      return undefined;
  }
}

export async function importImpl(
  this: ApiGatewayV2Provider,
  input: ResourceImportInput
): Promise<ResourceImportResult | null> {
  if (input.resourceType !== 'AWS::ApiGatewayV2::Api') {
    if (input.knownPhysicalId) {
      return { physicalId: input.knownPhysicalId, attributes: {} };
    }
    return null;
  }

  const explicit = resolveExplicitPhysicalId(input, null);
  if (explicit) {
    try {
      const got = await this.getClient().send(new GetApiCommand({ ApiId: explicit }));
      // Record the same attributes as `create`, or `Fn::GetAtt ExecuteApiArn` throws on an adopted
      // API.
      const executeApiArn = await this.buildExecuteApiArn(explicit);
      return {
        physicalId: explicit,
        attributes: {
          ApiId: explicit,
          ...(got.ApiEndpoint !== undefined ? { ApiEndpoint: got.ApiEndpoint } : {}),
          ...(executeApiArn !== undefined ? { ExecuteApiArn: executeApiArn } : {}),
        },
      };
    } catch (err) {
      if (err instanceof NotFoundException) return null;
      throw err;
    }
  }

  // No `aws:cdk:path` tag lookup: AWS rejects `aws:`-prefixed tag writes.
  return null;
}
