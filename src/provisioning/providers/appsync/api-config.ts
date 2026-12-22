import type {
  AdditionalAuthenticationProvider,
  AuthenticationType,
  CognitoUserPoolConfig,
  DefaultAction,
  EnhancedMetricsConfig,
  GraphQLApiIntrospectionConfig,
  LambdaAuthorizerConfig,
  OpenIDConnectConfig,
  UserPoolConfig,
  CreateGraphqlApiCommandInput,
  UpdateGraphqlApiCommandInput,
} from '@aws-sdk/client-appsync';
import { describeAwsFailure } from '../../../utils/aws-failure-text.js';
import { ProvisioningError } from '../../../utils/error-handler.js';
import { requireConfigArray } from '../../config-shape.js';
import { maskDeep, type MaskerFn } from '../../masked-retry-logger.js';
import type { ShapeGuardOptions } from './shared.js';
import type { AppSyncProvider } from '../appsync-provider.js';

// Hand-map members: SDK casing is irregular (openIDConnectConfig, iatTTL) and unknown members are
// silently dropped.

export function asObject(
  this: AppSyncProvider,
  value: unknown,
  path: string,
  options?: ShapeGuardOptions,
  resourceType = 'AWS::AppSync::GraphQLApi'
): Record<string, unknown> | undefined {
  if (value == null) return undefined;
  if (typeof value === 'object' && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
  const message =
    `${resourceType} ${path} must be an object, got ` +
    `${Array.isArray(value) ? 'array' : typeof value} — cdkd refuses to drop it silently`;
  // A state replay cannot be fixed from the template, so the refusal becomes a warning.
  if (options?.onUnusable) {
    options.onUnusable(message);
    return undefined;
  }
  throw new ProvisioningError(message, resourceType, options?.logicalId ?? '');
}

/**
 * Number() makes '', null, [] and booleans finite, so accept only numbers and non-blank numeric
 * strings.
 */
export function toDeltaSyncTtl(
  this: AppSyncProvider,
  value: unknown,
  path: string,
  logicalId: string,
  resourceType: string,
  mask: MaskerFn
): number {
  const numeric =
    typeof value === 'number' ? value : typeof value === 'string' ? value.trim() : undefined;
  const parsed = numeric === undefined || numeric === '' ? Number.NaN : Number(numeric);
  if (!Number.isFinite(parsed)) {
    throw new ProvisioningError(
      `${resourceType} ${path} must be a number of minutes (CFn types it as a ` +
        `string), got ${JSON.stringify(maskDeep(value, mask))} — cdkd refuses to drop it ` +
        `silently`,
      resourceType,
      logicalId
    );
  }
  return parsed;
}

/** Do not default DefaultAction: it decides whether unauthenticated requests are allowed. */
export function toSdkUserPoolConfig(
  this: AppSyncProvider,
  value: unknown,
  path = 'UserPoolConfig',
  options?: ShapeGuardOptions
): UserPoolConfig | undefined {
  const cfn = this.asObject(value, path, options);
  if (!cfn) return undefined;
  return {
    userPoolId: cfn['UserPoolId'] as string,
    awsRegion: cfn['AwsRegion'] as string,
    defaultAction: cfn['DefaultAction'] as DefaultAction,
    ...(cfn['AppIdClientRegex'] !== undefined
      ? { appIdClientRegex: cfn['AppIdClientRegex'] as string }
      : {}),
  };
}

/**
 * The additional provider's UserPoolConfig is AWS's CognitoUserPoolConfig, which has no
 * defaultAction.
 */
export function toSdkCognitoUserPoolConfig(
  this: AppSyncProvider,
  value: unknown,
  path = 'UserPoolConfig',
  options?: ShapeGuardOptions
): CognitoUserPoolConfig | undefined {
  const cfn = this.asObject(value, path, options);
  if (!cfn) return undefined;
  return {
    userPoolId: cfn['UserPoolId'] as string,
    awsRegion: cfn['AwsRegion'] as string,
    ...(cfn['AppIdClientRegex'] !== undefined
      ? { appIdClientRegex: cfn['AppIdClientRegex'] as string }
      : {}),
  };
}

export function toSdkOpenIDConnectConfig(
  this: AppSyncProvider,
  value: unknown,
  path = 'OpenIDConnectConfig',
  options?: ShapeGuardOptions
): OpenIDConnectConfig | undefined {
  const cfn = this.asObject(value, path, options);
  if (!cfn) return undefined;
  return {
    issuer: cfn['Issuer'] as string,
    ...(cfn['ClientId'] !== undefined ? { clientId: cfn['ClientId'] as string } : {}),
    ...(cfn['IatTTL'] !== undefined ? { iatTTL: cfn['IatTTL'] as number } : {}),
    ...(cfn['AuthTTL'] !== undefined ? { authTTL: cfn['AuthTTL'] as number } : {}),
  };
}

export function toSdkLambdaAuthorizerConfig(
  this: AppSyncProvider,
  value: unknown,
  path = 'LambdaAuthorizerConfig',
  options?: ShapeGuardOptions
): LambdaAuthorizerConfig | undefined {
  const cfn = this.asObject(value, path, options);
  if (!cfn) return undefined;
  return {
    authorizerUri: cfn['AuthorizerUri'] as string,
    ...(cfn['AuthorizerResultTtlInSeconds'] !== undefined
      ? { authorizerResultTtlInSeconds: cfn['AuthorizerResultTtlInSeconds'] as number }
      : {}),
    ...(cfn['IdentityValidationExpression'] !== undefined
      ? { identityValidationExpression: cfn['IdentityValidationExpression'] as string }
      : {}),
  };
}

export function toSdkAdditionalAuthProviders(
  this: AppSyncProvider,
  value: unknown,
  options?: ShapeGuardOptions
): AdditionalAuthenticationProvider[] | undefined {
  if (value == null) return undefined;
  let entries: Array<Record<string, unknown>>;
  try {
    entries = requireConfigArray(
      value,
      'AWS::AppSync::GraphQLApi AdditionalAuthenticationProviders'
    );
  } catch (error) {
    const message = describeAwsFailure(error).detail;
    if (options?.onUnusable) {
      options.onUnusable(message);
      return undefined;
    }
    throw new ProvisioningError(
      message,
      'AWS::AppSync::GraphQLApi',
      options?.logicalId ?? '',
      undefined,
      error instanceof Error ? error : undefined
    );
  }
  // UpdateGraphqlApi replaces the list, so drop it whole, never one entry or member.
  let dropped = false;
  const entryOptions: ShapeGuardOptions | undefined = options?.onUnusable
    ? {
        ...options,
        onUnusable: (message: string) => {
          dropped = true;
          options.onUnusable?.(message);
        },
      }
    : options;
  const providers = entries.map((entry, index) => {
    const at = `AdditionalAuthenticationProviders[${index}]`;
    const cfn = this.asObject(entry, at, entryOptions) ?? {};
    const provider: AdditionalAuthenticationProvider = {};
    if (cfn['AuthenticationType'] !== undefined) {
      provider.authenticationType = cfn['AuthenticationType'] as AuthenticationType;
    }
    const oidc = this.toSdkOpenIDConnectConfig(
      cfn['OpenIDConnectConfig'],
      `${at}.OpenIDConnectConfig`,
      entryOptions
    );
    if (oidc) provider.openIDConnectConfig = oidc;
    const pool = this.toSdkCognitoUserPoolConfig(
      cfn['UserPoolConfig'],
      `${at}.UserPoolConfig`,
      entryOptions
    );
    if (pool) provider.userPoolConfig = pool;
    const lambda = this.toSdkLambdaAuthorizerConfig(
      cfn['LambdaAuthorizerConfig'],
      `${at}.LambdaAuthorizerConfig`,
      entryOptions
    );
    if (lambda) provider.lambdaAuthorizerConfig = lambda;
    return provider;
  });
  return dropped ? undefined : providers;
}

export function toSdkEnhancedMetricsConfig(
  this: AppSyncProvider,
  value: unknown,
  options?: ShapeGuardOptions
): EnhancedMetricsConfig | undefined {
  const cfn = this.asObject(value, 'EnhancedMetricsConfig', options);
  if (!cfn) return undefined;
  return {
    resolverLevelMetricsBehavior: cfn[
      'ResolverLevelMetricsBehavior'
    ] as EnhancedMetricsConfig['resolverLevelMetricsBehavior'],
    dataSourceLevelMetricsBehavior: cfn[
      'DataSourceLevelMetricsBehavior'
    ] as EnhancedMetricsConfig['dataSourceLevelMetricsBehavior'],
    operationLevelMetricsConfig: cfn[
      'OperationLevelMetricsConfig'
    ] as EnhancedMetricsConfig['operationLevelMetricsConfig'],
  };
}

/** UpdateGraphqlApi resets omitted members, except MergedApiExecutionRoleArn, which AppSync keeps. */
export function applyGraphQLApiConfig(
  this: AppSyncProvider,
  input: CreateGraphqlApiCommandInput | UpdateGraphqlApiCommandInput,
  properties: Record<string, unknown>,
  options?: {
    forUpdate?: boolean;
    previousProperties?: Record<string, unknown>;
    logicalId?: string;
    shapeGuard?: ShapeGuardOptions;
  }
): void {
  const forUpdate = options?.forUpdate === true;
  const previous = options?.previousProperties ?? {};
  const guard: ShapeGuardOptions =
    options?.shapeGuard ??
    (options?.logicalId !== undefined ? { logicalId: options.logicalId } : {});
  const removed = (key: string): boolean =>
    forUpdate && properties[key] === undefined && previous[key] !== undefined;

  const userPool = this.toSdkUserPoolConfig(properties['UserPoolConfig'], 'UserPoolConfig', guard);
  if (userPool) input.userPoolConfig = userPool;
  const oidc = this.toSdkOpenIDConnectConfig(
    properties['OpenIDConnectConfig'],
    'OpenIDConnectConfig',
    guard
  );
  if (oidc) input.openIDConnectConfig = oidc;
  const lambdaAuth = this.toSdkLambdaAuthorizerConfig(
    properties['LambdaAuthorizerConfig'],
    'LambdaAuthorizerConfig',
    guard
  );
  if (lambdaAuth) input.lambdaAuthorizerConfig = lambdaAuth;

  const additional = this.toSdkAdditionalAuthProviders(
    properties['AdditionalAuthenticationProviders'],
    guard
  );
  if (additional) {
    input.additionalAuthenticationProviders = additional;
  } else if (removed('AdditionalAuthenticationProviders')) {
    input.additionalAuthenticationProviders = [];
  }

  const metrics = this.toSdkEnhancedMetricsConfig(properties['EnhancedMetricsConfig'], guard);
  if (metrics) input.enhancedMetricsConfig = metrics;

  if (properties['IntrospectionConfig'] !== undefined) {
    input.introspectionConfig = properties['IntrospectionConfig'] as GraphQLApiIntrospectionConfig;
  } else if (removed('IntrospectionConfig')) {
    input.introspectionConfig = 'ENABLED';
  }

  if (properties['QueryDepthLimit'] !== undefined) {
    input.queryDepthLimit = properties['QueryDepthLimit'] as number;
  } else if (removed('QueryDepthLimit')) {
    input.queryDepthLimit = 0;
  }

  if (properties['ResolverCountLimit'] !== undefined) {
    input.resolverCountLimit = properties['ResolverCountLimit'] as number;
  } else if (removed('ResolverCountLimit')) {
    input.resolverCountLimit = 0;
  }

  if (properties['OwnerContact'] !== undefined) {
    input.ownerContact = properties['OwnerContact'] as string;
  } else if (removed('OwnerContact')) {
    input.ownerContact = '';
  }

  if (properties['MergedApiExecutionRoleArn'] !== undefined) {
    input.mergedApiExecutionRoleArn = properties['MergedApiExecutionRoleArn'] as string;
  }

  if (removed('MergedApiExecutionRoleArn')) {
    this.logger.warn(
      `AppSync GraphqlApi ${options?.logicalId ?? ''}: cannot clear MergedApiExecutionRoleArn ` +
        'on update — AppSync keeps the role when the update leaves it off. ' +
        'Destroy + redeploy the API to drop it.'
    );
  }
}

export const GUARDED_API_CONFIG_BLOCKS = {
  UserPoolConfig: 'userPoolConfig',
  OpenIDConnectConfig: 'openIDConnectConfig',
  LambdaAuthorizerConfig: 'lambdaAuthorizerConfig',
  AdditionalAuthenticationProviders: 'additionalAuthenticationProviders',
  EnhancedMetricsConfig: 'enhancedMetricsConfig',
} as const;

export function unusableApiConfigBlocks(
  this: AppSyncProvider,
  properties: Record<string, unknown>
): Array<keyof typeof GUARDED_API_CONFIG_BLOCKS> {
  const out: Array<keyof typeof GUARDED_API_CONFIG_BLOCKS> = [];
  for (const key of Object.keys(GUARDED_API_CONFIG_BLOCKS) as Array<
    keyof typeof GUARDED_API_CONFIG_BLOCKS
  >) {
    if (properties[key] == null) continue;
    let refused = false;
    const guard: ShapeGuardOptions = { onUnusable: () => (refused = true) };
    if (key === 'UserPoolConfig') this.toSdkUserPoolConfig(properties[key], key, guard);
    else if (key === 'OpenIDConnectConfig')
      this.toSdkOpenIDConnectConfig(properties[key], key, guard);
    else if (key === 'LambdaAuthorizerConfig') {
      this.toSdkLambdaAuthorizerConfig(properties[key], key, guard);
    } else if (key === 'AdditionalAuthenticationProviders') {
      this.toSdkAdditionalAuthProviders(properties[key], guard);
    } else this.toSdkEnhancedMetricsConfig(properties[key], guard);
    if (refused) out.push(key);
  }
  return out;
}

const AUTH_TYPE_CONFIG: Readonly<Record<string, string>> = {
  AMAZON_COGNITO_USER_POOLS: 'UserPoolConfig',
  OPENID_CONNECT: 'OpenIDConnectConfig',
  AWS_LAMBDA: 'LambdaAuthorizerConfig',
};

export function authConfigKeyFor(authType: unknown): string | undefined {
  return typeof authType === 'string' && Object.hasOwn(AUTH_TYPE_CONFIG, authType)
    ? AUTH_TYPE_CONFIG[authType]
    : undefined;
}

export function missingAuthConfigs(properties: Record<string, unknown>): {
  primaryKey: string | undefined;
  additional: boolean;
  gaps: string[];
} {
  const gaps: string[] = [];
  const authType = properties['AuthenticationType'];
  const required = authConfigKeyFor(authType);
  const primaryKey = required !== undefined && properties[required] == null ? required : undefined;
  if (primaryKey !== undefined) {
    gaps.push(`AuthenticationType ${String(authType)} requires ${primaryKey}`);
  }
  let additional = false;
  const providers: unknown = properties['AdditionalAuthenticationProviders'];
  if (Array.isArray(providers)) {
    providers.forEach((entry: unknown, index: number) => {
      if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) return;
      const cfn = entry as Record<string, unknown>;
      const type = cfn['AuthenticationType'];
      const key = authConfigKeyFor(type);
      if (key !== undefined && cfn[key] == null) {
        additional = true;
        gaps.push(
          `AdditionalAuthenticationProviders[${index}] (AuthenticationType ${String(type)}) requires ${key}`
        );
      }
    });
  }
  return { primaryKey, additional, gaps };
}
