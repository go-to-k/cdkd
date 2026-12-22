import type {
  AuthenticationType,
  CreateDataSourceCommandInput,
  CreateGraphqlApiCommandInput,
  DataSourceType,
  GraphQLApiType,
  GraphQLApiVisibility,
} from '@aws-sdk/client-appsync';
import { ProvisioningError } from '../../../utils/error-handler.js';
import { refuseMalformedDesiredTags } from '../../tag-list.js';
import type { CreateContext } from '../../../types/resource.js';
import { maskerOrIdentity } from '../../masked-retry-logger.js';
import { packCompositeId } from '../../composite-id.js';
import type { ShapeGuardOptions } from './shared.js';
import { mapResolverConfigUntilFetch } from './env-resolver-config.js';
import type { AppSyncProvider } from '../appsync-provider.js';

export function wrapAppSyncCreateError(
  provider: AppSyncProvider,
  context: CreateContext | undefined,
  error: unknown,
  noun: string,
  logicalId: string,
  resourceType: string
): ProvisioningError {
  const cause = error instanceof Error ? error : undefined;
  return provider.wrapCaughtError(
    maskerOrIdentity(context?.maskSecrets),
    error,
    (text) =>
      new ProvisioningError(
        `Failed to create ${noun} ${logicalId}: ${text}`,
        resourceType,
        logicalId,
        undefined,
        cause
      )
  );
}

export function refuseCreate(
  this: AppSyncProvider,
  logicalId: string,
  resourceType: string,
  properties: Record<string, unknown>,
  context?: CreateContext
): void {
  switch (resourceType) {
    case 'AWS::AppSync::GraphQLApi':
      graphqlApiCreatePreflight.call(this, logicalId, resourceType, properties, context);
      return;
    case 'AWS::AppSync::GraphQLSchema':
      graphqlSchemaCreatePreflight.call(this, logicalId, resourceType, properties, context);
      return;
    case 'AWS::AppSync::DataSource':
      dataSourceCreatePreflight.call(this, logicalId, resourceType, properties, context);
      return;
    case 'AWS::AppSync::Resolver':
      resolverCreatePreflight.call(this, logicalId, resourceType, properties, context);
      return;
    case 'AWS::AppSync::ApiKey':
      apiKeyCreatePreflight(logicalId, resourceType, properties, context);
      return;
    default:
      return;
  }
}

export function graphqlApiCreatePreflight(
  this: AppSyncProvider,
  logicalId: string,
  resourceType: string,
  properties: Record<string, unknown>,
  context?: CreateContext
): { input: CreateGraphqlApiCommandInput } {
  const desiredTags = refuseMalformedDesiredTags(properties['Tags'], resourceType, logicalId);

  const name = properties['Name'] as string;
  if (!name) {
    throw new ProvisioningError(
      `Name is required for GraphQLApi ${logicalId}`,
      resourceType,
      logicalId
    );
  }

  const authenticationType = properties['AuthenticationType'] as AuthenticationType | undefined;

  const shapeGuard: ShapeGuardOptions = {
    logicalId,
    ...(context?.replayingState === true
      ? {
          onUnusable: (message: string) =>
            this.logger.warn(`${message} (state replay — proceeding without it)`),
        }
      : {}),
  };

  try {
    const input: CreateGraphqlApiCommandInput = {
      name,
      authenticationType: authenticationType ?? 'API_KEY',
    };

    if (properties['XrayEnabled'] !== undefined) {
      input.xrayEnabled = properties['XrayEnabled'] as boolean;
    }

    if (properties['LogConfig']) {
      const logConfig = properties['LogConfig'] as Record<string, unknown>;
      input.logConfig = {
        cloudWatchLogsRoleArn: logConfig['CloudWatchLogsRoleArn'] as string,
        fieldLogLevel: logConfig['FieldLogLevel'] as 'NONE' | 'ERROR' | 'ALL',
        excludeVerboseContent: logConfig['ExcludeVerboseContent'] as boolean | undefined,
      };
    }

    if (properties['Tags']) {
      input.tags = Object.fromEntries(desiredTags.map((t) => [t.Key, t.Value]));
    }

    this.applyGraphQLApiConfig(input, properties, { logicalId, shapeGuard });

    if (properties['ApiType'] !== undefined) {
      input.apiType = properties['ApiType'] as GraphQLApiType;
    }
    if (properties['Visibility'] !== undefined) {
      input.visibility = properties['Visibility'] as GraphQLApiVisibility;
    }
    return { input };
  } catch (error) {
    throw wrapAppSyncCreateError(this, context, error, 'GraphQL API', logicalId, resourceType);
  }
}

export function graphqlSchemaCreatePreflight(
  this: AppSyncProvider,
  logicalId: string,
  resourceType: string,
  properties: Record<string, unknown>,
  context?: CreateContext
): {
  apiId: string;
  definition: string | undefined;
  definitionS3Location: unknown;
  source: 'inline' | 's3' | undefined;
} {
  const apiId = properties['ApiId'] as string;
  if (!apiId) {
    throw new ProvisioningError(
      `ApiId is required for GraphQLSchema ${logicalId}`,
      resourceType,
      logicalId
    );
  }

  const definition = properties['Definition'] as string | undefined;
  const definitionS3Location = properties['DefinitionS3Location'];
  const source = definition ? 'inline' : definitionS3Location !== undefined ? 's3' : undefined;
  if (source === 's3') {
    try {
      this.parseS3LocationUrl(
        definitionS3Location,
        resourceType,
        logicalId,
        'DefinitionS3Location'
      );
    } catch (error) {
      throw wrapAppSyncCreateError(this, context, error, 'GraphQL Schema', logicalId, resourceType);
    }
  }
  return { apiId, definition, definitionS3Location, source };
}

export function dataSourceCreatePreflight(
  this: AppSyncProvider,
  logicalId: string,
  resourceType: string,
  properties: Record<string, unknown>,
  context?: CreateContext
): { apiId: string; name: string; physicalId: string; input: CreateDataSourceCommandInput } {
  const apiId = properties['ApiId'] as string;
  const name = properties['Name'] as string;
  const type = properties['Type'] as DataSourceType;

  if (!apiId || !name || !type) {
    throw new ProvisioningError(
      `ApiId, Name, and Type are required for DataSource ${logicalId}`,
      resourceType,
      logicalId
    );
  }

  const physicalId = packCompositeId(
    resourceType,
    logicalId,
    [
      { name: 'apiId', value: apiId },
      { name: 'name', value: name },
    ],
    {
      maskSecrets: context?.maskSecrets,
      ...(context?.replayingState === true && {
        onRefusal: (message: string) => this.logger.warn(message),
      }),
    }
  );

  try {
    const input: CreateDataSourceCommandInput = {
      apiId,
      name,
      type,
    };

    this.applyDataSourceConfig(
      input,
      resourceType,
      logicalId,
      properties,
      maskerOrIdentity(context?.maskSecrets)
    );
    return { apiId, name, physicalId, input };
  } catch (error) {
    throw wrapAppSyncCreateError(this, context, error, 'DataSource', logicalId, resourceType);
  }
}

export function resolverCreatePreflight(
  this: AppSyncProvider,
  logicalId: string,
  resourceType: string,
  properties: Record<string, unknown>,
  context?: CreateContext
): { apiId: string; typeName: string; fieldName: string; physicalId: string } {
  const apiId = properties['ApiId'] as string;
  const typeName = properties['TypeName'] as string;
  const fieldName = properties['FieldName'] as string;

  if (!apiId || !typeName || !fieldName) {
    throw new ProvisioningError(
      `ApiId, TypeName, and FieldName are required for Resolver ${logicalId}`,
      resourceType,
      logicalId
    );
  }

  const physicalId = packCompositeId(
    resourceType,
    logicalId,
    [
      { name: 'apiId', value: apiId },
      { name: 'typeName', value: typeName },
      { name: 'fieldName', value: fieldName },
    ],
    {
      maskSecrets: context?.maskSecrets,
      ...(context?.replayingState === true && {
        onRefusal: (message: string) => this.logger.warn(message),
      }),
    }
  );

  try {
    mapResolverConfigUntilFetch.call(
      this,
      { apiId, typeName, fieldName },
      resourceType,
      logicalId,
      properties,
      undefined,
      false,
      0,
      () => undefined
    );
  } catch (error) {
    throw wrapAppSyncCreateError(this, context, error, 'Resolver', logicalId, resourceType);
  }
  return { apiId, typeName, fieldName, physicalId };
}

export function apiKeyCreatePreflight(
  logicalId: string,
  resourceType: string,
  properties: Record<string, unknown>,
  _context?: CreateContext
): { apiId: string } {
  const apiId = properties['ApiId'] as string;
  if (!apiId) {
    throw new ProvisioningError(
      `ApiId is required for ApiKey ${logicalId}`,
      resourceType,
      logicalId
    );
  }
  return { apiId };
}
