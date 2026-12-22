import {
  GetGraphqlApiCommand,
  GetGraphqlApiEnvironmentVariablesCommand,
  GetIntrospectionSchemaCommand,
  NotFoundException as AppSyncNotFoundException,
  type CognitoUserPoolConfig,
  type GraphqlApi,
  type LambdaAuthorizerConfig,
  type OpenIDConnectConfig,
  type UserPoolConfig,
} from '@aws-sdk/client-appsync';
import { describeAwsFailure } from '../../../utils/aws-failure-text.js';
import { safeMsg } from '../../../utils/display-safe.js';
import { normalizeAwsTagsToCfn } from '../../import-helpers.js';
import { type ResourceNotFound, RESOURCE_NOT_FOUND } from '../../../types/resource.js';
import { graphQLSchemaApiId } from './shared.js';
import { driftLookupsBarred } from '../../drift-lookup-scope.js';
import type { AppSyncProvider } from '../appsync-provider.js';

export async function readCurrentState(
  this: AppSyncProvider,
  physicalId: string,
  _logicalId: string,
  resourceType: string,
  properties?: Record<string, unknown>
): Promise<Record<string, unknown> | ResourceNotFound | undefined> {
  switch (resourceType) {
    case 'AWS::AppSync::GraphQLApi':
      return this.readGraphQLApi(physicalId);
    case 'AWS::AppSync::DataSource':
      return this.readDataSource(physicalId);
    case 'AWS::AppSync::Resolver':
      return this.readResolver(physicalId);
    case 'AWS::AppSync::ApiKey':
      return this.readApiKey(physicalId);
    case 'AWS::AppSync::GraphQLSchema':
      return this.readGraphQLSchema(physicalId, properties);
    default:
      return undefined;
  }
}

const DEFAULT_ROOT_TYPE_NAMES: Record<string, string> = {
  query: 'Query',
  mutation: 'Mutation',
  subscription: 'Subscription',
};

/**
 * AWS's SDL always adds the default `schema` block. Import graphql lazily (slow load), outside the
 * try.
 */
export async function canonicalizeSdl(
  this: AppSyncProvider,
  sdl: string,
  source: 'state' | 'aws'
): Promise<string> {
  const { parse, print, Kind } = await import('graphql');
  try {
    const doc = parse(sdl);
    const objectTypeNames = new Set<string>();
    for (const def of doc.definitions) {
      if (def.kind === Kind.OBJECT_TYPE_DEFINITION || def.kind === Kind.OBJECT_TYPE_EXTENSION) {
        objectTypeNames.add(def.name.value);
      }
    }
    const definitions = doc.definitions.filter((def) => {
      if (def.kind !== Kind.SCHEMA_DEFINITION) return true;
      const listed = new Map<string, string>(
        def.operationTypes.map((op) => [op.operation, op.type.name.value])
      );
      const isDefault =
        !def.description &&
        (def.directives?.length ?? 0) === 0 &&
        [...listed].every(([op, name]) => name === DEFAULT_ROOT_TYPE_NAMES[op]) &&
        Object.entries(DEFAULT_ROOT_TYPE_NAMES).every(
          ([op, name]) => listed.has(op) === objectTypeNames.has(name)
        );
      return !isDefault;
    });
    return print({ ...doc, definitions });
  } catch (err) {
    this.logger.debug(
      `Failed to parse ${source} SDL via graphql-js (falling back to raw): ${
        describeAwsFailure(err).detail
      }`
    );
    return sdl;
  }
}

export async function readGraphQLSchema(
  this: AppSyncProvider,
  physicalId: string,
  properties?: Record<string, unknown>
): Promise<Record<string, unknown> | ResourceNotFound | undefined> {
  const apiId = graphQLSchemaApiId(physicalId);
  let resp;
  try {
    resp = await this.getClient().send(new GetIntrospectionSchemaCommand({ apiId, format: 'SDL' }));
  } catch (err) {
    if (err instanceof AppSyncNotFoundException) return RESOURCE_NOT_FOUND;
    throw err;
  }

  const schemaBytes = resp.schema;
  if (!schemaBytes) return undefined;

  const awsSdl = new TextDecoder().decode(schemaBytes);
  const canonicalAws = await this.canonicalizeSdl(awsSdl, 'aws');

  const stateDefinition = properties?.['Definition'];
  let definitionToReturn = canonicalAws;
  if (typeof stateDefinition === 'string' && stateDefinition.length > 0) {
    const canonicalState = await this.canonicalizeSdl(stateDefinition, 'state');
    if (canonicalState === canonicalAws) {
      definitionToReturn = stateDefinition;
    }
  }

  return {
    ApiId: apiId,
    Definition: definitionToReturn,
  };
}

/**
 * Takes the live Definition if it matches the S3 body, so --revert cannot push a stale schema. A
 * failed read is not fatal.
 */
export async function canonicalizeDriftPair(
  this: AppSyncProvider,
  resourceType: string,
  baseline: Record<string, unknown>,
  aws: Record<string, unknown>,
  properties?: Record<string, unknown>
): Promise<{ baseline: Record<string, unknown>; aws: Record<string, unknown> }> {
  const unchanged = { baseline, aws };
  if (resourceType !== 'AWS::AppSync::GraphQLSchema' || properties === undefined) {
    return unchanged;
  }
  const location = properties['DefinitionS3Location'];
  const recorded = baseline['Definition'];
  const live = aws['Definition'];
  if (
    properties['Definition'] !== undefined ||
    typeof location !== 'string' ||
    location === '' ||
    typeof recorded !== 'string' ||
    typeof live !== 'string' ||
    live === '' ||
    recorded === live ||
    driftLookupsBarred()
  ) {
    return unchanged;
  }
  let body: string;
  try {
    body = await this.fetchS3LocationBody(
      location,
      resourceType,
      '(drift baseline heal)',
      'DefinitionS3Location'
    );
  } catch (err) {
    const cause = err instanceof Error && err.cause instanceof Error ? err.cause : err;
    this.logger.debug(
      safeMsg`Could not read the declared GraphQL schema object (${
        cause instanceof Error ? cause.name : 'unknown error'
      }); comparing Definition against the recorded baseline`
    );
    return unchanged;
  }
  const [declared, current] = await Promise.all([
    this.canonicalizeSdl(body, 'state'),
    this.canonicalizeSdl(live, 'aws'),
  ]);
  return declared === current ? { baseline: { ...baseline, Definition: live }, aws } : unchanged;
}

export async function readGraphQLApi(
  this: AppSyncProvider,
  physicalId: string
): Promise<Record<string, unknown> | ResourceNotFound | undefined> {
  let api;
  try {
    const resp = await this.getClient().send(new GetGraphqlApiCommand({ apiId: physicalId }));
    api = resp.graphqlApi;
  } catch (err) {
    if (err instanceof AppSyncNotFoundException) return RESOURCE_NOT_FOUND;
    throw err;
  }
  if (!api) return undefined;

  const result: Record<string, unknown> = {};
  if (api.name !== undefined) result['Name'] = api.name;
  if (api.authenticationType !== undefined) {
    result['AuthenticationType'] = api.authenticationType;
  }
  result['XrayEnabled'] = api.xrayEnabled ?? false;
  {
    const log: Record<string, unknown> = {};
    if (api.logConfig?.cloudWatchLogsRoleArn !== undefined) {
      log['CloudWatchLogsRoleArn'] = api.logConfig.cloudWatchLogsRoleArn;
    }
    if (api.logConfig?.fieldLogLevel !== undefined) {
      log['FieldLogLevel'] = api.logConfig.fieldLogLevel;
    }
    if (api.logConfig?.excludeVerboseContent !== undefined) {
      log['ExcludeVerboseContent'] = api.logConfig.excludeVerboseContent;
    }
    result['LogConfig'] = log;
  }
  const tags = normalizeAwsTagsToCfn(api.tags);
  result['Tags'] = tags;

  Object.assign(result, graphqlApiConfigBlocksToCfn.call(this, api));
  if (api.apiType !== undefined) result['ApiType'] = api.apiType;
  if (api.visibility !== undefined) result['Visibility'] = api.visibility;
  if (api.introspectionConfig !== undefined) {
    result['IntrospectionConfig'] = api.introspectionConfig;
  }
  if (api.queryDepthLimit !== undefined) result['QueryDepthLimit'] = api.queryDepthLimit;
  if (api.resolverCountLimit !== undefined) result['ResolverCountLimit'] = api.resolverCountLimit;
  if (api.ownerContact !== undefined) result['OwnerContact'] = api.ownerContact;
  if (api.mergedApiExecutionRoleArn !== undefined) {
    result['MergedApiExecutionRoleArn'] = api.mergedApiExecutionRoleArn;
  }

  // Any env read failure except NotFoundException must throw: dropping the key is phantom drift
  // that `--revert` would act on.
  try {
    const envResp = await this.getClient().send(
      new GetGraphqlApiEnvironmentVariablesCommand({ apiId: physicalId })
    );
    if (envResp.environmentVariables !== undefined) {
      result['EnvironmentVariables'] = envResp.environmentVariables;
    }
  } catch (err) {
    if (!(err instanceof AppSyncNotFoundException)) throw err;
    this.logger.debug(
      `AppSync GraphqlApi ${physicalId} environment variables read answered NotFoundException: ${describeAwsFailure(err).detail}`
    );
  }

  return result;
}

export function graphqlApiConfigBlocksToCfn(
  this: AppSyncProvider,
  api: GraphqlApi
): Record<string, unknown> {
  const result: Record<string, unknown> = {};
  if (api.userPoolConfig) {
    result['UserPoolConfig'] = this.userPoolConfigToCfn(api.userPoolConfig);
  }
  if (api.openIDConnectConfig) {
    result['OpenIDConnectConfig'] = this.openIDConnectConfigToCfn(api.openIDConnectConfig);
  }
  if (api.lambdaAuthorizerConfig) {
    result['LambdaAuthorizerConfig'] = this.lambdaAuthorizerConfigToCfn(api.lambdaAuthorizerConfig);
  }
  if (api.additionalAuthenticationProviders) {
    result['AdditionalAuthenticationProviders'] = api.additionalAuthenticationProviders.map(
      (provider) => {
        const entry: Record<string, unknown> = {};
        if (provider.authenticationType !== undefined) {
          entry['AuthenticationType'] = provider.authenticationType;
        }
        if (provider.openIDConnectConfig) {
          entry['OpenIDConnectConfig'] = this.openIDConnectConfigToCfn(
            provider.openIDConnectConfig
          );
        }
        if (provider.userPoolConfig) {
          entry['UserPoolConfig'] = this.userPoolConfigToCfn(provider.userPoolConfig);
        }
        if (provider.lambdaAuthorizerConfig) {
          entry['LambdaAuthorizerConfig'] = this.lambdaAuthorizerConfigToCfn(
            provider.lambdaAuthorizerConfig
          );
        }
        return entry;
      }
    );
  }
  if (api.enhancedMetricsConfig) {
    const metrics: Record<string, unknown> = {};
    if (api.enhancedMetricsConfig.resolverLevelMetricsBehavior !== undefined) {
      metrics['ResolverLevelMetricsBehavior'] =
        api.enhancedMetricsConfig.resolverLevelMetricsBehavior;
    }
    if (api.enhancedMetricsConfig.dataSourceLevelMetricsBehavior !== undefined) {
      metrics['DataSourceLevelMetricsBehavior'] =
        api.enhancedMetricsConfig.dataSourceLevelMetricsBehavior;
    }
    if (api.enhancedMetricsConfig.operationLevelMetricsConfig !== undefined) {
      metrics['OperationLevelMetricsConfig'] =
        api.enhancedMetricsConfig.operationLevelMetricsConfig;
    }
    result['EnhancedMetricsConfig'] = metrics;
  }
  return result;
}

export function userPoolConfigToCfn(
  this: AppSyncProvider,
  config: UserPoolConfig | CognitoUserPoolConfig
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  if (config.userPoolId !== undefined) out['UserPoolId'] = config.userPoolId;
  if (config.awsRegion !== undefined) out['AwsRegion'] = config.awsRegion;
  if ('defaultAction' in config && config.defaultAction !== undefined) {
    out['DefaultAction'] = config.defaultAction;
  }
  if (config.appIdClientRegex !== undefined) out['AppIdClientRegex'] = config.appIdClientRegex;
  return out;
}

export function openIDConnectConfigToCfn(
  this: AppSyncProvider,
  config: OpenIDConnectConfig
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  if (config.issuer !== undefined) out['Issuer'] = config.issuer;
  if (config.clientId !== undefined) out['ClientId'] = config.clientId;
  if (config.iatTTL !== undefined) out['IatTTL'] = config.iatTTL;
  if (config.authTTL !== undefined) out['AuthTTL'] = config.authTTL;
  return out;
}

export function lambdaAuthorizerConfigToCfn(
  this: AppSyncProvider,
  config: LambdaAuthorizerConfig
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  if (config.authorizerUri !== undefined) out['AuthorizerUri'] = config.authorizerUri;
  if (config.authorizerResultTtlInSeconds !== undefined) {
    out['AuthorizerResultTtlInSeconds'] = config.authorizerResultTtlInSeconds;
  }
  if (config.identityValidationExpression !== undefined) {
    out['IdentityValidationExpression'] = config.identityValidationExpression;
  }
  return out;
}
