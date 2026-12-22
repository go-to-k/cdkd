import type {
  AuthorizationConfig,
  AuthorizationType,
  DataSourceLevelMetricsConfig,
  DeltaSyncConfig,
  DynamodbDataSourceConfig,
  ElasticsearchDataSourceConfig,
  EventBridgeDataSourceConfig,
  HttpDataSourceConfig,
  OpenSearchServiceDataSourceConfig,
  RelationalDatabaseDataSourceConfig,
  RelationalDatabaseSourceType,
  CreateDataSourceCommandInput,
  UpdateDataSourceCommandInput,
} from '@aws-sdk/client-appsync';
import type { MaskerFn } from '../../masked-retry-logger.js';
import type { AppSyncProvider } from '../appsync-provider.js';

/**
 * UpdateDataSource replaces in full. Do not gate config blocks on Type, or a mismatched block is
 * silently dropped.
 */
export function applyDataSourceConfig(
  this: AppSyncProvider,
  input: CreateDataSourceCommandInput | UpdateDataSourceCommandInput,
  resourceType: string,
  logicalId: string,
  properties: Record<string, unknown>,
  mask: MaskerFn
): void {
  if (properties['Description'] !== undefined) {
    input.description = properties['Description'] as string;
  }
  if (properties['ServiceRoleArn'] !== undefined) {
    input.serviceRoleArn = properties['ServiceRoleArn'] as string;
  }

  const dynamo = this.asObject(
    properties['DynamoDBConfig'],
    'DynamoDBConfig',
    { logicalId },
    resourceType
  );
  if (dynamo) {
    const ddbConfig: DynamodbDataSourceConfig = {
      tableName: dynamo['TableName'] as string,
      awsRegion: dynamo['AwsRegion'] as string,
      ...(dynamo['UseCallerCredentials'] !== undefined
        ? { useCallerCredentials: dynamo['UseCallerCredentials'] as boolean }
        : {}),
      ...(dynamo['Versioned'] !== undefined ? { versioned: dynamo['Versioned'] as boolean } : {}),
    };
    const delta = this.asObject(
      dynamo['DeltaSyncConfig'],
      'DynamoDBConfig.DeltaSyncConfig',
      { logicalId },
      resourceType
    );
    if (delta) {
      const deltaConfig: DeltaSyncConfig = {};
      if (delta['BaseTableTTL'] !== undefined) {
        deltaConfig.baseTableTTL = this.toDeltaSyncTtl(
          delta['BaseTableTTL'],
          'DynamoDBConfig.DeltaSyncConfig.BaseTableTTL',
          logicalId,
          resourceType,
          mask
        );
      }
      if (delta['DeltaSyncTableName'] !== undefined) {
        deltaConfig.deltaSyncTableName = delta['DeltaSyncTableName'] as string;
      }
      if (delta['DeltaSyncTableTTL'] !== undefined) {
        deltaConfig.deltaSyncTableTTL = this.toDeltaSyncTtl(
          delta['DeltaSyncTableTTL'],
          'DynamoDBConfig.DeltaSyncConfig.DeltaSyncTableTTL',
          logicalId,
          resourceType,
          mask
        );
      }
      ddbConfig.deltaSyncConfig = deltaConfig;
    }
    input.dynamodbConfig = ddbConfig;
  }
  const lambda = this.asObject(
    properties['LambdaConfig'],
    'LambdaConfig',
    { logicalId },
    resourceType
  );
  if (lambda) {
    input.lambdaConfig = {
      lambdaFunctionArn: lambda['LambdaFunctionArn'] as string,
    };
  }
  const http = this.asObject(properties['HttpConfig'], 'HttpConfig', { logicalId }, resourceType);
  if (http) {
    const httpConfig: HttpDataSourceConfig = {
      endpoint: http['Endpoint'] as string,
    };
    const auth = this.asObject(
      http['AuthorizationConfig'],
      'HttpConfig.AuthorizationConfig',
      { logicalId },
      resourceType
    );
    if (auth) {
      const authConfig: AuthorizationConfig = {
        authorizationType: auth['AuthorizationType'] as AuthorizationType,
      };
      const iam = this.asObject(
        auth['AwsIamConfig'],
        'HttpConfig.AuthorizationConfig.AwsIamConfig',
        { logicalId },
        resourceType
      );
      if (iam) {
        authConfig.awsIamConfig = {
          ...(iam['SigningRegion'] !== undefined
            ? { signingRegion: iam['SigningRegion'] as string }
            : {}),
          ...(iam['SigningServiceName'] !== undefined
            ? { signingServiceName: iam['SigningServiceName'] as string }
            : {}),
        };
      }
      httpConfig.authorizationConfig = authConfig;
    }
    input.httpConfig = httpConfig;
  }
  const es = this.asObject(
    properties['ElasticsearchConfig'],
    'ElasticsearchConfig',
    { logicalId },
    resourceType
  );
  if (es) {
    const esConfig: ElasticsearchDataSourceConfig = {
      endpoint: es['Endpoint'] as string,
      awsRegion: es['AwsRegion'] as string,
    };
    input.elasticsearchConfig = esConfig;
  }
  const openSearch = this.asObject(
    properties['OpenSearchServiceConfig'],
    'OpenSearchServiceConfig',
    { logicalId },
    resourceType
  );
  if (openSearch) {
    const osConfig: OpenSearchServiceDataSourceConfig = {
      endpoint: openSearch['Endpoint'] as string,
      awsRegion: openSearch['AwsRegion'] as string,
    };
    input.openSearchServiceConfig = osConfig;
  }
  const eventBridge = this.asObject(
    properties['EventBridgeConfig'],
    'EventBridgeConfig',
    { logicalId },
    resourceType
  );
  if (eventBridge) {
    const ebConfig: EventBridgeDataSourceConfig = {
      eventBusArn: eventBridge['EventBusArn'] as string,
    };
    input.eventBridgeConfig = ebConfig;
  }
  const relational = this.asObject(
    properties['RelationalDatabaseConfig'],
    'RelationalDatabaseConfig',
    { logicalId },
    resourceType
  );
  if (relational) {
    const rdsConfig: RelationalDatabaseDataSourceConfig = {
      relationalDatabaseSourceType: relational[
        'RelationalDatabaseSourceType'
      ] as RelationalDatabaseSourceType,
    };
    const rdsEndpoint = this.asObject(
      relational['RdsHttpEndpointConfig'],
      'RelationalDatabaseConfig.RdsHttpEndpointConfig',
      { logicalId },
      resourceType
    );
    if (rdsEndpoint) {
      rdsConfig.rdsHttpEndpointConfig = {
        awsRegion: rdsEndpoint['AwsRegion'] as string,
        dbClusterIdentifier: rdsEndpoint['DbClusterIdentifier'] as string,
        ...(rdsEndpoint['DatabaseName'] !== undefined
          ? { databaseName: rdsEndpoint['DatabaseName'] as string }
          : {}),
        ...(rdsEndpoint['Schema'] !== undefined ? { schema: rdsEndpoint['Schema'] as string } : {}),
        ...(rdsEndpoint['AwsSecretStoreArn'] !== undefined
          ? { awsSecretStoreArn: rdsEndpoint['AwsSecretStoreArn'] as string }
          : {}),
      };
    }
    input.relationalDatabaseConfig = rdsConfig;
  }
  if (properties['MetricsConfig'] !== undefined) {
    input.metricsConfig = properties['MetricsConfig'] as DataSourceLevelMetricsConfig;
  }
}
