import type { ApiGatewayProvider } from '../apigateway-provider.js';
import {
  GetAccountCommand,
  GetResourceCommand,
  GetDeploymentCommand,
  GetStageCommand,
  GetMethodCommand,
  GetAuthorizerCommand,
  NotFoundException,
} from '@aws-sdk/client-api-gateway';
import type {
  ResourceImportInput,
  ResourceImportResult,
  ResourceNotFound,
} from '../../../types/resource.js';
import { RESOURCE_NOT_FOUND } from '../../../types/resource.js';
import {
  type CfnStageMethodSetting,
  METHOD_SETTING_PATCH_FIELDS,
  methodSettingKey,
  methodSettingOf,
  sameMethodSettingKey,
} from './shared.js';
import { REST_API_WRITE_ONLY_PATHS } from './rest-api.js';
import { fromSdkJwtConfiguration } from './jwt-configuration.js';
import {
  cfnMethodIntegration,
  cfnMethodResponses,
  driftCfnMethodChildShape,
} from './method-cfn-shape.js';

export function canonicalizeDriftProperties(
  this: ApiGatewayProvider,
  resourceType: string,
  properties: Record<string, unknown>
): Record<string, unknown> {
  if (resourceType === 'AWS::ApiGateway::RestApi') {
    const key = 'Policy';
    const policy = properties[key];
    if (typeof policy !== 'string') return properties;
    try {
      return { ...properties, [key]: JSON.parse(policy) as unknown };
    } catch {
      return properties;
    }
  }
  if (resourceType !== 'AWS::ApiGateway::Method') return properties;
  const shaped = driftCfnMethodChildShape(properties);
  const scopes = shaped['AuthorizationScopes'];
  if (!Array.isArray(scopes) || new Set(scopes).size === scopes.length) return shaped;
  return { ...shaped, AuthorizationScopes: [...new Set(scopes)] };
}

export function getDriftUnknownPaths(this: ApiGatewayProvider, resourceType: string): string[] {
  return resourceType === 'AWS::ApiGateway::RestApi' ? [...REST_API_WRITE_ONLY_PATHS] : [];
}

const DRIFT_READBACK_KEYS: Readonly<Record<string, readonly string[]>> = {
  'AWS::ApiGateway::Account': ['CloudWatchRoleArn'],
  'AWS::ApiGateway::Authorizer': [
    'AuthType',
    'AuthorizerCredentials',
    'AuthorizerResultTtlInSeconds',
    'AuthorizerUri',
    'IdentitySource',
    'IdentityValidationExpression',
    'JwtConfiguration',
    'Name',
    'ProviderARNs',
    'Type',
  ],
  'AWS::ApiGateway::Deployment': ['Description'],
  'AWS::ApiGateway::Method': [
    'ApiKeyRequired',
    'AuthorizationScopes',
    'AuthorizationType',
    'Integration',
    'MethodResponses',
    'OperationName',
    'RequestModels',
    'RequestParameters',
    'RequestValidatorId',
  ],
  'AWS::ApiGateway::Resource': ['ParentId', 'PathPart'],
  'AWS::ApiGateway::RestApi': [
    'ApiKeySourceType',
    'BinaryMediaTypes',
    'Description',
    'DisableExecuteApiEndpoint',
    'EndpointAccessMode',
    'EndpointConfiguration',
    'MinimumCompressionSize',
    'Name',
    'Policy',
    'SecurityPolicy',
    'Tags',
    'Version',
  ],
  'AWS::ApiGateway::Stage': [
    'AccessLogSetting',
    'CacheClusterEnabled',
    'CacheClusterSize',
    'CanarySetting',
    'ClientCertificateId',
    'DeploymentId',
    'Description',
    'DocumentationVersion',
    'MethodSettings',
    'StageName',
    'Tags',
    'TracingEnabled',
    'Variables',
  ],
};

export function getDriftReadbackKeys(this: ApiGatewayProvider, resourceType: string): string[] {
  return [...(DRIFT_READBACK_KEYS[resourceType] ?? [])];
}

export function getDriftUnorderedPaths(this: ApiGatewayProvider, resourceType: string): string[] {
  if (resourceType === 'AWS::ApiGateway::Authorizer') return ['ProviderARNs'];
  if (resourceType === 'AWS::ApiGateway::Method') return ['AuthorizationScopes'];
  if (resourceType === 'AWS::ApiGateway::RestApi') return ['BinaryMediaTypes'];
  return [];
}

export async function readCurrentState(
  this: ApiGatewayProvider,
  physicalId: string,
  _logicalId: string,
  resourceType: string,
  properties?: Record<string, unknown>
): Promise<Record<string, unknown> | ResourceNotFound | undefined> {
  switch (resourceType) {
    case 'AWS::ApiGateway::Account':
      return this.readCurrentStateAccount();
    case 'AWS::ApiGateway::Method':
      return this.readCurrentStateMethod(physicalId);
    case 'AWS::ApiGateway::Authorizer':
      return this.readCurrentStateAuthorizer(physicalId, properties);
    case 'AWS::ApiGateway::Resource':
      return this.readCurrentStateResource(physicalId, properties);
    case 'AWS::ApiGateway::Deployment':
      return this.readCurrentStateDeployment(physicalId, properties);
    case 'AWS::ApiGateway::Stage':
      return this.readCurrentStateStage(physicalId, properties);
    case 'AWS::ApiGateway::RestApi':
      return this.readCurrentStateRestApi(physicalId, properties);
    default:
      return undefined;
  }
}

export async function readCurrentStateAuthorizer(
  this: ApiGatewayProvider,
  physicalId: string,
  properties?: Record<string, unknown>
): Promise<Record<string, unknown> | ResourceNotFound | undefined> {
  const restApiId = properties?.['RestApiId'] as string | undefined;
  if (!restApiId) return undefined;

  try {
    const resp = await this.apiGatewayClient.send(
      new GetAuthorizerCommand({ restApiId, authorizerId: physicalId })
    );
    const result: Record<string, unknown> = { RestApiId: restApiId };
    result['Name'] = resp.name ?? '';
    if (resp.type !== undefined) result['Type'] = resp.type;
    if (resp.authType !== undefined) result['AuthType'] = resp.authType;
    result['ProviderARNs'] = resp.providerARNs ? [...resp.providerARNs] : [];
    result['AuthorizerUri'] = resp.authorizerUri ?? '';
    result['AuthorizerCredentials'] = resp.authorizerCredentials ?? '';
    result['IdentitySource'] = resp.identitySource ?? '';
    result['IdentityValidationExpression'] = resp.identityValidationExpression ?? '';
    if (resp.authorizerResultTtlInSeconds !== undefined) {
      result['AuthorizerResultTtlInSeconds'] = resp.authorizerResultTtlInSeconds;
    }
    if (resp.jwtConfiguration !== undefined) {
      result['JwtConfiguration'] = fromSdkJwtConfiguration(resp.jwtConfiguration);
    }
    return result;
  } catch (err) {
    if (err instanceof NotFoundException) return RESOURCE_NOT_FOUND;
    throw err;
  }
}

export async function readCurrentStateResource(
  this: ApiGatewayProvider,
  physicalId: string,
  properties?: Record<string, unknown>
): Promise<Record<string, unknown> | ResourceNotFound | undefined> {
  const restApiId = properties?.['RestApiId'] as string | undefined;
  if (!restApiId) return undefined;

  try {
    const resp = await this.apiGatewayClient.send(
      new GetResourceCommand({ restApiId, resourceId: physicalId })
    );
    const result: Record<string, unknown> = { RestApiId: restApiId };
    result['ParentId'] = resp.parentId ?? '';
    if (resp.pathPart !== undefined) result['PathPart'] = resp.pathPart;
    return result;
  } catch (err) {
    if (err instanceof NotFoundException) return RESOURCE_NOT_FOUND;
    throw err;
  }
}

export async function readCurrentStateDeployment(
  this: ApiGatewayProvider,
  physicalId: string,
  properties?: Record<string, unknown>
): Promise<Record<string, unknown> | ResourceNotFound | undefined> {
  const restApiId = properties?.['RestApiId'] as string | undefined;
  if (!restApiId) return undefined;

  try {
    const resp = await this.apiGatewayClient.send(
      new GetDeploymentCommand({ restApiId, deploymentId: physicalId })
    );
    const result: Record<string, unknown> = { RestApiId: restApiId };
    result['Description'] = resp.description ?? '';
    return result;
  } catch (err) {
    if (err instanceof NotFoundException) return RESOURCE_NOT_FOUND;
    throw err;
  }
}

export async function readCurrentStateStage(
  this: ApiGatewayProvider,
  physicalId: string,
  properties?: Record<string, unknown>
): Promise<Record<string, unknown> | ResourceNotFound | undefined> {
  const restApiId = properties?.['RestApiId'] as string | undefined;
  if (!restApiId) return undefined;

  try {
    const resp = await this.apiGatewayClient.send(
      new GetStageCommand({ restApiId, stageName: physicalId })
    );
    const result: Record<string, unknown> = { RestApiId: restApiId };
    if (resp.stageName !== undefined) result['StageName'] = resp.stageName;
    result['DeploymentId'] = resp.deploymentId ?? '';
    result['Description'] = resp.description ?? '';
    if (resp.tracingEnabled !== undefined) result['TracingEnabled'] = resp.tracingEnabled;
    if (resp.variables !== undefined) result['Variables'] = resp.variables;
    if (resp.cacheClusterEnabled !== undefined) {
      result['CacheClusterEnabled'] = resp.cacheClusterEnabled;
    }
    if (resp.cacheClusterSize !== undefined) result['CacheClusterSize'] = resp.cacheClusterSize;
    if (resp.clientCertificateId !== undefined) {
      result['ClientCertificateId'] = resp.clientCertificateId;
    }
    if (resp.documentationVersion !== undefined) {
      result['DocumentationVersion'] = resp.documentationVersion;
    }
    if (resp.accessLogSettings !== undefined) {
      const accessLog: Record<string, unknown> = {};
      if (resp.accessLogSettings.destinationArn !== undefined) {
        accessLog['DestinationArn'] = resp.accessLogSettings.destinationArn;
      }
      if (resp.accessLogSettings.format !== undefined) {
        accessLog['Format'] = resp.accessLogSettings.format;
      }
      result['AccessLogSetting'] = accessLog;
    }
    if (resp.canarySettings !== undefined) {
      const canary: Record<string, unknown> = {};
      if (resp.canarySettings.percentTraffic !== undefined) {
        canary['PercentTraffic'] = resp.canarySettings.percentTraffic;
      }
      if (resp.canarySettings.deploymentId !== undefined) {
        canary['DeploymentId'] = resp.canarySettings.deploymentId;
      }
      if (resp.canarySettings.stageVariableOverrides !== undefined) {
        canary['StageVariableOverrides'] = resp.canarySettings.stageVariableOverrides;
      }
      if (resp.canarySettings.useStageCache !== undefined) {
        canary['UseStageCache'] = resp.canarySettings.useStageCache;
      }
      result['CanarySetting'] = canary;
    }
    // A declared entry keeps its place and declared fields only (AWS fills in the rest). AWS lists
    // no other entry unless somebody set it, so those are emitted whole.
    const stateMethodSettings = properties?.['MethodSettings'];
    const declaredEntries = Array.isArray(stateMethodSettings)
      ? (stateMethodSettings as CfnStageMethodSetting[])
      : [];
    const liveByKey = new Map(
      Object.entries(resp.methodSettings ?? {}).map(([key, value]) => [
        sameMethodSettingKey(key),
        { key, value: value as Record<string, unknown> },
      ])
    );
    const declaredKeys = new Set(
      declaredEntries.map((entry) => sameMethodSettingKey(methodSettingKey(entry)))
    );
    const methodSettings = [
      ...declaredEntries.map((stateEntry) => {
        const awsEntry = liveByKey.get(sameMethodSettingKey(methodSettingKey(stateEntry)))?.value;
        const entry: Record<string, unknown> = {};
        if (stateEntry.ResourcePath !== undefined) entry['ResourcePath'] = stateEntry.ResourcePath;
        if (stateEntry.HttpMethod !== undefined) entry['HttpMethod'] = stateEntry.HttpMethod;
        for (const { cfnKey, responseKey } of METHOD_SETTING_PATCH_FIELDS) {
          if (stateEntry[cfnKey] !== undefined && awsEntry?.[responseKey] !== undefined) {
            entry[cfnKey] = awsEntry[responseKey];
          }
        }
        return entry;
      }),
      ...[...liveByKey]
        .filter(([key]) => !declaredKeys.has(key))
        .sort(([a], [b]) => (a < b ? -1 : 1))
        .map(([, { key, value }]) => methodSettingOf(key, value)),
    ];
    if (methodSettings.length > 0) result['MethodSettings'] = methodSettings;
    result['Tags'] = Object.entries(resp.tags ?? {})
      .filter(([key]) => !key.startsWith('aws:'))
      .map(([Key, Value]) => ({ Key, Value }));
    return result;
  } catch (err) {
    if (err instanceof NotFoundException) return RESOURCE_NOT_FOUND;
    throw err;
  }
}

export async function readCurrentStateAccount(
  this: ApiGatewayProvider
): Promise<Record<string, unknown> | undefined> {
  try {
    const resp = await this.apiGatewayClient.send(new GetAccountCommand({}));
    const result: Record<string, unknown> = {};
    result['CloudWatchRoleArn'] = resp.cloudwatchRoleArn ?? '';
    return result;
  } catch (err) {
    if (err instanceof NotFoundException) return undefined;
    throw err;
  }
}

export async function readCurrentStateMethod(
  this: ApiGatewayProvider,
  physicalId: string
): Promise<Record<string, unknown> | ResourceNotFound | undefined> {
  const parts = physicalId.split('|');
  if (parts.length !== 3) return undefined;
  const [restApiId, resourceId, httpMethod] = parts;

  try {
    const resp = await this.apiGatewayClient.send(
      new GetMethodCommand({ restApiId, resourceId, httpMethod })
    );
    const result: Record<string, unknown> = {};
    if (restApiId !== undefined) result['RestApiId'] = restApiId;
    if (resourceId !== undefined) result['ResourceId'] = resourceId;
    if (resp.httpMethod !== undefined) result['HttpMethod'] = resp.httpMethod;
    if (resp.authorizationType !== undefined) {
      result['AuthorizationType'] = resp.authorizationType;
    }
    // AWS rejects AuthorizerId on NONE/AWS_IAM methods, so no `''` placeholder there: `drift
    // --revert` would send it back.
    const authType = resp.authorizationType;
    if (authType === 'CUSTOM' || authType === 'COGNITO_USER_POOLS') {
      result['AuthorizerId'] = resp.authorizerId ?? '';
    }
    // Emit `[]` when none, so `drift --revert` diffs against live scopes instead of re-adding
    // every recorded one.
    if (authType === 'COGNITO_USER_POOLS') {
      result['AuthorizationScopes'] = resp.authorizationScopes ? [...resp.authorizationScopes] : [];
    }
    result['ApiKeyRequired'] = resp.apiKeyRequired ?? false;
    result['OperationName'] = resp.operationName ?? '';
    result['RequestValidatorId'] = resp.requestValidatorId ?? '';
    result['RequestParameters'] = resp.requestParameters ?? {};
    result['RequestModels'] = resp.requestModels ?? {};
    result['Integration'] = cfnMethodIntegration(resp.methodIntegration ?? {});
    result['MethodResponses'] = cfnMethodResponses(resp.methodResponses ?? {});
    return result;
  } catch (err) {
    if (err instanceof NotFoundException) return RESOURCE_NOT_FOUND;
    throw err;
  }
}

export async function importImpl(
  this: ApiGatewayProvider,
  input: ResourceImportInput
): Promise<ResourceImportResult | null> {
  if (input.resourceType === 'AWS::ApiGateway::RestApi') return await this.importRestApi(input);
  if (input.knownPhysicalId) {
    // A composite id for a Resource would get NotFound on delete, read as already deleted,
    // orphaning the live resource.
    if (input.resourceType === 'AWS::ApiGateway::Resource' && input.knownPhysicalId.includes('|')) {
      this.logger.warn(
        `AWS::ApiGateway::Resource ${input.logicalId}: '${input.knownPhysicalId}' looks like a ` +
          `composite, but cdkd stores a BARE resourceId for this type (the parent RestApiId ` +
          `comes from the template). Adopting it would send the whole string to the API as a ` +
          `resource id, and the delete path would then report success on the NotFound. Pass ` +
          `just the resourceId.`
      );
      return null;
    }
    return { physicalId: input.knownPhysicalId, attributes: {} };
  }
  return null;
}
