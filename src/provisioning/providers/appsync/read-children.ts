import {
  GetGraphqlApiCommand,
  GetDataSourceCommand,
  GetResolverCommand,
  ListApiKeysCommand,
  NotFoundException as AppSyncNotFoundException,
} from '@aws-sdk/client-appsync';
import { resolveExplicitPhysicalId } from '../../import-helpers.js';
import {
  type ResourceImportInput,
  type ResourceImportResult,
  type ResourceNotFound,
  RESOURCE_NOT_FOUND,
} from '../../../types/resource.js';
import { definedAttributes } from '../../attribute-map.js';
import { appSyncPhysicalIdFromCfn } from './shared.js';
import type { AppSyncProvider } from '../appsync-provider.js';

export async function readDataSource(
  this: AppSyncProvider,
  physicalId: string
): Promise<Record<string, unknown> | ResourceNotFound | undefined> {
  const [apiId, name] = physicalId.split('|');
  if (!apiId || !name) return undefined;

  let ds;
  try {
    const resp = await this.getClient().send(new GetDataSourceCommand({ apiId, name }));
    ds = resp.dataSource;
  } catch (err) {
    if (err instanceof AppSyncNotFoundException) return RESOURCE_NOT_FOUND;
    throw err;
  }
  if (!ds) return undefined;

  const result: Record<string, unknown> = { ApiId: apiId };
  if (ds.name !== undefined) result['Name'] = ds.name;
  if (ds.type !== undefined) result['Type'] = ds.type;
  result['Description'] = ds.description ?? '';
  // No '' placeholder: `drift --revert` would send it back and fail ARN validation.
  if (ds.serviceRoleArn !== undefined && ds.serviceRoleArn !== '') {
    result['ServiceRoleArn'] = ds.serviceRoleArn;
  }
  if (ds.dynamodbConfig) {
    const dynamo: Record<string, unknown> = {};
    if (ds.dynamodbConfig.tableName !== undefined)
      dynamo['TableName'] = ds.dynamodbConfig.tableName;
    if (ds.dynamodbConfig.awsRegion !== undefined)
      dynamo['AwsRegion'] = ds.dynamodbConfig.awsRegion;
    if (ds.dynamodbConfig.useCallerCredentials !== undefined) {
      dynamo['UseCallerCredentials'] = ds.dynamodbConfig.useCallerCredentials;
    }
    if (ds.dynamodbConfig.versioned !== undefined) {
      dynamo['Versioned'] = ds.dynamodbConfig.versioned;
    }
    const delta = ds.dynamodbConfig.deltaSyncConfig;
    if (delta) {
      const deltaOut: Record<string, unknown> = {};
      // CFn types the TTLs as strings; emitting the SDK's numbers causes permanent phantom drift.
      if (delta.baseTableTTL !== undefined) deltaOut['BaseTableTTL'] = String(delta.baseTableTTL);
      if (delta.deltaSyncTableName !== undefined) {
        deltaOut['DeltaSyncTableName'] = delta.deltaSyncTableName;
      }
      if (delta.deltaSyncTableTTL !== undefined) {
        deltaOut['DeltaSyncTableTTL'] = String(delta.deltaSyncTableTTL);
      }
      if (Object.keys(deltaOut).length > 0) dynamo['DeltaSyncConfig'] = deltaOut;
    }
    if (Object.keys(dynamo).length > 0) result['DynamoDBConfig'] = dynamo;
  }
  if (ds.lambdaConfig?.lambdaFunctionArn !== undefined) {
    result['LambdaConfig'] = { LambdaFunctionArn: ds.lambdaConfig.lambdaFunctionArn };
  }
  if (ds.httpConfig) {
    const httpOut: Record<string, unknown> = {};
    if (ds.httpConfig.endpoint !== undefined) httpOut['Endpoint'] = ds.httpConfig.endpoint;
    const authRead = ds.httpConfig.authorizationConfig;
    if (authRead) {
      const authOut: Record<string, unknown> = {};
      if (authRead.authorizationType !== undefined) {
        authOut['AuthorizationType'] = authRead.authorizationType;
      }
      const iamRead = authRead.awsIamConfig;
      if (iamRead) {
        const iamOut: Record<string, unknown> = {};
        if (iamRead.signingRegion !== undefined) iamOut['SigningRegion'] = iamRead.signingRegion;
        if (iamRead.signingServiceName !== undefined) {
          iamOut['SigningServiceName'] = iamRead.signingServiceName;
        }
        if (Object.keys(iamOut).length > 0) authOut['AwsIamConfig'] = iamOut;
      }
      if (Object.keys(authOut).length > 0) httpOut['AuthorizationConfig'] = authOut;
    }
    if (Object.keys(httpOut).length > 0) result['HttpConfig'] = httpOut;
  }
  if (ds.elasticsearchConfig) {
    const es: Record<string, unknown> = {};
    if (ds.elasticsearchConfig.endpoint !== undefined) {
      es['Endpoint'] = ds.elasticsearchConfig.endpoint;
    }
    if (ds.elasticsearchConfig.awsRegion !== undefined) {
      es['AwsRegion'] = ds.elasticsearchConfig.awsRegion;
    }
    if (Object.keys(es).length > 0) result['ElasticsearchConfig'] = es;
  }
  if (ds.openSearchServiceConfig) {
    const os: Record<string, unknown> = {};
    if (ds.openSearchServiceConfig.endpoint !== undefined) {
      os['Endpoint'] = ds.openSearchServiceConfig.endpoint;
    }
    if (ds.openSearchServiceConfig.awsRegion !== undefined) {
      os['AwsRegion'] = ds.openSearchServiceConfig.awsRegion;
    }
    if (Object.keys(os).length > 0) result['OpenSearchServiceConfig'] = os;
  }
  if (ds.eventBridgeConfig?.eventBusArn !== undefined) {
    result['EventBridgeConfig'] = { EventBusArn: ds.eventBridgeConfig.eventBusArn };
  }
  if (ds.relationalDatabaseConfig) {
    const rds: Record<string, unknown> = {};
    if (ds.relationalDatabaseConfig.relationalDatabaseSourceType !== undefined) {
      rds['RelationalDatabaseSourceType'] =
        ds.relationalDatabaseConfig.relationalDatabaseSourceType;
    }
    const endpoint = ds.relationalDatabaseConfig.rdsHttpEndpointConfig;
    if (endpoint) {
      const ep: Record<string, unknown> = {};
      if (endpoint.awsRegion !== undefined) ep['AwsRegion'] = endpoint.awsRegion;
      if (endpoint.dbClusterIdentifier !== undefined) {
        ep['DbClusterIdentifier'] = endpoint.dbClusterIdentifier;
      }
      if (endpoint.databaseName !== undefined) ep['DatabaseName'] = endpoint.databaseName;
      if (endpoint.schema !== undefined) ep['Schema'] = endpoint.schema;
      if (endpoint.awsSecretStoreArn !== undefined) {
        ep['AwsSecretStoreArn'] = endpoint.awsSecretStoreArn;
      }
      if (Object.keys(ep).length > 0) rds['RdsHttpEndpointConfig'] = ep;
    }
    if (Object.keys(rds).length > 0) result['RelationalDatabaseConfig'] = rds;
  }
  if (ds.metricsConfig !== undefined) {
    result['MetricsConfig'] = ds.metricsConfig;
  }
  return result;
}

export async function readResolver(
  this: AppSyncProvider,
  physicalId: string
): Promise<Record<string, unknown> | ResourceNotFound | undefined> {
  const parts = physicalId.split('|');
  if (parts.length < 3) return undefined;
  const [apiId, typeName, fieldName] = parts;
  if (!apiId || !typeName || !fieldName) return undefined;

  let resolver;
  try {
    const resp = await this.getClient().send(
      new GetResolverCommand({ apiId, typeName, fieldName })
    );
    resolver = resp.resolver;
  } catch (err) {
    if (err instanceof AppSyncNotFoundException) return RESOURCE_NOT_FOUND;
    throw err;
  }
  if (!resolver) return undefined;

  const result: Record<string, unknown> = { ApiId: apiId };
  if (resolver.typeName !== undefined) result['TypeName'] = resolver.typeName;
  if (resolver.fieldName !== undefined) result['FieldName'] = resolver.fieldName;
  if (resolver.kind !== undefined) result['Kind'] = resolver.kind;

  const kind = resolver.kind ?? 'UNIT';
  if (kind === 'PIPELINE') {
    result['PipelineConfig'] = {
      Functions: resolver.pipelineConfig?.functions ? [...resolver.pipelineConfig.functions] : [],
    };
  } else {
    if (resolver.dataSourceName !== undefined && resolver.dataSourceName !== '') {
      result['DataSourceName'] = resolver.dataSourceName;
    }
  }

  if (resolver.runtime?.name) {
    result['Code'] = resolver.code ?? '';
    const runtime: Record<string, unknown> = { Name: resolver.runtime.name };
    if (resolver.runtime.runtimeVersion !== undefined) {
      runtime['RuntimeVersion'] = resolver.runtime.runtimeVersion;
    }
    result['Runtime'] = runtime;
  } else {
    result['RequestMappingTemplate'] = resolver.requestMappingTemplate ?? '';
    result['ResponseMappingTemplate'] = resolver.responseMappingTemplate ?? '';
  }

  if (resolver.cachingConfig) {
    const caching: Record<string, unknown> = {};
    if (resolver.cachingConfig.ttl !== undefined) caching['Ttl'] = resolver.cachingConfig.ttl;
    if (resolver.cachingConfig.cachingKeys !== undefined) {
      caching['CachingKeys'] = [...resolver.cachingConfig.cachingKeys];
    }
    if (Object.keys(caching).length > 0) result['CachingConfig'] = caching;
  }
  if (resolver.syncConfig) {
    const sync: Record<string, unknown> = {};
    if (resolver.syncConfig.conflictDetection !== undefined) {
      sync['ConflictDetection'] = resolver.syncConfig.conflictDetection;
    }
    if (resolver.syncConfig.conflictHandler !== undefined) {
      sync['ConflictHandler'] = resolver.syncConfig.conflictHandler;
    }
    if (resolver.syncConfig.lambdaConflictHandlerConfig?.lambdaConflictHandlerArn !== undefined) {
      sync['LambdaConflictHandlerConfig'] = {
        LambdaConflictHandlerArn:
          resolver.syncConfig.lambdaConflictHandlerConfig.lambdaConflictHandlerArn,
      };
    }
    if (Object.keys(sync).length > 0) result['SyncConfig'] = sync;
  }
  if (resolver.maxBatchSize !== undefined) {
    result['MaxBatchSize'] = resolver.maxBatchSize;
  }
  if (resolver.metricsConfig !== undefined) {
    result['MetricsConfig'] = resolver.metricsConfig;
  }
  return result;
}

export async function readApiKey(
  this: AppSyncProvider,
  physicalId: string
): Promise<Record<string, unknown> | ResourceNotFound | undefined> {
  const [apiId, apiKeyId] = physicalId.split('|');
  if (!apiId || !apiKeyId) return undefined;

  let nextToken: string | undefined;
  do {
    let resp;
    try {
      resp = await this.getClient().send(
        new ListApiKeysCommand({ apiId, ...(nextToken && { nextToken }) })
      );
    } catch (err) {
      if (err instanceof AppSyncNotFoundException) return RESOURCE_NOT_FOUND;
      throw err;
    }
    for (const key of resp.apiKeys ?? []) {
      if (key.id === apiKeyId) {
        const result: Record<string, unknown> = { ApiId: apiId };
        result['Description'] = key.description ?? '';
        if (key.expires !== undefined) result['Expires'] = key.expires;
        return result;
      }
    }
    nextToken = resp.nextToken;
  } while (nextToken);
  return RESOURCE_NOT_FOUND;
}

export async function importImpl(
  this: AppSyncProvider,
  input: ResourceImportInput
): Promise<ResourceImportResult | null> {
  const known =
    input.knownPhysicalId &&
    appSyncPhysicalIdFromCfn(
      input.resourceType,
      input.logicalId,
      input.knownPhysicalId,
      input.region
    );
  if (input.resourceType !== 'AWS::AppSync::GraphQLApi') {
    if (known) {
      return {
        physicalId: known,
        attributes: await this.childImportAttributes(input.resourceType, known, input.region),
      };
    }
    return null;
  }

  const explicit = resolveExplicitPhysicalId(
    known ? { ...input, knownPhysicalId: known } : input,
    null
  );
  if (explicit) {
    try {
      const response = await this.getClient().send(new GetGraphqlApiCommand({ apiId: explicit }));
      return {
        physicalId: explicit,
        attributes: definedAttributes({
          ApiId: explicit,
          Arn: response.graphqlApi?.arn,
          GraphQLUrl: response.graphqlApi?.uris?.['GRAPHQL'],
          GraphQLDns: response.graphqlApi?.dns?.['GRAPHQL'],
          RealtimeDns: response.graphqlApi?.dns?.['REALTIME'],
          RealtimeUrl: response.graphqlApi?.uris?.['REALTIME'],
        }),
      };
    } catch (err) {
      if (err instanceof AppSyncNotFoundException) return null;
      throw err;
    }
  }

  // AWS rejects `aws:`-prefixed tag writes, so an `aws:cdk:path` tag walk can never match.
  return null;
}
