import {
  CreateDataSourceCommand,
  DeleteDataSourceCommand,
  CreateResolverCommand,
  DeleteResolverCommand,
  StartSchemaCreationCommand,
  type CreateResolverCommandInput,
} from '@aws-sdk/client-appsync';
import { ProvisioningError } from '../../../utils/error-handler.js';
import { assertRegionMatch, type DeleteContext } from '../../region-check.js';
import { compositeIdFormatMessage, compositeIdSkipResult } from '../../composite-id.js';
import type {
  CreateContext,
  ResourceCreateResult,
  ResourceDeleteResult,
} from '../../../types/resource.js';
import { maskerOrIdentity } from '../../masked-retry-logger.js';
import { markNotGone } from '../../not-gone.js';
import { APPSYNC_DATASOURCE_ID_FORMAT, APPSYNC_RESOLVER_ID_FORMAT } from './shared.js';
import {
  dataSourceCreatePreflight,
  graphqlSchemaCreatePreflight,
  resolverCreatePreflight,
  wrapAppSyncCreateError,
} from './create-preflight.js';
import type { AppSyncProvider } from '../appsync-provider.js';

export async function createGraphQLSchema(
  this: AppSyncProvider,
  logicalId: string,
  resourceType: string,
  properties: Record<string, unknown>,
  context?: CreateContext
): Promise<ResourceCreateResult> {
  this.logger.debug(`Creating GraphQL Schema ${logicalId}`);

  const { apiId, definition, definitionS3Location, source } = graphqlSchemaCreatePreflight.call(
    this,
    logicalId,
    resourceType,
    properties,
    context
  );

  let started: { status?: string | undefined } | undefined;
  try {
    if (source === 'inline') {
      if (definitionS3Location !== undefined) {
        this.logger.warn(
          `${resourceType} ${logicalId}: both Definition and DefinitionS3Location are set — ` +
            'using the inline Definition and ignoring DefinitionS3Location (CFn treats them as alternatives)'
        );
      }
      started = await this.getClient().send(
        new StartSchemaCreationCommand({
          apiId,
          definition: new TextEncoder().encode(definition as string),
        })
      );
    } else if (source === 's3') {
      const body = await this.fetchS3LocationBody(
        definitionS3Location,
        resourceType,
        logicalId,
        'DefinitionS3Location',
        maskerOrIdentity(context?.maskSecrets)
      );
      started = await this.getClient().send(
        new StartSchemaCreationCommand({
          apiId,
          definition: new TextEncoder().encode(body),
        })
      );
    }

    this.logger.debug(`Successfully started schema creation for ${logicalId}`);
  } catch (error) {
    throw wrapAppSyncCreateError(this, context, error, 'GraphQL Schema', logicalId, resourceType);
  }

  if (source !== undefined) {
    await this.waitForSchemaCreation(
      apiId,
      logicalId,
      resourceType,
      'create',
      maskerOrIdentity(context?.maskSecrets),
      started?.status
    );
  }

  return {
    physicalId: apiId,
    attributes: {},
  };
}

export async function createDataSource(
  this: AppSyncProvider,
  logicalId: string,
  resourceType: string,
  properties: Record<string, unknown>,
  context?: CreateContext
): Promise<ResourceCreateResult> {
  this.logger.debug(`Creating DataSource ${logicalId}`);

  const { apiId, name, physicalId, input } = dataSourceCreatePreflight.call(
    this,
    logicalId,
    resourceType,
    properties,
    context
  );

  let reportedArn: string | undefined;
  try {
    const response = await this.getCreateClient().send(new CreateDataSourceCommand(input));
    reportedArn = response.dataSource?.dataSourceArn;

    this.logger.debug(`Successfully created DataSource ${logicalId}: ${physicalId}`);
  } catch (error) {
    throw wrapAppSyncCreateError(this, context, error, 'DataSource', logicalId, resourceType);
  }

  // Must not throw after create: a failed CREATE journals no physicalId, orphaning the resource.
  const dataSourceArn =
    reportedArn ??
    (await this.buildAppSyncArnOrWarn(`apis/${apiId}/datasources/${name}`, logicalId, physicalId));
  return {
    physicalId,
    attributes: {
      ...(dataSourceArn !== undefined && { DataSourceArn: dataSourceArn }),
      Name: name,
    },
  };
}

export async function deleteDataSource(
  this: AppSyncProvider,
  logicalId: string,
  physicalId: string,
  resourceType: string,
  context?: DeleteContext
): Promise<void | ResourceDeleteResult> {
  this.logger.debug(`Deleting DataSource ${logicalId}: ${physicalId}`);

  const [apiId, name] = physicalId.split('|');
  if (!apiId || !name) {
    this.logger.warn(
      compositeIdFormatMessage(APPSYNC_DATASOURCE_ID_FORMAT, logicalId, physicalId, {
        skipping: true,
        context,
      })
    );
    return compositeIdSkipResult();
  }

  try {
    await this.getClient().send(new DeleteDataSourceCommand({ apiId, name }));
    this.logger.debug(`Successfully deleted DataSource ${logicalId}`);
  } catch (error) {
    if (this.isNotFoundError(error)) {
      const clientRegion = await this.getClient().config.region();
      assertRegionMatch(clientRegion, context?.expectedRegion, resourceType, logicalId, physicalId);
      this.logger.debug(`DataSource ${physicalId} does not exist, skipping deletion`);
      return;
    }
    const cause = error instanceof Error ? error : undefined;
    const thrown = this.wrapCaughtError(
      maskerOrIdentity(context?.maskSecrets),
      error,
      (text) =>
        new ProvisioningError(
          `Failed to delete DataSource ${logicalId}: ${text}`,
          resourceType,
          logicalId,
          physicalId,
          cause
        )
    );
    // Delete classifiers read "NotFoundException" in a message as already deleted, hence
    // markNotGone.
    throw error instanceof Error && error.name.includes('NotFound') ? markNotGone(thrown) : thrown;
  }
}

export async function refuseResolverCreateAfterReads(
  this: AppSyncProvider,
  logicalId: string,
  resourceType: string,
  properties: Record<string, unknown>,
  context?: CreateContext
): Promise<void> {
  const { apiId, typeName, fieldName } = resolverCreatePreflight.call(
    this,
    logicalId,
    resourceType,
    properties,
    context
  );
  try {
    await this.applyResolverConfig(
      { apiId, typeName, fieldName },
      resourceType,
      logicalId,
      properties,
      undefined,
      false,
      maskerOrIdentity(context?.maskSecrets)
    );
  } catch (error) {
    throw wrapAppSyncCreateError(this, context, error, 'Resolver', logicalId, resourceType);
  }
}

export async function createResolver(
  this: AppSyncProvider,
  logicalId: string,
  resourceType: string,
  properties: Record<string, unknown>,
  context?: CreateContext
): Promise<ResourceCreateResult> {
  this.logger.debug(`Creating Resolver ${logicalId}`);

  const { apiId, typeName, fieldName, physicalId } = resolverCreatePreflight.call(
    this,
    logicalId,
    resourceType,
    properties,
    context
  );

  let reportedArn: string | undefined;
  try {
    const input: CreateResolverCommandInput = {
      apiId,
      typeName,
      fieldName,
    };

    await this.applyResolverConfig(
      input,
      resourceType,
      logicalId,
      properties,
      undefined,
      false,
      maskerOrIdentity(context?.maskSecrets)
    );

    const response = await this.getCreateClient().send(new CreateResolverCommand(input));
    reportedArn = response.resolver?.resolverArn;

    this.logger.debug(`Successfully created Resolver ${logicalId}: ${physicalId}`);
  } catch (error) {
    throw wrapAppSyncCreateError(this, context, error, 'Resolver', logicalId, resourceType);
  }

  const resolverArn =
    reportedArn ??
    (await this.buildAppSyncArnOrWarn(
      `apis/${apiId}/types/${typeName}/resolvers/${fieldName}`,
      logicalId,
      physicalId
    ));
  return {
    physicalId,
    attributes: {
      ...(resolverArn !== undefined && { ResolverArn: resolverArn }),
    },
  };
}

export async function deleteResolver(
  this: AppSyncProvider,
  logicalId: string,
  physicalId: string,
  resourceType: string,
  context?: DeleteContext
): Promise<void | ResourceDeleteResult> {
  this.logger.debug(`Deleting Resolver ${logicalId}: ${physicalId}`);

  const parts = physicalId.split('|');
  if (parts.length < 3) {
    this.logger.warn(
      compositeIdFormatMessage(APPSYNC_RESOLVER_ID_FORMAT, logicalId, physicalId, {
        skipping: true,
        context,
      })
    );
    return compositeIdSkipResult();
  }
  const [apiId, typeName, fieldName] = parts;

  try {
    await this.getClient().send(new DeleteResolverCommand({ apiId, typeName, fieldName }));
    this.logger.debug(`Successfully deleted Resolver ${logicalId}`);
  } catch (error) {
    if (this.isNotFoundError(error)) {
      const clientRegion = await this.getClient().config.region();
      assertRegionMatch(clientRegion, context?.expectedRegion, resourceType, logicalId, physicalId);
      this.logger.debug(`Resolver ${physicalId} does not exist, skipping deletion`);
      return;
    }
    const cause = error instanceof Error ? error : undefined;
    const thrown = this.wrapCaughtError(
      maskerOrIdentity(context?.maskSecrets),
      error,
      (text) =>
        new ProvisioningError(
          `Failed to delete Resolver ${logicalId}: ${text}`,
          resourceType,
          logicalId,
          physicalId,
          cause
        )
    );
    throw error instanceof Error && error.name.includes('NotFound') ? markNotGone(thrown) : thrown;
  }
}
