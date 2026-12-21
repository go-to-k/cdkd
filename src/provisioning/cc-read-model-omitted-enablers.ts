import type { JsonPatchOp } from './json-patch-generator.js';
import { parsePointer, toPointer } from './cc-patch-model.js';

/**
 * go-to-k/cdkd#8579: a declared key that turns a feature on, which the Cloud
 * Control read model omits while the feature is off.
 *
 * Cloud Control applies an update patch on top of the model its read handler
 * returns; CloudFormation hands the handler the template's model. Where the
 * read model drops an enabling key while its feature is off, a template that
 * declares the key, unchanged, sends it under CloudFormation and not under
 * Cloud Control, and the handler then acts on one and not the other:
 *
 * - `AWS::Redshift::Cluster`: a cluster created with `DestinationRegion`
 *   declared is created with cross-region snapshot copy OFF, under both
 *   engines (the create handler never enables it), and the read model omits
 *   `DestinationRegion`, `SnapshotCopyRetentionPeriod` and
 *   `SnapshotCopyManual`. CloudFormation's next update of the cluster, a
 *   `Tags`-only one included, calls `EnableSnapshotCopy` with the declared
 *   region and retention period. Cloud Control's never did: a retention change
 *   reached the handler without the region and AWS kept copy off. The same
 *   patch plus the declared `DestinationRegion` and
 *   `SnapshotCopyRetentionPeriod` makes the handler call `EnableSnapshotCopy`
 *   as CloudFormation's does (all measured us-east-1, CloudTrail).
 *   `SnapshotCopyManual` is not re-stated: CloudFormation's `EnableSnapshotCopy`
 *   carries no manual retention, and re-stating it made the handler add a
 *   `ModifySnapshotCopyRetentionPeriod` CloudFormation's update never sends.
 *
 * - `AWS::ElastiCache::CacheCluster` (go-to-k/cdkd#8740): `CreateCacheCluster`
 *   carrying `NotificationTopicArn` left the notification off under both
 *   engines (CloudTrail shows the argument sent; `NotificationConfiguration`
 *   stayed null, a redis cluster with a parameter group, maintenance and
 *   snapshot windows, retention and tags), and the read model then omits the
 *   key. CloudFormation's next update calls `ModifyCacheCluster` with the
 *   declared topic and AWS turns it on; Cloud Control's never sent it. The
 *   same Cloud Control update with `add /NotificationTopicArn` applied it
 *   (`active`, us-east-1, 2026-12-20).
 *
 * A type joins by measurement, never by reading its schema: re-adding every
 * declared key the read model omits would change what every update sends
 * (go-to-k/cdkd#8181).
 */
export interface OmittedEnabler {
  /** The top-level key whose absence from the read model means the feature is off. */
  readonly key: string;
  /** Declared top-level keys the handler reads from the same model when it enables the feature. */
  readonly with: readonly string[];
}

export const CC_READ_MODEL_OMITTED_ENABLERS: Readonly<Record<string, OmittedEnabler>> = {
  'AWS::Redshift::Cluster': {
    key: 'DestinationRegion',
    // `SnapshotCopyGrantName` (a KMS-encrypted cluster's grant) is unmeasured, so it is not listed.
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

/**
 * `patch` plus an `add` of the measured enabling key of `resourceType`, and
 * of each of its `with` keys, with the declared value, when ALL hold: the
 * template (`desired`, a template bag: a deploy or a rollback replay)
 * declares the enabling key, the read model the patch is applied to lacks it,
 * and no op writes it. A `with` key joins only while it is declared, absent
 * from the read model and unwritten. Anything else, a failed read
 * (`undefined`) included, returns the same array.
 */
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

/**
 * go-to-k/cdkd#8800, the mirror of the enablers above: a top-level key the
 * read model keeps reporting after its feature is turned off, which the
 * update handler acts on as a request to turn the feature on.
 *
 * - `AWS::Redshift::Cluster` `LoggingProperties`: once audit logging to S3 is
 *   disabled (the template dropped the key, or outside cdkd), the read model
 *   still returns `{BucketName, S3KeyPrefix, LogExports: []}`, as
 *   `DescribeLoggingStatus` still names the bucket. A later update that
 *   leaves the key alone (a tag change) carried it, and the handler turned
 *   logging back on. CloudFormation's request, the template without the key,
 *   leaves logging off, and its tag-only update of a template without the key
 *   turns logging enabled outside the template off. The same Cloud Control
 *   update plus `remove /LoggingProperties` leaves logging off whether it was
 *   on or off (all measured us-east-1, 2026-12-21). A never-logged cluster
 *   reads back `{LogExports: []}`, no setting, and is left alone: its
 *   unchanged request is #8579's measured one.
 *
 * A type joins by measurement, as above.
 */
export const CC_READ_MODEL_OFF_FEATURE_SETTINGS: Readonly<Record<string, readonly string[]>> = {
  'AWS::Redshift::Cluster': ['LoggingProperties'],
};

/** Whether `value` holds a setting: a scalar other than `''`, or a list or map with one. */
function holdsSetting(value: unknown): boolean {
  if (value === undefined || value === null || value === '') return false;
  if (Array.isArray(value)) return value.some(holdsSetting);
  if (typeof value === 'object') return Object.values(value).some(holdsSetting);
  return true;
}

/**
 * `patch` plus a `remove` of each measured key of `resourceType`
 * ({@link CC_READ_MODEL_OFF_FEATURE_SETTINGS}) that the template (`desired`,
 * a template bag) does not declare, the read model holds a setting under,
 * and no op writes: the request then omits it, as CloudFormation's does.
 * Anything else, a failed read (`undefined`) or an empty patch included,
 * returns the same array.
 */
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

/**
 * Both measured passes of this module over one patch: declared enablers the
 * read model omits go out as declared, and undeclared settings it keeps for
 * an off feature go out removed. The request then carries these keys as the
 * template has them, which is CloudFormation's request.
 */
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

/**
 * go-to-k/cdkd#8814 review: `read`, recording each model it returns as the
 * latest one read through it. The guard below and the #8181 re-send
 * (`update-absent-declared-keys.ts`) get the same `read` from one update, so
 * whichever read last decides every later send of both.
 */
export async function readRecordingLatest(
  read: ModelRead
): Promise<Record<string, unknown> | undefined> {
  const model = await read();
  if (model !== undefined) latestModels.set(read, model);
  return model;
}

/** The latest model {@link readRecordingLatest} returned for `read`, if any. */
export function latestModelReadThrough(read: ModelRead): Record<string, unknown> | undefined {
  return latestModels.get(read);
}

/**
 * go-to-k/cdkd#8800 review: `args` with every send of a template bag passed
 * through {@link offFeatureRemovalsFor} against the LATEST read model any of
 * its reads returned: a re-send adds the removal when that model holds a
 * setting, and drops an undeclared key's `remove` when it no longer holds the
 * key (Cloud Control refuses a `remove` of an absent path). With no model read
 * (the read failed, throttled or not: `UpdateLiveModel.read` answers
 * `undefined` for both), the send goes as generated, as #6294 decided: on a
 * Cloud Control update a still-throttled read has already refused before this
 * runs (`requireFeatureKeysModel`, go-to-k/cdkd#8814), so only a failure a
 * re-run will not clear gets here. Every other type, or a non-template bag,
 * gets `args` back.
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

/**
 * `patch` recomputed against `liveModel` for the measured off-feature keys of
 * `resourceType`: an undeclared key's `remove` is dropped when the model no
 * longer holds the key (Cloud Control refuses a `remove` of an absent path),
 * and added when the model holds a setting under it
 * ({@link withMeasuredOffFeatureSettingsRemoved}). Used by every send of the
 * guard above and by the #8181 absent-key re-send, which reads afresh
 * (`update-absent-declared-keys.ts`). No type or no model: `patch` itself.
 */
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
  const kept = filtered.length === 0 ? patch : filtered; // never an empty request
  return withMeasuredOffFeatureSettingsRemoved(resourceType, kept, desired, liveModel);
}

/**
 * go-to-k/cdkd#8807: the measured keys of `resourceType`
 * ({@link CC_READ_MODEL_OFF_FEATURE_SETTINGS}) that `desired` (a
 * `drift --revert` read-back bag) holds a setting under and `template` (the
 * recorded template properties) does not: absent, null, or holding nothing
 * (`{LogExports: []}`). The revert asks the feature's API about each
 * (`cli/commands/drift/revert-off-feature-settings.ts`).
 */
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
 * go-to-k/cdkd#8814: the measured keys of `resourceType` whose pass above
 * cannot be decided without the read model, on a template bag's update: an
 * enabler the template declares ({@link CC_READ_MODEL_OMITTED_ENABLERS}) or
 * an off-feature key it does not ({@link CC_READ_MODEL_OFF_FEATURE_SETTINGS}),
 * that no op writes. Both passes skip on a failed read, and the request then
 * carries the key as the read model holds it: audit logging resumes (#8800),
 * or snapshot copy stays off (#8579). An empty patch or any other type: none.
 * Availability gave way to correctness here, by over-approximating: whether a
 * pass has work is known only from the read (a never-logged cluster reads back
 * `{LogExports: []}` and needs no removal), so every such update needs the
 * model, and an ordinary update of a never-logged cluster refuses too when the
 * read stays throttled after its retries. The refusal names the cause and a
 * re-run clears it; sending instead could silently resume audit logging.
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
