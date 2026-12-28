import {
  GetGraphqlApiCommand,
  UpdateGraphqlApiCommand,
  type AuthenticationType,
  type GraphqlApi,
  type UpdateGraphqlApiCommandInput,
} from '@aws-sdk/client-appsync';
import {
  ProvisioningError,
  ResourceUpdateNotSupportedError,
} from '../../../utils/error-handler.js';
import { refuseMalformedDesiredTags } from '../../tag-list.js';
import {
  firstImmutablePropertyChange,
  immutableChangeWord,
  warnImmutablesKeptOnRevert,
  type ImmutableProperty,
} from '../../immutable-property-guard.js';
import type {
  CreateContext,
  ResourceCreateResult,
  ResourceUpdateResult,
  UpdateContext,
} from '../../../types/resource.js';
import { maskerOrIdentity, type MaskerFn } from '../../masked-retry-logger.js';
import { type ShapeGuardOptions, MUTABLE_GRAPHQL_API_CONFIG_PROPERTIES } from './shared.js';
import {
  authConfigKeyFor,
  GUARDED_API_CONFIG_BLOCKS,
  missingAuthConfigs,
  unusableApiConfigBlocks,
} from './api-config.js';
import { graphqlApiConfigBlocksToCfn } from './read-state.js';
import { holdsMaskLeaf } from '../../../deployment/secret-redaction/recorded-secrecy.js';
import type { AppSyncProvider } from '../appsync-provider.js';

export async function create(
  this: AppSyncProvider,
  logicalId: string,
  resourceType: string,
  properties: Record<string, unknown>,
  context?: CreateContext
): Promise<ResourceCreateResult> {
  switch (resourceType) {
    case 'AWS::AppSync::GraphQLApi':
      return this.createGraphQLApi(logicalId, resourceType, properties, context);
    case 'AWS::AppSync::GraphQLSchema':
      return this.createGraphQLSchema(logicalId, resourceType, properties, context);
    case 'AWS::AppSync::DataSource':
      return this.createDataSource(logicalId, resourceType, properties, context);
    case 'AWS::AppSync::Resolver':
      return this.createResolver(logicalId, resourceType, properties, context);
    case 'AWS::AppSync::ApiKey':
      return this.createApiKey(logicalId, resourceType, properties, context);
    default:
      throw new ProvisioningError(
        `Unsupported resource type: ${resourceType}`,
        resourceType,
        logicalId
      );
  }
}

export async function update(
  this: AppSyncProvider,
  logicalId: string,
  physicalId: string,
  resourceType: string,
  properties: Record<string, unknown>,
  previousProperties: Record<string, unknown>,
  context?: UpdateContext
): Promise<ResourceUpdateResult> {
  switch (resourceType) {
    case 'AWS::AppSync::GraphQLApi':
      return warnImmutablesKeptOnRevert(
        GRAPHQL_API_IMMUTABLE_PROPERTIES,
        properties,
        previousProperties,
        context,
        { resourceType, logicalId, logger: this.logger, maskSecrets: context?.maskSecrets },
        () =>
          this.updateGraphQLApi(
            logicalId,
            physicalId,
            resourceType,
            properties,
            previousProperties,
            context
          )
      );
    case 'AWS::AppSync::GraphQLSchema':
      return this.updateGraphQLSchema(
        logicalId,
        physicalId,
        resourceType,
        properties,
        previousProperties,
        maskerOrIdentity(context?.maskSecrets)
      );
    case 'AWS::AppSync::DataSource':
      return this.updateDataSource(
        logicalId,
        physicalId,
        resourceType,
        properties,
        previousProperties,
        maskerOrIdentity(context?.maskSecrets)
      );
    case 'AWS::AppSync::Resolver':
      return this.updateResolver(
        logicalId,
        physicalId,
        resourceType,
        properties,
        previousProperties,
        maskerOrIdentity(context?.maskSecrets)
      );
    case 'AWS::AppSync::ApiKey':
      return this.updateApiKey(
        logicalId,
        physicalId,
        resourceType,
        properties,
        previousProperties,
        maskerOrIdentity(context?.maskSecrets)
      );
    default:
      throw new ProvisioningError(
        `Unsupported resource type: ${resourceType}`,
        resourceType,
        logicalId,
        physicalId
      );
  }
}

/** Check only changed blocks: refusing an unchanged malformed one would fail unrelated updates. */
export function refuseChangedMalformedGraphQLApiBlocks(
  this: AppSyncProvider,
  properties: Record<string, unknown>,
  previousProperties: Record<string, unknown>,
  logicalId: string,
  physicalId: string,
  resourceType: string
): void {
  const changed = (key: string): boolean =>
    !this.deepEqual(properties[key], previousProperties[key]);
  const refusals: string[] = [];
  const guard: ShapeGuardOptions = {
    logicalId,
    onUnusable: (message: string) => refusals.push(message),
  };
  if (changed('UserPoolConfig')) {
    this.toSdkUserPoolConfig(properties['UserPoolConfig'], 'UserPoolConfig', guard);
  }
  if (changed('OpenIDConnectConfig')) {
    this.toSdkOpenIDConnectConfig(properties['OpenIDConnectConfig'], 'OpenIDConnectConfig', guard);
  }
  if (changed('LambdaAuthorizerConfig')) {
    this.toSdkLambdaAuthorizerConfig(
      properties['LambdaAuthorizerConfig'],
      'LambdaAuthorizerConfig',
      guard
    );
  }
  if (changed('AdditionalAuthenticationProviders')) {
    this.toSdkAdditionalAuthProviders(properties['AdditionalAuthenticationProviders'], guard);
  }
  if (changed('EnhancedMetricsConfig')) {
    this.toSdkEnhancedMetricsConfig(properties['EnhancedMetricsConfig'], guard);
  }
  if (changed('EnvironmentVariables')) {
    const env = this.asObject(properties['EnvironmentVariables'], 'EnvironmentVariables', guard);
    for (const [key, value] of Object.entries(env ?? {})) {
      const refusal = this.environmentVariableRefusal(key, value);
      if (refusal !== undefined) refusals.push(refusal);
    }
  }
  if (refusals.length > 0) {
    throw new ProvisioningError(
      `${refusals[0]}. Nothing was applied to GraphQL API ${logicalId}; fix the template value`,
      resourceType,
      logicalId,
      physicalId
    );
  }
}

export function deepEqual(this: AppSyncProvider, a: unknown, b: unknown): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

/**
 * A secret-derived recorded name may have rotated; sending its value would rename the API, so read
 * the live name.
 */
export async function unchangedGraphqlApiName(
  this: AppSyncProvider,
  apiId: string,
  resourceType: string,
  logicalId: string,
  desired: unknown,
  recorded: unknown,
  mask: MaskerFn
): Promise<string> {
  if (desired === undefined || desired === recorded) return recorded as string;
  let liveName: string | undefined;
  try {
    const resp = await this.getClient().send(new GetGraphqlApiCommand({ apiId }));
    liveName = resp.graphqlApi?.name;
  } catch (error) {
    throw this.wrapUpdateError(error, resourceType, logicalId, apiId, 'GraphqlApi', mask);
  }
  if (liveName === undefined || liveName === '') {
    throw new ProvisioningError(
      `Could not read the current name of AppSync GraphqlApi ${apiId} to update it without renaming it`,
      resourceType,
      logicalId,
      apiId
    );
  }
  return liveName;
}

export const GRAPHQL_API_IMMUTABLE_PROPERTIES: readonly ImmutableProperty[] = [
  { key: 'ApiType', awsDefault: 'GRAPHQL' },
  { key: 'Visibility', awsDefault: 'GLOBAL' },
];

export async function updateGraphQLApi(
  this: AppSyncProvider,
  logicalId: string,
  physicalId: string,
  resourceType: string,
  properties: Record<string, unknown>,
  previousProperties: Record<string, unknown>,
  context?: UpdateContext
): Promise<ResourceUpdateResult> {
  refuseMalformedDesiredTags(properties['Tags'], resourceType, logicalId, physicalId);

  const moved = firstImmutablePropertyChange(
    GRAPHQL_API_IMMUTABLE_PROPERTIES,
    properties,
    previousProperties,
    context
  );
  if (moved !== undefined) {
    throw new ResourceUpdateNotSupportedError(
      resourceType,
      logicalId,
      `AWS AppSync GraphqlApi.${moved.key} is immutable — destroy + redeploy to change it (${immutableChangeWord(moved.kind)})`
    );
  }

  // Refuse before any call: the EnvironmentVariables arm runs after UpdateGraphqlApi has landed.
  const templatePath = context?.replayingState !== true && context?.desiredFromAwsReadback !== true;
  if (templatePath) {
    this.refuseChangedMalformedGraphQLApiBlocks(
      properties,
      previousProperties,
      logicalId,
      physicalId,
      resourceType
    );
  }

  const newAuthType = properties['AuthenticationType'] as AuthenticationType | undefined;
  const oldAuthType = previousProperties['AuthenticationType'] as AuthenticationType | undefined;
  const newXray = properties['XrayEnabled'] as boolean | undefined;
  const oldXray = previousProperties['XrayEnabled'] as boolean | undefined;
  const newLog = properties['LogConfig'] as Record<string, unknown> | undefined;
  const oldLog = previousProperties['LogConfig'] as Record<string, unknown> | undefined;

  const hasXrayDiff =
    ('XrayEnabled' in properties || 'XrayEnabled' in previousProperties) && newXray !== oldXray;
  const hasAuthDiff =
    ('AuthenticationType' in properties || 'AuthenticationType' in previousProperties) &&
    newAuthType !== oldAuthType;
  const hasLogDiff =
    ('LogConfig' in properties || 'LogConfig' in previousProperties) &&
    !this.deepEqual(newLog, oldLog);
  const hasConfigDiff = MUTABLE_GRAPHQL_API_CONFIG_PROPERTIES.some(
    (key) =>
      (key in properties || key in previousProperties) &&
      !this.deepEqual(properties[key], previousProperties[key])
  );
  // A secret-derived Name is recorded as a reference but arrives resolved, so consult
  // changedProperties.
  const hasNameDiff =
    properties['Name'] !== undefined &&
    (context?.changedProperties !== undefined
      ? context.changedProperties.has('Name')
      : properties['Name'] !== previousProperties['Name']);
  const wantUpdate = hasNameDiff || hasAuthDiff || hasXrayDiff || hasLogDiff || hasConfigDiff;

  let sent = properties;
  if (wantUpdate) {
    const missing = missingAuthConfigs(properties);
    if (missing.gaps.length > 0 && templatePath) {
      throw new ProvisioningError(
        `AppSync GraphqlApi ${logicalId}: ${missing.gaps.join('; ')}, which the template does ` +
          'not declare — AppSync refuses the update without it, as CloudFormation does. ' +
          'Nothing was applied; restore the config block or change the AuthenticationType',
        resourceType,
        logicalId,
        physicalId
      );
    }
    if (missing.gaps.length > 0) {
      sent = keepRecordedAuthConfigs(properties, previousProperties, missing, (message) =>
        this.logger.warn(`AppSync GraphqlApi ${logicalId}: ${message}`)
      );
    }
  }

  if (wantUpdate) {
    const input: UpdateGraphqlApiCommandInput = {
      apiId: physicalId,
      name: hasNameDiff
        ? (properties['Name'] as string)
        : await this.unchangedGraphqlApiName(
            physicalId,
            resourceType,
            logicalId,
            properties['Name'],
            previousProperties['Name'],
            maskerOrIdentity(context?.maskSecrets)
          ),
      authenticationType: (newAuthType ?? oldAuthType ?? 'API_KEY') as AuthenticationType,
    };
    if (newXray !== undefined) input.xrayEnabled = newXray;
    else if (oldXray !== undefined) input.xrayEnabled = false;
    // Omit a removed LogConfig (FieldLogLevel NONE would keep one). The read-back's `{}` also
    // means none.
    const sentLog = isEmptyLogConfig(newLog) ? undefined : newLog;
    if (sentLog !== undefined) {
      input.logConfig = {
        cloudWatchLogsRoleArn: sentLog['CloudWatchLogsRoleArn'] as string,
        fieldLogLevel: sentLog['FieldLogLevel'] as 'NONE' | 'ERROR' | 'ALL',
        excludeVerboseContent: sentLog['ExcludeVerboseContent'] as boolean | undefined,
      };
    }
    this.applyGraphQLApiConfig(input, sent, {
      forUpdate: true,
      previousProperties,
      logicalId,
      shapeGuard: {
        logicalId,
        onUnusable: (message: string) => this.logger.warn(`${message} (keeping the live value)`),
      },
    });
    // UpdateGraphqlApi resets omitted members, so send the live block in place of an unusable one.
    const unusable = unusableApiConfigBlocks.call(this, sent);
    if (unusable.length > 0) {
      let live: GraphqlApi | undefined;
      try {
        live = (await this.getClient().send(new GetGraphqlApiCommand({ apiId: physicalId })))
          .graphqlApi;
      } catch (error) {
        throw this.wrapUpdateError(
          error,
          resourceType,
          logicalId,
          physicalId,
          'GraphqlApi',
          maskerOrIdentity(context?.maskSecrets)
        );
      }
      if (live === undefined) {
        throw new ProvisioningError(
          `Could not read AppSync GraphqlApi ${physicalId} to keep its live ${unusable.join(', ')}`,
          resourceType,
          logicalId,
          physicalId
        );
      }
      const liveCfn = graphqlApiConfigBlocksToCfn.call(this, live);
      const recorded: Record<string, unknown> = { ...sent };
      for (const key of unusable) {
        const member = GUARDED_API_CONFIG_BLOCKS[key];
        if (live[member] !== undefined) {
          (input as unknown as Record<string, unknown>)[member] = live[member];
          recorded[key] = liveCfn[key];
        } else {
          delete recorded[key];
        }
      }
      if (!templatePath) sent = recorded;
    }
    try {
      await this.getClient().send(new UpdateGraphqlApiCommand(input));
    } catch (error) {
      throw this.wrapUpdateError(
        error,
        resourceType,
        logicalId,
        physicalId,
        'GraphqlApi',
        maskerOrIdentity(context?.maskSecrets)
      );
    }
  }

  const envRecord = await this.applyEnvironmentVariables(
    physicalId,
    resourceType,
    logicalId,
    properties,
    previousProperties,
    false,
    maskerOrIdentity(context?.maskSecrets)
  );

  await this.applyTagDiff(
    physicalId,
    resourceType,
    logicalId,
    previousProperties['Tags'],
    properties['Tags'],
    maskerOrIdentity(context?.maskSecrets)
  );

  // Omit `attributes`, do not send `{}`: a present object replaces the recorded ApiId / Arn /
  // GraphQLUrl.
  return {
    physicalId,
    wasReplaced: false,
    // The name AWS has is sent back where it does not compare with the recorded reference.
    ...(!hasNameDiff &&
      properties['Name'] !== previousProperties['Name'] && { leftOutProperties: ['Name'] }),
    ...(envRecord
      ? { effectiveProperties: this.withEnvironmentVariablesRecord(sent, envRecord) }
      : sent !== properties && { effectiveProperties: sent }),
  };
}

/** Never send a recorded block holding a `***` mask. */
function keepRecordedAuthConfigs(
  properties: Record<string, unknown>,
  previousProperties: Record<string, unknown>,
  missing: ReturnType<typeof missingAuthConfigs>,
  warn: (message: string) => void
): Record<string, unknown> {
  const kept: Record<string, unknown> = { ...properties };
  let keptAny = false;
  const usable = (value: unknown): value is Record<string, unknown> =>
    value !== null && typeof value === 'object' && !Array.isArray(value) && !holdsMaskLeaf(value);
  if (missing.primaryKey !== undefined) {
    const key = missing.primaryKey;
    if (usable(previousProperties[key])) {
      kept[key] = structuredClone(previousProperties[key]);
      keptAny = true;
      warn(
        `the desired state has no ${key} for its AuthenticationType; keeping the recorded ${key}`
      );
    } else {
      warn(
        `the desired state has no ${key} for its AuthenticationType and no usable one is recorded`
      );
    }
  }
  const listKey = 'AdditionalAuthenticationProviders';
  const desiredList: unknown = properties[listKey];
  if (missing.additional && Array.isArray(desiredList)) {
    const previousList: unknown = previousProperties[listKey];
    const recordedEntries = (Array.isArray(previousList) ? previousList : []).filter(
      (entry: unknown): entry is Record<string, unknown> =>
        entry !== null && typeof entry === 'object' && !Array.isArray(entry)
    );
    const filled = desiredList.map((entry: unknown, index: number) => {
      if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) return entry;
      const cfn = entry as Record<string, unknown>;
      const key = authConfigKeyFor(cfn['AuthenticationType']);
      if (key === undefined || cfn[key] != null) return entry;
      // Fill only from the sole recorded entry of that type; any other pick could trust an issuer
      // the revert drops.
      const candidates = recordedEntries.filter(
        (r) => r['AuthenticationType'] === cfn['AuthenticationType']
      );
      const source = candidates.length === 1 ? candidates[0] : undefined;
      if (source === undefined || !usable(source[key])) {
        warn(
          `AdditionalAuthenticationProviders[${index}] has no ${key} and no single usable one is recorded`
        );
        return entry;
      }
      keptAny = true;
      warn(
        `AdditionalAuthenticationProviders[${index}] has no ${key}; keeping the recorded ${key}`
      );
      return { ...cfn, [key]: structuredClone(source[key]) };
    });
    kept[listKey] = filled;
  }
  return keptAny ? kept : properties;
}

function isEmptyLogConfig(log: Record<string, unknown> | undefined): boolean {
  return (
    log === undefined || (typeof log === 'object' && log !== null && Object.keys(log).length === 0)
  );
}
