import type { CloudFrontDistributionProvider } from '../cloudfront-distribution-provider.js';
import {
  isStagingConfig,
  REMOVAL_OMITTED_MEMBERS,
  REMOVAL_RESET_DEFAULTS,
  TOP_LEVEL_CFN_TO_SDK,
} from './shared.js';
import { isRedactedRecordedValue } from '../../redacted-delete-address.js';
import { safeMsg } from '../../../utils/display-safe.js';
import type { KeptMember } from '../../../deployment/kept-members.js';

/** They name origins, which come from the template, so an earlier value can name a missing one. */
const NAMES_ORIGINS: ReadonlySet<string> = new Set(['CacheBehaviors', 'OriginGroups']);

export function mergeUpdateConfig(
  this: CloudFrontDistributionProvider,
  currentConfig: Record<string, unknown>,
  newDistributionConfig: Record<string, unknown>,
  previousDistributionConfig: Record<string, unknown>,
  logicalId: string,
  replayingState?: boolean,
  restoredObserved?: Readonly<Record<string, unknown>>,
  kept: KeptMember[] = []
): Record<string, unknown> {
  const templateSdk = this.convertToSdkFormat(newDistributionConfig);
  const previousSdk = this.convertToSdkFormat(previousDistributionConfig);

  const merged: Record<string, unknown> = { ...currentConfig };

  const liveShape = tenantOnlyLiveShape(currentConfig);
  const cfnNameOf = (sdkKey: string): string =>
    Object.entries(TOP_LEVEL_CFN_TO_SDK).find(([, sdk]) => sdk === sdkKey)?.[0] ?? sdkKey;
  const observedConfig =
    replayingState === true ? restoredObserved?.['DistributionConfig'] : undefined;

  for (const key of Object.keys(previousSdk)) {
    // Use `Object.hasOwn`, not `in`, in both tests: `in` matches inherited keys such as
    // `constructor`.
    if (Object.hasOwn(templateSdk, key) || key === 'CallerReference') continue;
    if (!mayFill(liveShape?.topLevel, key)) continue;
    const cfnKey = cfnNameOf(key);
    const restorable =
      (Object.hasOwn(REMOVAL_RESET_DEFAULTS, key) || REMOVAL_OMITTED_MEMBERS.has(key)) &&
      !NAMES_ORIGINS.has(key);
    // A rollback puts back a value set outside the template before the undone deploy.
    if (restorable && isRecord(observedConfig) && observedConfig[cfnKey] != null) {
      const observed = observedConfig[cfnKey];
      if (isRedactedRecordedValue(observed)) {
        this.logger.warn(
          safeMsg`CloudFront Distribution ${logicalId}: the rollback cannot restore '${cfnKey}', because cdkd recorded its earlier value masked; the value the failed deploy applied stays. Set it in the template to control it.`
        );
      } else {
        Object.assign(merged, this.convertToSdkFormat({ [cfnKey]: structuredClone(observed) }));
      }
    } else if (Object.hasOwn(REMOVAL_RESET_DEFAULTS, key)) {
      merged[key] = structuredClone(REMOVAL_RESET_DEFAULTS[key]);
    } else if (REMOVAL_OMITTED_MEMBERS.has(key)) {
      delete merged[key];
    } else {
      this.logger.warn(
        `CloudFront Distribution ${logicalId}: '${cfnKey}' was removed from the template but has ` +
          `no known CloudFormation default; keeping the live value. Set the property explicitly ` +
          `in the template to control it.`
      );
    }
  }

  Object.assign(merged, templateSdk);
  merged['CallerReference'] = currentConfig['CallerReference'];
  if (isStagingConfig(currentConfig)) {
    const live = currentConfig['ContinuousDeploymentPolicyId'];
    if (live === undefined) delete merged['ContinuousDeploymentPolicyId'];
    else merged['ContinuousDeploymentPolicyId'] = live;
  }
  const restoredProtocols =
    replayingState === true ? snapshotOriginSslProtocols(restoredObserved) : () => undefined;
  const keep = (path: KeptMember['path'], value: unknown): void => {
    kept.push({ path: templatePath(newDistributionConfig, path), value });
  };
  fillOriginSslProtocols(merged, currentConfig, previousSdk, restoredProtocols, keep, (originId) =>
    this.logger.warn(
      replayingState
        ? safeMsg`CloudFront Distribution ${logicalId}: the rollback restores a template without OriginSSLProtocols on origin '${String(originId)}', so the value the failed deploy applied stays; revert it by declaring OriginSSLProtocols.`
        : safeMsg`CloudFront Distribution ${logicalId}: OriginSSLProtocols was removed from origin '${String(originId)}' in the template; keeping the live value rather than CloudFormation's SSLv3, TLSv1 default. Set it explicitly in the template to change it.`
    )
  );
  fillLambdaIncludeBody(
    merged,
    currentConfig,
    previousSdk,
    replayingState === true ? { config: restoredObserved?.['DistributionConfig'] } : undefined,
    keep,
    (pathPattern, eventType) =>
      this.logger.warn(
        safeMsg`CloudFront Distribution ${logicalId}: the rollback restores a template without IncludeBody on the ${String(eventType)} Lambda@Edge association of cache behavior '${pathPattern ?? 'default'}', so the value the failed deploy applied stays; revert it by declaring IncludeBody.`
      )
  );
  this.completeRequiredUpdateFields(merged, currentConfig);
  return merged;
}

/** A template may give a list as it is or as CloudFront's `{ Quantity, Items }`. */
function templatePath(config: unknown, path: KeptMember['path']): KeptMember['path'] {
  const out: (string | number)[] = ['DistributionConfig'];
  let node = config;
  for (const step of path) {
    if (typeof step === 'number' && isRecord(node)) {
      out.push('Items');
      node = node['Items'];
    }
    out.push(step);
    node = (node as Record<string | number, unknown> | undefined)?.[step];
  }
  return out;
}

interface LiveShape {
  readonly topLevel: ReadonlySet<string>;
  readonly behavior: ReadonlySet<string>;
  readonly origin: ReadonlySet<string>;
}

/**
 * A multi-tenant distribution refuses unsupported members even at off values, and its read omits
 * them.
 */
function tenantOnlyLiveShape(currentConfig: Record<string, unknown>): LiveShape | undefined {
  if (currentConfig['ConnectionMode'] !== 'tenant-only') return undefined;
  const behaviors = [
    currentConfig['DefaultCacheBehavior'],
    ...(listItems(currentConfig['CacheBehaviors']) ?? []),
  ];
  return {
    topLevel: new Set(Object.keys(currentConfig)),
    behavior: memberPaths(behaviors),
    origin: memberPaths(listItems(currentConfig['Origins']) ?? []),
  };
}

function memberPaths(records: readonly unknown[]): Set<string> {
  const paths = new Set<string>();
  const walk = (value: unknown, prefix: string): void => {
    if (!isRecord(value)) return;
    for (const [key, child] of Object.entries(value)) {
      const path = prefix === '' ? key : `${prefix}.${key}`;
      paths.add(path);
      walk(child, path);
    }
  };
  for (const record of records) walk(record, '');
  return paths;
}

/** With no live sample of the parent, the read says nothing about the member, so it may be filled. */
function mayFill(paths: ReadonlySet<string> | undefined, path: string): boolean {
  if (paths === undefined || paths.size === 0 || paths.has(path)) return true;
  const dot = path.lastIndexOf('.');
  return dot !== -1 && !paths.has(path.slice(0, dot));
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

const listItems = (value: unknown): Record<string, unknown>[] | undefined => {
  const items = Array.isArray(value) ? value : isRecord(value) ? value['Items'] : undefined;
  return Array.isArray(items) ? items.filter(isRecord) : undefined;
};

function lambdaAssociationAt(
  config: unknown,
  pathPattern: string | null,
  eventType: unknown
): Record<string, unknown> | undefined {
  if (!isRecord(config)) return undefined;
  let behavior: unknown;
  if (pathPattern === null) {
    behavior = config['DefaultCacheBehavior'];
  } else {
    const matches = (listItems(config['CacheBehaviors']) ?? []).filter(
      (b) => b['PathPattern'] === pathPattern
    );
    behavior = matches.length === 1 ? matches[0] : undefined;
  }
  if (!isRecord(behavior)) return undefined;
  const matches = (listItems(behavior['LambdaFunctionAssociations']) ?? []).filter(
    (a) => a['EventType'] === eventType
  );
  return matches.length === 1 ? matches[0] : undefined;
}

/**
 * UpdateDistribution resets an omitted Lambda@Edge IncludeBody to false; CloudFormation keeps the
 * live value.
 */
function fillLambdaIncludeBody(
  config: Record<string, unknown>,
  currentConfig: Record<string, unknown>,
  previousConfig: Record<string, unknown>,
  restored: { config: unknown } | undefined,
  onKept: (path: KeptMember['path'], value: unknown) => void,
  onReplayKept: (pathPattern: string | null, eventType: unknown) => void
): void {
  const fill = (behavior: unknown, pathPattern: string | null, at: KeptMember['path']): unknown => {
    if (!isRecord(behavior)) return behavior;
    const wrapper = behavior['LambdaFunctionAssociations'];
    if (!isRecord(wrapper) || !Array.isArray(wrapper['Items'])) return behavior;
    const items = (wrapper['Items'] as unknown[]).map((association, i) => {
      if (!isRecord(association) || association['IncludeBody'] !== undefined) return association;
      const eventType = association['EventType'];
      const liveBody = lambdaAssociationAt(currentConfig, pathPattern, eventType)?.['IncludeBody'];
      const live = typeof liveBody === 'boolean' ? liveBody : undefined;
      const declared =
        lambdaAssociationAt(previousConfig, pathPattern, eventType)?.['IncludeBody'] !== undefined;
      let value = live;
      if (restored !== undefined && (declared || live === undefined)) {
        const snapshot = lambdaAssociationAt(restored.config, pathPattern, eventType)?.[
          'IncludeBody'
        ];
        if (typeof snapshot === 'boolean') value = snapshot;
        else if (declared && live !== undefined) onReplayKept(pathPattern, eventType);
      }
      if (value === undefined) return association;
      onKept([...at, 'LambdaFunctionAssociations', i, 'IncludeBody'], value);
      return { ...association, IncludeBody: value };
    });
    return { ...behavior, LambdaFunctionAssociations: { ...wrapper, Items: items } };
  };

  if (config['DefaultCacheBehavior'] !== undefined) {
    config['DefaultCacheBehavior'] = fill(config['DefaultCacheBehavior'], null, [
      'DefaultCacheBehavior',
    ]);
  }
  const cacheBehaviors = config['CacheBehaviors'];
  if (isRecord(cacheBehaviors) && Array.isArray(cacheBehaviors['Items'])) {
    config['CacheBehaviors'] = {
      ...cacheBehaviors,
      Items: (cacheBehaviors['Items'] as unknown[]).map((cb, i) =>
        isRecord(cb) && typeof cb['PathPattern'] === 'string'
          ? fill(cb, cb['PathPattern'], ['CacheBehaviors', i])
          : cb
      ),
    };
  }
}

/** Deliberately not CFn's `[SSLv3, TLSv1]` default, which breaks origins that accept only TLS 1.2. */
const CREATE_DEFAULT_ORIGIN_SSL_PROTOCOLS = {
  Quantity: 3,
  Items: ['TLSv1', 'TLSv1.1', 'TLSv1.2'],
} as const;

const ORIGIN_SSL_PROTOCOLS: ReadonlySet<string> = new Set(['SSLv3', 'TLSv1', 'TLSv1.1', 'TLSv1.2']);

function snapshotOriginSslProtocols(
  observed: Readonly<Record<string, unknown>> | undefined
): (originId: unknown) => { Quantity: number; Items: string[] } | undefined {
  const config = observed?.['DistributionConfig'];
  const origins =
    config && typeof config === 'object'
      ? (config as Record<string, unknown>)['Origins']
      : undefined;
  if (!Array.isArray(origins)) return () => undefined;
  return (originId) => {
    const matches = origins.filter(
      (o) => o && typeof o === 'object' && (o as Record<string, unknown>)['Id'] === originId
    ) as Record<string, unknown>[];
    if (matches.length !== 1) return undefined;
    const custom = matches[0]!['CustomOriginConfig'];
    if (!custom || typeof custom !== 'object') return undefined;
    const items = (custom as Record<string, unknown>)['OriginSSLProtocols'];
    if (
      !Array.isArray(items) ||
      items.length === 0 ||
      new Set(items).size !== items.length ||
      !items.every((p) => typeof p === 'string' && ORIGIN_SSL_PROTOCOLS.has(p))
    ) {
      return undefined;
    }
    return { Quantity: items.length, Items: [...(items as string[])] };
  };
}

/**
 * UpdateDistribution requires OriginSslProtocols, which a template may omit; a templated value
 * always wins.
 */
function fillOriginSslProtocols(
  config: Record<string, unknown>,
  currentConfig: Record<string, unknown>,
  previousConfig: Record<string, unknown>,
  restored: (originId: unknown) => unknown,
  onKept: (path: KeptMember['path'], value: unknown) => void,
  onRemovedKept: (originId: unknown) => void
): void {
  const origins = config['Origins'] as Record<string, unknown> | undefined;
  if (!origins || !Array.isArray(origins['Items'])) return;
  const liveOrigins = (currentConfig['Origins'] as Record<string, unknown> | undefined)?.['Items'];
  const liveProtocols = (id: unknown): unknown => {
    if (!Array.isArray(liveOrigins)) return undefined;
    const live = (liveOrigins as Record<string, unknown>[]).find((o) => o?.['Id'] === id);
    const custom = live?.['CustomOriginConfig'] as Record<string, unknown> | undefined;
    return custom?.['OriginSslProtocols'];
  };
  const previousItems = (previousConfig['Origins'] as Record<string, unknown> | undefined)?.[
    'Items'
  ];
  const previouslyDeclared = (id: unknown): boolean =>
    Array.isArray(previousItems) &&
    (previousItems as Record<string, unknown>[]).some(
      (o) =>
        o?.['Id'] === id &&
        (o?.['CustomOriginConfig'] as Record<string, unknown> | undefined)?.[
          'OriginSslProtocols'
        ] !== undefined
    );
  origins['Items'] = (origins['Items'] as Record<string, unknown>[]).map((origin, i) => {
    const custom = origin?.['CustomOriginConfig'];
    if (!custom || typeof custom !== 'object') return origin;
    if ((custom as Record<string, unknown>)['OriginSslProtocols'] !== undefined) return origin;
    const live = liveProtocols(origin['Id']);
    const declared = previouslyDeclared(origin['Id']);
    const snapshot = declared || live === undefined ? restored(origin['Id']) : undefined;
    if (snapshot === undefined && live !== undefined && declared) onRemovedKept(origin['Id']);
    const sent = structuredClone(snapshot ?? live ?? CREATE_DEFAULT_ORIGIN_SSL_PROTOCOLS);
    onKept(
      ['Origins', i, 'CustomOriginConfig', 'OriginSSLProtocols'],
      (sent as { Items?: unknown }).Items
    );
    return {
      ...origin,
      CustomOriginConfig: {
        ...(custom as Record<string, unknown>),
        OriginSslProtocols: sent,
      },
    };
  });
}

/**
 * UpdateDistribution requires sub-fields that create and CFn templates may omit. Every fill is
 * absent-only.
 */
export function completeRequiredUpdateFields(
  this: CloudFrontDistributionProvider,
  config: Record<string, unknown>,
  currentConfig?: Record<string, unknown>
): void {
  const liveShape = currentConfig === undefined ? undefined : tenantOnlyLiveShape(currentConfig);
  const originMay = (path: string): boolean => mayFill(liveShape?.origin, path);
  const behaviorMay = (path: string): boolean => mayFill(liveShape?.behavior, path);

  const origins = config['Origins'] as Record<string, unknown> | undefined;
  if (origins && Array.isArray(origins['Items'])) {
    origins['Items'] = (origins['Items'] as Record<string, unknown>[]).map((origin) => {
      const o = { ...origin };
      if (o['OriginPath'] === undefined && originMay('OriginPath')) o['OriginPath'] = '';
      if (o['CustomHeaders'] === undefined && originMay('CustomHeaders')) {
        o['CustomHeaders'] = { Quantity: 0, Items: [] };
      }
      if (o['CustomOriginConfig'] && typeof o['CustomOriginConfig'] === 'object') {
        const c = { ...(o['CustomOriginConfig'] as Record<string, unknown>) };
        if (
          c['OriginReadTimeout'] === undefined &&
          originMay('CustomOriginConfig.OriginReadTimeout')
        ) {
          c['OriginReadTimeout'] = 30;
        }
        if (
          c['OriginKeepaliveTimeout'] === undefined &&
          originMay('CustomOriginConfig.OriginKeepaliveTimeout')
        ) {
          c['OriginKeepaliveTimeout'] = 5;
        }
        o['CustomOriginConfig'] = c;
      }
      return o;
    });
  }

  const fillBehavior = (behavior: Record<string, unknown>): Record<string, unknown> => {
    const b = { ...behavior };
    const fill = (key: string, value: unknown): void => {
      if (b[key] === undefined && behaviorMay(key)) b[key] = value;
    };
    fill('SmoothStreaming', false);
    fill('Compress', false);
    fill('FieldLevelEncryptionId', '');
    fill('LambdaFunctionAssociations', { Quantity: 0, Items: [] });
    fill('FunctionAssociations', { Quantity: 0, Items: [] });
    fill('TrustedSigners', { Enabled: false, Quantity: 0 });
    fill('TrustedKeyGroups', { Enabled: false, Quantity: 0 });
    if (b['AllowedMethods'] === undefined) {
      fill('AllowedMethods', {
        Quantity: 2,
        Items: ['GET', 'HEAD'],
        CachedMethods: { Quantity: 2, Items: ['GET', 'HEAD'] },
      });
    } else if (
      b['AllowedMethods'] &&
      typeof b['AllowedMethods'] === 'object' &&
      (b['AllowedMethods'] as Record<string, unknown>)['CachedMethods'] === undefined &&
      behaviorMay('AllowedMethods.CachedMethods')
    ) {
      b['AllowedMethods'] = {
        ...(b['AllowedMethods'] as Record<string, unknown>),
        CachedMethods: { Quantity: 2, Items: ['GET', 'HEAD'] },
      };
    }
    return b;
  };

  if (config['DefaultCacheBehavior'] && typeof config['DefaultCacheBehavior'] === 'object') {
    config['DefaultCacheBehavior'] = fillBehavior(
      config['DefaultCacheBehavior'] as Record<string, unknown>
    );
  }
  const cacheBehaviors = config['CacheBehaviors'] as Record<string, unknown> | undefined;
  if (cacheBehaviors && Array.isArray(cacheBehaviors['Items'])) {
    cacheBehaviors['Items'] = (cacheBehaviors['Items'] as Record<string, unknown>[]).map((cb) =>
      fillBehavior(cb)
    );
  }

  // CreateDistribution accepts an error response without these two; UpdateDistribution refuses it.
  const errorResponses = config['CustomErrorResponses'];
  if (isRecord(errorResponses) && Array.isArray(errorResponses['Items'])) {
    config['CustomErrorResponses'] = {
      ...errorResponses,
      Items: (errorResponses['Items'] as unknown[]).map((item) =>
        isRecord(item)
          ? {
              ...item,
              ResponsePagePath: item['ResponsePagePath'] ?? '',
              ResponseCode: item['ResponseCode'] ?? '',
            }
          : item
      ),
    };
  }
}
