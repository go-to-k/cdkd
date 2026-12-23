import { isDeepStrictEqual } from 'node:util';
import type { JsonPatchOp } from './json-patch-generator.js';
import { parsePointer, toPointer } from './cc-patch-model.js';

/** Add by measurement only: a handler can act on a re-stated value as a change. */
export interface OmittedEnabler {
  readonly key: string;
  /** Settings the call that enables the feature carries. */
  readonly with: readonly string[];
  /** Members of `with` the handler ignores once the feature is on, and how to apply them. */
  readonly fixedOnceOn?: {
    readonly keys: readonly string[];
    readonly remedy: string;
    /** Of `keys`: names the service folds to lower case, so the read can spell one differently. */
    readonly lowerCased?: readonly string[];
  };
}

export const CC_READ_MODEL_OMITTED_ENABLERS: Readonly<Record<string, OmittedEnabler>> = {
  'AWS::Redshift::Cluster': {
    key: 'DestinationRegion',
    with: ['SnapshotCopyRetentionPeriod', 'SnapshotCopyGrantName'],
    fixedOnceOn: {
      keys: ['SnapshotCopyGrantName'],
      remedy:
        'this cluster already copies snapshots to another Region without the declared grant, ' +
        'which Redshift takes only while the copy turns on. To apply it, remove only DestinationRegion from ' +
        'the template and deploy, then add it back and deploy again',
      lowerCased: ['SnapshotCopyGrantName'],
    },
  },
  'AWS::ElastiCache::CacheCluster': { key: 'NotificationTopicArn', with: [] },
};

/** An enabler's setting while the template leaves the feature off: no update can lose it. */
export function isUnusedFeatureSetting(
  resourceType: string,
  key: string,
  desired: Readonly<Record<string, unknown>>
): boolean {
  if (!Object.hasOwn(CC_READ_MODEL_OMITTED_ENABLERS, resourceType)) return false;
  const enabler = CC_READ_MODEL_OMITTED_ENABLERS[resourceType]!;
  return enabler.with.includes(key) && !holdsSetting(desired[enabler.key]);
}

/** Whether AWS takes this setting only while the feature turns on, so a miss cannot be corrected. */
export function isFixedOnceOn(resourceType: string, key: string): boolean {
  return (
    Object.hasOwn(CC_READ_MODEL_OMITTED_ENABLERS, resourceType) &&
    CC_READ_MODEL_OMITTED_ENABLERS[resourceType]!.fixedOnceOn?.keys.includes(key) === true
  );
}

/**
 * Omitted keys an update loses nothing without: measured, or request-only. Never re-send them:
 * SnapshotCopyManual makes manual copies expire, and fleet sizes are refused beside Locations.
 */
export const CC_READ_MODEL_OMITTED_LEFT_OUT: Readonly<Record<string, readonly string[]>> = {
  'AWS::Redshift::Cluster': ['SnapshotCopyManual'],
  'AWS::GameLift::Fleet': ['DesiredEC2Instances', 'MaxSize', 'MinSize'],
  'AWS::AppSync::DataSource': ['ServiceRoleArn'],
  'AWS::AppSync::FunctionConfiguration': ['FunctionVersion'],
  'AWS::EventSchemas::Schema': ['Tags'],
  'AWS::OpenSearchService::Domain': ['SkipShardMigrationWait'],
  'AWS::RDS::DBInstance': ['DBClusterSnapshotIdentifier'],
};

function holdsFixedSetting(
  enabler: OmittedEnabler,
  key: string,
  desired: unknown,
  live: unknown
): boolean {
  const folds = enabler.fixedOnceOn?.lowerCased?.includes(key) === true;
  if (folds && typeof desired === 'string' && typeof live === 'string')
    return desired.toLowerCase() === live.toLowerCase();
  return isDeepStrictEqual(desired, live);
}

/** Declared settings a running feature does not use, which no update can apply while it stays on. */
export function settingsMissingWhileOn(
  resourceType: string,
  patch: readonly JsonPatchOp[],
  desired: Readonly<Record<string, unknown>>,
  liveModel: Readonly<Record<string, unknown>> | undefined
): { readonly keys: readonly string[]; readonly remedy: string } | undefined {
  const enabler = Object.hasOwn(CC_READ_MODEL_OMITTED_ENABLERS, resourceType)
    ? CC_READ_MODEL_OMITTED_ENABLERS[resourceType]!
    : undefined;
  if (enabler?.fixedOnceOn === undefined || liveModel === undefined) return undefined;
  if (!holdsSetting(desired[enabler.key]) || !holdsSetting(liveModel[enabler.key]))
    return undefined;
  // Writing the Region the copy already goes to turns nothing on.
  const rewrites = !isDeepStrictEqual(desired[enabler.key], liveModel[enabler.key]);
  if (patch.length === 0 || (rewrites && written(patch, enabler.key))) return undefined;
  const { keys, remedy } = enabler.fixedOnceOn;
  const missing = keys.filter(
    (k) => holdsSetting(desired[k]) && !holdsFixedSetting(enabler, k, desired[k], liveModel[k])
  );
  return missing.length === 0 ? undefined : { keys: missing, remedy };
}

function written(patch: readonly JsonPatchOp[], key: string): boolean {
  return patch.some((op) => {
    const tokens = parsePointer(op.path);
    return tokens === undefined || tokens.length === 0 || tokens[0] === key;
  });
}

function declared(desired: Readonly<Record<string, unknown>>, key: string): boolean {
  return Object.hasOwn(desired, key) && desired[key] !== undefined && desired[key] !== null;
}

export function withMeasuredOmittedEnablersDeclared(
  resourceType: string,
  patch: readonly JsonPatchOp[],
  desired: Record<string, unknown>,
  liveModel: Record<string, unknown> | undefined
): readonly JsonPatchOp[] {
  const enabler = Object.hasOwn(CC_READ_MODEL_OMITTED_ENABLERS, resourceType)
    ? CC_READ_MODEL_OMITTED_ENABLERS[resourceType]!
    : undefined;
  if (enabler === undefined || liveModel === undefined || patch.length === 0) return patch;
  const { key } = enabler;
  // A patch that writes the enabler turns the feature on too, so its settings travel with it.
  const alreadyOn =
    holdsSetting(liveModel[key]) &&
    (!written(patch, key) || isDeepStrictEqual(desired[key], liveModel[key]));
  if (!holdsSetting(desired[key]) || alreadyOn) return patch;
  const keys = [key, ...enabler.with].filter(
    (k) =>
      declared(desired, k) &&
      (!holdsSetting(liveModel[k]) ||
        // Once on, another live value cannot be corrected.
        (isFixedOnceOn(resourceType, k) &&
          !holdsFixedSetting(enabler, k, desired[k], liveModel[k]))) &&
      !written(patch, k)
  );
  if (keys.length === 0) return patch;
  return [
    ...patch,
    ...keys.map((k): JsonPatchOp => ({ op: 'add', path: toPointer([k]), value: desired[k] })),
  ];
}

export const CC_READ_MODEL_OFF_FEATURE_SETTINGS: Readonly<Record<string, readonly string[]>> = {
  'AWS::Redshift::Cluster': ['LoggingProperties'],
};

export function holdsSetting(value: unknown): boolean {
  if (value === undefined || value === null || value === '') return false;
  if (Array.isArray(value)) return value.some(holdsSetting);
  if (typeof value === 'object') return Object.values(value).some(holdsSetting);
  return true;
}

export function withMeasuredOffFeatureSettingsRemoved(
  resourceType: string,
  patch: readonly JsonPatchOp[],
  desired: Record<string, unknown>,
  liveModel: Record<string, unknown> | undefined
): readonly JsonPatchOp[] {
  const keys = Object.hasOwn(CC_READ_MODEL_OFF_FEATURE_SETTINGS, resourceType)
    ? CC_READ_MODEL_OFF_FEATURE_SETTINGS[resourceType]!
    : [];
  if (keys.length === 0 || liveModel === undefined || patch.length === 0) return patch;
  const removals = keys.filter(
    (k) =>
      !declared(desired, k) &&
      Object.hasOwn(liveModel, k) &&
      holdsSetting(liveModel[k]) &&
      !written(patch, k)
  );
  if (removals.length === 0) return patch;
  return [...patch, ...removals.map((k): JsonPatchOp => ({ op: 'remove', path: toPointer([k]) }))];
}

export function withMeasuredFeatureKeysAsDeclared(
  resourceType: string,
  patch: readonly JsonPatchOp[],
  desired: Record<string, unknown>,
  liveModel: Record<string, unknown> | undefined
): readonly JsonPatchOp[] {
  return withMeasuredOffFeatureSettingsRemoved(
    resourceType,
    withMeasuredOmittedEnablersDeclared(resourceType, patch, desired, liveModel),
    desired,
    liveModel
  );
}

type ModelRead = () => Promise<Record<string, unknown> | undefined>;
const latestModels = new WeakMap<ModelRead, Record<string, unknown>>();

export async function readRecordingLatest(
  read: ModelRead
): Promise<Record<string, unknown> | undefined> {
  const model = await read();
  if (model !== undefined) latestModels.set(read, model);
  return model;
}

export function latestModelReadThrough(read: ModelRead): Record<string, unknown> | undefined {
  return latestModels.get(read);
}

/**
 * Cloud Control refuses a `remove` of an absent path, so removals are recomputed against the
 * latest read.
 */
export function withOffFeatureSettingsGuard<
  A extends {
    resourceType?: string | undefined;
    desired: Record<string, unknown>;
    send: (patch: readonly JsonPatchOp[]) => Promise<T>;
    readLiveModel: () => Promise<Record<string, unknown> | undefined>;
  },
  T,
>(args: A, templateBag: boolean): A {
  const type = args.resourceType;
  if (!templateBag || type === undefined) return args;
  if (!Object.hasOwn(CC_READ_MODEL_OFF_FEATURE_SETTINGS, type)) return args;
  const read = args.readLiveModel;
  return {
    ...args,
    readLiveModel: () => readRecordingLatest(read),
    send: (patch: readonly JsonPatchOp[]) =>
      args.send([
        ...offFeatureRemovalsFor(type, patch, args.desired, latestModelReadThrough(read)),
      ]),
  };
}

export function offFeatureRemovalsFor(
  resourceType: string | undefined,
  patch: readonly JsonPatchOp[],
  desired: Readonly<Record<string, unknown>>,
  liveModel: Record<string, unknown> | undefined
): readonly JsonPatchOp[] {
  if (resourceType === undefined || liveModel === undefined) return patch;
  if (!Object.hasOwn(CC_READ_MODEL_OFF_FEATURE_SETTINGS, resourceType)) return patch;
  const gone = (op: JsonPatchOp): boolean =>
    op.op === 'remove' &&
    CC_READ_MODEL_OFF_FEATURE_SETTINGS[resourceType]!.some(
      (k) => op.path === toPointer([k]) && !declared(desired, k) && !Object.hasOwn(liveModel, k)
    );
  const filtered = patch.some(gone) ? patch.filter((op) => !gone(op)) : patch;
  const kept = filtered.length === 0 ? patch : filtered; // When every op is filtered out, the original patch is kept: an empty request must never be sent.
  return withMeasuredOffFeatureSettingsRemoved(resourceType, kept, desired, liveModel);
}

export function undeclaredOffFeatureSettingKeys(
  resourceType: string,
  desired: Record<string, unknown>,
  template: Record<string, unknown>
): readonly string[] {
  if (!Object.hasOwn(CC_READ_MODEL_OFF_FEATURE_SETTINGS, resourceType)) return [];
  return CC_READ_MODEL_OFF_FEATURE_SETTINGS[resourceType]!.filter(
    (k) => holdsSetting(desired[k]) && !holdsSetting(template[k])
  );
}

/**
 * Over-approximates on purpose: sending without the read model can silently resume audit logging
 * or leave snapshot copy off.
 */
export function measuredFeatureKeysNeedingModel(
  resourceType: string,
  patch: readonly JsonPatchOp[],
  desired: Record<string, unknown>
): readonly string[] {
  if (patch.length === 0) return [];
  const enabler = Object.hasOwn(CC_READ_MODEL_OMITTED_ENABLERS, resourceType)
    ? CC_READ_MODEL_OMITTED_ENABLERS[resourceType]!
    : undefined;
  const off = Object.hasOwn(CC_READ_MODEL_OFF_FEATURE_SETTINGS, resourceType)
    ? CC_READ_MODEL_OFF_FEATURE_SETTINGS[resourceType]!
    : [];
  const enabling =
    enabler === undefined || !holdsSetting(desired[enabler.key])
      ? []
      : written(patch, enabler.key)
        ? enabler.with.filter((k) => declared(desired, k))
        : [enabler.key];
  return [...enabling, ...off.filter((k) => !declared(desired, k))].filter(
    (k) => !written(patch, k)
  );
}
