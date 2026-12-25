import { isDeepStrictEqual } from 'node:util';
import {
  PutIntegrationCommand,
  PutIntegrationResponseCommand,
  PutMethodResponseCommand,
  DeleteIntegrationCommand,
  DeleteIntegrationResponseCommand,
  DeleteMethodResponseCommand,
} from '@aws-sdk/client-api-gateway';
import type { CanarySettings } from '@aws-sdk/client-api-gateway';
import type { CompositeIdFormat } from '../../composite-id.js';
import type { CreateContext, UpdateContext } from '../../../types/resource.js';
import {
  createMaskedLogSinks,
  withDerivedNameMasks,
  type MaskedLogSinks,
} from '../../masked-retry-logger.js';
import { AmbiguousCreateLatch, RecentIdSet } from '../ambiguous-create.js';
import { withCfnMethodChildShape } from './method-cfn-shape.js';

/** Module-scoped: a provider instance is per registry, and one process can build several. */
export const createAuthorizerLatch = new AmbiguousCreateLatch('apigateway:CreateAuthorizer');

export const createDeploymentLatch = new AmbiguousCreateLatch('apigateway:CreateDeployment');

export const createRestApiLatch = new AmbiguousCreateLatch('apigateway:CreateRestApi');

/** Child ids are unique only inside their REST API, so key by `(restApiId, id)`. */
export const authorizersCreatedByThisProcess = new RecentIdSet();

export const deploymentsCreatedByThisProcess = new RecentIdSet();

export const restApisCreatedByThisProcess = new RecentIdSet();

export const ORPHAN_LIST_PAGE_SIZE = 500;

export function resetApiGatewayCreateRetryStateForTests(): void {
  createAuthorizerLatch.resetForTests();
  createDeploymentLatch.resetForTests();
  authorizersCreatedByThisProcess.resetForTests();
  deploymentsCreatedByThisProcess.resetForTests();
  createRestApiLatch.resetForTests();
  restApisCreatedByThisProcess.resetForTests();
}

export const APIGW_METHOD_ID_FORMAT: CompositeIdFormat = {
  label: 'API Gateway Method',
  segments: ['restApiId', 'resourceId', 'httpMethod'],
};

export const REST_API_ID_ADDRESSED_TYPES: ReadonlySet<string> = new Set([
  'AWS::ApiGateway::Authorizer',
  'AWS::ApiGateway::Resource',
  'AWS::ApiGateway::Deployment',
  'AWS::ApiGateway::Stage',
]);

/**
 * Mask a secret-derived StageName: state may hold only `{{resolve:` or `***` while the old
 * plaintext stays the physical id.
 */
export function stageSinks(
  logger: { debug(message: string): void; warn(message: string): void },
  context: CreateContext | UpdateContext | undefined,
  pairs: ReadonlyArray<readonly [raw: unknown, name: string | undefined]>
): MaskedLogSinks {
  return withDerivedNameMasks(logger, createMaskedLogSinks(logger, context?.maskSecrets), pairs);
}

export interface CfnStageAccessLogSetting {
  DestinationArn?: string;
  Format?: string;
}

export interface CfnStageCanarySetting {
  PercentTraffic?: number;
  DeploymentId?: string;
  StageVariableOverrides?: Record<string, string>;
  UseStageCache?: boolean;
}

/** `ConflictException` also covers concurrent modification, so the message decides. */
export function isMethodAlreadyExists(error: unknown): boolean {
  return (
    error instanceof Error &&
    error.name === 'ConflictException' &&
    /already exists/i.test(error.message)
  );
}

export function isPlainObjectBlock(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** UpdateStage rejects the `:*` suffix of a log-group Arn; CloudFormation accepts and strips it. */
export function normalizeAccessLogDestinationArn(arn: string): string {
  return arn.endsWith(':*') ? arn.slice(0, -2) : arn;
}

/** CloudFormation creates no canary for a block that sets nothing. */
export function isEmptyCanarySetting(setting: CfnStageCanarySetting): boolean {
  return (
    setting.PercentTraffic === undefined &&
    setting.DeploymentId === undefined &&
    setting.UseStageCache === undefined &&
    Object.keys(setting.StageVariableOverrides ?? {}).length === 0
  );
}

/**
 * CreateStage refuses a canary without `DeploymentId`; CloudFormation fills the stage's own. Fill
 * only the request, not the record.
 */
export function toSdkCanarySettings(
  setting: CfnStageCanarySetting | undefined,
  stageDeploymentId: string
): CanarySettings | undefined {
  if (setting == null || isEmptyCanarySetting(setting)) return undefined;
  return {
    percentTraffic: setting.PercentTraffic,
    deploymentId: setting.DeploymentId ?? stageDeploymentId,
    stageVariableOverrides: setting.StageVariableOverrides,
    useStageCache: setting.UseStageCache,
  };
}

export interface CfnStageMethodSetting {
  ResourcePath?: string;
  HttpMethod?: string;
  ThrottlingRateLimit?: number;
  ThrottlingBurstLimit?: number;
  MetricsEnabled?: boolean;
  LoggingLevel?: string;
  DataTraceEnabled?: boolean;
  CachingEnabled?: boolean;
  CacheTtlInSeconds?: number;
  CacheDataEncrypted?: boolean;
  RequireAuthorizationForCacheControl?: boolean;
  UnauthorizedCacheControlHeaderStrategy?: string;
}

export const METHOD_SETTING_PATCH_FIELDS: ReadonlyArray<{
  cfnKey: keyof CfnStageMethodSetting;
  patchSuffix: string;
  responseKey: string;
}> = [
  {
    cfnKey: 'ThrottlingRateLimit',
    patchSuffix: 'throttling/rateLimit',
    responseKey: 'throttlingRateLimit',
  },
  {
    cfnKey: 'ThrottlingBurstLimit',
    patchSuffix: 'throttling/burstLimit',
    responseKey: 'throttlingBurstLimit',
  },
  { cfnKey: 'MetricsEnabled', patchSuffix: 'metrics/enabled', responseKey: 'metricsEnabled' },
  { cfnKey: 'LoggingLevel', patchSuffix: 'logging/loglevel', responseKey: 'loggingLevel' },
  { cfnKey: 'DataTraceEnabled', patchSuffix: 'logging/dataTrace', responseKey: 'dataTraceEnabled' },
  { cfnKey: 'CachingEnabled', patchSuffix: 'caching/enabled', responseKey: 'cachingEnabled' },
  {
    cfnKey: 'CacheTtlInSeconds',
    patchSuffix: 'caching/ttlInSeconds',
    responseKey: 'cacheTtlInSeconds',
  },
  {
    cfnKey: 'CacheDataEncrypted',
    patchSuffix: 'caching/dataEncrypted',
    responseKey: 'cacheDataEncrypted',
  },
  {
    cfnKey: 'RequireAuthorizationForCacheControl',
    patchSuffix: 'caching/requireAuthorizationForCacheControl',
    responseKey: 'requireAuthorizationForCacheControl',
  },
  {
    cfnKey: 'UnauthorizedCacheControlHeaderStrategy',
    patchSuffix: 'caching/unauthorizedCacheControlHeaderStrategy',
    responseKey: 'unauthorizedCacheControlHeaderStrategy',
  },
];

export function methodSettingKey(setting: CfnStageMethodSetting): string {
  const resourcePath = setting.ResourcePath ?? '/*';
  const httpMethod = setting.HttpMethod ?? '*';
  // API Gateway keys the root path `/` as `~1`; plain slash stripping yields an invalid `//GET`.
  const escaped = resourcePath === '/' ? '~1' : resourcePath.replace(/^\//, '');
  return `${escaped}/${httpMethod}`;
}

/** API Gateway keys a path with `~1` for each `/`; a template may spell it either way. */
export function sameMethodSettingKey(key: string): string {
  return key.replace(/~1/g, '/').replace(/^\/+/, '');
}

/** The entry `methodSettingKey` maps back to `key`. */
export function methodSettingOf(
  key: string,
  live: Readonly<Record<string, unknown>>
): CfnStageMethodSetting {
  const cut = key.lastIndexOf('/');
  const path = key.slice(0, cut);
  const entry: Record<string, unknown> = {
    ResourcePath: path === '~1' ? '/' : `/${path}`,
    HttpMethod: key.slice(cut + 1),
  };
  for (const { cfnKey, responseKey } of METHOD_SETTING_PATCH_FIELDS) {
    if (live[responseKey] !== undefined) entry[cfnKey] = live[responseKey];
  }
  return entry as CfnStageMethodSetting;
}

/**
 * With `keepDroppedFields`, send nothing for a dropped field, as CFn does. Otherwise remove the
 * whole key, then re-set fields: field-level `remove` is rejected.
 */
export function buildMethodSettingsPatchOps(
  previous: CfnStageMethodSetting[] | undefined,
  next: CfnStageMethodSetting[] | undefined,
  keepDroppedFields = false
): Array<{ op: 'replace' | 'remove'; path: string; value?: string }> {
  const ops: Array<{ op: 'replace' | 'remove'; path: string; value?: string }> = [];
  const prevByKey = new Map((previous ?? []).map((s) => [methodSettingKey(s), s]));
  const nextByKey = new Map((next ?? []).map((s) => [methodSettingKey(s), s]));

  for (const key of prevByKey.keys()) {
    if (!nextByKey.has(key)) {
      ops.push({ op: 'remove', path: `/${key}` });
    }
  }

  for (const [key, setting] of nextByKey) {
    const prevSetting = prevByKey.get(key);
    const fieldDropped =
      !keepDroppedFields &&
      prevSetting !== undefined &&
      METHOD_SETTING_PATCH_FIELDS.some(
        ({ cfnKey }) => prevSetting[cfnKey] !== undefined && setting[cfnKey] === undefined
      );
    if (fieldDropped) {
      ops.push({ op: 'remove', path: `/${key}` });
    }
    for (const { cfnKey, patchSuffix } of METHOD_SETTING_PATCH_FIELDS) {
      const nextValue = setting[cfnKey];
      const prevValue = fieldDropped ? undefined : prevSetting?.[cfnKey];
      if (nextValue !== undefined && String(nextValue) !== String(prevValue ?? '')) {
        ops.push({ op: 'replace', path: `/${key}/${patchSuffix}`, value: String(nextValue) });
      }
    }
  }

  return ops;
}

export function appendMapPatchOps(
  ops: Array<{ op: 'replace' | 'add' | 'remove'; path: string; value?: string }>,
  basePath: string,
  next: Record<string, unknown>,
  prev: Record<string, unknown>
): void {
  const escape = (k: string): string => k.replace(/~/g, '~0').replace(/\//g, '~1');

  for (const [key, val] of Object.entries(next)) {
    const path = `${basePath}/${escape(key)}`;
    const stringValue = String(val);
    if (!Object.hasOwn(prev, key)) {
      ops.push({ op: 'add', path, value: stringValue });
    } else if (String(prev[key]) !== stringValue) {
      ops.push({ op: 'replace', path, value: stringValue });
    }
  }

  for (const key of Object.keys(prev)) {
    if (!Object.hasOwn(next, key)) {
      ops.push({ op: 'remove', path: `${basePath}/${escape(key)}` });
    }
  }
}

/**
 * These lists take only per-element add/remove on the list path; removing an absent element fails
 * the whole call.
 */
export function listPatchOps(
  path: string,
  next: readonly string[] | undefined,
  prev: readonly string[] | undefined,
  options: { asSet?: boolean; removeEveryPrevOccurrence?: boolean } = {}
): {
  adds: Array<{ op: 'add'; path: string; value: string }>;
  removes: Array<{ op: 'remove'; path: string; value: string }>;
} {
  if (options.asSet) {
    const nextSet = new Set(next ?? []);
    const prevSet = new Set(prev ?? []);
    const dropped = options.removeEveryPrevOccurrence ? (prev ?? []) : [...prevSet];
    return {
      adds: [...nextSet]
        .filter((v) => !prevSet.has(v))
        .map((value) => ({ op: 'add', path, value })),
      removes: dropped
        .filter((v) => !nextSet.has(v))
        .map((value) => ({ op: 'remove', path, value })),
    };
  }
  const remaining = new Map<string, number>();
  for (const value of prev ?? []) remaining.set(value, (remaining.get(value) ?? 0) + 1);
  const adds: Array<{ op: 'add'; path: string; value: string }> = [];
  for (const value of next ?? []) {
    const count = remaining.get(value) ?? 0;
    if (count > 0) remaining.set(value, count - 1);
    else adds.push({ op: 'add', path, value });
  }
  const removes: Array<{ op: 'remove'; path: string; value: string }> = [];
  for (const [value, count] of remaining) {
    for (let i = 0; i < count; i++) removes.push({ op: 'remove', path, value });
  }
  return { adds, removes };
}

export interface MethodAddress {
  restApiId: string;
  resourceId: string;
  httpMethod: string;
}

export function putIntegrationInput(
  ids: MethodAddress,
  integration: Record<string, unknown>
): ConstructorParameters<typeof PutIntegrationCommand>[0] {
  // PutIntegration replaces the whole integration; send empty maps/lists as absent so a revert
  // never sends read-back placeholders.
  const nonEmpty = <T>(value: T): T | undefined =>
    value !== null &&
    typeof value === 'object' &&
    Object.keys(value as Record<string, unknown>).length === 0
      ? undefined
      : value;
  return {
    ...ids,
    // eslint-disable-next-line @typescript-eslint/no-explicit-any, @typescript-eslint/no-unsafe-assignment
    type: integration['Type'] as any,
    integrationHttpMethod: integration['IntegrationHttpMethod'] as string | undefined,
    uri: integration['Uri'] as string | undefined,
    // eslint-disable-next-line @typescript-eslint/no-explicit-any, @typescript-eslint/no-unsafe-assignment
    connectionType: integration['ConnectionType'] as any,
    connectionId: integration['ConnectionId'] as string | undefined,
    credentials: integration['Credentials'] as string | undefined,
    requestParameters: nonEmpty(
      integration['RequestParameters'] as Record<string, string> | undefined
    ),
    requestTemplates: nonEmpty(
      integration['RequestTemplates'] as Record<string, string> | undefined
    ),
    passthroughBehavior: integration['PassthroughBehavior'] as string | undefined,
    // eslint-disable-next-line @typescript-eslint/no-explicit-any, @typescript-eslint/no-unsafe-assignment
    contentHandling: integration['ContentHandling'] as any,
    timeoutInMillis: integration['TimeoutInMillis'] as number | undefined,
    cacheNamespace: integration['CacheNamespace'] as string | undefined,
    cacheKeyParameters: nonEmpty(integration['CacheKeyParameters'] as string[] | undefined),
    tlsConfig: integration['TlsConfig']
      ? {
          insecureSkipVerification: (integration['TlsConfig'] as Record<string, unknown>)[
            'InsecureSkipVerification'
          ] as boolean | undefined,
        }
      : undefined,
    // eslint-disable-next-line @typescript-eslint/no-explicit-any, @typescript-eslint/no-unsafe-assignment
    responseTransferMode: integration['ResponseTransferMode'] as any,
    integrationTarget: integration['IntegrationTarget'] as string | undefined,
  };
}

export function putMethodResponseInput(
  ids: MethodAddress,
  resp: Record<string, unknown>
): ConstructorParameters<typeof PutMethodResponseCommand>[0] {
  return {
    ...ids,
    statusCode: String(resp['StatusCode']),
    responseModels: resp['ResponseModels'] as Record<string, string> | undefined,
    responseParameters: resp['ResponseParameters'] as Record<string, boolean> | undefined,
  };
}

export function putIntegrationResponseInput(
  ids: MethodAddress,
  ir: Record<string, unknown>
): ConstructorParameters<typeof PutIntegrationResponseCommand>[0] {
  return {
    ...ids,
    statusCode: String(ir['StatusCode']),
    selectionPattern: ir['SelectionPattern'] as string | undefined,
    responseParameters: ir['ResponseParameters'] as Record<string, string> | undefined,
    responseTemplates: ir['ResponseTemplates'] as Record<string, string> | undefined,
    // eslint-disable-next-line @typescript-eslint/no-explicit-any, @typescript-eslint/no-unsafe-assignment
    contentHandling: ir['ContentHandling'] as any,
  };
}

export type MethodChildCall =
  | {
      kind: 'delete';
      command:
        | DeleteIntegrationCommand
        | DeleteIntegrationResponseCommand
        | DeleteMethodResponseCommand;
    }
  | {
      kind: 'put';
      command: PutIntegrationCommand | PutIntegrationResponseCommand | PutMethodResponseCommand;
    };

export function isCfnMethodChildShape(props: Record<string, unknown>): boolean {
  const integration = integrationBlock(props['Integration']);
  if (integration !== undefined && !('Type' in integration)) return false;
  // An unconverted response map would read as an empty list and delete every live integration
  // response.
  const integrationResponses = integration?.['IntegrationResponses'];
  if (integrationResponses !== undefined && !Array.isArray(integrationResponses)) return false;
  const responses = props['MethodResponses'];
  return responses === undefined || Array.isArray(responses);
}

export function responsesByStatus(value: unknown): Map<string, Record<string, unknown>> {
  const out = new Map<string, Record<string, unknown>>();
  if (!Array.isArray(value)) return out;
  for (const entry of value) {
    if (entry !== null && typeof entry === 'object' && !Array.isArray(entry)) {
      const record = entry as Record<string, unknown>;
      out.set(String(record['StatusCode']), record);
    }
  }
  return out;
}

/**
 * `{}` means no integration: `readCurrentState` emits it, and putting it would send an integration
 * with no type.
 */
export function integrationBlock(value: unknown): Record<string, unknown> | undefined {
  return value !== null &&
    typeof value === 'object' &&
    !Array.isArray(value) &&
    Object.keys(value).length > 0
    ? (value as Record<string, unknown>)
    : undefined;
}

/**
 * PutIntegration drops all integration responses, PutMethodResponse refuses an existing code, and
 * method responses must precede integration ones.
 */
export function methodChildCalls(
  ids: MethodAddress,
  desiredIn: Record<string, unknown>,
  previousIn: Record<string, unknown>
): MethodChildCall[] {
  // A revert side may be in an older SDK shape; convert to CFn shape, and leave a side in neither
  // shape alone.
  const desired = withCfnMethodChildShape(desiredIn);
  const previous = withCfnMethodChildShape(previousIn);
  if (!isCfnMethodChildShape(desired) || !isCfnMethodChildShape(previous)) return [];
  const newInt = integrationBlock(desired['Integration']);
  const oldInt = integrationBlock(previous['Integration']);
  const newMr = responsesByStatus(desired['MethodResponses']);
  const oldMr = responsesByStatus(previous['MethodResponses']);
  const newIr = responsesByStatus(newInt?.['IntegrationResponses']);
  const oldIr = responsesByStatus(oldInt?.['IntegrationResponses']);
  const withoutResponses = (b: Record<string, unknown> | undefined): unknown => {
    if (b === undefined) return undefined;
    const { IntegrationResponses: _dropped, ...rest } = b;
    return rest;
  };
  // Compare structurally: revert bags hold null-prototype objects that `isDeepStrictEqual` tells
  // apart from plain ones.
  const plain = (v: unknown): unknown =>
    Array.isArray(v)
      ? v.map(plain)
      : v !== null && typeof v === 'object'
        ? Object.fromEntries(
            Object.entries(v)
              .filter(([, m]) => m !== undefined)
              .map(([k, m]) => [k, plain(m)])
          )
        : v;
  const same = (a: unknown, b: unknown): boolean => isDeepStrictEqual(plain(a), plain(b));
  const integrationChanged = !same(withoutResponses(newInt), withoutResponses(oldInt));
  const mrGoing = [...oldMr.keys()].filter(
    (code) => !newMr.has(code) || !same(newMr.get(code), oldMr.get(code))
  );
  const mrComing = [...newMr.keys()].filter(
    (code) => !oldMr.has(code) || !same(newMr.get(code), oldMr.get(code))
  );

  const calls: MethodChildCall[] = [];
  const liveIr = new Map(oldInt === undefined ? [] : oldIr);
  if (oldInt !== undefined && newInt === undefined) {
    calls.push({ kind: 'delete', command: new DeleteIntegrationCommand(ids) });
    liveIr.clear();
  } else if (oldInt !== undefined) {
    for (const code of oldIr.keys()) {
      if (!newIr.has(code) || mrGoing.includes(code)) {
        calls.push({
          kind: 'delete',
          command: new DeleteIntegrationResponseCommand({ ...ids, statusCode: code }),
        });
        liveIr.delete(code);
      }
    }
  }
  for (const code of mrGoing) {
    calls.push({
      kind: 'delete',
      command: new DeleteMethodResponseCommand({ ...ids, statusCode: code }),
    });
  }
  for (const code of mrComing) {
    calls.push({
      kind: 'put',
      command: new PutMethodResponseCommand(putMethodResponseInput(ids, newMr.get(code)!)),
    });
  }
  if (newInt !== undefined) {
    if (integrationChanged) {
      calls.push({
        kind: 'put',
        command: new PutIntegrationCommand(putIntegrationInput(ids, newInt)),
      });
      liveIr.clear();
    }
    for (const [code, ir] of newIr) {
      if (liveIr.has(code) && same(liveIr.get(code), ir)) continue;
      calls.push({
        kind: 'put',
        command: new PutIntegrationResponseCommand(putIntegrationResponseInput(ids, ir)),
      });
    }
  }
  return calls;
}
