import {
  GetGraphqlApiEnvironmentVariablesCommand,
  PutGraphqlApiEnvironmentVariablesCommand,
  type CachingConfig,
  type ConflictDetectionType,
  type ConflictHandlerType,
  type ResolverLevelMetricsConfig,
  type SyncConfig,
  type CreateResolverCommandInput,
  type UpdateResolverCommandInput,
} from '@aws-sdk/client-appsync';
import { GetObjectCommand } from '@aws-sdk/client-s3';
import { describeAwsFailure } from '../../../utils/aws-failure-text.js';
import { ProvisioningError } from '../../../utils/error-handler.js';
import { requireConfigArray } from '../../config-shape.js';
import { maskerOrIdentity, type MaskerFn } from '../../masked-retry-logger.js';
import type { EnvironmentVariablesRecord } from './shared.js';
import type { AppSyncProvider } from '../appsync-provider.js';

/**
 * Whole-map PUT. Returns the state record override (`value: undefined` drops the key), or
 * undefined to keep desired.
 */
export async function applyEnvironmentVariables(
  this: AppSyncProvider,
  apiId: string,
  resourceType: string,
  logicalId: string,
  properties: Record<string, unknown>,
  previousProperties?: Record<string, unknown>,
  replayingState = false,
  mask: MaskerFn = maskerOrIdentity(undefined)
): Promise<EnvironmentVariablesRecord | undefined> {
  const isUpdate = previousProperties !== undefined;
  // The previous bag may never have reached AWS (`rollback --revert-failed`), so read the live
  // map.
  const retainPrevious = async (): Promise<EnvironmentVariablesRecord | undefined> => {
    const raw = previousProperties?.['EnvironmentVariables'];
    if (this.deepEqual(properties['EnvironmentVariables'], raw)) return undefined;
    const previousMap =
      raw != null &&
      typeof raw === 'object' &&
      !Array.isArray(raw) &&
      Object.entries(raw).every(([k, v]) => this.environmentVariableRefusal(k, v) === undefined)
        ? (raw as Record<string, string | number | boolean>)
        : undefined;
    let live: Record<string, string> | undefined;
    try {
      const response = await this.getClient().send(
        new GetGraphqlApiEnvironmentVariablesCommand({ apiId })
      );
      live = response.environmentVariables ?? {};
    } catch (error) {
      this.logger.debug(
        `AppSync GraphqlApi ${logicalId}: could not read the live environment variables ` +
          `(${describeAwsFailure(error).detail}); recording the previous map`
      );
      return { value: previousMap ? { ...previousMap } : undefined };
    }
    if (Object.keys(live).length === 0) return { value: undefined };
    // Keep the previous key order: the comparator is JSON.stringify.
    const recorded: Record<string, unknown> = {};
    // Own keys only: `constructor` and `toString` are legal AppSync variable names.
    const previousOwn = previousMap ?? {};
    const keys = [
      ...Object.keys(previousOwn).filter((key) => Object.hasOwn(live, key)),
      ...Object.keys(live).filter((key) => !Object.hasOwn(previousOwn, key)),
    ];
    for (const key of keys) {
      const value = live[key]!;
      const declared = Object.hasOwn(previousOwn, key) ? previousOwn[key] : undefined;
      recorded[key] = declared !== undefined && String(declared) === value ? declared : value;
    }
    return { value: recorded };
  };
  let desired: Record<string, unknown> | undefined;
  try {
    desired = this.asObject(properties['EnvironmentVariables'], 'EnvironmentVariables', {
      logicalId,
    });
  } catch (error) {
    // The PUT replaces the whole map, so treating a malformed value as absent would clear every
    // variable.
    if (!isUpdate && !replayingState) throw error;
    this.logger.warn(
      mask(
        `AppSync GraphqlApi ${logicalId}: ${
          describeAwsFailure(error).detail
        } — leaving the live environment variables untouched`
      )
    );
    return isUpdate ? await retainPrevious() : { value: undefined };
  }
  let previous: Record<string, unknown> | undefined;
  if (previousProperties) {
    const raw = previousProperties['EnvironmentVariables'];
    previous =
      raw != null && typeof raw === 'object' && !Array.isArray(raw)
        ? (raw as Record<string, unknown>)
        : undefined;
  }
  if (desired === undefined && previous === undefined) return;
  if (isUpdate && this.deepEqual(desired, previous)) return;

  const environmentVariables: Record<string, string> = {};
  const sentDeclared: Record<string, unknown> = {};
  const refusals: string[] = [];
  for (const [key, value] of Object.entries(desired ?? {})) {
    const refusal = this.environmentVariableRefusal(key, value);
    if (refusal !== undefined) {
      refusals.push(refusal);
      continue;
    }
    environmentVariables[key] = String(value);
    sentDeclared[key] = value;
  }
  let narrowed: EnvironmentVariablesRecord | undefined;
  if (refusals.length > 0) {
    if (!isUpdate && !replayingState) {
      throw new ProvisioningError(refusals[0]!, resourceType, logicalId, apiId);
    }
    if (isUpdate) {
      // The PUT replaces the whole map, so sending only the usable keys would delete the skipped
      // ones.
      this.logger.warn(
        mask(
          `AppSync GraphqlApi ${logicalId}: ${refusals.join('; ')} — ` +
            'leaving the live environment variables untouched'
        )
      );
      return await retainPrevious();
    }
    for (const refusal of refusals) {
      this.logger.warn(
        mask(`AppSync GraphqlApi ${logicalId}: ${refusal} (state replay — proceeding without it)`)
      );
    }
    narrowed = { value: Object.keys(sentDeclared).length > 0 ? sentDeclared : undefined };
    if (narrowed.value === undefined) return narrowed;
  }
  try {
    await this.getClient().send(
      new PutGraphqlApiEnvironmentVariablesCommand({ apiId, environmentVariables })
    );
  } catch (error) {
    throw this.wrapUpdateError(
      error,
      resourceType,
      logicalId,
      apiId,
      isUpdate ? 'GraphqlApi (env vars)' : 'GraphqlApi (env vars, post-create)',
      mask,
      !isUpdate
    );
  }
  return narrowed;
}

/**
 * CloudFormation coerces scalars to strings. Never put the value in the refusal: it can be a
 * secret.
 */
export function environmentVariableRefusal(
  this: AppSyncProvider,
  key: string,
  value: unknown
): string | undefined {
  if (
    typeof value === 'string' ||
    (typeof value === 'number' && Number.isFinite(value)) ||
    typeof value === 'boolean'
  ) {
    return undefined;
  }
  return `AWS::AppSync::GraphQLApi EnvironmentVariables.${key} must be a string, got ${
    Array.isArray(value) ? 'array' : value === null ? 'null' : typeof value
  }`;
}

export function withEnvironmentVariablesRecord(
  this: AppSyncProvider,
  properties: Record<string, unknown>,
  record: EnvironmentVariablesRecord
): Record<string, unknown> {
  const effective: Record<string, unknown> = {
    ...properties,
    EnvironmentVariables: record.value,
  };
  // Delete the key: an `undefined` value survives structuredClone.
  if (record.value === undefined) delete effective['EnvironmentVariables'];
  return effective;
}

export function toSdkCachingConfig(
  this: AppSyncProvider,
  value: unknown,
  logicalId: string
): CachingConfig | undefined {
  const cfn = this.asObject(value, 'CachingConfig', { logicalId }, 'AWS::AppSync::Resolver');
  if (!cfn) return undefined;
  const out: CachingConfig = {
    ttl: cfn['Ttl'] as number,
  };
  if (cfn['CachingKeys'] !== undefined) {
    out.cachingKeys = requireConfigArray(
      cfn['CachingKeys'],
      'AWS::AppSync::Resolver CachingConfig.CachingKeys'
    ) as unknown as string[];
  }
  return out;
}

export function toSdkSyncConfig(
  this: AppSyncProvider,
  value: unknown,
  logicalId: string
): SyncConfig | undefined {
  const cfn = this.asObject(value, 'SyncConfig', { logicalId }, 'AWS::AppSync::Resolver');
  if (!cfn) return undefined;
  const out: SyncConfig = {};
  if (cfn['ConflictDetection'] !== undefined) {
    out.conflictDetection = cfn['ConflictDetection'] as ConflictDetectionType;
  }
  if (cfn['ConflictHandler'] !== undefined) {
    out.conflictHandler = cfn['ConflictHandler'] as ConflictHandlerType;
  }
  const lambdaHandler = this.asObject(
    cfn['LambdaConflictHandlerConfig'],
    'SyncConfig.LambdaConflictHandlerConfig',
    { logicalId },
    'AWS::AppSync::Resolver'
  );
  if (lambdaHandler) {
    out.lambdaConflictHandlerConfig = {
      lambdaConflictHandlerArn: lambdaHandler['LambdaConflictHandlerArn'] as string,
    };
  }
  return out;
}

export function parseS3LocationUrl(
  this: AppSyncProvider,
  location: unknown,
  resourceType: string,
  logicalId: string,
  propertyPath: string
): { bucket: string; key: string } {
  if (typeof location !== 'string') {
    throw new ProvisioningError(
      `${resourceType} ${propertyPath} must be a string s3://bucket/key URL, got ` +
        `${Array.isArray(location) ? 'array' : typeof location} — check for an unresolved intrinsic`,
      resourceType,
      logicalId
    );
  }
  const match = /^s3:\/\/([^/]+)\/(.+)$/.exec(location);
  if (!match || !match[1] || !match[2]) {
    throw new ProvisioningError(
      `${resourceType} ${propertyPath} must be an s3://bucket/key URL (got '${location}')`,
      resourceType,
      logicalId
    );
  }
  return { bucket: match[1], key: match[2] };
}

export async function fetchS3LocationBody(
  this: AppSyncProvider,
  location: unknown,
  resourceType: string,
  logicalId: string,
  propertyPath: string,
  mask: MaskerFn = maskerOrIdentity(undefined)
): Promise<string> {
  const { bucket, key } = this.parseS3LocationUrl(location, resourceType, logicalId, propertyPath);
  this.logger.debug(`Fetching ${propertyPath} for ${logicalId} from s3://${bucket}/${key}`);
  let body: string;
  try {
    const resp = await this.getS3Client().send(new GetObjectCommand({ Bucket: bucket, Key: key }));
    if (!resp.Body) {
      throw new Error(`object returned no body`);
    }
    body = await resp.Body.transformToString();
  } catch (error) {
    if (error instanceof ProvisioningError) throw error;
    const cause = error instanceof Error ? error : undefined;
    throw this.wrapCaughtError(
      mask,
      error,
      (text) =>
        new ProvisioningError(
          `Failed to fetch ${propertyPath} s3://${bucket}/${key} for ${logicalId}: ${text}`,
          resourceType,
          logicalId,
          undefined,
          cause
        )
    );
  }
  if (body.length === 0) {
    throw new ProvisioningError(
      `${propertyPath} object s3://${bucket}/${key} returned an empty body`,
      resourceType,
      logicalId
    );
  }
  return body;
}

function resolverTemplatePairs(properties: Record<string, unknown>): ReadonlyArray<{
  inline: unknown;
  s3Location: unknown;
  inlineKey: string;
  s3Key: string;
  member: 'requestMappingTemplate' | 'responseMappingTemplate' | 'code';
}> {
  return [
    {
      inline: properties['RequestMappingTemplate'],
      s3Location: properties['RequestMappingTemplateS3Location'],
      inlineKey: 'RequestMappingTemplate',
      s3Key: 'RequestMappingTemplateS3Location',
      member: 'requestMappingTemplate',
    },
    {
      inline: properties['ResponseMappingTemplate'],
      s3Location: properties['ResponseMappingTemplateS3Location'],
      inlineKey: 'ResponseMappingTemplate',
      s3Key: 'ResponseMappingTemplateS3Location',
      member: 'responseMappingTemplate',
    },
    {
      inline: properties['Code'],
      s3Location: properties['CodeS3Location'],
      inlineKey: 'Code',
      s3Key: 'CodeS3Location',
      member: 'code',
    },
  ];
}

/** The create pre-flight calls this, so every check made before the first AWS call belongs here. */
export function mapResolverConfigUntilFetch(
  this: AppSyncProvider,
  input: CreateResolverCommandInput | UpdateResolverCommandInput,
  resourceType: string,
  logicalId: string,
  properties: Record<string, unknown>,
  previousProperties: Record<string, unknown> | undefined,
  forUpdate: boolean,
  from = 0,
  warn: (message: string) => void = (message) => this.logger.warn(message)
): number {
  if (from === 0) {
    const effectiveKind =
      (properties['Kind'] as 'UNIT' | 'PIPELINE' | undefined) ??
      (previousProperties?.['Kind'] as 'UNIT' | 'PIPELINE' | undefined) ??
      'UNIT';

    if ((!forUpdate || effectiveKind === 'UNIT') && properties['DataSourceName'] !== undefined) {
      input.dataSourceName = properties['DataSourceName'] as string;
    }
    if (properties['Kind'] !== undefined) {
      input.kind = properties['Kind'] as 'UNIT' | 'PIPELINE';
    }
    if (
      (!forUpdate || effectiveKind === 'PIPELINE') &&
      properties['PipelineConfig'] !== undefined
    ) {
      const pipelineConfig = properties['PipelineConfig'] as Record<string, unknown>;
      input.pipelineConfig = {
        functions: pipelineConfig['Functions'] as string[] | undefined,
      };
    }
    if (properties['Runtime'] !== undefined) {
      const runtime = properties['Runtime'] as Record<string, unknown>;
      input.runtime = {
        name: runtime['Name'] as 'APPSYNC_JS',
        runtimeVersion: runtime['RuntimeVersion'] as string,
      };
    }
  }

  const pairs = resolverTemplatePairs(properties);
  for (let i = from; i < pairs.length; i++) {
    const { inline, s3Location, inlineKey, s3Key, member } = pairs[i]!;
    if (inline === undefined && s3Location !== undefined) {
      this.parseS3LocationUrl(s3Location, resourceType, logicalId, s3Key);
      return i;
    }
    if (inline !== undefined && s3Location !== undefined) {
      warn(
        `${resourceType} ${logicalId}: both ${inlineKey} and ${s3Key} are set — ` +
          `using the inline ${inlineKey} and ignoring ${s3Key} (CFn treats them as alternatives)`
      );
    }
    if (inline !== undefined) input[member] = inline as string;
  }

  const caching = this.toSdkCachingConfig(properties['CachingConfig'], logicalId);
  if (caching) input.cachingConfig = caching;
  const sync = this.toSdkSyncConfig(properties['SyncConfig'], logicalId);
  if (sync) input.syncConfig = sync;
  if (properties['MaxBatchSize'] !== undefined) {
    input.maxBatchSize = properties['MaxBatchSize'] as number;
  }
  if (properties['MetricsConfig'] !== undefined) {
    input.metricsConfig = properties['MetricsConfig'] as ResolverLevelMetricsConfig;
  }
  return -1;
}

/**
 * UpdateResolver replaces in full. Gate on Kind only for update; on create, let AWS reject a
 * crossed shape.
 */
export async function applyResolverConfig(
  this: AppSyncProvider,
  input: CreateResolverCommandInput | UpdateResolverCommandInput,
  resourceType: string,
  logicalId: string,
  properties: Record<string, unknown>,
  previousProperties?: Record<string, unknown>,
  forUpdate = false,
  mask: MaskerFn = maskerOrIdentity(undefined)
): Promise<void> {
  const pairs = resolverTemplatePairs(properties);
  let next = mapResolverConfigUntilFetch.call(
    this,
    input,
    resourceType,
    logicalId,
    properties,
    previousProperties,
    forUpdate
  );
  while (next >= 0) {
    const { s3Location, s3Key, member } = pairs[next]!;
    input[member] = await this.fetchS3LocationBody(
      s3Location,
      resourceType,
      logicalId,
      s3Key,
      mask
    );
    next = mapResolverConfigUntilFetch.call(
      this,
      input,
      resourceType,
      logicalId,
      properties,
      previousProperties,
      forUpdate,
      next + 1
    );
  }
}
