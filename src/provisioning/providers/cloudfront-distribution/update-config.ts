import type { CloudFrontDistributionProvider } from '../cloudfront-distribution-provider.js';
import { TOP_LEVEL_CFN_TO_SDK, REMOVAL_RESET_DEFAULTS } from './shared.js';
import { safeMsg } from '../../../utils/display-safe.js';

/**
 * Build the complete SDK-shape `DistributionConfig` for an update
 * (issue #1371). Per top-level member:
 *
 * - present in the new template          -> template value (authority)
 * - removed since the previous template  -> CloudFormation default
 *   ({@link REMOVAL_RESET_DEFAULTS}); a member with no known default keeps
 *   its live value with a WARN (visible, never a silent decision)
 * - never templated                      -> live value from `currentConfig`
 *   (the AWS-side default filled at create, or an out-of-band setting cdkd
 *   never managed)
 *
 * One deliberate exception to the never-templated rule: `Comment` is
 * always present in `templateSdk` ({@link convertToSdkFormat} injects
 * `''` when absent — the SDK requires a non-null string), so an
 * untemplated Comment resets to `''` rather than keeping the live value.
 * That matches its CFn registry-schema default and the pre-merge
 * behavior.
 *
 * `CallerReference` is always preserved from the current config (a
 * create-time idempotency token the template never carries).
 */
export function mergeUpdateConfig(
  this: CloudFrontDistributionProvider,
  currentConfig: Record<string, unknown>,
  newDistributionConfig: Record<string, unknown>,
  previousDistributionConfig: Record<string, unknown>,
  logicalId: string,
  replayingState?: boolean,
  restoredObserved?: Readonly<Record<string, unknown>>
): Record<string, unknown> {
  const templateSdk = this.convertToSdkFormat(newDistributionConfig);
  const previousSdk = this.convertToSdkFormat(previousDistributionConfig);

  const merged: Record<string, unknown> = { ...currentConfig };

  const liveShape = tenantOnlyLiveShape(currentConfig);

  for (const key of Object.keys(previousSdk)) {
    // `Object.hasOwn`, not `in` (issue #3515), on BOTH tests and together:
    // `in` answers true for an inherited `Object.prototype` member, so a
    // removed key named `constructor` was skipped as still templated, and
    // fixing only the first test would send it into `structuredClone` of the
    // inherited `Object` function (a DataCloneError) via the second.
    if (Object.hasOwn(templateSdk, key) || key === 'CallerReference') continue;
    // go-to-k/cdkd#7911: a member a multi-tenant distribution does not carry
    // has nothing to reset, and sending its default is refused.
    if (!mayFill(liveShape?.topLevel, key)) continue;
    if (Object.hasOwn(REMOVAL_RESET_DEFAULTS, key)) {
      merged[key] = structuredClone(REMOVAL_RESET_DEFAULTS[key]);
    } else {
      // Report the key in its CFn/template spelling (the user removes
      // `IPV6Enabled`, not the SDK's `IsIPV6Enabled`).
      const cfnKey =
        Object.entries(TOP_LEVEL_CFN_TO_SDK).find(([, sdkKey]) => sdkKey === key)?.[0] ?? key;
      this.logger.warn(
        `CloudFront Distribution ${logicalId}: '${cfnKey}' was removed from the template but has ` +
          `no known CloudFormation default; keeping the live value. Set the property explicitly ` +
          `in the template to control it.`
      );
    }
  }

  Object.assign(merged, templateSdk);
  merged['CallerReference'] = currentConfig['CallerReference'];
  // A rollback replay restores a template that omits OriginSSLProtocols over
  // a failed deploy that declared it. The live value is the one that deploy
  // applied, so the replay sends the RESTORED record's observed snapshot for
  // the origin of the same Id (go-to-k/cdkd#6519). With no usable snapshot the
  // live value stays and a warning says so; CloudFormation's own rollback would
  // send its SSLv3, TLSv1 default there, so even that is no weaker.
  const restoredProtocols =
    replayingState === true ? snapshotOriginSslProtocols(restoredObserved) : () => undefined;
  fillOriginSslProtocols(merged, currentConfig, previousSdk, restoredProtocols, (originId) =>
    this.logger.warn(
      replayingState
        ? safeMsg`CloudFront Distribution ${logicalId}: the rollback restores a template without OriginSSLProtocols on origin '${String(originId)}', so the value the failed deploy applied stays; revert it by declaring OriginSSLProtocols.`
        : safeMsg`CloudFront Distribution ${logicalId}: OriginSSLProtocols was removed from origin '${String(originId)}' in the template; keeping the live value rather than CloudFormation's SSLv3, TLSv1 default. Set it explicitly in the template to change it.`
    )
  );
  // go-to-k/cdkd#7742: an omitted Lambda@Edge IncludeBody keeps its live
  // value, as CloudFormation does; a rollback replay takes the restored
  // record's snapshot first, as OriginSSLProtocols does above.
  fillLambdaIncludeBody(
    merged,
    currentConfig,
    previousSdk,
    replayingState === true ? { config: restoredObserved?.['DistributionConfig'] } : undefined,
    (pathPattern, eventType) =>
      this.logger.warn(
        safeMsg`CloudFront Distribution ${logicalId}: the rollback restores a template without IncludeBody on the ${String(eventType)} Lambda@Edge association of cache behavior '${pathPattern ?? 'default'}', so the value the failed deploy applied stays; revert it by declaring IncludeBody.`
      )
  );
  this.completeRequiredUpdateFields(merged, currentConfig);
  return merged;
}

/** The member paths a live distribution config carries, per level (go-to-k/cdkd#7911). */
interface LiveShape {
  /** Top-level `DistributionConfig` members. */
  readonly topLevel: ReadonlySet<string>;
  /** Dotted member paths of any live cache behavior (default or ordered). */
  readonly behavior: ReadonlySet<string>;
  /** Dotted member paths of any live origin. */
  readonly origin: ReadonlySet<string>;
}

/**
 * The member paths a multi-tenant distribution's live config carries, per
 * level (go-to-k/cdkd#7911), or `undefined` for any other distribution.
 *
 * `UpdateDistribution` refuses every member a multi-tenant
 * (`ConnectionMode: tenant-only`) distribution does not support, even at its
 * off value ("You can't specify the TrustedSigners field for a multi-tenant
 * distribution"), and `GetDistributionConfig` of such a distribution omits
 * them. Measured us-east-1, 2026-12-09: `TrustedSigners`, `SmoothStreaming`,
 * `MinTTL`, `ForwardedValues` on a cache behavior and `PriceClass`,
 * `IsIPV6Enabled`, `Aliases`, `Staging`, `ContinuousDeploymentPolicyId` at
 * the top level are each refused and absent from the read, while the read sent
 * back unchanged is accepted. So a value cdkd
 * fills for an omitted member is sent only where the live read carries that
 * member ({@link mayFill}); what the template declares is always sent.
 *
 * A standard distribution's read returns every member, and the fills stay as
 * they are there. This decides by member, not by value: whether a multi-tenant
 * distribution accepts a carried member's CloudFormation default (e.g. the
 * `ViewerCertificate` reset's `MinimumProtocolVersion: TLSv1`) is not measured.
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

/** Every dotted member path of each record in `records`; lists are not entered. */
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

/**
 * Whether a value cdkd fills for the omitted member `path` may be sent:
 * always without a live shape; with one, when the live read carries the
 * member, or when it carries neither the member nor its parent (no live
 * sample of that kind, e.g. the first custom origin of a distribution with
 * only S3 origins, says nothing about the member).
 */
function mayFill(paths: ReadonlySet<string> | undefined, path: string): boolean {
  if (paths === undefined || paths.size === 0 || paths.has(path)) return true;
  const dot = path.lastIndexOf('.');
  return dot !== -1 && !paths.has(path.slice(0, dot));
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

/** A list member in either shape: the SDK's `{ Quantity, Items }` or CFn's bare array. */
const listItems = (value: unknown): Record<string, unknown>[] | undefined => {
  const items = Array.isArray(value) ? value : isRecord(value) ? value['Items'] : undefined;
  return Array.isArray(items) ? items.filter(isRecord) : undefined;
};

/**
 * The Lambda@Edge association with `eventType` on the cache behavior
 * `pathPattern` (`null` = the default behavior) of `config`, in SDK or CFn
 * shape. A behavior or association that is missing or not unique answers
 * `undefined`: path patterns are unique per distribution and event types per
 * behavior, so a duplicate is not a config to trust.
 */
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
 * go-to-k/cdkd#7742: `UpdateDistribution` resets a Lambda@Edge association's
 * `IncludeBody` to false when the payload omits it, while CloudFormation keeps
 * the live value when a template drops it (measured us-east-1, 2026-12-05).
 * The merge sends the template's associations, so an omitted `IncludeBody`
 * takes the live one of the association with the same event type on the
 * behavior with the same path pattern. That match key is inferred, not
 * measured: CloudFormation was measured only removing `IncludeBody` from the
 * same association (same ARN, event type and behavior), so a template that
 * also changes the association's function keeps the live value too, which no
 * A/B confirms. Absent-only: a templated value always
 * wins. On a rollback replay, `restored.config` (the observed snapshot of the
 * record the replay restores, CFn shape; `restored` is undefined outside a
 * replay) answers first where the previous template declared one
 * or nothing live matches, as `fillOriginSslProtocols` does; keeping a live
 * value the failed deploy declared is announced through `onReplayKept`. With no
 * value anywhere the member stays omitted, which CloudFront reads as false,
 * CloudFormation's create default.
 */
function fillLambdaIncludeBody(
  config: Record<string, unknown>,
  currentConfig: Record<string, unknown>,
  previousConfig: Record<string, unknown>,
  restored: { config: unknown } | undefined,
  onReplayKept: (pathPattern: string | null, eventType: unknown) => void
): void {
  const fill = (behavior: unknown, pathPattern: string | null): unknown => {
    if (!isRecord(behavior)) return behavior;
    const wrapper = behavior['LambdaFunctionAssociations'];
    if (!isRecord(wrapper) || !Array.isArray(wrapper['Items'])) return behavior;
    const items = (wrapper['Items'] as unknown[]).map((association) => {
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
      return value === undefined ? association : { ...association, IncludeBody: value };
    });
    return { ...behavior, LambdaFunctionAssociations: { ...wrapper, Items: items } };
  };

  if (config['DefaultCacheBehavior'] !== undefined) {
    config['DefaultCacheBehavior'] = fill(config['DefaultCacheBehavior'], null);
  }
  const cacheBehaviors = config['CacheBehaviors'];
  if (isRecord(cacheBehaviors) && Array.isArray(cacheBehaviors['Items'])) {
    config['CacheBehaviors'] = {
      ...cacheBehaviors,
      Items: (cacheBehaviors['Items'] as unknown[]).map((cb) =>
        isRecord(cb) && typeof cb['PathPattern'] === 'string' ? fill(cb, cb['PathPattern']) : cb
      ),
    };
  }
}

/**
 * What CloudFront records for a custom origin created without
 * `OriginSslProtocols` (measured us-east-1, 2026-11-18), sent for an origin
 * new in an update because UpdateDistribution requires the member. A
 * deliberate divergence from CloudFormation's `[SSLv3, TLSv1]`, as on create
 * (go-to-k/cdkd#7741 kept it): that default caps CloudFront-to-origin TLS at
 * 1.0, so an origin that accepts only TLS 1.2 answers every request with 502.
 */
const CREATE_DEFAULT_ORIGIN_SSL_PROTOCOLS = {
  Quantity: 3,
  Items: ['TLSv1', 'TLSv1.1', 'TLSv1.2'],
} as const;

/** The `SslProtocol` values CloudFront accepts for a custom origin. */
const ORIGIN_SSL_PROTOCOLS: ReadonlySet<string> = new Set(['SSLv3', 'TLSv1', 'TLSv1.1', 'TLSv1.2']);

/**
 * go-to-k/cdkd#6519: a lookup of each origin's `OriginSSLProtocols` in the
 * observed snapshot (`readCurrentState`'s CFn shape) of the record a rollback
 * replay RESTORES, in the SDK's Quantity/Items shape. An origin answers only
 * with a non-empty, duplicate-free list of known protocol names: a redacted
 * `***` leaf, a `{{resolve:...}}` expression or any other malformed value
 * answers `undefined`, so the caller keeps the live value and warns instead of
 * sending it.
 */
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
    // Origin Ids are unique in a distribution; two matches is not a snapshot to trust.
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
 * `UpdateDistribution` requires `CustomOriginConfig.OriginSslProtocols`
 * ("The parameter OriginSslProtocols is required", go-to-k/cdkd#6490) while a
 * template may omit it, and the merge sends the template's custom origins.
 * Absent-only: a templated value always wins. Otherwise the LIVE value of the
 * origin with the same `Id` is kept, so the update changes nothing on AWS;
 * an origin with no live custom-origin value (new in this update) takes what
 * CloudFront's create would have recorded. `restored` (a rollback replay's
 * snapshot of the record it restores) answers first where the previous
 * template declared one, or where no live CUSTOM origin has that `Id` (the
 * failed deploy removed the origin or made it an S3 one, so there is no later
 * out-of-band value to keep);
 * keeping the live value instead of a declared one is announced through
 * `onRemovedKept`, as the top-level removal with no known default is.
 */
function fillOriginSslProtocols(
  config: Record<string, unknown>,
  currentConfig: Record<string, unknown>,
  previousConfig: Record<string, unknown>,
  restored: (originId: unknown) => unknown,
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
  origins['Items'] = (origins['Items'] as Record<string, unknown>[]).map((origin) => {
    const custom = origin?.['CustomOriginConfig'];
    if (!custom || typeof custom !== 'object') return origin;
    if ((custom as Record<string, unknown>)['OriginSslProtocols'] !== undefined) return origin;
    const live = liveProtocols(origin['Id']);
    const declared = previouslyDeclared(origin['Id']);
    const snapshot = declared || live === undefined ? restored(origin['Id']) : undefined;
    if (snapshot === undefined && live !== undefined && declared) onRemovedKept(origin['Id']);
    return {
      ...origin,
      CustomOriginConfig: {
        ...(custom as Record<string, unknown>),
        OriginSslProtocols: structuredClone(
          snapshot ?? live ?? CREATE_DEFAULT_ORIGIN_SSL_PROTOCOLS
        ),
      },
    };
  });
}

/**
 * Fill the sub-fields `UpdateDistribution` REQUIRES but a CFn template
 * legitimately omits (issue #1371, second layer). The top-level merge
 * makes the payload complete per member, but the template-authoritative
 * `Origins` / `DefaultCacheBehavior` / `CacheBehaviors` members carry the
 * template's SPARSE sub-shapes, and the API — which accepts them sparse
 * on CREATE — rejects an update with per-field errors ("The
 * 'OriginCustomHeaders' field is missing", "OriginReadTimeout is required
 * for updates", "The parameter SmoothStreaming flag is missing", ...).
 *
 * The set below is the EMPIRICALLY REQUIRED list (probed live against
 * UpdateDistribution, 2026-08-09; `Compress` 2026-11-18, with a custom
 * origin's `OriginSslProtocols` filled by `fillOriginSslProtocols` in
 * {@link mergeUpdateConfig}, which reads the live config) plus its symmetric CFn-default
 * companions (`FunctionAssociations` / `TrustedSigners` /
 * `TrustedKeyGroups` — same association/signer family, filled with the
 * same disabled/empty CFn defaults CloudFormation submits for an
 * omitted property). Values a template DOES carry always win — every
 * fill is absent-only. Legacy `ForwardedValues`-mode TTLs and forwarded
 * values are not filled here but in `convertCacheBehavior` (convert.ts), on
 * create too, and only on a behavior without a `CachePolicyId`
 * (go-to-k/cdkd#7741). On a multi-tenant distribution, `currentConfig` (the
 * live read) limits the fills to the members it carries ({@link LiveShape},
 * go-to-k/cdkd#7911).
 */
export function completeRequiredUpdateFields(
  this: CloudFrontDistributionProvider,
  config: Record<string, unknown>,
  currentConfig?: Record<string, unknown>
): void {
  // go-to-k/cdkd#7911: on a multi-tenant distribution a fill is sent only
  // where the live read carries the member (`LiveShape`).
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
    // "The parameter Compress flag is required" (go-to-k/cdkd#6490);
    // CloudFormation's default for an omitted Compress is false.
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
      // Template carried AllowedMethods but no CachedMethods sibling —
      // fill the nested CFn default (GET, HEAD).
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
}
