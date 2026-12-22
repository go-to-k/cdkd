import type { ApiGatewayProvider } from '../apigateway-provider.js';
import {
  CreateAuthorizerCommand,
  UpdateAuthorizerCommand,
  DeleteAuthorizerCommand,
  GetAuthorizersCommand,
  NotFoundException,
} from '@aws-sdk/client-api-gateway';
import type { CreateAuthorizerCommandOutput } from '@aws-sdk/client-api-gateway';
import { isDeepStrictEqual } from 'node:util';
import { toSdkJwtConfiguration } from './jwt-configuration.js';
import { markNonRetryable } from '../../../deployment/retryable-errors/marks.js';
import { ProvisioningError } from '../../../utils/error-handler.js';
import { stringifyValue } from '../../../utils/stringify.js';
import { assertRegionMatch, type DeleteContext } from '../../region-check.js';
import { markNotGone } from '../../not-gone.js';
import type {
  CreateContext,
  ResourceCreateResult,
  ResourceUpdateResult,
} from '../../../types/resource.js';
import type { MaskedLogSinks } from '../../masked-retry-logger.js';
import { pasteableAwsCommand } from '../../replacement-protection-advice.js';
import { injectiveKey } from '../../../state/record-keys.js';
import { collectOrphanIds, reportPossibleOrphans } from '../orphan-report.js';
import { replayedSendWindow, type AmbiguousCreateWindow } from '../ambiguous-create.js';
import {
  createAuthorizerLatch,
  authorizersCreatedByThisProcess,
  ORPHAN_LIST_PAGE_SIZE,
  listPatchOps,
} from './shared.js';
import { AUTHORIZER_KEPT_ON_REMOVAL, withKeptRemovals, type KeepMode } from './removal-restore.js';

/**
 * Must make no AWS call: a destroy-then-create replacement runs this before deleting the old
 * authorizer.
 */
export function createAuthorizerPreflight(
  logicalId: string,
  resourceType: string,
  properties: Record<string, unknown>,
  _context?: CreateContext
): { restApiId: string; name: string; type: string } {
  const restApiId = properties['RestApiId'] as string;
  const name = properties['Name'] as string;
  const type = properties['Type'] as string;

  if (!restApiId || !name || !type) {
    throw new ProvisioningError(
      `RestApiId, Name, and Type are required for API Gateway Authorizer ${logicalId}`,
      resourceType,
      logicalId
    );
  }
  return { restApiId, name, type };
}

/**
 * Physical id is the bare authorizer id, not composite: `Ref` must resolve to what Method
 * `AuthorizerId` expects.
 */
export async function createAuthorizer(
  this: ApiGatewayProvider,
  logicalId: string,
  resourceType: string,
  properties: Record<string, unknown>,
  log: MaskedLogSinks
): Promise<ResourceCreateResult> {
  log.debug(`Creating API Gateway Authorizer ${logicalId}`);

  const { restApiId, name, type } = createAuthorizerPreflight(logicalId, resourceType, properties);

  try {
    const providerArns = properties['ProviderARNs'] as string[] | undefined;

    const reportOrphans = async (lookupWindow: AmbiguousCreateWindow): Promise<void> => {
      const aws = pasteableAwsCommand(log.mask);
      const regionArg = await this.orphanCommandRegionArg(aws);
      await reportPossibleOrphans(logicalId, lookupWindow, log, {
        action: 'CreateAuthorizer',
        listAction: 'GetAuthorizers',
        subject: `an authorizer named ${log.value(name)} (type ${log.value(type)}) in REST API ${log.value(restApiId)}`,
        noun: 'authorizer(s)',
        list: () =>
          collectOrphanIds(
            async (position) => {
              const page = await this.apiGatewayClient.send(
                new GetAuthorizersCommand({
                  restApiId,
                  limit: ORPHAN_LIST_PAGE_SIZE,
                  ...(position && { position }),
                })
              );
              return { items: page.items ?? [], next: page.position };
            },
            (a) =>
              a.id &&
              a.name === name &&
              a.type === type &&
              !authorizersCreatedByThisProcess.has(injectiveKey(restApiId, a.id))
                ? a.id
                : undefined
          ),
        inspect: (id) =>
          aws`aws apigateway get-authorizer --rest-api-id ${restApiId} --authorizer-id ${id}${regionArg}`.render(),
      });
    };
    const orphanWindow = createAuthorizerLatch.take(logicalId);
    if (orphanWindow !== undefined) {
      await reportOrphans(orphanWindow);
    }
    const createClient = await this.getCreateClient();
    const attemptStartMs = Date.now();
    let response: CreateAuthorizerCommandOutput;
    try {
      response = await createClient.send(
        new CreateAuthorizerCommand({
          restApiId,
          name,
          type: type as 'TOKEN' | 'REQUEST' | 'COGNITO_USER_POOLS' | 'JWT',
          authType: properties['AuthType'] as string | undefined,
          providerARNs: providerArns,
          authorizerUri: properties['AuthorizerUri'] as string | undefined,
          authorizerCredentials: properties['AuthorizerCredentials'] as string | undefined,
          identitySource: properties['IdentitySource'] as string | undefined,
          identityValidationExpression: properties['IdentityValidationExpression'] as
            | string
            | undefined,
          authorizerResultTtlInSeconds: properties['AuthorizerResultTtlInSeconds'] as
            | number
            | undefined,
          jwtConfiguration: toSdkJwtConfiguration(properties['JwtConfiguration']),
        })
      );
    } catch (error) {
      createAuthorizerLatch.noteFailure(logicalId, error, attemptStartMs, orphanWindow);
      throw error;
    }

    const authorizerId = response.id!;
    authorizersCreatedByThisProcess.add(injectiveKey(restApiId, authorizerId));
    const replayWindow = replayedSendWindow(response, attemptStartMs);
    if (replayWindow !== undefined) {
      await reportOrphans(replayWindow);
    }
    log.debug(`Successfully created API Gateway Authorizer ${logicalId}: ${authorizerId}`);

    return {
      physicalId: authorizerId,
      attributes: {
        AuthorizerId: authorizerId,
      },
    };
  } catch (error) {
    const cause = error instanceof Error ? error : undefined;
    throw this.wrapMaskedError(
      log.mask,
      error,
      (text) =>
        new ProvisioningError(
          `Failed to create API Gateway Authorizer ${logicalId}: ${text}`,
          resourceType,
          logicalId,
          undefined,
          cause
        )
    );
  }
}

export async function updateAuthorizer(
  this: ApiGatewayProvider,
  logicalId: string,
  physicalId: string,
  resourceType: string,
  properties: Record<string, unknown>,
  previousProperties: Record<string, unknown>,
  log: MaskedLogSinks,
  keep: KeepMode = { kind: 'template' }
): Promise<ResourceUpdateResult> {
  log.debug(`Updating API Gateway Authorizer ${logicalId}: ${physicalId}`);

  const restApiId = properties['RestApiId'] as string | undefined;
  if (!restApiId) {
    throw new ProvisioningError(
      `RestApiId is required to update API Gateway Authorizer ${logicalId}`,
      resourceType,
      logicalId,
      physicalId
    );
  }

  // API Gateway refuses `remove /jwtConfiguration`, so a dropped block would report success while
  // the old access gate stays.
  if (
    properties['Type'] === 'JWT' &&
    properties['JwtConfiguration'] == null &&
    previousProperties['JwtConfiguration'] != null
  ) {
    throw markNonRetryable(
      new ProvisioningError(
        `API Gateway Authorizer ${logicalId} is a JWT authorizer, which needs JwtConfiguration: ` +
          `API Gateway cannot remove it, so the issuers deployed before would stay in force. ` +
          `Declare the JwtConfiguration it should hold, or change Type.`,
        resourceType,
        logicalId,
        physicalId
      )
    );
  }

  // Adds must go first and removes last: AWS refuses any step that leaves a Cognito authorizer's
  // providerARNs empty.
  const arnOps = listPatchOps(
    '/providerARNs',
    properties['ProviderARNs'] as string[] | undefined,
    previousProperties['ProviderARNs'] as string[] | undefined
  );
  const patchOperations: Array<{
    op: 'replace' | 'add' | 'remove';
    path: string;
    value: string;
  }> = [...arnOps.adds];

  const primitiveFields: Array<{ key: string; path: string }> = [
    { key: 'Name', path: '/name' },
    { key: 'Type', path: '/type' },
    { key: 'AuthType', path: '/authType' },
    { key: 'AuthorizerUri', path: '/authorizerUri' },
    { key: 'AuthorizerCredentials', path: '/authorizerCredentials' },
    { key: 'IdentitySource', path: '/identitySource' },
    { key: 'IdentityValidationExpression', path: '/identityValidationExpression' },
    { key: 'AuthorizerResultTtlInSeconds', path: '/authorizerResultTtlInSeconds' },
  ];

  const desired = withKeptRemovals(
    AUTHORIZER_KEPT_ON_REMOVAL,
    properties,
    previousProperties,
    keep,
    `${logicalId} (${resourceType})`
  );
  for (const { key, path } of primitiveFields) {
    const newVal = desired[key];
    const prevVal = previousProperties[key];
    if (newVal !== prevVal) {
      // A removed AuthorizerUri is kept, as CloudFormation does; API Gateway refuses an empty URI
      // on TOKEN/REQUEST.
      if (key === 'AuthorizerUri' && newVal === undefined) continue;
      // Gate on `!== undefined`, not truthiness: `drift --revert` sends `''` to clear a field.
      patchOperations.push({
        op: 'replace',
        path,
        value: newVal !== undefined ? stringifyValue(newVal) : '',
      });
    }
  }

  // JwtConfiguration can only be replaced whole; a removed one sends nothing (AWS drops it when
  // `/type` leaves JWT).
  const jwt = properties['JwtConfiguration'];
  if (jwt != null && !isDeepStrictEqual(jwt, previousProperties['JwtConfiguration'])) {
    patchOperations.push({
      op: 'replace',
      path: '/jwtConfiguration',
      value: JSON.stringify(toSdkJwtConfiguration(jwt)),
    });
  }

  patchOperations.push(...arnOps.removes);

  if (patchOperations.length === 0) {
    log.debug(`No changes detected for API Gateway Authorizer ${logicalId}`);
    return { physicalId, wasReplaced: false };
  }

  try {
    // Not idempotent: a retried `add /providerARNs` duplicates the entry and a retried `remove`
    // fails.
    await this.apiGatewayClient.send(
      new UpdateAuthorizerCommand({
        restApiId,
        authorizerId: physicalId,
        patchOperations,
      })
    );
    log.debug(
      `Successfully updated API Gateway Authorizer ${logicalId} (${patchOperations.length} patch ops)`
    );
    return { physicalId, wasReplaced: false };
  } catch (error) {
    const cause = error instanceof Error ? error : undefined;
    throw this.wrapMaskedError(
      log.mask,
      error,
      (text) =>
        new ProvisioningError(
          `Failed to update API Gateway Authorizer ${logicalId}: ${text}`,
          resourceType,
          logicalId,
          physicalId,
          cause
        )
    );
  }
}

export async function deleteAuthorizer(
  this: ApiGatewayProvider,
  logicalId: string,
  physicalId: string,
  resourceType: string,
  properties?: Record<string, unknown>,
  context?: DeleteContext
): Promise<void> {
  this.logger.debug(`Deleting API Gateway Authorizer ${logicalId}: ${physicalId}`);

  const restApiId = properties?.['RestApiId'] as string | undefined;

  if (!restApiId) {
    throw new ProvisioningError(
      `RestApiId is required to delete API Gateway Authorizer ${logicalId}`,
      resourceType,
      logicalId,
      physicalId
    );
  }

  try {
    await this.apiGatewayClient.send(
      new DeleteAuthorizerCommand({
        restApiId,
        authorizerId: physicalId,
      })
    );

    this.logger.debug(`Successfully deleted API Gateway Authorizer ${logicalId}`);
  } catch (error) {
    if (error instanceof NotFoundException) {
      const clientRegion = await this.apiGatewayClient.config.region();
      assertRegionMatch(clientRegion, context?.expectedRegion, resourceType, logicalId, physicalId);
      this.logger.debug(`API Gateway Authorizer ${physicalId} does not exist, skipping deletion`);
      return;
    }

    const cause = error instanceof Error ? error : undefined;
    const thrown = this.wrapMaskedError(
      context?.maskSecrets ?? ((text) => text),
      error,
      (text) =>
        new ProvisioningError(
          `Failed to delete API Gateway Authorizer ${logicalId}: ${text}`,
          resourceType,
          logicalId,
          physicalId,
          cause
        )
    );
    // Only the typed not-found above means already deleted; a wrapped name containing `NotFound`
    // must not read as gone.
    throw error instanceof Error && error.name.includes('NotFound') ? markNotGone(thrown) : thrown;
  }
}

export function getAuthorizerAttribute(
  this: ApiGatewayProvider,
  physicalId: string,
  attributeName: string
): Promise<unknown> {
  if (attributeName === 'AuthorizerId') {
    return Promise.resolve(physicalId);
  }

  return Promise.resolve(undefined);
}
