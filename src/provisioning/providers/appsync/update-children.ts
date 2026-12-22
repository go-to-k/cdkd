import {
  StartSchemaCreationCommand,
  UpdateDataSourceCommand,
  UpdateResolverCommand,
  UpdateApiKeyCommand,
  type DataSourceType,
  type UpdateDataSourceCommandInput,
  type UpdateResolverCommandInput,
  type UpdateApiKeyCommandInput,
} from '@aws-sdk/client-appsync';
import {
  ProvisioningError,
  ResourceUpdateNotSupportedError,
} from '../../../utils/error-handler.js';
import { compositeIdFormatMessage } from '../../composite-id.js';
import type { ResourceUpdateResult } from '../../../types/resource.js';
import { maskerOrIdentity, type MaskerFn } from '../../masked-retry-logger.js';
import { unchangedBehindSecretReference } from '../../secret-reference-immutable.js';
import {
  APPSYNC_DATASOURCE_ID_FORMAT,
  APPSYNC_RESOLVER_ID_FORMAT,
  APPSYNC_APIKEY_ID_FORMAT,
  displayApiKeyPhysicalId,
  graphQLSchemaApiId,
  withApiKeyMasked,
} from './shared.js';
import type { AppSyncProvider } from '../appsync-provider.js';

export async function updateGraphQLSchema(
  this: AppSyncProvider,
  logicalId: string,
  physicalId: string,
  resourceType: string,
  properties: Record<string, unknown>,
  previousProperties: Record<string, unknown>,
  mask: MaskerFn = maskerOrIdentity(undefined)
): Promise<ResourceUpdateResult> {
  // An ApiId change must be refused before comparing definitions, or unchanged SDL silently leaves
  // the schema on the old API.
  const recordedApiId = graphQLSchemaApiId(physicalId);
  if (
    properties['ApiId'] !== undefined &&
    previousProperties['ApiId'] !== undefined &&
    properties['ApiId'] !== previousProperties['ApiId'] &&
    !(await unchangedBehindSecretReference({
      resourceType,
      key: 'ApiId',
      desired: properties['ApiId'],
      previous: previousProperties['ApiId'],
      physicalName: recordedApiId,
      maskSecrets: mask,
    }))
  ) {
    throw new ResourceUpdateNotSupportedError(
      resourceType,
      logicalId,
      'AWS AppSync GraphQLSchema.ApiId cannot move a schema to another API in place ' +
        '(CloudFormation fails a template change of it too) — deploy with --replace, or give the ' +
        'schema a new logical ID, to create it on the new API'
    );
  }

  // An unchanged DefinitionS3Location URL is a no-op even if the S3 object changed (CloudFormation
  // parity).
  const newDef = properties['Definition'] as string | undefined;
  const oldDef = previousProperties['Definition'] as string | undefined;
  const newLoc = properties['DefinitionS3Location'];
  const oldLoc = previousProperties['DefinitionS3Location'];

  let definition: string | undefined;
  if (newDef !== undefined) {
    if (newLoc !== undefined) {
      this.logger.warn(
        `${resourceType} ${logicalId}: both Definition and DefinitionS3Location are set — ` +
          'using the inline Definition and ignoring DefinitionS3Location (CFn treats them as alternatives)'
      );
    }
    if (newDef === oldDef) {
      return { physicalId, wasReplaced: false };
    }
    definition = newDef;
  } else if (newLoc !== undefined) {
    if (this.deepEqual(newLoc, oldLoc)) {
      return { physicalId, wasReplaced: false };
    }
    definition = await this.fetchS3LocationBody(
      newLoc,
      resourceType,
      logicalId,
      'DefinitionS3Location',
      mask
    );
  } else {
    return { physicalId, wasReplaced: false };
  }

  const apiId = (properties['ApiId'] ?? recordedApiId) as string;
  let started: { status?: string | undefined } | undefined;
  try {
    started = await this.getClient().send(
      new StartSchemaCreationCommand({
        apiId,
        definition: Buffer.from(definition, 'utf-8'),
      })
    );
  } catch (error) {
    throw this.wrapUpdateError(error, resourceType, logicalId, physicalId, 'GraphqlSchema', mask);
  }
  await this.waitForSchemaCreation(apiId, logicalId, resourceType, 'update', mask, started?.status);
  return { physicalId, wasReplaced: false };
}

export async function updateDataSource(
  this: AppSyncProvider,
  logicalId: string,
  physicalId: string,
  resourceType: string,
  properties: Record<string, unknown>,
  previousProperties: Record<string, unknown>,
  mask: MaskerFn
): Promise<ResourceUpdateResult> {
  const [idApiId, idName] = physicalId.split('|');
  for (const field of ['ApiId', 'Name'] as const) {
    const next = properties[field];
    const prev = previousProperties[field];
    if (
      next !== undefined &&
      prev !== undefined &&
      next !== prev &&
      !(await unchangedBehindSecretReference({
        resourceType,
        key: field,
        desired: next,
        previous: prev,
        physicalName: field === 'ApiId' ? idApiId : idName,
        maskSecrets: mask,
      }))
    ) {
      throw new ResourceUpdateNotSupportedError(
        resourceType,
        logicalId,
        `AWS AppSync DataSource.${field} is immutable — destroy + redeploy to change`
      );
    }
  }

  const [apiId, name] = physicalId.split('|');
  if (!apiId || !name) {
    throw new ProvisioningError(
      compositeIdFormatMessage(APPSYNC_DATASOURCE_ID_FORMAT, logicalId, physicalId),
      resourceType,
      logicalId,
      physicalId
    );
  }

  const type = (properties['Type'] ?? previousProperties['Type']) as DataSourceType;

  // UpdateDataSource replaces the whole config: omitted members are cleared, so removals need no
  // reset sentinel.
  const mutableKeys = [
    'Type',
    'Description',
    'ServiceRoleArn',
    'DynamoDBConfig',
    'LambdaConfig',
    'HttpConfig',
    'ElasticsearchConfig',
    'OpenSearchServiceConfig',
    'EventBridgeConfig',
    'RelationalDatabaseConfig',
    'MetricsConfig',
  ] as const;

  const wantUpdate = mutableKeys.some(
    (key) =>
      (key in properties || key in previousProperties) &&
      !this.deepEqual(properties[key], previousProperties[key])
  );

  if (!wantUpdate) {
    return this.childUpdateResult(resourceType, physicalId, mask);
  }

  const input: UpdateDataSourceCommandInput = {
    apiId,
    name,
    type,
  };
  this.applyDataSourceConfig(input, resourceType, logicalId, properties, mask);

  try {
    await this.getClient().send(new UpdateDataSourceCommand(input));
  } catch (error) {
    throw this.wrapUpdateError(error, resourceType, logicalId, physicalId, 'DataSource', mask);
  }

  return this.childUpdateResult(resourceType, physicalId, mask);
}

export async function updateResolver(
  this: AppSyncProvider,
  logicalId: string,
  physicalId: string,
  resourceType: string,
  properties: Record<string, unknown>,
  previousProperties: Record<string, unknown>,
  mask: MaskerFn
): Promise<ResourceUpdateResult> {
  const identity = physicalId.split('|');
  for (const [index, field] of (['ApiId', 'TypeName', 'FieldName'] as const).entries()) {
    const next = properties[field];
    const prev = previousProperties[field];
    if (
      next !== undefined &&
      prev !== undefined &&
      next !== prev &&
      !(await unchangedBehindSecretReference({
        resourceType,
        key: field,
        desired: next,
        previous: prev,
        physicalName: identity.length === 3 ? identity[index] : undefined,
      }))
    ) {
      throw new ResourceUpdateNotSupportedError(
        resourceType,
        logicalId,
        `AWS AppSync Resolver.${field} is immutable — destroy + redeploy to change`
      );
    }
  }

  const parts = physicalId.split('|');
  if (parts.length < 3) {
    throw new ProvisioningError(
      compositeIdFormatMessage(APPSYNC_RESOLVER_ID_FORMAT, logicalId, physicalId),
      resourceType,
      logicalId,
      physicalId
    );
  }
  const [apiId, typeName, fieldName] = parts;

  // UpdateResolver replaces the whole config: omitted members are cleared, so removals need no
  // reset sentinel.
  const mutableKeys = [
    'DataSourceName',
    'RequestMappingTemplate',
    'ResponseMappingTemplate',
    'Kind',
    'PipelineConfig',
    'Runtime',
    'Code',
    'CachingConfig',
    'SyncConfig',
    'MaxBatchSize',
    'MetricsConfig',
    'CodeS3Location',
    'RequestMappingTemplateS3Location',
    'ResponseMappingTemplateS3Location',
  ] as const;

  const wantUpdate = mutableKeys.some(
    (key) =>
      (key in properties || key in previousProperties) &&
      !this.deepEqual(properties[key], previousProperties[key])
  );

  if (!wantUpdate) {
    return this.childUpdateResult(resourceType, physicalId, mask);
  }

  const input: UpdateResolverCommandInput = {
    apiId: apiId as string,
    typeName: typeName as string,
    fieldName: fieldName as string,
  };

  await this.applyResolverConfig(
    input,
    resourceType,
    logicalId,
    properties,
    previousProperties,
    true,
    mask
  );

  try {
    await this.getClient().send(new UpdateResolverCommand(input));
  } catch (error) {
    throw this.wrapUpdateError(error, resourceType, logicalId, physicalId, 'Resolver', mask);
  }

  return this.childUpdateResult(resourceType, physicalId, mask);
}

export async function updateApiKey(
  this: AppSyncProvider,
  logicalId: string,
  physicalId: string,
  resourceType: string,
  properties: Record<string, unknown>,
  previousProperties: Record<string, unknown>,
  mask: MaskerFn
): Promise<ResourceUpdateResult> {
  if (
    properties['ApiId'] !== undefined &&
    previousProperties['ApiId'] !== undefined &&
    properties['ApiId'] !== previousProperties['ApiId'] &&
    !(await unchangedBehindSecretReference({
      resourceType,
      key: 'ApiId',
      desired: properties['ApiId'],
      previous: previousProperties['ApiId'],
      physicalName: physicalId.split('|')[0],
    }))
  ) {
    throw new ResourceUpdateNotSupportedError(
      resourceType,
      logicalId,
      'AWS AppSync ApiKey.ApiId is immutable — destroy + redeploy to change'
    );
  }

  const [apiId, apiKeyId] = physicalId.split('|');
  if (!apiId || !apiKeyId) {
    throw new ProvisioningError(
      compositeIdFormatMessage(
        APPSYNC_APIKEY_ID_FORMAT,
        logicalId,
        displayApiKeyPhysicalId(physicalId)
      ),
      resourceType,
      logicalId,
      physicalId
    );
  }

  const newDesc = properties['Description'] as string | undefined;
  const oldDesc = previousProperties['Description'] as string | undefined;
  const newExp = properties['Expires'] as number | undefined;
  const oldExp = previousProperties['Expires'] as number | undefined;

  if (newDesc === oldDesc && newExp === oldExp) {
    return this.childUpdateResult(resourceType, physicalId, mask);
  }

  const input: UpdateApiKeyCommandInput = {
    apiId,
    id: apiKeyId,
  };
  if (newDesc !== undefined) input.description = newDesc;
  if (newExp !== undefined) input.expires = newExp;

  try {
    await this.getClient().send(new UpdateApiKeyCommand(input));
  } catch (error) {
    throw this.wrapUpdateError(
      error,
      resourceType,
      logicalId,
      physicalId,
      'ApiKey',
      withApiKeyMasked(mask, apiKeyId)
    );
  }

  return this.childUpdateResult(resourceType, physicalId, mask);
}
