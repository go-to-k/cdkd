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

// ─── AWS::AppSync::GraphQLSchema ───────────────────────────────────

export async function createGraphQLSchema(
  this: AppSyncProvider,
  logicalId: string,
  resourceType: string,
  properties: Record<string, unknown>,
  context?: CreateContext
): Promise<ResourceCreateResult> {
  this.logger.debug(`Creating GraphQL Schema ${logicalId}`);

  // The checks before the first call: shared with `refuseCreate`
  // (go-to-k/cdkd#7627).
  const { apiId, definition, definitionS3Location, source } = graphqlSchemaCreatePreflight.call(
    this,
    logicalId,
    resourceType,
    properties,
    context
  );

  // The start's own status: the wait's first observation (#7127).
  let started: { status?: string | undefined } | undefined;
  try {
    if (source === 'inline') {
      // Inline wins when both are present — same precedence as the
      // Resolver *S3Location pairs (see mapResolverConfigUntilFetch).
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
      // CloudFormation fetches the S3 object and submits its BODY as the
      // SDL — StartSchemaCreation has no S3-URL member. Same fetch helper
      // as the Resolver *S3Location properties (#609).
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

  // go-to-k/cdkd#7127: AppSync applies the schema asynchronously; wait for it
  // as CloudFormation does, so a refused schema fails the create and the
  // observed baseline reads the schema just submitted. Nothing is retired on
  // a failure: the schema has no identity or delete of its own (the API's
  // record owns it, and AppSync keeps serving the API's previous schema).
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

  // Schema is tied to the API, use apiId as physical ID
  return {
    physicalId: apiId,
    attributes: {},
  };
}

// ─── AWS::AppSync::DataSource ──────────────────────────────────────

export async function createDataSource(
  this: AppSyncProvider,
  logicalId: string,
  resourceType: string,
  properties: Record<string, unknown>,
  context?: CreateContext
): Promise<ResourceCreateResult> {
  this.logger.debug(`Creating DataSource ${logicalId}`);

  // The checks before the first call, its physical id, and the input it
  // sends: shared with `refuseCreate` (go-to-k/cdkd#7627).
  const { apiId, name, physicalId, input } = dataSourceCreatePreflight.call(
    this,
    logicalId,
    resourceType,
    properties,
    context
  );

  let reportedArn: string | undefined;
  try {
    const response = await this.getClient().send(new CreateDataSourceCommand(input));
    // Recorded, not consumed, inside the try — see the return below.
    reportedArn = response.dataSource?.dataSourceArn;

    this.logger.debug(`Successfully created DataSource ${logicalId}: ${physicalId}`);
  } catch (error) {
    throw wrapAppSyncCreateError(this, context, error, 'DataSource', logicalId, resourceType);
  }

  // OUTSIDE the try, and non-throwing: the data source EXISTS from here on.
  // Placement alone only stops the failure being MIS-LABELLED as a creation
  // failure — `create()` would still throw, and a failed CREATE journals no
  // physicalId, so the rollback executor would skip it and leave the resource
  // in AWS invisible to state (the issue #1710 class). `buildAppSyncArnOrWarn`
  // is what actually closes that: the ARN is bookkeeping, the resource is
  // already real, so a failure warns and omits rather than failing the create.
  const dataSourceArn =
    reportedArn ??
    (await this.buildAppSyncArnOrWarn(`apis/${apiId}/datasources/${name}`, logicalId, physicalId));
  return {
    physicalId,
    attributes: {
      // CFn's `Ref` AND `Fn::GetAtt DataSourceArn` both return the data
      // source ARN `.../apis/<apiId>/datasources/<name>` (docs-verified
      // 2026-08-12). `CreateDataSource` reports the real one, so take it
      // verbatim rather than string-building; see `buildAppSyncArn` for why
      // the fallback exists and what the pre-#1681 placeholder broke.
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
      })
    );
    // Issue #1752: report the SKIP rather than returning void — a bare
    // `return` was counted as a successful delete by the destroy summary.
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
    // The wrap names an AWS failure by its CLASS, and the delete classifiers
    // read `NotFoundException` in a message as "already deleted": only the
    // typed not-found above means this resource is gone (go-to-k/cdkd#2319).
    throw error instanceof Error && error.name.includes('NotFound') ? markNotGone(thrown) : thrown;
  }
}

// ─── AWS::AppSync::Resolver ────────────────────────────────────────

/**
 * go-to-k/cdkd#7632: `createResolver`'s refusals made after a `*S3Location`
 * fetch (a later pair's URL, the mapping past it), awaited by a
 * destroy-then-create replacement before its delete. Its reads are the
 * create's own `GetObject`s; it sends no write.
 */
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
    // A scratch input: the same mapping `createResolver` runs, whose result
    // is discarded.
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

  // The checks before the first call and its physical id: shared with
  // `refuseCreate` (go-to-k/cdkd#7627).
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

    // Shared with updateResolver so create and update cannot diverge
    // (incl. the Kind discriminator gating and the *S3Location fetches).
    await this.applyResolverConfig(
      input,
      resourceType,
      logicalId,
      properties,
      undefined,
      false,
      maskerOrIdentity(context?.maskSecrets)
    );

    const response = await this.getClient().send(new CreateResolverCommand(input));
    // Recorded, not consumed, inside the try — see the return below.
    reportedArn = response.resolver?.resolverArn;

    this.logger.debug(`Successfully created Resolver ${logicalId}: ${physicalId}`);
  } catch (error) {
    throw wrapAppSyncCreateError(this, context, error, 'Resolver', logicalId, resourceType);
  }

  // OUTSIDE the try, and non-throwing — see `createDataSource` for the full
  // reasoning (issue #1710: a throw after a successful create orphans the
  // resource, and placement alone does not prevent that).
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
      // CFn's `Ref` AND `Fn::GetAtt ResolverArn` both return the resolver
      // ARN `.../apis/<apiId>/types/<type>/resolvers/<field>`
      // (docs-verified 2026-08-12); `CreateResolver` reports the real one.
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
      })
    );
    // Issue #1752: report the SKIP rather than returning void — a bare
    // `return` was counted as a successful delete by the destroy summary.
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
    // The wrap names an AWS failure by its CLASS, and the delete classifiers
    // read `NotFoundException` in a message as "already deleted": only the
    // typed not-found above means this resource is gone (go-to-k/cdkd#2319).
    throw error instanceof Error && error.name.includes('NotFound') ? markNotGone(thrown) : thrown;
  }
}
