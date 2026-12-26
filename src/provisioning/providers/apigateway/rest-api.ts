import { isDeepStrictEqual } from 'node:util';
import type { ApiGatewayProvider } from '../apigateway-provider.js';
import {
  CreateRestApiCommand,
  DeleteRestApiCommand,
  GetRestApiCommand,
  GetRestApisCommand,
  ImportRestApiCommand,
  NotFoundException,
  PutRestApiCommand,
  TagResourceCommand,
  UpdateRestApiCommand,
  type ApiKeySourceType,
  type CreateRestApiCommandOutput,
  type EndpointAccessMode,
  type EndpointConfiguration,
  type EndpointType,
  type IpAddressType,
  type PatchOperation,
  type PutMode,
  type SecurityPolicy,
} from '@aws-sdk/client-api-gateway';
import { GetObjectCommand } from '@aws-sdk/client-s3';
import { getAwsClients } from '../../../utils/aws-clients.js';
import { CdkdError, ProvisioningError } from '../../../utils/error-handler.js';
import { safeMsg } from '../../../utils/display-safe.js';
import { stringifyValue } from '../../../utils/stringify.js';
import { describeAwsFailure } from '../../../utils/aws-failure-text.js';
import { derivePartitionAndUrlSuffix } from '../../../utils/aws-partition.js';
import { assertRegionMatch, type DeleteContext } from '../../region-check.js';
import { markNotGone } from '../../not-gone.js';
import { refuseMalformedDesiredTags } from '../../tag-list.js';
import type {
  CreateContext,
  ResourceCreateResult,
  ResourceImportInput,
  ResourceImportResult,
  ResourceNotFound,
  ResourceUpdateResult,
} from '../../../types/resource.js';
import { RESOURCE_NOT_FOUND } from '../../../types/resource.js';
import type { MaskedLogSinks, MaskerFn } from '../../masked-retry-logger.js';
import { onlySecretReferencesDiffer } from '../../secret-reference-immutable.js';
import { pasteableAwsCommand } from '../../replacement-protection-advice.js';
import { documentFromJsonString } from '../../json-document-member.js';
import { collectOrphanIds, reportPossibleOrphans } from '../orphan-report.js';
import {
  isInsideWindow,
  replayedSendWindow,
  type AmbiguousCreateWindow,
} from '../ambiguous-create.js';
import {
  binaryMediaTypesHeldAcrossPut,
  definitionBinaryMediaTypes,
  isJsonText,
  liveBinaryMediaTypesWithoutPut,
  restoredBinaryMediaTypes,
  warnLostHeldTypes,
} from './rest-api-held-binary-types.js';
import type { KeepMode } from './removal-restore.js';
import { sendRestApiPatch } from './rest-api-endpoint-change.js';
import {
  createRestApiLatch,
  restApisCreatedByThisProcess,
  ORPHAN_LIST_PAGE_SIZE,
} from './shared.js';

// CFn quirks: PutRestApi overwrite clears binaryMediaTypes and renames the API to the definition's
// title, so top-level props are re-applied.

/** `default` is `Mode` omitted: an `overwrite` put that keeps the held binary media types. */
type BodyPutMode = PutMode | 'default';

const BODY_KEYS = ['Body', 'BodyS3Location', 'Mode', 'FailOnWarnings', 'Parameters'] as const;

const SCALAR_FIELDS: ReadonlyArray<{ key: string; path: string }> = [
  { key: 'Name', path: '/name' },
  { key: 'Description', path: '/description' },
  { key: 'Version', path: '/version' },
  { key: 'MinimumCompressionSize', path: '/minimumCompressionSize' },
  { key: 'ApiKeySourceType', path: '/apiKeySource' },
  { key: 'DisableExecuteApiEndpoint', path: '/disableExecuteApiEndpoint' },
  { key: 'SecurityPolicy', path: '/securityPolicy' },
  { key: 'EndpointAccessMode', path: '/endpointAccessMode' },
];

function pointerSegment(value: string): string {
  return value.replace(/~/g, '~0').replace(/\//g, '~1');
}

function stringList(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  return value.filter((v): v is string => typeof v === 'string');
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

export function restApiPolicyString(policy: unknown): string | undefined {
  if (policy === undefined || policy === null) return undefined;
  return typeof policy === 'string' ? policy : JSON.stringify(policy);
}

/**
 * GetRestApi returns the policy with `"` and `/` backslash-escaped and `execute-api:/` resources
 * expanded to full ARNs.
 */
export function parseRestApiPolicy(
  raw: string | undefined,
  restApiId: string,
  recorded: unknown
): unknown {
  if (raw === undefined || raw === '') return undefined;
  let text = raw;
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    text = raw.replace(/\\(["\\/])/g, '$1');
    try {
      parsed = JSON.parse(text);
    } catch {
      return raw;
    }
  }
  const recordedText = restApiPolicyString(recorded);
  if (recordedText !== undefined && recordedText.includes('execute-api:/')) {
    const expanded = new RegExp(`arn:[a-z-]+:execute-api:[a-z0-9-]+:\\d{12}:${restApiId}/`, 'g');
    parsed = JSON.parse(JSON.stringify(parsed).replace(expanded, 'execute-api:/'));
  }
  return parsed;
}

export function restApiAsCfn(
  api: {
    id?: string | undefined;
    name?: string | undefined;
    description?: string | undefined;
    version?: string | undefined;
    binaryMediaTypes?: string[] | undefined;
    minimumCompressionSize?: number | undefined;
    apiKeySource?: string | undefined;
    endpointConfiguration?: EndpointConfiguration | undefined;
    policy?: string | undefined;
    disableExecuteApiEndpoint?: boolean | undefined;
    securityPolicy?: string | undefined;
    endpointAccessMode?: string | undefined;
  },
  recordedPolicy?: unknown
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  if (api.name !== undefined) out['Name'] = api.name;
  if (api.description !== undefined) out['Description'] = api.description;
  if (api.version !== undefined) out['Version'] = api.version;
  out['BinaryMediaTypes'] = api.binaryMediaTypes ? [...api.binaryMediaTypes] : [];
  if (api.minimumCompressionSize !== undefined) {
    out['MinimumCompressionSize'] = api.minimumCompressionSize;
  }
  if (api.apiKeySource !== undefined) out['ApiKeySourceType'] = api.apiKeySource;
  if (api.disableExecuteApiEndpoint !== undefined) {
    out['DisableExecuteApiEndpoint'] = api.disableExecuteApiEndpoint;
  }
  const policy = parseRestApiPolicy(api.policy, api.id ?? '', recordedPolicy);
  if (policy !== undefined) out['Policy'] = policy;
  if (api.endpointConfiguration !== undefined) {
    const ec: Record<string, unknown> = {};
    if (api.endpointConfiguration.types !== undefined) {
      ec['Types'] = [...api.endpointConfiguration.types];
    }
    if (api.endpointConfiguration.vpcEndpointIds !== undefined) {
      ec['VpcEndpointIds'] = [...api.endpointConfiguration.vpcEndpointIds];
    }
    if (api.endpointConfiguration.ipAddressType !== undefined) {
      ec['IpAddressType'] = api.endpointConfiguration.ipAddressType;
    }
    out['EndpointConfiguration'] = ec;
  }
  if (api.securityPolicy !== undefined) out['SecurityPolicy'] = api.securityPolicy;
  if (api.endpointAccessMode !== undefined) out['EndpointAccessMode'] = api.endpointAccessMode;
  return out;
}

function endpointType(config: unknown): string | undefined {
  return stringList(asRecord(config)?.['Types'])?.[0];
}

/**
 * Endpoint ops go last: the type change is async and API Gateway refuses another endpoint change
 * while it is in progress.
 */
export function restApiPatchOperations(
  desired: Record<string, unknown>,
  current: Record<string, unknown>,
  previous: Record<string, unknown>,
  bodyPutMode?: BodyPutMode,
  held: readonly string[] = [],
  restored: readonly string[] = []
): PatchOperation[] {
  const ops: PatchOperation[] = [];
  for (const { key, path } of SCALAR_FIELDS) {
    const next = desired[key];
    // CloudFormation leaves a removed scalar at its live value.
    if (next === undefined || next === null) continue;
    const value = stringifyValue(next);
    if (value !== (current[key] == null ? '' : stringifyValue(current[key]))) {
      ops.push({ op: 'replace', path, value });
    }
  }

  const nextPolicy = restApiPolicyString(desired['Policy']);
  if (nextPolicy !== undefined && nextPolicy !== restApiPolicyString(current['Policy'])) {
    ops.push({ op: 'replace', path: '/policy', value: nextPolicy });
  }

  // After an `overwrite` put or import only add types, as CloudFormation merges them; held types
  // return unless dropped, `restored` types always do.
  const targetTypes =
    stringList(desired['BinaryMediaTypes']) ??
    (previous['BinaryMediaTypes'] !== undefined ? [] : undefined);
  const live = new Set(stringList(current['BinaryMediaTypes']) ?? []);
  const target = new Set(targetTypes ?? []);
  const fromDefinition = definitionBinaryMediaTypes(desired['Body']);
  const restoredSet = new Set(restored);
  const dropped = new Set(
    bodyPutMode === 'overwrite'
      ? []
      : (stringList(previous['BinaryMediaTypes']) ?? []).filter(
          (t) => !target.has(t) && !fromDefinition.has(t) && !restoredSet.has(t)
        )
  );
  for (const t of bodyPutMode === 'default' ? [] : dropped) {
    if (live.has(t)) ops.push({ op: 'remove', path: `/binaryMediaTypes/${pointerSegment(t)}` });
  }
  for (const t of new Set([...held, ...restored, ...target])) {
    if (!live.has(t) && !dropped.has(t))
      ops.push({ op: 'add', path: `/binaryMediaTypes/${pointerSegment(t)}` });
  }

  const desiredEc = asRecord(desired['EndpointConfiguration']);
  const currentEc = asRecord(current['EndpointConfiguration']);
  const targetType =
    endpointType(desiredEc) ??
    (previous['EndpointConfiguration'] !== undefined ? 'EDGE' : undefined);
  const currentType = endpointType(currentEc) ?? 'EDGE';
  if (targetType !== undefined && targetType !== currentType) {
    ops.push({
      op: 'replace',
      path: `/endpointConfiguration/types/${currentType}`,
      value: targetType,
    });
  }
  if (desiredEc !== undefined) {
    const nextIds = stringList(desiredEc['VpcEndpointIds']);
    if (nextIds !== undefined || targetType === 'PRIVATE') {
      const live = new Set(stringList(currentEc?.['VpcEndpointIds']) ?? []);
      const target = new Set(nextIds ?? []);
      for (const id of target) {
        if (!live.has(id)) {
          ops.push({ op: 'add', path: '/endpointConfiguration/vpcEndpointIds', value: id });
        }
      }
      for (const id of live) {
        if (!target.has(id)) {
          ops.push({ op: 'remove', path: '/endpointConfiguration/vpcEndpointIds', value: id });
        }
      }
    }
    const ipType = desiredEc['IpAddressType'];
    if (typeof ipType === 'string' && ipType !== currentEc?.['IpAddressType']) {
      ops.push({ op: 'replace', path: '/endpointConfiguration/ipAddressType', value: ipType });
    }
  }
  return ops;
}

function declaresBody(properties: Record<string, unknown>): boolean {
  return properties['Body'] != null || properties['BodyS3Location'] != null;
}

/**
 * A difference only in `{{resolve:}}` references is no change; an `overwrite` put would delete
 * resources added outside the definition.
 */
export function restApiBodyChanged(
  desired: Record<string, unknown>,
  previous: Record<string, unknown>,
  maskSecrets?: MaskerFn
): boolean {
  if (!declaresBody(desired)) return false;
  return BODY_KEYS.some(
    (key) =>
      !isDeepStrictEqual(desired[key], previous[key]) &&
      !onlySecretReferencesDiffer(desired[key], previous[key], maskSecrets)
  );
}

function definitionTitle(body: Uint8Array): string | undefined {
  try {
    const info = asRecord(asRecord(JSON.parse(new TextDecoder().decode(body)))?.['info']);
    return typeof info?.['title'] === 'string' ? info['title'] : undefined;
  } catch {
    return undefined;
  }
}

export function bodyParameters(value: unknown): Record<string, string> | undefined {
  const record = asRecord(documentFromJsonString(value));
  if (record === undefined) return undefined;
  return Object.fromEntries(Object.entries(record).map(([k, v]) => [k, String(v)]));
}

export async function resolveRestApiBody(
  this: ApiGatewayProvider,
  logicalId: string,
  resourceType: string,
  properties: Record<string, unknown>,
  mask: MaskerFn,
  physicalId?: string
): Promise<Uint8Array | undefined> {
  const body = properties['Body'];
  if (body !== undefined && body !== null) {
    if (typeof body === 'string') return new TextEncoder().encode(body);
    if (typeof body === 'object') return new TextEncoder().encode(JSON.stringify(body));
    throw new ProvisioningError(
      `Body of ${resourceType} ${logicalId} must be an OpenAPI definition object or string`,
      resourceType,
      logicalId,
      physicalId
    );
  }
  const location = asRecord(properties['BodyS3Location']);
  if (properties['BodyS3Location'] == null) return undefined;
  const bucket = location?.['Bucket'];
  const key = location?.['Key'];
  if (typeof bucket !== 'string' || typeof key !== 'string' || !bucket || !key) {
    throw new ProvisioningError(
      `BodyS3Location of ${resourceType} ${logicalId} must name a Bucket and a Key`,
      resourceType,
      logicalId,
      physicalId
    );
  }
  const version = location?.['Version'];
  const etag = location?.['ETag'];
  const resp = await getAwsClients().s3.send(
    new GetObjectCommand({
      Bucket: bucket,
      Key: key,
      ...(typeof version === 'string' && version && { VersionId: version }),
      ...(typeof etag === 'string' && etag && { IfMatch: etag }),
    })
  );
  const bytes = resp.Body ? await resp.Body.transformToByteArray() : undefined;
  if (!bytes || bytes.length === 0) {
    throw new ProvisioningError(
      `BodyS3Location of ${resourceType} ${logicalId} (s3://${mask(bucket)}/${mask(key)}) holds no definition`,
      resourceType,
      logicalId,
      physicalId
    );
  }
  return bytes;
}

async function restApiArn(this: ApiGatewayProvider, restApiId: string): Promise<string> {
  const region = await this.apiGatewayClient.config.region();
  const { partition } = derivePartitionAndUrlSuffix(region);
  return `arn:${partition}:apigateway:${region}::/restapis/${restApiId}`;
}

export function createRestApiPreflight(
  logicalId: string,
  resourceType: string,
  properties: Record<string, unknown>,
  _context?: CreateContext
) {
  const name = typeof properties['Name'] === 'string' ? properties['Name'] : undefined;
  const cloneFrom =
    typeof properties['CloneFrom'] === 'string' ? properties['CloneFrom'] : undefined;
  const hasBody = declaresBody(properties);
  if (!name && (!hasBody || cloneFrom)) {
    throw new ProvisioningError(
      `Name is required for API Gateway RestApi ${logicalId} unless Body or BodyS3Location defines the API`,
      resourceType,
      logicalId
    );
  }
  const tags = refuseMalformedDesiredTags(properties['Tags'], resourceType, logicalId);
  return { name, cloneFrom, tags };
}

export async function createRestApi(
  this: ApiGatewayProvider,
  logicalId: string,
  resourceType: string,
  properties: Record<string, unknown>,
  log: MaskedLogSinks
): Promise<ResourceCreateResult> {
  log.debug(safeMsg`Creating API Gateway RestApi ${logicalId}`);
  const { name, cloneFrom, tags } = createRestApiPreflight(logicalId, resourceType, properties);

  let restApiId: string | undefined;
  try {
    const body = await resolveRestApiBody.call(
      this,
      logicalId,
      resourceType,
      properties,
      log.value
    );
    const createdName = body && !cloneFrom ? definitionTitle(body) : name;
    const desiredEc = asRecord(properties['EndpointConfiguration']);

    const reportOrphans = async (lookupWindow: AmbiguousCreateWindow): Promise<void> => {
      const aws = pasteableAwsCommand(log.mask);
      const regionArg = await this.orphanCommandRegionArg(aws);
      await reportPossibleOrphans(logicalId, lookupWindow, log, {
        action: body && !cloneFrom ? 'ImportRestApi' : 'CreateRestApi',
        listAction: 'GetRestApis',
        subject: createdName ? `a REST API named ${log.value(createdName)}` : 'a REST API',
        noun: 'REST API(s)',
        ...(createdName === undefined && {
          afterward:
            'The definition is not JSON, so its title could not be read: every REST API created in that window is listed, which can include another deploy or process. Creating a new one now.',
        }),
        list: () =>
          collectOrphanIds(
            async (position) => {
              const page = await this.apiGatewayClient.send(
                new GetRestApisCommand({
                  limit: ORPHAN_LIST_PAGE_SIZE,
                  ...(position && { position }),
                })
              );
              return { items: page.items ?? [], next: page.position };
            },
            (a) =>
              a.id &&
              (createdName === undefined || a.name === createdName) &&
              isInsideWindow(a.createdDate, lookupWindow) &&
              !restApisCreatedByThisProcess.has(a.id)
                ? a.id
                : undefined
          ),
        inspect: (id) => aws`aws apigateway get-rest-api --rest-api-id ${id}${regionArg}`.render(),
        remove: (id) =>
          aws`aws apigateway delete-rest-api --rest-api-id ${id}${regionArg}`.render(),
      });
    };
    const orphanWindow = createRestApiLatch.take(logicalId);
    if (orphanWindow !== undefined) {
      await reportOrphans(orphanWindow);
    }

    const createClient = await this.getCreateClient();
    const attemptStartMs = Date.now();
    let response: CreateRestApiCommandOutput;
    try {
      if (body && !cloneFrom) {
        const parameters = bodyParameters(properties['Parameters']) ?? {};
        const type = endpointType(desiredEc);
        if (type !== undefined && parameters['endpointConfigurationTypes'] === undefined) {
          parameters['endpointConfigurationTypes'] = type;
        }
        response = await createClient.send(
          new ImportRestApiCommand({
            body,
            failOnWarnings: properties['FailOnWarnings'] === true,
            ...(Object.keys(parameters).length > 0 && { parameters }),
          })
        );
      } else {
        response = await createClient.send(
          new CreateRestApiCommand({
            name,
            description: properties['Description'] as string | undefined,
            version: properties['Version'] as string | undefined,
            cloneFrom,
            binaryMediaTypes: stringList(properties['BinaryMediaTypes']),
            minimumCompressionSize: properties['MinimumCompressionSize'] as number | undefined,
            apiKeySource: properties['ApiKeySourceType'] as ApiKeySourceType | undefined,
            endpointConfiguration: desiredEc
              ? {
                  types: stringList(desiredEc['Types']) as EndpointType[] | undefined,
                  vpcEndpointIds: stringList(desiredEc['VpcEndpointIds']),
                  ipAddressType: desiredEc['IpAddressType'] as IpAddressType | undefined,
                }
              : undefined,
            policy: restApiPolicyString(properties['Policy']),
            tags:
              tags.length > 0 ? Object.fromEntries(tags.map((t) => [t.Key, t.Value])) : undefined,
            disableExecuteApiEndpoint: properties['DisableExecuteApiEndpoint'] as
              | boolean
              | undefined,
            securityPolicy: properties['SecurityPolicy'] as SecurityPolicy | undefined,
            endpointAccessMode: properties['EndpointAccessMode'] as EndpointAccessMode | undefined,
          })
        );
      }
    } catch (error) {
      createRestApiLatch.noteFailure(logicalId, error, attemptStartMs, orphanWindow);
      throw error;
    }

    if (!response.id) {
      throw new ProvisioningError(
        `API Gateway answered no id for RestApi ${logicalId}`,
        resourceType,
        logicalId
      );
    }
    restApiId = response.id;
    restApisCreatedByThisProcess.add(restApiId);
    const replayWindow = replayedSendWindow(response, attemptStartMs);
    if (replayWindow !== undefined) {
      await reportOrphans(replayWindow);
    }

    let rootResourceId = response.rootResourceId;
    if (body) {
      let live: Record<string, unknown> = restApiAsCfn(response, properties['Policy']);
      if (cloneFrom) {
        const put = await this.apiGatewayClient.send(
          new PutRestApiCommand({
            restApiId,
            mode: (properties['Mode'] as PutMode | undefined) ?? 'overwrite',
            failOnWarnings: properties['FailOnWarnings'] === true,
            parameters: bodyParameters(properties['Parameters']),
            body,
          })
        );
        live = restApiAsCfn(put, properties['Policy']);
        rootResourceId = put.rootResourceId ?? rootResourceId;
      }
      const patchOperations = restApiPatchOperations(
        properties,
        live,
        {},
        cloneFrom ? ((properties['Mode'] as PutMode | undefined) ?? 'overwrite') : 'overwrite'
      );
      if (patchOperations.length > 0) {
        await this.apiGatewayClient.send(new UpdateRestApiCommand({ restApiId, patchOperations }));
      }
      if (tags.length > 0 && !cloneFrom) {
        await this.apiGatewayClient.send(
          new TagResourceCommand({
            resourceArn: await restApiArn.call(this, restApiId),
            tags: Object.fromEntries(tags.map((t) => [t.Key, t.Value])),
          })
        );
      }
    }
    if (rootResourceId === undefined) {
      rootResourceId = (await this.apiGatewayClient.send(new GetRestApiCommand({ restApiId })))
        .rootResourceId;
    }

    log.debug(safeMsg`Successfully created API Gateway RestApi ${logicalId}: ${restApiId}`);
    return {
      physicalId: restApiId,
      attributes: {
        RestApiId: restApiId,
        ...(rootResourceId !== undefined ? { RootResourceId: rootResourceId } : {}),
      },
    };
  } catch (error) {
    if (error instanceof CdkdError && restApiId === undefined) throw error;
    const cause = error instanceof Error ? error : undefined;
    const survivor =
      restApiId === undefined ? '' : await retireFailedRestApi.call(this, restApiId, log);
    throw this.wrapMaskedError(
      log.mask,
      error,
      (text) =>
        new ProvisioningError(
          `Failed to create API Gateway RestApi ${logicalId}: ${text}${survivor}`,
          resourceType,
          logicalId,
          undefined,
          cause
        )
    );
  }
}

/** Deleting here is safe only because this call just created the API and no state records its id. */
async function retireFailedRestApi(
  this: ApiGatewayProvider,
  restApiId: string,
  log: MaskedLogSinks
): Promise<string> {
  try {
    await this.apiGatewayClient.send(new DeleteRestApiCommand({ restApiId }));
    log.debug(safeMsg`Deleted REST API ${restApiId} left by the failed create`);
    return '';
  } catch (cleanupError) {
    if (cleanupError instanceof NotFoundException) return '';
    const aws = pasteableAwsCommand(log.mask);
    const regionArg = await this.orphanCommandRegionArg(aws);
    return (
      ` The REST API ${restApiId} it created could not be deleted ` +
      `(${describeAwsFailure(cleanupError).summary}); delete it with: ` +
      aws`aws apigateway delete-rest-api --rest-api-id ${restApiId}${regionArg}`.render()
    );
  }
}

export async function updateRestApi(
  this: ApiGatewayProvider,
  logicalId: string,
  physicalId: string,
  resourceType: string,
  properties: Record<string, unknown>,
  previousProperties: Record<string, unknown>,
  log: MaskedLogSinks,
  changedProperties?: ReadonlySet<string>,
  noEchoOnlyChanged?: ReadonlySet<string>,
  keptNoEchoOnly?: (propertyName: string) => void,
  keep: KeepMode = { kind: 'template' }
): Promise<ResourceUpdateResult> {
  refuseMalformedDesiredTags(properties['Tags'], resourceType, logicalId, physicalId);
  try {
    let current = previousProperties;
    let bodyPutMode: BodyPutMode | undefined;
    let held: string[] = [];
    let rootResourceId: string | undefined;
    // Prefer the engine's `changedProperties`: comparing redacted records cannot see a re-pointed
    // `{{resolve:}}` or a new secret version.
    let bodyChanged =
      changedProperties !== undefined
        ? declaresBody(properties) && BODY_KEYS.some((key) => changedProperties.has(key))
        : restApiBodyChanged(properties, previousProperties, log.mask);
    // A NoEcho-only body change is unverifiable; skip it, since an `overwrite` put deletes
    // resources declared outside the definition.
    if (bodyChanged && changedProperties !== undefined && noEchoOnlyChanged !== undefined) {
      const named = BODY_KEYS.filter((key) => changedProperties.has(key));
      if (named.length > 0 && named.every((key) => noEchoOnlyChanged.has(key))) {
        bodyChanged = false;
        for (const key of named) keptNoEchoOnly?.(key);
        log.warn(
          safeMsg`${logicalId} (${resourceType}): its Body embeds a NoEcho parameter value that cdkd could not compare with the value it last sent, so the OpenAPI definition is not put again, and a change to that value alone is NOT applied by this deploy. cdkd compares it once a deploy can create, or call kms:GenerateMac on, the key alias/cdkd-noecho-mac, the Body reads nothing but NoEcho parameters and literals, and a put has recorded the value's MAC. To apply a change now, change a part of the Body that is not masked (its description or a version field, for example) in the same deploy.`
        );
      }
    }
    if (bodyChanged) {
      const body = await resolveRestApiBody.call(
        this,
        logicalId,
        resourceType,
        properties,
        log.value,
        physicalId
      );
      const declaredMode = properties['Mode'] as PutMode | undefined;
      if (declaredMode === undefined) {
        held = await binaryMediaTypesHeldAcrossPut.call(
          this,
          physicalId,
          properties,
          keep,
          `${logicalId} (${resourceType})`
        );
      }
      const put = await this.apiGatewayClient.send(
        new PutRestApiCommand({
          restApiId: physicalId,
          mode: (properties['Mode'] as PutMode | undefined) ?? 'overwrite',
          failOnWarnings: properties['FailOnWarnings'] === true,
          parameters: bodyParameters(properties['Parameters']),
          body: body!,
        })
      );
      log.debug(
        safeMsg`Put the OpenAPI definition of API Gateway RestApi ${logicalId}: ${physicalId}`
      );
      current = restApiAsCfn(put, properties['Policy']);
      bodyPutMode = declaredMode ?? 'default';
      rootResourceId = put.rootResourceId;
    }

    const restored = restoredBinaryMediaTypes(properties, keep) ?? [];
    if (bodyPutMode === undefined) {
      const live = await liveBinaryMediaTypesWithoutPut.call(
        this,
        physicalId,
        properties,
        previousProperties,
        restored
      );
      if (live !== undefined) current = { ...current, BinaryMediaTypes: live };
    }
    const patchOperations = restApiPatchOperations(
      properties,
      current,
      previousProperties,
      bodyPutMode,
      held,
      restored
    );
    const applyTags = async (): Promise<void> => {
      const arn = await restApiArn.call(this, physicalId);
      await this.applyTagDiff(
        arn,
        resourceType,
        logicalId,
        previousProperties['Tags'],
        properties['Tags'],
        log,
        arn
      );
    };
    let tagsApplied = false;
    let tagError: unknown;
    if (patchOperations.length > 0) {
      let unsent: readonly PatchOperation[] = patchOperations;
      try {
        await sendRestApiPatch({
          logicalId,
          resourceType,
          physicalId,
          operations: patchOperations,
          restoring: keep.kind !== 'template',
          send: (operations) =>
            this.apiGatewayClient.send(
              new UpdateRestApiCommand({ restApiId: physicalId, patchOperations: operations })
            ),
          restoreRest: async (left) => {
            unsent = left;
            tagsApplied = true;
            // Refused tags must not stop the endpoint change behind them.
            await applyTags().catch((error: unknown) => {
              tagError = error;
            });
          },
          sleep: (ms) => this.sleep(ms),
          warn: (message) => log.warn(message),
        });
      } catch (error) {
        warnLostHeldTypes(log, `${logicalId} (${resourceType})`, physicalId, held, unsent);
        if (tagError !== undefined) {
          const { summary, detail } = describeAwsFailure(tagError);
          log.warn(safeMsg`${logicalId} (${resourceType}): the tags were not restored: ${summary}`);
          log.debug(safeMsg`${logicalId}: the tag failure: ${detail}`);
        }
        throw error;
      }
      log.debug(
        safeMsg`Updated API Gateway RestApi ${logicalId} (${patchOperations.length} patch ops)`
      );
    }

    if (tagError !== undefined) throw tagError;
    if (!tagsApplied) await applyTags();

    return {
      physicalId,
      wasReplaced: false,
      ...(rootResourceId !== undefined
        ? { attributes: { RestApiId: physicalId, RootResourceId: rootResourceId } }
        : {}),
    };
  } catch (error) {
    if (error instanceof CdkdError) throw error;
    const cause = error instanceof Error ? error : undefined;
    throw this.wrapMaskedError(
      log.mask,
      error,
      (text) =>
        new ProvisioningError(
          `Failed to update API Gateway RestApi ${logicalId}: ${text}`,
          resourceType,
          logicalId,
          physicalId,
          cause
        )
    );
  }
}

export async function deleteRestApi(
  this: ApiGatewayProvider,
  logicalId: string,
  physicalId: string,
  resourceType: string,
  context?: DeleteContext
): Promise<void> {
  this.logger.debug(safeMsg`Deleting API Gateway RestApi ${logicalId}: ${physicalId}`);
  try {
    await this.apiGatewayClient.send(new DeleteRestApiCommand({ restApiId: physicalId }));
    this.logger.debug(safeMsg`Successfully deleted API Gateway RestApi ${logicalId}`);
  } catch (error) {
    if (error instanceof NotFoundException) {
      const clientRegion = await this.apiGatewayClient.config.region();
      assertRegionMatch(clientRegion, context?.expectedRegion, resourceType, logicalId, physicalId);
      this.logger.debug(
        safeMsg`API Gateway RestApi ${physicalId} does not exist, skipping deletion`
      );
      return;
    }
    const cause = error instanceof Error ? error : undefined;
    const thrown = this.wrapMaskedError(
      context?.maskSecrets ?? ((text) => text),
      error,
      (text) =>
        new ProvisioningError(
          `Failed to delete API Gateway RestApi ${logicalId}: ${text}`,
          resourceType,
          logicalId,
          physicalId,
          cause
        )
    );
    // Only the typed not-found means already gone; a wrapped error naming NotFound must be marked
    // not-gone.
    throw error instanceof Error && error.name.includes('NotFound') ? markNotGone(thrown) : thrown;
  }
}

export async function getRestApiAttribute(
  this: ApiGatewayProvider,
  physicalId: string,
  attributeName: string
): Promise<unknown> {
  if (attributeName === 'RestApiId') return physicalId;
  if (attributeName === 'RootResourceId') {
    const resp = await this.apiGatewayClient.send(new GetRestApiCommand({ restApiId: physicalId }));
    return resp.rootResourceId;
  }
  return undefined;
}

export async function readCurrentStateRestApi(
  this: ApiGatewayProvider,
  physicalId: string,
  properties?: Record<string, unknown>
): Promise<Record<string, unknown> | ResourceNotFound | undefined> {
  try {
    const resp = await this.apiGatewayClient.send(new GetRestApiCommand({ restApiId: physicalId }));
    const result = restApiAsCfn(resp, properties?.['Policy']);
    // Binary media types merged in from the definition are not drift unless the template declares
    // them too.
    const fromDefinition = definitionBinaryMediaTypes(properties?.['Body']);
    const declared = new Set(stringList(properties?.['BinaryMediaTypes']) ?? []);
    const unreadable =
      properties?.['BodyS3Location'] != null ||
      (typeof properties?.['Body'] === 'string' && !isJsonText(properties['Body']));
    result['BinaryMediaTypes'] = (result['BinaryMediaTypes'] as string[]).filter((t) =>
      unreadable ? declared.has(t) : !fromDefinition.has(t) || declared.has(t)
    );
    result['Tags'] = Object.entries(resp.tags ?? {})
      .filter(([key]) => !key.startsWith('aws:'))
      .map(([Key, Value]) => ({ Key, Value }));
    return result;
  } catch (err) {
    if (err instanceof NotFoundException) return RESOURCE_NOT_FOUND;
    throw err;
  }
}

export const REST_API_WRITE_ONLY_PATHS: readonly string[] = [
  'Body',
  'BodyS3Location',
  'CloneFrom',
  'FailOnWarnings',
  'Mode',
  'Parameters',
];

/**
 * Import is explicit-only: REST API names are not unique and AWS refuses `aws:`-prefixed tag
 * writes.
 */
export async function importRestApi(
  this: ApiGatewayProvider,
  input: ResourceImportInput
): Promise<ResourceImportResult | null> {
  if (!input.knownPhysicalId) return null;
  try {
    const resp = await this.apiGatewayClient.send(
      new GetRestApiCommand({ restApiId: input.knownPhysicalId })
    );
    return {
      physicalId: input.knownPhysicalId,
      attributes: {
        RestApiId: input.knownPhysicalId,
        ...(resp.rootResourceId !== undefined ? { RootResourceId: resp.rootResourceId } : {}),
      },
    };
  } catch (err) {
    if (err instanceof NotFoundException) return null;
    throw err;
  }
}
