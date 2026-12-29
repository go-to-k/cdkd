import { isPlainObject } from '../secret-redaction/rules.js';
import { deepEqual } from './plan/classify.js';
import { getCreateOnlyPropertyPaths } from '../../provisioning/create-only-properties.js';
import { createdBeforeFailure } from '../../provisioning/auxiliary-failure.js';
import { createSecretMasker } from '../secret-redaction.js';
import { displaySafe, safeMsg } from '../../utils/display-safe.js';
import { describeAwsFailure } from '../../utils/aws-failure-text.js';
import { cdkdRemedy } from '../../utils/pasteable-command.js';
import { CdkdError } from '../../utils/error-handler.js';
import { isAccessDeniedError } from '../../provisioning/name-lookup.js';
import type { MaskerFn } from '../../provisioning/masked-retry-logger.js';
import type {
  ResourceCreateResult,
  ResourceProvider,
  ResourceUpdateResult,
  UpdateContext,
} from '../../types/resource.js';
import type { ResourceState } from '../../types/state.js';
import { withGuardReadRetry } from '../guard-read-retry.js';
import { SURVIVOR_IDENTITY_ATTRIBUTES } from '../recorded-identity-attributes.js';
import { withCurrentResourceSecrets } from '../resource-secrets-scope.js';
import { MAX_CAUSE_CHAIN_DEPTH, markNonRetryable } from '../retryable-errors/marks.js';
import type { RecordedSecretValues } from '../secret-redaction.js';
import {
  readLive,
  sentDesiredOf,
  sentValueComparator,
  sentValueUnheld,
} from '../unsettled-convergence.js';
import {
  ownRemedyError,
  refusalLogicalId,
  refusalResourceType,
  rerunRollbackPhrase,
  shownLogicalId,
} from './messages.js';
import { isRecreateMarkerTag, RECREATE_MARKER_TAG_KEY } from './recreate-marker-tag.js';
import { updateWithRollbackRetry } from './replay-retry.js';
import { restoredObservedContext } from './restored-observed-context.js';
import type { FailedOperation, RollbackExecutorContext } from './types.js';

const MAX_TAGS = 50;

const INSTANCE_PROFILE = 'AWS::IAM::InstanceProfile';
const GLOBAL_TABLE = 'AWS::DynamoDB::GlobalTable';

/**
 * Types whose SDK provider sends `Tags` ({Key, Value} list; a global table's, on its local replica)
 * inside the call that creates the resource, refuses a taken name, and reads the tags back. A tag
 * written by a later call would leave a window in which the copy is unproven, and what `create()`
 * writes later must be something its `update()` can write too, or a half-made copy is recorded as
 * whole: no other type may be added.
 */
export const RECREATE_MARKER_TYPES: ReadonlySet<string> = new Set([
  'AWS::DocDB::DBCluster',
  'AWS::DocDB::DBInstance',
  'AWS::DocDB::DBSubnetGroup',
  GLOBAL_TABLE,
  'AWS::DynamoDB::Table',
  'AWS::ECR::Repository',
  'AWS::ElastiCache::CacheCluster',
  'AWS::ElastiCache::SubnetGroup',
  'AWS::Events::EventBus',
  'AWS::GameLift::GameServerGroup',
  INSTANCE_PROFILE,
  'AWS::IAM::ManagedPolicy',
  'AWS::IAM::Role',
  'AWS::IAM::User',
  'AWS::Kinesis::Stream',
  'AWS::KinesisFirehose::DeliveryStream',
  'AWS::Lambda::Function',
  'AWS::Logs::LogGroup',
  'AWS::Neptune::DBCluster',
  'AWS::Neptune::DBInstance',
  'AWS::Neptune::DBSubnetGroup',
  'AWS::RDS::DBCluster',
  'AWS::RDS::DBInstance',
  'AWS::RDS::DBProxy',
  'AWS::RDS::DBProxyEndpoint',
  'AWS::RDS::DBSubnetGroup',
  'AWS::S3Express::DirectoryBucket',
  'AWS::S3Tables::TableBucket',
  'AWS::S3Vectors::VectorBucket',
  'AWS::SSM::Document',
]);

/** The token a re-create of `op` carries, where its type and route can carry one. */
export function recreateMarkerOf(
  op: Pick<FailedOperation, 'recreateToken' | 'oldDeletedBeforeCreate'>,
  oldType: string,
  provisionedBy: 'sdk' | 'cc-api' | undefined
): string | undefined {
  const token = op.recreateToken;
  return op.oldDeletedBeforeCreate === true &&
    typeof token === 'string' &&
    token !== '' &&
    provisionedBy !== 'cc-api' &&
    RECREATE_MARKER_TYPES.has(oldType)
    ? token
    : undefined;
}

/** `undefined` where the tag does not fit or is the user's own: the create is then sent unmarked. */
export function withRecreateMarker(
  resourceType: string,
  region: string,
  properties: Record<string, unknown>,
  token: string
): Record<string, unknown> | undefined {
  if (resourceType !== GLOBAL_TABLE) return withMarkerTag(properties, token);
  const replicas = properties['Replicas'];
  if (!Array.isArray(replicas)) return undefined;
  // `CreateTable` takes the tags of the replica in its own region only.
  const local = replicas.findIndex((entry) => isPlainObject(entry) && entry['Region'] === region);
  const marked = local === -1 ? undefined : withMarkerTag(replicas[local], token);
  return marked && { ...properties, Replicas: replicas.with(local, marked) };
}

function withMarkerTag(
  properties: Record<string, unknown>,
  token: string
): Record<string, unknown> | undefined {
  const tags = properties['Tags'] ?? [];
  if (!Array.isArray(tags) || tags.length >= MAX_TAGS) return undefined;
  if (tags.some((tag) => (tag as { Key?: unknown } | null)?.Key === RECREATE_MARKER_TAG_KEY)) {
    return undefined;
  }
  return { ...properties, Tags: [...tags, { Key: RECREATE_MARKER_TAG_KEY, Value: token }] };
}

/** Whether the live resource carries `token`. Any read that cannot say answers false: no proof. */
export async function carriesRecreateMarker(
  provider: ResourceProvider,
  target: { physicalId: string; logicalId: string; resourceType: string },
  token: string,
  signal?: AbortSignal
): Promise<boolean> {
  if (typeof provider.readCurrentState !== 'function') return false;
  const read = provider.readCurrentState.bind(provider);
  // An instance profile's ordinary read names no tag, as its type has none: ask for the marker.
  const properties =
    target.resourceType === INSTANCE_PROFILE
      ? { Tags: [{ Key: RECREATE_MARKER_TAG_KEY, Value: token }] }
      : {};
  const live = await withGuardReadRetry(
    () => read(target.physicalId, target.logicalId, target.resourceType, properties),
    target.resourceType,
    { ...(signal && { signal }), silent: true }
  );
  if (!isPlainObject(live)) return false;
  const replicas = target.resourceType === GLOBAL_TABLE ? live['Replicas'] : undefined;
  return [live, ...(Array.isArray(replicas) ? replicas : [])].some((holder) => {
    const tags = isPlainObject(holder) ? holder['Tags'] : undefined;
    return Array.isArray(tags) && tags.some((tag) => isRecreateMarkerTag(tag, token));
  });
}

/** A caller allowed to create but not to tag must still get the resource back, only unproven. */
export function refusedForItsMarker(
  error: unknown,
  logicalId: string,
  resourceType: string
): boolean {
  if (createdBeforeFailure(error, logicalId, resourceType) !== undefined) return false;
  let link: unknown = error;
  for (let depth = 0; depth < MAX_CAUSE_CHAIN_DEPTH && link instanceof Error; depth++) {
    if (isAccessDeniedError(link) || /Tag/.test(link.name)) return true;
    link = link.cause;
  }
  return false;
}

export interface MarkedCopyScope {
  op: FailedOperation;
  oldType: string;
  physicalId: string;
  provider: ResourceProvider;
  /** The resolved bag the create sends, without the marker. */
  desired: Record<string, unknown>;
  prev: ResourceState;
  stackName: string;
  secrets: RecordedSecretValues;
  ctx: Pick<
    RollbackExecutorContext,
    'region' | 'logger' | 'logOnlyNeedlesFor' | 'nestedChildStack'
  >;
  mask: MaskerFn;
  isInterrupted?: (() => boolean) | undefined;
}

/** What `leftUnsettled` names goes on the record, or an unfinished copy would read as whole. */
export type CompletedCopy = ResourceCreateResult &
  Pick<ResourceUpdateResult, 'leftUnsettled' | 'leftUnsettledItems'>;

/**
 * An earlier run can die between the creating call and the ones after it, so a proven copy may lack
 * what the provider writes later. Only that is sent, against a baseline naming no entry the template
 * does not declare, or the provider would detach what another owner attached meanwhile.
 */
export async function completeMarkedCopy(
  s: MarkedCopyScope,
  identity: string | undefined
): Promise<CompletedCopy> {
  const { provider, oldType, physicalId, desired, op } = s;
  const target = { provider, logicalId: op.logicalId, physicalId, resourceType: oldType };
  const declared = new Set(
    Object.keys(desired).filter((key) => desired[key] !== undefined && desired[key] !== null)
  );
  const pending = await provider.createPendingStatus?.(physicalId, oldType);
  if (pending !== undefined) {
    throw unfinishedCopyRefusal(s, `AWS reports it as ${displaySafe(pending)}`);
  }
  if (await inTransition(s, declared)) throw unfinishedCopyRefusal(s, 'AWS is still creating it');
  const createOnly = new Set(
    (await getCreateOnlyPropertyPaths(oldType))
      .filter((path) => path.length === 1)
      .map((path) => path[0]!)
  );
  const names = new Set(
    [...declared].filter(
      (key) => key !== 'Tags' && !createOnly.has(key) && !SENT_ONLY_BY_CREATE.has(key)
    )
  );
  let missing: string[] = [];
  const held: Record<string, unknown> = {};
  if (names.size > 0) {
    // A recorded list item AWS lacks reads as detached by someone else, so as held: name no lists.
    const recorded = Object.fromEntries(
      Object.entries(desired).filter(([, value]) => !Array.isArray(value))
    );
    const live = await withCurrentResourceSecrets(s.secrets, () =>
      readLive({ ...target, recordedProperties: recorded, desired }, names)
    );
    if (live === undefined || live === 'unreadable') {
      throw unfinishedCopyRefusal(s, 'cdkd could not read all of it');
    }
    const cmp = await sentValueComparator(provider, oldType, physicalId, desired);
    const sent = sentDesiredOf(cmp, desired);
    const unheld = (key: string, shown: Record<string, unknown>): boolean =>
      sentValueUnheld(cmp, key, desired, sent, shown, physicalId);
    missing = [...names]
      .filter(
        (key) =>
          !Object.hasOwn(live, key) ||
          (unheld(key, live) &&
            (!Array.isArray(live[key]) ||
              unheld(key, { ...live, [key]: declaredPart(desired[key], live[key]) })))
      )
      .sort();
    for (const key of missing) {
      const own = declaredPart(desired[key], live[key]);
      if (own !== undefined) held[key] = own;
    }
  }
  const attributes = await liveAttributes(s, identity);
  let updated: Awaited<ReturnType<typeof updateWithRollbackRetry>>;
  if (missing.length > 0) {
    s.ctx.logger.debug(
      safeMsg`  Rollback: completing ${shownLogicalId(op.logicalId)}: ${missing.map((key) => displaySafe(key)).join(', ')}`
    );
    const settled = Object.entries(desired).filter(([key]) => !missing.includes(key));
    const previous = { ...Object.fromEntries(settled), ...held };
    updated = await sendUpdate(s, desired, previous, {
      recordedAttributes: attributes,
      // Without it a revert that adds a property reads as one over a removal, which some skip.
      unsettledProperties: new Set(missing),
    });
    if (updated !== undefined && updated.physicalId !== physicalId) {
      throw unfinishedCopyRefusal(s, 'completing it moved it to another id');
    }
  }
  return {
    physicalId,
    attributes: { ...attributes, ...updated?.attributes },
    ...(updated?.effectiveProperties !== undefined && {
      effectiveProperties: updated.effectiveProperties,
    }),
    ...(updated?.leftUnsettled !== undefined && { leftUnsettled: updated.leftUnsettled }),
    ...(updated?.leftUnsettledItems !== undefined && {
      leftUnsettledItems: updated.leftUnsettledItems,
    }),
  };
}

/** Always part of the creating call, and never read back or not as sent: do not re-send it. */
const SENT_ONLY_BY_CREATE: ReadonlySet<string> = new Set(['Attachments', 'Code', 'Content']);

function entryName(entry: unknown): string | undefined {
  if (!isPlainObject(entry)) return undefined;
  const name = entry['IndexName'] ?? entry['Region'];
  return typeof name === 'string' ? name : undefined;
}

/** What AWS holds of a declared value, without the entries and members another owner added. */
function declaredPart(declared: unknown, live: unknown): unknown {
  if (live === undefined || live === null) return undefined;
  if (Array.isArray(live)) {
    if (!Array.isArray(declared)) return undefined;
    // An index or replica that lacks only a setting must not read as absent: it would be added again.
    const named = declared.filter((own) => entryName(own) !== undefined);
    return [
      ...live.filter((entry) => declared.some((own) => deepEqual(own, entry))),
      ...named.flatMap((own) => {
        const held: unknown = live.find((entry) => entryName(entry) === entryName(own));
        return held === undefined || deepEqual(own, held) ? [] : [declaredPart(own, held)];
      }),
    ];
  }
  if (!isPlainObject(live)) return live;
  if (!isPlainObject(declared)) return undefined;
  const own = Object.fromEntries(
    Object.keys(declared)
      .map((key) => [
        key,
        declaredPart(declared[key], Object.hasOwn(live, key) ? live[key] : undefined),
      ])
      .filter(([, value]) => value !== undefined)
  );
  // A policy document with a statement added is shown whole, or no update would be sent.
  return declared['Statement'] !== undefined && deepEqual(own, declared) ? live : own;
}

async function inTransition(s: MarkedCopyScope, names: ReadonlySet<string>): Promise<boolean> {
  const { provider, physicalId, op, oldType, desired } = s;
  if (provider.unsettledInTransition !== undefined) {
    const moving = await withGuardReadRetry(
      () => provider.unsettledInTransition!(physicalId, op.logicalId, oldType, names, desired),
      op.logicalId
    );
    return moving.size > 0;
  }
  if (provider.ownUpdateInTransition === undefined) return false;
  const moving = await withGuardReadRetry(
    () => provider.ownUpdateInTransition!(physicalId, oldType, names),
    op.logicalId
  );
  return moving.size > 0;
}

/** The attributes the old record held, read again: the copy's can differ from the deleted one's. */
async function liveAttributes(
  s: MarkedCopyScope,
  identity: string | undefined
): Promise<Record<string, unknown>> {
  const { provider, physicalId, oldType, op, prev } = s;
  const found = await withCurrentResourceSecrets(s.secrets, () =>
    withGuardReadRetry(
      async () =>
        provider.import?.({
          logicalId: op.logicalId,
          resourceType: oldType,
          stackName: s.stackName,
          region: s.ctx.region,
          properties: s.desired,
          knownPhysicalId: physicalId,
        }),
      op.logicalId
    )
  );
  const attributes: Record<string, unknown> =
    found?.physicalId === physicalId ? { ...found.attributes } : {};
  for (const key of Object.keys(prev.attributes ?? {})) {
    if (Object.hasOwn(attributes, key)) continue;
    const value = await provider
      .getAttribute?.(physicalId, oldType, key, op.logicalId)
      .catch(() => undefined);
    if (value !== undefined && value !== null) attributes[key] = value;
  }
  const key = SURVIVOR_IDENTITY_ATTRIBUTES[oldType];
  if (key !== undefined && identity !== undefined) attributes[key] = identity;
  return attributes;
}

function sendUpdate(
  s: MarkedCopyScope,
  desired: Record<string, unknown>,
  previous: Record<string, unknown>,
  context: Pick<UpdateContext, 'recordedAttributes' | 'unsettledProperties'>
): ReturnType<typeof updateWithRollbackRetry> {
  const { op, ctx } = s;
  return updateWithRollbackRetry(
    s.provider,
    [
      op.logicalId,
      s.physicalId,
      s.oldType,
      desired,
      previous,
      {
        maskSecrets: createSecretMasker(s.secrets),
        expectedRegion: ctx.region,
        replayingState: true,
        ...restoredObservedContext(s.prev),
        ...context,
        // A provider that derives another name than the copy's would replace the restored resource.
        beforeReplace: async () => {
          throw markNonRetryable(
            unfinishedCopyRefusal(s, 'its update would replace it, which this step must never do')
          );
        },
      },
    ],
    op.logicalId,
    ctx.logger,
    s.isInterrupted,
    s.secrets,
    s.mask,
    ctx.logOnlyNeedlesFor?.(op.logicalId),
    true
  );
}

/** Best effort: the record and the journal already prove the copy, so a tag left behind is harmless. */
export async function removeRecreateMarker(
  s: MarkedCopyScope,
  token: string,
  recordedAttributes: Record<string, unknown> | undefined
): Promise<void> {
  const marked = withRecreateMarker(s.oldType, s.ctx.region, s.desired, token);
  if (marked === undefined) return;
  try {
    await sendUpdate(s, s.desired, marked, { recordedAttributes });
  } catch (error) {
    warnMarkerLeft(s, error);
  }
}

/** Without `error`, the tag stays on purpose: nothing else proves the copy. */
export function warnMarkerLeft(
  s: Pick<MarkedCopyScope, 'op' | 'mask'> & { ctx: Pick<RollbackExecutorContext, 'logger'> },
  error?: unknown
): void {
  const why =
    error === undefined
      ? 'the journal could not record the re-create, and the tag still proves it'
      : `it could not be removed: ${displaySafe(s.mask(describeAwsFailure(error).detail))}`;
  s.ctx.logger.warn(
    safeMsg`  Rollback: the re-created ${shownLogicalId(s.op.logicalId)} keeps the tag ${RECREATE_MARKER_TAG_KEY}: ${why}. The resource is restored; remove the tag by hand if a later cdkd rollback does not.`
  );
}

function unfinishedCopyRefusal(s: MarkedCopyScope, why: string): Error {
  const rerun = rerunRollbackPhrase(s.ctx, cdkdRemedy('cdkd rollback'));
  return ownRemedyError(
    new CdkdError(
      `An earlier rollback re-created ${refusalLogicalId(s.op.logicalId)} ` +
        `(${refusalResourceType(s.oldType)}) and stopped before it was recorded, and ${why}. ` +
        `Nothing was created again and the journal is kept: wait until the resource is ready, or ` +
        `delete it if AWS reports it failed, then re-run ${rerun}.`,
      'ROLLBACK_RECREATE_UNFINISHED'
    )
  );
}
