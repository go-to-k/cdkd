import type { JsonPatchOp } from './json-patch-generator.js';
import { parsePointer, toPointer } from './cc-patch-model.js';

/**
 * Add by measurement only. Re-stating SnapshotCopyManual makes the handler send a call
 * CloudFormation never sends.
 */
export interface OmittedEnabler {
  readonly key: string;
  readonly with: readonly string[];
}

export const CC_READ_MODEL_OMITTED_ENABLERS: Readonly<Record<string, OmittedEnabler>> = {
  'AWS::Redshift::Cluster': {
    key: 'DestinationRegion',
    with: ['SnapshotCopyRetentionPeriod'],
  },
  'AWS::ElastiCache::CacheCluster': { key: 'NotificationTopicArn', with: [] },
};

function written(patch: readonly JsonPatchOp[], key: string): boolean {
  return patch.some((op) => {
    const tokens = parsePointer(op.path);
    return tokens === undefined || tokens.length === 0 || tokens[0] === key;
  });
}

function declared(desired: Record<string, unknown>, key: string): boolean {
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
  if (!declared(desired, key) || Object.hasOwn(liveModel, key) || written(patch, key)) return patch;
  const keys = [
    key,
    ...enabler.with.filter(
      (k) => declared(desired, k) && !Object.hasOwn(liveModel, k) && !written(patch, k)
    ),
  ];
  return [
    ...patch,
    ...keys.map((k): JsonPatchOp => ({ op: 'add', path: toPointer([k]), value: desired[k] })),
  ];
}

export const CC_READ_MODEL_OFF_FEATURE_SETTINGS: Readonly<Record<string, readonly string[]>> = {
  'AWS::Redshift::Cluster': ['LoggingProperties'],
};

function holdsSetting(value: unknown): boolean {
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
    ? CC_READ_MODEL_OMITTED_ENABLERS[resourceType]!.key
    : undefined;
  const off = Object.hasOwn(CC_READ_MODEL_OFF_FEATURE_SETTINGS, resourceType)
    ? CC_READ_MODEL_OFF_FEATURE_SETTINGS[resourceType]!
    : [];
  return [
    ...(enabler !== undefined && declared(desired, enabler) ? [enabler] : []),
    ...off.filter((k) => !declared(desired, k)),
  ].filter((k) => !written(patch, k));
}
