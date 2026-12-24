import { safeMsg } from '../../../utils/display-safe.js';
import { ProvisioningError } from '../../../utils/error-handler.js';
import type { CompositeIdFormat } from '../../composite-id.js';
import type { MaskerFn } from '../../masked-retry-logger.js';
import { canonicalizeRegion } from '../../../utils/aws-partition.js';
import { AmbiguousCreateLatch, RecentIdSet } from '../ambiguous-create.js';
import { markNonRetryable } from '../../../deployment/retryable-errors.js';
import { APPSYNC_APIKEY_ARN_RESOURCE_PATH, maskedSecretSegment } from '../../secret-physical-id.js';

/**
 * CreateGraphqlApi has no idempotency token and names are not unique. Module-scoped: one process
 * can build several provider instances.
 */
export const createGraphqlApiLatch = new AmbiguousCreateLatch('CreateGraphqlApi');
export const graphqlApisCreatedByThisProcess = new RecentIdSet();

export const MAX_GRAPHQL_API_LIST_PAGES = 40;

export const MAX_REPORTED_ORPHAN_APIS = 5;

export const createApiKeyLatch = new AmbiguousCreateLatch('CreateApiKey');
export const apiKeysCreatedByThisProcess = new RecentIdSet();

export function resetGraphqlApiCreateRetryStateForTests(): void {
  createGraphqlApiLatch.resetForTests();
  graphqlApisCreatedByThisProcess.resetForTests();
  createApiKeyLatch.resetForTests();
  apiKeysCreatedByThisProcess.resetForTests();
}

export const APPSYNC_DATASOURCE_ID_FORMAT: CompositeIdFormat = {
  label: 'AppSync DataSource',
  segments: ['apiId', 'name'],
};

export const APPSYNC_RESOLVER_ID_FORMAT: CompositeIdFormat = {
  label: 'AppSync Resolver',
  segments: ['apiId', 'typeName', 'fieldName'],
};

export const APPSYNC_APIKEY_ID_FORMAT: CompositeIdFormat = {
  label: 'AppSync ApiKey',
  segments: ['apiId', 'apiKeyId'],
};

/** An AppSync ApiKey id is the x-api-key credential itself; print only its last four characters. */
export function maskedApiKeyId(apiKeyId: string): string {
  return maskedSecretSegment(apiKeyId);
}

/** A malformed ApiKey physical id is masked whole: which part is the key is unknown. */
export function displayApiKeyPhysicalId(physicalId: string): string {
  const parts = physicalId.split('|');
  if (parts.length === 2 && parts[0] && parts[1]) {
    return `${parts[0]}|${maskedApiKeyId(parts[1])}`;
  }
  return maskedApiKeyId(physicalId);
}

export function displayAppSyncPhysicalId(resourceType: string, physicalId: string): string {
  return resourceType === 'AWS::AppSync::ApiKey' ? displayApiKeyPhysicalId(physicalId) : physicalId;
}

export function withApiKeyMasked(mask: MaskerFn, apiKeyId: string | undefined): MaskerFn {
  if (!apiKeyId) return mask;
  const masked = maskedApiKeyId(apiKeyId);
  return (text: string) => mask(text).split(apiKeyId).join(masked);
}

export const CFN_APPSYNC_ARN_RESOURCE_PATHS: Readonly<Record<string, RegExp>> = {
  'AWS::AppSync::GraphQLApi': /^apis\/([^/|]+)$/,
  'AWS::AppSync::DataSource': /^apis\/([^/|]+)\/datasources\/([^/|]+)$/,
  'AWS::AppSync::Resolver': /^apis\/([^/|]+)\/types\/([^/|]+)\/resolvers\/([^/|]+)$/,
  'AWS::AppSync::ApiKey': APPSYNC_APIKEY_ARN_RESOURCE_PATH,
};

export function graphQLSchemaApiId(physicalId: string): string {
  const schema = /^([a-z0-9]+)GraphQLSchema$/.exec(physicalId);
  return schema ? schema[1]! : physicalId;
}

/** `<api>|<type>|<field>` on the SDK route, the resolver's ARN on Cloud Control. */
export function resolverApiId(physicalId: string): string {
  const resource = /^arn:[^:]+:appsync:[^:]*:[^:]*:(.+)$/.exec(physicalId)?.[1];
  return resource === undefined
    ? physicalId.split('|')[0]!
    : (CFN_APPSYNC_ARN_RESOURCE_PATHS['AWS::AppSync::Resolver']!.exec(resource)?.[1] ?? '');
}

/** A cross-region ARN is refused: the bare id would address another region's API, or none. */
export function appSyncPhysicalIdFromCfn(
  resourceType: string,
  logicalId: string,
  physicalId: string,
  region: string
): string {
  if (resourceType === 'AWS::AppSync::GraphQLSchema') return graphQLSchemaApiId(physicalId);
  const pathPattern = CFN_APPSYNC_ARN_RESOURCE_PATHS[resourceType];
  const arn = /^arn:[^:]+:appsync:([^:]*):[^:]*:(.+)$/.exec(physicalId);
  const segments = pathPattern && arn ? pathPattern.exec(arn[2]!) : null;
  if (!arn || !segments) return physicalId;
  if (canonicalizeRegion(arn[1]!) !== canonicalizeRegion(region)) {
    const shown =
      resourceType === 'AWS::AppSync::ApiKey'
        ? physicalId.split(segments[2]!).join(maskedApiKeyId(segments[2]!))
        : physicalId;
    throw markNonRetryable(
      new ProvisioningError(
        safeMsg`${resourceType} ${shown} is in region ${arn[1]}, not the import region ${region}`,
        resourceType,
        logicalId,
        physicalId
      )
    );
  }
  return segments.slice(1).join('|');
}

export interface EnvironmentVariablesRecord {
  value: Record<string, unknown> | undefined;
}

export interface ShapeGuardOptions {
  readonly logicalId?: string;
  readonly onUnusable?: (message: string) => void;
}

// ApiType / Visibility are excluded: fixed at creation, so a change is a replacement.
// EnvironmentVariables is excluded: it has its own API pair.
// Keep members that have no removal sentinel listed, so removing one still reaches
// applyGraphQLApiConfig.
export const MUTABLE_GRAPHQL_API_CONFIG_PROPERTIES = [
  'UserPoolConfig',
  'OpenIDConnectConfig',
  'LambdaAuthorizerConfig',
  'AdditionalAuthenticationProviders',
  'EnhancedMetricsConfig',
  'IntrospectionConfig',
  'QueryDepthLimit',
  'ResolverCountLimit',
  'OwnerContact',
  'MergedApiExecutionRoleArn',
] as const;
