import type { ApiGatewayProvider } from '../apigateway-provider.js';
import {
  PutMethodCommand,
  UpdateMethodCommand,
  DeleteMethodCommand,
  PutIntegrationCommand,
  PutIntegrationResponseCommand,
  PutMethodResponseCommand,
  NotFoundException,
} from '@aws-sdk/client-api-gateway';
import { describeAwsFailure } from '../../../utils/aws-failure-text.js';
import { ProvisioningError } from '../../../utils/error-handler.js';
import { stringifyValue } from '../../../utils/stringify.js';
import { assertRegionMatch, type DeleteContext } from '../../region-check.js';
import { markNotGone } from '../../not-gone.js';
import { replayWarn, requireConfigString } from '../../config-shape.js';
import { compositeIdFormatMessage, packCompositeId } from '../../composite-id.js';
import type {
  CreateContext,
  ResourceCreateResult,
  ResourceUpdateResult,
} from '../../../types/resource.js';
import type { MaskedLogSinks } from '../../masked-retry-logger.js';
import { pasteableAwsCommand } from '../../replacement-protection-advice.js';
import { markAuxiliaryFailure, markCreatedBeforeFailure } from '../../auxiliary-failure.js';
import { reportCreatedResource, retractCreatedResource } from '../../created-resource-sink.js';
import {
  getPriorAttempts,
  markRefusedBeforeApplying,
} from '../../../deployment/prior-attempt-scope.js';
import { hasResponseIdentities } from '../../../deployment/secret-redaction/identity-keys.js';
import { RESOURCE_NOT_FOUND } from '../../../types/resource.js';
import { readCurrentStateMethod } from './read-state.js';
import { withCfnMethodChildShape } from './method-cfn-shape.js';
import {
  integrationBlock,
  responsesByStatus,
  APIGW_METHOD_ID_FORMAT,
  isMethodAlreadyExists,
  appendMapPatchOps,
  listPatchOps,
  putIntegrationInput,
  putMethodResponseInput,
  putIntegrationResponseInput,
  methodChildCalls,
} from './shared.js';
import {
  continueAfterDeadline,
  throwIfDeadlineExpired,
} from '../../../deployment/resource-deadline.js';

/** Must make no AWS call: a destroy-then-create replacement runs it BEFORE deleting the old method. */
export function createMethodPreflight(
  logicalId: string,
  resourceType: string,
  properties: Record<string, unknown>,
  log: MaskedLogSinks,
  context?: CreateContext
) {
  const restApiId = properties['RestApiId'] as string;
  const resourceId = properties['ResourceId'] as string;
  const httpMethod = properties['HttpMethod'] as string;
  // The default is NO AUTHORIZATION: a null or mis-nested value must not silently publish a public
  // method.
  const authorizationType = requireConfigString(
    properties['AuthorizationType'],
    'NONE',
    'AWS::ApiGateway::Method AuthorizationType',
    replayWarn(log, context)
  );
  const authorizerId = properties['AuthorizerId'] as string | undefined;
  const apiKeyRequired = properties['ApiKeyRequired'] as boolean | undefined;
  const operationName = properties['OperationName'] as string | undefined;
  const methodRequestParameters = properties['RequestParameters'] as
    | Record<string, boolean>
    | undefined;
  const requestModels = properties['RequestModels'] as Record<string, string> | undefined;
  const requestValidatorId = properties['RequestValidatorId'] as string | undefined;
  // Deduplicate: `updateMethod` diffs scopes as a set, which is exact only while AWS holds no
  // duplicate.
  const declaredScopes = properties['AuthorizationScopes'] as string[] | undefined;
  const authorizationScopes = declaredScopes ? [...new Set(declaredScopes)] : undefined;

  if (!restApiId || !resourceId || !httpMethod) {
    throw new ProvisioningError(
      `RestApiId, ResourceId, and HttpMethod are required for API Gateway Method ${logicalId}`,
      resourceType,
      logicalId
    );
  }

  // Refuse a `|` in any id segment BEFORE `PutMethod`, so the refusal cannot orphan a method.
  const physicalId = packCompositeId(
    resourceType,
    logicalId,
    [
      { name: 'restApiId', value: restApiId },
      { name: 'resourceId', value: resourceId },
      { name: 'httpMethod', value: httpMethod },
    ],
    {
      maskSecrets: log.mask,
      ...(context?.replayingState === true && {
        onRefusal: (message: string) => log.warn(message),
      }),
    }
  );
  return {
    restApiId,
    resourceId,
    httpMethod,
    authorizationType,
    authorizerId,
    apiKeyRequired,
    operationName,
    methodRequestParameters,
    requestModels,
    requestValidatorId,
    authorizationScopes,
    physicalId,
  };
}

export async function createMethod(
  this: ApiGatewayProvider,
  logicalId: string,
  resourceType: string,
  properties: Record<string, unknown>,
  log: MaskedLogSinks,
  context?: CreateContext
): Promise<ResourceCreateResult> {
  log.debug(`Creating API Gateway Method ${logicalId}`);

  const {
    restApiId,
    resourceId,
    httpMethod,
    authorizationType,
    authorizerId,
    apiKeyRequired,
    operationName,
    methodRequestParameters,
    requestModels,
    requestValidatorId,
    authorizationScopes,
    physicalId,
  } = createMethodPreflight(logicalId, resourceType, properties, log, context);
  const maskedIds = [restApiId, resourceId, httpMethod].map((id) => log.value(id));
  const methodPath = maskedIds.join('/');
  let methodLeftBehind = false;

  try {
    const createClient = await this.getCreateClient();
    const putMethod = () =>
      createClient.send(
        new PutMethodCommand({
          restApiId,
          resourceId,
          httpMethod,
          authorizationType,
          authorizerId,
          apiKeyRequired,
          operationName,
          requestParameters: methodRequestParameters,
          requestModels,
          requestValidatorId,
          authorizationScopes,
        })
      );
    try {
      await putMethod();
    } catch (putError) {
      // Replace only on this stack's own evidence that an earlier attempt left the method;
      // otherwise keep AWS's refusal.
      if (
        !isMethodAlreadyExists(putError) ||
        !(await this.priorAttemptLeftMethod(logicalId, physicalId, log))
      ) {
        throw putError;
      }
      log.warn(
        `Replacing API Gateway Method ${logicalId} (${methodPath}), which an earlier failed attempt of it left behind`
      );
      try {
        await this.apiGatewayClient.send(
          new DeleteMethodCommand({ restApiId, resourceId, httpMethod })
        );
      } catch (deleteError) {
        if (!(deleteError instanceof NotFoundException)) throw deleteError;
      }
      await putMethod();
    }
    // Report the created resource before the wiring calls.
    reportCreatedResource(logicalId, resourceType, physicalId);

    try {
      const integration = properties['Integration'] as Record<string, unknown> | undefined;
      if (integration) {
        await this.apiGatewayClient.send(
          new PutIntegrationCommand(
            putIntegrationInput({ restApiId, resourceId, httpMethod }, integration)
          )
        );
      }

      // MethodResponses must be put before IntegrationResponses: AWS rejects an integration
      // response with no matching method response.
      const methodResponses = properties['MethodResponses'] as
        | Array<Record<string, unknown>>
        | undefined;
      if (methodResponses) {
        for (const resp of methodResponses) {
          throwIfDeadlineExpired();
          await this.apiGatewayClient.send(
            new PutMethodResponseCommand(
              putMethodResponseInput({ restApiId, resourceId, httpMethod }, resp)
            )
          );
        }
      }

      if (integration) {
        const integrationResponses = integration['IntegrationResponses'] as
          | Array<Record<string, unknown>>
          | undefined;
        if (integrationResponses) {
          for (const ir of integrationResponses) {
            throwIfDeadlineExpired();
            await this.apiGatewayClient.send(
              new PutIntegrationResponseCommand(
                putIntegrationResponseInput({ restApiId, resourceId, httpMethod }, ir)
              )
            );
          }
        }
      }
    } catch (innerError) {
      try {
        await continueAfterDeadline(async () => {
          await this.apiGatewayClient.send(
            new DeleteMethodCommand({ restApiId, resourceId, httpMethod })
          );
          retractCreatedResource(logicalId, resourceType, physicalId);
          log.debug(
            `Cleaned up partially-created API Gateway Method ${logicalId} (${methodPath}) after wiring failure`
          );
        });
      } catch (cleanupError) {
        methodLeftBehind = true;
        getPriorAttempts(logicalId)?.notePossiblyLanded();
        const cleanupFailure = describeAwsFailure(cleanupError);
        const cleanupHead = `Failed to clean up partially-created API Gateway Method ${logicalId} (${methodPath}): `;
        if (cleanupFailure.redacted) log.debug(`${cleanupHead}${cleanupFailure.detail}`);
        log.warn(
          `${cleanupHead}${cleanupFailure.redacted ? `${cleanupFailure.summary} ` : `${cleanupFailure.detail}. `}Manual deletion may be required before the next deploy: ${pasteableAwsCommand(log.mask)`aws apigateway delete-method --rest-api-id ${restApiId} --resource-id ${resourceId} --http-method ${httpMethod}`.render()}`
        );
      }
      throw markAuxiliaryFailure(innerError, logicalId);
    }

    log.debug(`Successfully created API Gateway Method ${logicalId}: ${maskedIds.join('|')}`);

    return {
      physicalId,
      attributes: {},
    };
  } catch (error) {
    const cause = error instanceof Error ? error : undefined;
    const thrown = this.wrapMaskedError(
      log.mask,
      error,
      (text) =>
        new ProvisioningError(
          `Failed to create API Gateway Method ${logicalId}: ${text}`,
          resourceType,
          logicalId,
          undefined,
          cause
        )
    );
    if (methodLeftBehind) markCreatedBeforeFailure(thrown, logicalId, resourceType, physicalId);
    throw thrown;
  }
}

/** Never treat attempted bags alone as evidence: that could delete a method this stack never made. */
export async function priorAttemptLeftMethod(
  this: ApiGatewayProvider,
  logicalId: string,
  physicalId: string,
  log: MaskedLogSinks
): Promise<boolean> {
  const lookup = getPriorAttempts(logicalId);
  if (lookup === undefined) return false;
  if (lookup.possiblyLanded()) return true;
  if (lookup.provenOrphanIds === undefined) return false;
  try {
    return (await lookup.provenOrphanIds()).includes(physicalId);
  } catch (error) {
    log.debug(
      `API Gateway Method ${logicalId}: rollback journal read failed: ${describeAwsFailure(error).detail}`
    );
    return false;
  }
}

/**
 * Gate on `!== undefined`, not truthiness: `false` and `''` must reach AWS so `drift --revert`
 * clears them.
 */
export async function updateMethod(
  this: ApiGatewayProvider,
  logicalId: string,
  physicalId: string,
  resourceType: string,
  properties: Record<string, unknown>,
  previousProperties: Record<string, unknown>,
  log: MaskedLogSinks,
  previousIsLiveReadback = false
): Promise<ResourceUpdateResult> {
  const parts = physicalId.split('|');
  const maskedId = parts.map((p) => log.value(p)).join('|');
  log.debug(`Updating API Gateway Method ${logicalId}: ${maskedId}`);

  if (parts.length !== 3) {
    throw new ProvisioningError(
      compositeIdFormatMessage(APIGW_METHOD_ID_FORMAT, logicalId, maskedId),
      resourceType,
      logicalId,
      physicalId
    );
  }
  const [restApiId, resourceId, httpMethod] = parts;

  const patchOperations: Array<{
    op: 'replace' | 'add' | 'remove';
    path: string;
    value?: string;
  }> = [];

  const primitiveFields: Array<{ key: string; path: string }> = [
    { key: 'AuthorizationType', path: '/authorizationType' },
    { key: 'AuthorizerId', path: '/authorizerId' },
    { key: 'ApiKeyRequired', path: '/apiKeyRequired' },
    { key: 'OperationName', path: '/operationName' },
    { key: 'RequestValidatorId', path: '/requestValidatorId' },
  ];

  for (const { key, path } of primitiveFields) {
    const newVal = properties[key];
    const prevVal = previousProperties[key];
    if (newVal !== prevVal) {
      patchOperations.push({
        op: 'replace',
        path,
        value: newVal !== undefined ? stringifyValue(newVal) : '',
      });
    }
  }

  appendMapPatchOps(
    patchOperations,
    '/requestParameters',
    (properties['RequestParameters'] as Record<string, unknown> | undefined) ?? {},
    (previousProperties['RequestParameters'] as Record<string, unknown> | undefined) ?? {}
  );
  appendMapPatchOps(
    patchOperations,
    '/requestModels',
    (properties['RequestModels'] as Record<string, unknown> | undefined) ?? {},
    (previousProperties['RequestModels'] as Record<string, unknown> | undefined) ?? {}
  );

  // AWS only allows add/remove on scopes. Repeat a remove per occurrence only when the previous
  // side is the live readback.
  const scopeOps = listPatchOps(
    '/authorizationScopes',
    properties['AuthorizationScopes'] as string[] | undefined,
    previousProperties['AuthorizationScopes'] as string[] | undefined,
    { asSet: true, removeEveryPrevOccurrence: previousIsLiveReadback }
  );
  patchOperations.push(...scopeOps.adds, ...scopeOps.removes);

  const ids = { restApiId: restApiId!, resourceId: resourceId!, httpMethod: httpMethod! };
  let writing = false;
  try {
    const previous = withCfnMethodChildShape(previousProperties);
    const integration = integrationBlock(previous['Integration']);
    const needsRead = (list: unknown): boolean =>
      Array.isArray(list) && !hasResponseIdentities(list);
    const methodUnknown = needsRead(previous['MethodResponses']);
    const integrationUnknown = needsRead(integration?.['IntegrationResponses']);
    let comparison = previous;
    if (methodUnknown || integrationUnknown) {
      // A masked status is not a DELETE target, and a live response absent from the template must
      // not be claimed.
      const live = await readCurrentStateMethod.call(this, physicalId);
      if (live === RESOURCE_NOT_FOUND) {
        throw new ProvisioningError(
          'GetMethod could not find the API Gateway Method. Check the recorded method ID and restore the missing method before retrying.',
          resourceType,
          logicalId,
          physicalId
        );
      }
      const desired = withCfnMethodChildShape(properties);
      const verified = (list: unknown, wanted: unknown): unknown => {
        // GetMethod can omit an empty response map: require evidence of the method itself before
        // treating that as add-only.
        const current = list === undefined && live?.['HttpMethod'] === httpMethod ? [] : list;
        const codes = responsesByStatus(wanted);
        if (
          !Array.isArray(current) ||
          (current.length === 0 && live?.['HttpMethod'] !== httpMethod) ||
          !hasResponseIdentities(current) ||
          !hasResponseIdentities(wanted === undefined ? [] : wanted) ||
          [...responsesByStatus(current).keys()].some((code) => !codes.has(code))
        ) {
          throw new ProvisioningError(
            'Cannot identify API Gateway Method responses from the stored status codes. Check GetMethod access and reconcile the live responses with the template before retrying.',
            resourceType,
            logicalId,
            physicalId
          );
        }
        return current;
      };
      comparison = { ...previous };
      if (methodUnknown)
        comparison['MethodResponses'] = verified(
          live?.['MethodResponses'],
          desired['MethodResponses']
        );
      if (integrationUnknown) {
        const parent = integrationBlock(live?.['Integration']);
        const responses = verified(
          parent?.['IntegrationResponses'],
          integrationBlock(desired['Integration'])?.['IntegrationResponses']
        );
        if (parent === undefined) delete comparison['Integration'];
        else comparison['Integration'] = { ...integration, IntegrationResponses: responses };
      }
    }
    const childCalls = methodChildCalls(ids, properties, comparison);
    if (patchOperations.length === 0 && childCalls.length === 0) {
      log.debug(`No changes detected for API Gateway Method ${logicalId}`);
      return { physicalId, wasReplaced: false };
    }

    writing = true;
    if (patchOperations.length > 0) {
      // Not idempotent: a re-applied `remove /authorizationScopes` fails.
      await this.apiGatewayClient.send(
        new UpdateMethodCommand({
          restApiId,
          resourceId,
          httpMethod,
          patchOperations,
        })
      );
    }
    for (const call of childCalls) {
      try {
        await this.apiGatewayClient.send(call.command as never);
      } catch (error) {
        if (!(call.kind === 'delete' && error instanceof NotFoundException)) throw error;
      }
    }
    log.debug(
      `Successfully updated API Gateway Method ${logicalId} (${patchOperations.length} patch ops, ${childCalls.length} sub-resource calls)`
    );
    return { physicalId, wasReplaced: false };
  } catch (error) {
    // A rejected plan is no evidence of a write, but a failed read on retry cannot rule out an
    // earlier attempt's writes.
    const attempts = getPriorAttempts(logicalId);
    if (writing) attempts?.notePossiblyLanded();
    const refused = !writing && !attempts?.possiblyLanded();
    if (error instanceof ProvisioningError) {
      if (refused) markRefusedBeforeApplying(error);
      throw error;
    }
    const cause = error instanceof Error ? error : undefined;
    throw this.wrapMaskedError(log.mask, error, (text) => {
      const failure = new ProvisioningError(
        `Failed to update API Gateway Method ${logicalId}: ${text}`,
        resourceType,
        logicalId,
        physicalId,
        cause
      );
      return refused ? markRefusedBeforeApplying(failure) : failure;
    });
  }
}

export async function deleteMethod(
  this: ApiGatewayProvider,
  logicalId: string,
  physicalId: string,
  resourceType: string,
  context?: DeleteContext
): Promise<void> {
  this.logger.debug(`Deleting API Gateway Method ${logicalId}: ${physicalId}`);

  const parts = physicalId.split('|');
  if (parts.length !== 3) {
    throw new ProvisioningError(
      compositeIdFormatMessage(APIGW_METHOD_ID_FORMAT, logicalId, physicalId),
      resourceType,
      logicalId,
      physicalId
    );
  }

  const [restApiId, resourceId, httpMethod] = parts;

  try {
    await this.apiGatewayClient.send(
      new DeleteMethodCommand({
        restApiId,
        resourceId,
        httpMethod,
      })
    );

    this.logger.debug(`Successfully deleted API Gateway Method ${logicalId}`);
  } catch (error) {
    if (error instanceof NotFoundException) {
      const clientRegion = await this.apiGatewayClient.config.region();
      assertRegionMatch(clientRegion, context?.expectedRegion, resourceType, logicalId, physicalId);
      this.logger.debug(`API Gateway Method ${physicalId} does not exist, skipping deletion`);
      return;
    }

    const cause = error instanceof Error ? error : undefined;
    const thrown = this.wrapMaskedError(
      context?.maskSecrets ?? ((text) => text),
      error,
      (text) =>
        new ProvisioningError(
          `Failed to delete API Gateway Method ${logicalId}: ${text}`,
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

export function getMethodAttribute(
  this: ApiGatewayProvider,
  physicalId: string,
  attributeName: string
): Promise<unknown> {
  const parts = physicalId.split('|');
  if (parts.length === 3) {
    if (attributeName === 'RestApiId') return Promise.resolve(parts[0]);
    if (attributeName === 'ResourceId') return Promise.resolve(parts[1]);
    if (attributeName === 'HttpMethod') return Promise.resolve(parts[2]);
  }

  return Promise.resolve(undefined);
}
