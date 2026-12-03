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
import { fetchesS3Location } from './env-resolver-config.js';
import type { AppSyncProvider } from '../appsync-provider.js';

/**
 * The wrap every AppSync `create*`'s catch applies to what it caught:
 * `Failed to create <noun> <logicalId>: <text>`. Shared with the pre-flights
 * below, which refuse what used to throw from inside that try, so the text is
 * byte-identical whichever side throws (go-to-k/cdkd#7627).
 */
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

/**
 * `create()`'s pre-flight, run before a destroy-then-create replacement's
 * delete (go-to-k/cdkd#7627): the per-type check every `create*` makes on the
 * bag before its first AWS call. A type with no such check never throws.
 */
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

/** `createGraphQLApi`'s pre-flight: the checks, and the input it sends. */
export function graphqlApiCreatePreflight(
  this: AppSyncProvider,
  logicalId: string,
  resourceType: string,
  properties: Record<string, unknown>,
  context?: CreateContext
): { input: CreateGraphqlApiCommandInput } {
  // go-to-k/cdkd#3994: a malformed Tags is refused before any call.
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

  // A rollback replay hands `create()` a cdkd STATE record, which the user
  // cannot edit — so every pre-flight refusal below downgrades to a warning
  // there (.claude/rules/providers.md). An ordinary template-path create
  // keeps the refusal.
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

    // Tags
    if (properties['Tags']) {
      input.tags = Object.fromEntries(desiredTags.map((t) => [t.Key, t.Value]));
    }

    this.applyGraphQLApiConfig(input, properties, { logicalId, shapeGuard });

    // Create-only members — no `UpdateGraphqlApi` counterpart exists,
    // which is why both are replacement properties in
    // `src/analyzer/replacement-rules.ts`.
    if (properties['ApiType'] !== undefined) {
      input.apiType = properties['ApiType'] as GraphQLApiType;
    }
    if (properties['Visibility'] !== undefined) {
      input.visibility = properties['Visibility'] as GraphQLApiVisibility;
    }
    return { input };
  } catch (error) {
    // Inside create's try before the move: the same wrap its catch applies.
    throw wrapAppSyncCreateError(this, context, error, 'GraphQL API', logicalId, resourceType);
  }
}

/**
 * `createGraphQLSchema`'s pre-flight. `source` is where the SDL comes from:
 * the inline `Definition` wins when both are present (same precedence as the
 * Resolver `*S3Location` pairs); `undefined` means nothing is submitted.
 */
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
    // The URL shape is checked before the S3 fetch, the first call.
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

/** `createDataSource`'s pre-flight: the checks, its physical id, and its input. */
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

  // Refuse a `|` in either segment BEFORE `CreateDataSource` runs (issue
  // #1672). `Name` is the only segment cdkd's own guards would let through as
  // an arbitrary string — it is user-chosen, where `ApiId` is AWS-generated —
  // but that is NOT the same as saying AWS accepts a `|` in it: AppSync
  // documents the field as `[_A-Za-z][_0-9A-Za-z]*`, and unlike the Glue
  // sibling this has NOT been probed live, so treat the guard as
  // defense-in-depth rather than a measured hazard. Computed here so the
  // refusal cannot orphan a data source AWS has already created.
  const physicalId = packCompositeId(
    resourceType,
    logicalId,
    [
      { name: 'apiId', value: apiId },
      { name: 'name', value: name },
    ],
    // A reverse-replacement rollback creates from a STATE record, so the
    // refusal downgrades to a warning — no template edit can repair a value
    // recorded by an older binary.
    {
      // Issue #2176: the refusal QUOTES the offending segment value, on the
      // thrown arm (durable) and the warn arm (terminal) alike, so the masker
      // goes through unconditionally -- it is absent on the paths that have no
      // context, where it degrades to identity.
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

    // Shared with updateDataSource so create and update cannot diverge.
    this.applyDataSourceConfig(
      input,
      resourceType,
      logicalId,
      properties,
      maskerOrIdentity(context?.maskSecrets)
    );
    return { apiId, name, physicalId, input };
  } catch (error) {
    // Inside create's try before the move: the same wrap its catch applies.
    throw wrapAppSyncCreateError(this, context, error, 'DataSource', logicalId, resourceType);
  }
}

/**
 * `createResolver`'s pre-flight. `applyResolverConfig` is async only for its
 * `*S3Location` fetches: the pairs are read in its order, and the first one
 * that fetches ends the pre-flight after its URL check, since its `GetObject`
 * is the create's first call and nothing after it is pre-call.
 */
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

  // Refuse a `|` in any segment BEFORE `CreateResolver` runs (issue #1672).
  // `TypeName` / `FieldName` are the user-chosen pair (`ApiId` is
  // AWS-generated), but both are GraphQL identifiers — `[_A-Za-z][_0-9A-Za-z]*`
  // by the spec — so a `|` should be rejected upstream of cdkd and this
  // guard is unverified defense-in-depth, not a measured hazard like the Glue
  // sibling. Computed here so the refusal cannot orphan a resolver AWS has
  // already created.
  const physicalId = packCompositeId(
    resourceType,
    logicalId,
    [
      { name: 'apiId', value: apiId },
      { name: 'typeName', value: typeName },
      { name: 'fieldName', value: fieldName },
    ],
    // A reverse-replacement rollback creates from a STATE record, so the
    // refusal downgrades to a warning.
    {
      // Issue #2176: the refusal QUOTES the offending segment value, on the
      // thrown arm (durable) and the warn arm (terminal) alike, so the masker
      // goes through unconditionally -- it is absent on the paths that have no
      // context, where it degrades to identity.
      maskSecrets: context?.maskSecrets,
      ...(context?.replayingState === true && {
        onRefusal: (message: string) => this.logger.warn(message),
      }),
    }
  );

  try {
    // `applyResolverConfig`'s three inline-or-S3 pairs, in its order.
    const pairs: ReadonlyArray<readonly [unknown, unknown, string]> = [
      [
        properties['RequestMappingTemplate'],
        properties['RequestMappingTemplateS3Location'],
        'RequestMappingTemplateS3Location',
      ],
      [
        properties['ResponseMappingTemplate'],
        properties['ResponseMappingTemplateS3Location'],
        'ResponseMappingTemplateS3Location',
      ],
      [properties['Code'], properties['CodeS3Location'], 'CodeS3Location'],
    ];
    for (const [inline, s3Location, s3Key] of pairs) {
      if (fetchesS3Location(inline, s3Location)) {
        this.parseS3LocationUrl(s3Location, resourceType, logicalId, s3Key);
        return { apiId, typeName, fieldName, physicalId };
      }
    }
    this.toSdkCachingConfig(properties['CachingConfig'], logicalId);
    this.toSdkSyncConfig(properties['SyncConfig'], logicalId);
  } catch (error) {
    // Inside create's try: the same wrap its catch applies.
    throw wrapAppSyncCreateError(this, context, error, 'Resolver', logicalId, resourceType);
  }
  return { apiId, typeName, fieldName, physicalId };
}

/** `createApiKey`'s pre-flight. */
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
