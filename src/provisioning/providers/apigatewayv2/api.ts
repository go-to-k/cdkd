import {
  CreateApiCommand,
  DeleteApiCommand,
  UpdateApiCommand,
  DeleteCorsConfigurationCommand,
  GetApiCommand,
  GetApisCommand,
  NotFoundException,
  type CreateApiCommandOutput,
  type ProtocolType,
  type IpAddressType,
  type UpdateApiCommandInput,
} from '@aws-sdk/client-apigatewayv2';
import {
  getAccountInfo,
  type AwsAccountInfo,
} from '../../../deployment/intrinsic-function-resolver.js';
import { canonicalizeRegion, derivePartitionAndUrlSuffix } from '../../../utils/aws-partition.js';
import { deployReplaceCommand } from '../../../utils/pasteable-command.js';
import {
  AccountIdUnavailableError,
  ProvisioningError,
  ResourceUpdateNotSupportedError,
} from '../../../utils/error-handler.js';
import { assertRegionMatch, type DeleteContext } from '../../region-check.js';
import { markNotGone } from '../../not-gone.js';
import {
  immutablePropertyChange,
  warnImmutablesKeptOnRevert,
  type ImmutableProperty,
} from '../../immutable-property-guard.js';
import { createMaskedLogSinks, type MaskedLogSinks } from '../../masked-retry-logger.js';
import type {
  CreateContext,
  ResourceCreateResult,
  ResourceUpdateResult,
  ResourceNotFound,
} from '../../../types/resource.js';
import { RESOURCE_NOT_FOUND } from '../../../types/resource.js';
import type { CfnTagEntry } from '../../tag-list.js';
import { pasteableAwsCommand } from '../../replacement-protection-advice.js';
import { collectOrphanIds, reportPossibleOrphans } from '../orphan-report.js';
import {
  isInsideWindow,
  replayedSendWindow,
  type AmbiguousCreateWindow,
} from '../ambiguous-create.js';
import { ApiGatewayV2Provider } from '../apigatewayv2-provider.js';
import { createApiLatch, apisCreatedByThisProcess, ORPHAN_LIST_PAGE_SIZE } from './shared.js';

/** An API imported from `Body` / `BodyS3Location` without `ProtocolType` is HTTP. */
export const APIGWV2_API_IMMUTABLE_PROPERTIES: readonly ImmutableProperty[] = [
  { key: 'ProtocolType', awsDefault: 'HTTP' },
];

export function apiCreatePreflight(
  logicalId: string,
  resourceType: string,
  properties: Record<string, unknown>,
  _context?: CreateContext
): { name: string; protocolType: string; tags: CfnTagEntry[] } {
  const name = properties['Name'] as string;
  const protocolType = properties['ProtocolType'] as string;

  if (!name || !protocolType) {
    throw new ProvisioningError(
      `Name and ProtocolType are required for API Gateway V2 Api ${logicalId}`,
      resourceType,
      logicalId
    );
  }
  const tags = ApiGatewayV2Provider.desiredTags(properties['Tags'], resourceType, logicalId);
  return { name, protocolType, tags };
}

export async function createApi(
  this: ApiGatewayV2Provider,
  logicalId: string,
  resourceType: string,
  properties: Record<string, unknown>,
  log: MaskedLogSinks
): Promise<ResourceCreateResult> {
  log.debug(`Creating API Gateway V2 Api ${logicalId}`);

  const { name, protocolType, tags } = apiCreatePreflight(logicalId, resourceType, properties);

  try {
    const reportOrphans = async (lookupWindow: AmbiguousCreateWindow): Promise<void> => {
      const aws = pasteableAwsCommand(log.mask);
      const regionArg = await this.orphanCommandRegionArg(aws);
      await reportPossibleOrphans(logicalId, lookupWindow, log, {
        action: 'CreateApi',
        listAction: 'GetApis',
        subject: `an API named ${log.value(name)} (protocol ${log.value(protocolType)})`,
        noun: 'API(s)',
        list: () =>
          collectOrphanIds(
            async (token) => {
              const page = await this.getClient().send(
                new GetApisCommand({
                  MaxResults: ORPHAN_LIST_PAGE_SIZE,
                  ...(token && { NextToken: token }),
                })
              );
              return { items: page.Items ?? [], next: page.NextToken };
            },
            (a) =>
              a.ApiId &&
              a.Name === name &&
              a.ProtocolType === protocolType &&
              isInsideWindow(a.CreatedDate, lookupWindow) &&
              !apisCreatedByThisProcess.has(a.ApiId)
                ? a.ApiId
                : undefined
          ),
        inspect: (id) => aws`aws apigatewayv2 get-api --api-id ${id}${regionArg}`.render(),
        remove: (id) => aws`aws apigatewayv2 delete-api --api-id ${id}${regionArg}`.render(),
      });
    };
    const orphanWindow = createApiLatch.take(logicalId);
    if (orphanWindow !== undefined) {
      await reportOrphans(orphanWindow);
    }
    const attemptStartMs = Date.now();
    let response: CreateApiCommandOutput;
    try {
      response = await this.getCreateClient().send(
        new CreateApiCommand({
          Name: name,
          ProtocolType: protocolType as ProtocolType,
          Description: properties['Description'] as string | undefined,
          CorsConfiguration: properties['CorsConfiguration'] as
            | {
                AllowCredentials?: boolean;
                AllowHeaders?: string[];
                AllowMethods?: string[];
                AllowOrigins?: string[];
                ExposeHeaders?: string[];
                MaxAge?: number;
              }
            | undefined,
          DisableExecuteApiEndpoint: properties['DisableExecuteApiEndpoint'] as boolean | undefined,
          Version: properties['Version'] as string | undefined,
          RouteSelectionExpression: properties['RouteSelectionExpression'] as string | undefined,
          ApiKeySelectionExpression: properties['ApiKeySelectionExpression'] as string | undefined,
          IpAddressType: properties['IpAddressType'] as IpAddressType | undefined,
          Tags: ApiGatewayV2Provider.tagRecord(tags),
        })
      );
    } catch (error) {
      createApiLatch.noteFailure(logicalId, error, attemptStartMs, orphanWindow);
      throw error;
    }

    const apiId = response.ApiId!;
    apisCreatedByThisProcess.add(apiId);
    const replayWindow = replayedSendWindow(response, attemptStartMs);
    if (replayWindow !== undefined) {
      await reportOrphans(replayWindow);
    }
    const apiEndpoint = response.ApiEndpoint!;
    log.debug(`Successfully created API Gateway V2 Api ${logicalId}: ${apiId}`);

    // Record `ExecuteApiArn` now: `Fn::GetAtt` reads cached attributes, and CreateApi does not
    // return it.
    const executeApiArn = await this.buildExecuteApiArn(apiId, log);
    return {
      physicalId: apiId,
      attributes: {
        ApiId: apiId,
        ApiEndpoint: apiEndpoint,
        ...(executeApiArn !== undefined ? { ExecuteApiArn: executeApiArn } : {}),
      },
    };
  } catch (error) {
    const cause = error instanceof Error ? error : undefined;
    throw this.wrapMaskedError(
      log,
      error,
      (text) =>
        new ProvisioningError(
          `Failed to create API Gateway V2 Api ${logicalId}: ${text}`,
          resourceType,
          logicalId,
          undefined,
          cause
        )
    );
  }
}

export async function deleteApi(
  this: ApiGatewayV2Provider,
  logicalId: string,
  physicalId: string,
  resourceType: string,
  context?: DeleteContext
): Promise<void> {
  this.logger.debug(`Deleting API Gateway V2 Api ${logicalId}: ${physicalId}`);

  try {
    await this.getClient().send(new DeleteApiCommand({ ApiId: physicalId }));
    this.logger.debug(`Successfully deleted API Gateway V2 Api ${logicalId}`);
  } catch (error) {
    if (error instanceof NotFoundException) {
      const clientRegion = await this.getClient().config.region();
      assertRegionMatch(clientRegion, context?.expectedRegion, resourceType, logicalId, physicalId);
      this.logger.debug(`API Gateway V2 Api ${physicalId} does not exist, skipping deletion`);
      return;
    }

    const cause = error instanceof Error ? error : undefined;
    const thrown = this.wrapMaskedError(
      createMaskedLogSinks(this.logger, context?.maskSecrets),
      error,
      (text) =>
        new ProvisioningError(
          `Failed to delete API Gateway V2 Api ${logicalId}: ${text}`,
          resourceType,
          logicalId,
          physicalId,
          cause
        )
    );
    // Only the typed not-found means already gone; a wrapped error naming NotFound must be marked
    // not-gone.
    throw error instanceof Error && error.name.includes('NotFound') ? markNotGone(thrown) : thrown;
  }
}

/**
 * Must never throw, since the API already exists and would be orphaned. Widening the catch to
 * `error.message` requires masking it.
 */
export async function buildExecuteApiArn(
  this: ApiGatewayV2Provider,
  apiId: string,
  log: MaskedLogSinks = createMaskedLogSinks(this.logger, undefined)
): Promise<string | undefined> {
  try {
    // Pass the client's region: the default is ambient `AWS_REGION`, which may not be the deploy
    // target.
    const region = await this.getClient().config.region();
    let accountInfo: AwsAccountInfo;
    try {
      accountInfo = await getAccountInfo(region);
    } catch (error) {
      if (!(error instanceof AccountIdUnavailableError)) throw error;
      log.warn(
        `The ExecuteApiArn attribute for API ${apiId} is NOT recorded: ${error.message} ` +
          `An Fn::GetAtt on it will fail until a later deploy records it.`
      );
      return undefined;
    }
    const { partition } = derivePartitionAndUrlSuffix(accountInfo.region);
    return `arn:${partition}:execute-api:${canonicalizeRegion(accountInfo.region)}:${accountInfo.accountId}:${apiId}`;
  } catch (error) {
    log.warn(
      `Could not build the ExecuteApiArn attribute for API ${apiId} ` +
        `(${error instanceof Error ? error.name : typeof error}), so it is NOT recorded. ` +
        `An Fn::GetAtt on it will fail until a later deploy records it.`
    );
    return undefined;
  }
}

export function getApiAttribute(
  this: ApiGatewayV2Provider,
  physicalId: string,
  attributeName: string
): unknown {
  if (attributeName === 'ApiId') return physicalId;
  return undefined;
}

export async function readApi(
  this: ApiGatewayV2Provider,
  physicalId: string
): Promise<Record<string, unknown> | ResourceNotFound | undefined> {
  try {
    const resp = await this.getClient().send(new GetApiCommand({ ApiId: physicalId }));
    const result: Record<string, unknown> = {};
    result['Name'] = resp.Name ?? '';
    if (resp.ProtocolType !== undefined) result['ProtocolType'] = resp.ProtocolType;
    result['Description'] = resp.Description ?? '';

    // HTTP only: a `{}` placeholder on WEBSOCKET makes `drift --revert` send a value UpdateApi
    // rejects.
    if (resp.ProtocolType === 'HTTP') {
      result['CorsConfiguration'] = resp.CorsConfiguration ?? {};
    }

    // WEBSOCKET only: HTTP APIs carry an AWS-managed default that would show as drift.
    if (resp.ProtocolType === 'WEBSOCKET' && resp.RouteSelectionExpression !== undefined) {
      result['RouteSelectionExpression'] = resp.RouteSelectionExpression;
    }

    // WEBSOCKET only: AWS rejects it on HTTP APIs.
    if (resp.ProtocolType === 'WEBSOCKET' && resp.ApiKeySelectionExpression !== undefined) {
      result['ApiKeySelectionExpression'] = resp.ApiKeySelectionExpression;
    }

    if (resp.DisableExecuteApiEndpoint !== undefined) {
      result['DisableExecuteApiEndpoint'] = resp.DisableExecuteApiEndpoint;
    }
    if (resp.Version !== undefined) result['Version'] = resp.Version;
    if (resp.IpAddressType !== undefined) result['IpAddressType'] = resp.IpAddressType;

    result['Tags'] = ApiGatewayV2Provider.observedTags(resp.Tags);
    return result;
  } catch (err) {
    if (err instanceof NotFoundException) return RESOURCE_NOT_FOUND;
    throw err;
  }
}

export async function updateApi(
  this: ApiGatewayV2Provider,
  logicalId: string,
  physicalId: string,
  resourceType: string,
  properties: Record<string, unknown>,
  previousProperties: Record<string, unknown>,
  log: MaskedLogSinks,
  restoreFromAws = false,
  replayingState = false
): Promise<ResourceUpdateResult> {
  return warnImmutablesKeptOnRevert(
    APIGWV2_API_IMMUTABLE_PROPERTIES,
    properties,
    previousProperties,
    { desiredFromAwsReadback: restoreFromAws, replayingState },
    { resourceType, logicalId, logger: log },
    () =>
      updateApiInPlace.call(
        this,
        logicalId,
        physicalId,
        resourceType,
        properties,
        previousProperties,
        log,
        restoreFromAws,
        replayingState
      )
  );
}

async function updateApiInPlace(
  this: ApiGatewayV2Provider,
  logicalId: string,
  physicalId: string,
  resourceType: string,
  properties: Record<string, unknown>,
  previousProperties: Record<string, unknown>,
  log: MaskedLogSinks,
  restoreFromAws: boolean,
  replayingState: boolean
): Promise<ResourceUpdateResult> {
  // On a revert, an absent `ProtocolType` can mean "not read back".
  if (
    immutablePropertyChange(APIGWV2_API_IMMUTABLE_PROPERTIES[0]!, properties, previousProperties, {
      desiredFromAwsReadback: restoreFromAws,
      replayingState,
    }) !== undefined
  ) {
    throw new ResourceUpdateNotSupportedError(
      resourceType,
      logicalId,
      `ProtocolType is immutable on AWS::ApiGatewayV2::Api; re-deploy with ${deployReplaceCommand()}`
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

  const input: UpdateApiCommandInput = { ApiId: physicalId };
  let changed = false;

  if (properties['Name'] !== undefined && properties['Name'] !== previousProperties['Name']) {
    input.Name = properties['Name'] as string;
    changed = true;
  }
  // CloudFormation keeps the live `Description` when it is removed, so removal sends nothing.
  if (
    properties['Description'] !== undefined &&
    properties['Description'] !== previousProperties['Description']
  ) {
    input.Description = properties['Description'] as string;
    changed = true;
  }
  // Removed CORS needs DeleteCorsConfiguration (empty Cors does not clear it); a revert target of
  // `{}` means no CORS too.
  const corsRevertedToNone =
    restoreFromAws &&
    isEmptyPlainObject(properties['CorsConfiguration']) &&
    previousProperties['CorsConfiguration'] !== undefined &&
    !isEmptyPlainObject(previousProperties['CorsConfiguration']);
  const cors = corsRevertedToNone
    ? undefined
    : this.structWithDroppedListsCleared(
        properties['CorsConfiguration'],
        previousProperties['CorsConfiguration']
      );
  if (cors !== undefined && !this.deepEqual(cors, previousProperties['CorsConfiguration'])) {
    input.CorsConfiguration = cors as UpdateApiCommandInput['CorsConfiguration'];
    changed = true;
  }
  const corsRemoved =
    corsRevertedToNone ||
    (properties['CorsConfiguration'] === undefined &&
      previousProperties['CorsConfiguration'] !== undefined);
  if (
    properties['DisableExecuteApiEndpoint'] !== undefined &&
    properties['DisableExecuteApiEndpoint'] !== previousProperties['DisableExecuteApiEndpoint']
  ) {
    input.DisableExecuteApiEndpoint = properties['DisableExecuteApiEndpoint'] as boolean;
    changed = true;
  }
  if (
    properties['Version'] !== undefined &&
    properties['Version'] !== previousProperties['Version']
  ) {
    input.Version = properties['Version'] as string;
    changed = true;
  }
  if (
    properties['RouteSelectionExpression'] !== undefined &&
    properties['RouteSelectionExpression'] !== previousProperties['RouteSelectionExpression']
  ) {
    input.RouteSelectionExpression = properties['RouteSelectionExpression'] as string;
    changed = true;
  }
  if (
    properties['ApiKeySelectionExpression'] !== undefined &&
    properties['ApiKeySelectionExpression'] !== previousProperties['ApiKeySelectionExpression']
  ) {
    input.ApiKeySelectionExpression = properties['ApiKeySelectionExpression'] as string;
    changed = true;
  }
  if (
    properties['IpAddressType'] !== undefined &&
    properties['IpAddressType'] !== previousProperties['IpAddressType']
  ) {
    input.IpAddressType = properties['IpAddressType'] as IpAddressType;
    changed = true;
  }

  if (!changed && !corsRemoved && !tagDiff.changed) {
    log.debug(`No mutable Api fields changed for ${logicalId}; skipping UpdateApi`);
    return { physicalId, wasReplaced: false };
  }

  log.debug(`Updating API Gateway V2 Api ${logicalId}: ${physicalId}`);

  try {
    let apiEndpoint: string | undefined;
    if (changed) {
      const updated = await this.getClient().send(new UpdateApiCommand(input));
      apiEndpoint = updated.ApiEndpoint;
    }
    if (corsRemoved) {
      log.debug(`Clearing CORS configuration for Api ${logicalId}: ${physicalId}`);
      await this.getClient().send(new DeleteCorsConfigurationCommand({ ApiId: physicalId }));
    }
    await this.applyTagDiff(`/apis/${physicalId}`, tagDiff);
    // Returned attributes replace, not merge, the recorded map: return them only when every
    // member, including the ARN, is in hand.
    if (apiEndpoint !== undefined) {
      const executeApiArn = await this.buildExecuteApiArn(physicalId, log);
      if (executeApiArn !== undefined) {
        return {
          physicalId,
          wasReplaced: false,
          attributes: {
            ApiId: physicalId,
            ApiEndpoint: apiEndpoint,
            ExecuteApiArn: executeApiArn,
          },
        };
      }
      log.debug(
        `Skipping the ExecuteApiArn heal for API ${physicalId}: the ARN could not be built. ` +
          `The previously recorded attributes are kept.`
      );
    }
    return { physicalId, wasReplaced: false };
  } catch (error) {
    const cause = error instanceof Error ? error : undefined;
    throw this.wrapMaskedError(
      log,
      error,
      (text) =>
        new ProvisioningError(
          `Failed to update API Gateway V2 Api ${logicalId}: ${text}`,
          resourceType,
          logicalId,
          physicalId,
          cause
        )
    );
  }
}

function isEmptyPlainObject(value: unknown): boolean {
  return (
    value != null &&
    typeof value === 'object' &&
    !Array.isArray(value) &&
    Object.keys(value as Record<string, unknown>).length === 0
  );
}
