import { getCreateOnlyPropertyPaths } from '../../provisioning/create-only-properties.js';
import { createdBeforeFailure } from '../../provisioning/auxiliary-failure.js';
import { createSecretMasker } from '../secret-redaction.js';
import { displaySafe, safeMsg } from '../../utils/display-safe.js';
import { describeAwsFailure } from '../../utils/aws-failure-text.js';
import { cdkdRemedy } from '../../utils/pasteable-command.js';
import { CdkdError } from '../../utils/error-handler.js';
import { isAccessDeniedError } from '../../provisioning/name-lookup.js';
import type { MaskerFn } from '../../provisioning/masked-retry-logger.js';
import type { ResourceCreateResult, ResourceProvider } from '../../types/resource.js';
import type { ResourceState } from '../../types/state.js';
import { withGuardReadRetry } from '../guard-read-retry.js';
import { SURVIVOR_IDENTITY_ATTRIBUTES } from '../recorded-identity-attributes.js';
import { withCurrentResourceSecrets } from '../resource-secrets-scope.js';
import { MAX_CAUSE_CHAIN_DEPTH } from '../retryable-errors/marks.js';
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
import { updateWithRollbackRetry } from './replay-retry.js';
import type { FailedOperation, RollbackExecutorContext } from './types.js';

export const RECREATE_MARKER_TAG_KEY = 'cdkd:rollback-recreate';

const MAX_TAGS = 50;

/**
 * Types whose SDK provider sends `Tags` ({Key, Value} list) inside the call that creates the
 * resource, refuses a taken name, and reads the tags back. A tag written by a later call would leave
 * a window in which the copy is unproven, so such a type must not be added.
 */
export const RECREATE_MARKER_TYPES: ReadonlySet<string> = new Set([
  'AWS::DocDB::DBCluster',
  'AWS::DocDB::DBInstance',
  'AWS::DocDB::DBSubnetGroup',
  'AWS::DynamoDB::Table',
  'AWS::ECR::Repository',
  'AWS::Events::EventBus',
  'AWS::IAM::Role',
  'AWS::IAM::User',
  'AWS::Kinesis::Stream',
  'AWS::Lambda::Function',
  'AWS::Logs::LogGroup',
  'AWS::Neptune::DBCluster',
  'AWS::Neptune::DBInstance',
  'AWS::Neptune::DBSubnetGroup',
  'AWS::RDS::DBCluster',
  'AWS::RDS::DBInstance',
  'AWS::RDS::DBSubnetGroup',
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

/** `undefined` where the tag does not fit: the create is then sent unmarked, as before. */
export function withRecreateMarker(
  properties: Record<string, unknown>,
  token: string
): Record<string, unknown> | undefined {
  const tags = properties['Tags'] ?? [];
  if (!Array.isArray(tags) || tags.length >= MAX_TAGS) return undefined;
  return { ...properties, Tags: [...tags, { Key: RECREATE_MARKER_TAG_KEY, Value: token }] };
}

/** `declares`: whether the template's own bag has the key; without it an emptied list is dropped. */
function withoutMarkerTag(
  bag: Record<string, unknown>,
  declares: boolean
): Record<string, unknown> {
  const tags = bag['Tags'];
  if (!Array.isArray(tags) || !tags.some(isMarkerTag)) return bag;
  const { Tags: _marked, ...rest } = bag;
  const kept = tags.filter((tag) => !isMarkerTag(tag));
  return kept.length > 0 || declares ? { ...rest, Tags: kept } : rest;
}

/** The marker is cdkd's own and short-lived: neither the record nor its drift baseline names it. */
export function withoutRecreateMarker(record: ResourceState, declaresTags: boolean): ResourceState {
  const { observedProperties } = record;
  return {
    ...record,
    properties: withoutMarkerTag(record.properties, declaresTags),
    ...(observedProperties !== undefined && {
      observedProperties: withoutMarkerTag(observedProperties, true),
    }),
  };
}

function isMarkerTag(tag: unknown): boolean {
  return (tag as { Key?: unknown } | null)?.Key === RECREATE_MARKER_TAG_KEY;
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
  const live = await withGuardReadRetry(
    () => read(target.physicalId, target.logicalId, target.resourceType, {}),
    target.resourceType,
    { ...(signal && { signal }), silent: true }
  );
  const tags =
    typeof live === 'object' && live !== null
      ? (live as Record<string, unknown>)['Tags']
      : undefined;
  return (
    Array.isArray(tags) &&
    tags.some((tag) => isMarkerTag(tag) && (tag as { Value?: unknown }).Value === token)
  );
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

/**
 * An earlier run can die between the creating call and the ones after it, so a proven copy may lack
 * what the provider writes later: only what AWS does not show is sent, as additions, so nothing
 * another owner put on the copy is removed.
 */
export async function completeMarkedCopy(
  s: MarkedCopyScope,
  identity: string | undefined
): Promise<ResourceCreateResult> {
  const { provider, oldType, physicalId, desired, op } = s;
  const target = { provider, logicalId: op.logicalId, physicalId, resourceType: oldType };
  const declared = new Set(
    Object.keys(desired).filter((key) => desired[key] !== undefined && desired[key] !== null)
  );
  const moving = await inTransition(s, declared);
  if (moving) throw unfinishedCopyRefusal(s, 'AWS is still creating it');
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
  if (names.size > 0) {
    const live = await withCurrentResourceSecrets(s.secrets, () =>
      readLive({ ...target, recordedProperties: desired, desired }, names)
    );
    if (live === undefined || live === 'unreadable') {
      throw unfinishedCopyRefusal(s, 'cdkd could not read all of it');
    }
    const cmp = await sentValueComparator(provider, oldType, physicalId, desired);
    const sent = sentDesiredOf(cmp, desired);
    missing = [...names]
      .filter(
        (key) =>
          !Object.hasOwn(live, key) || sentValueUnheld(cmp, key, desired, sent, live, physicalId)
      )
      .sort();
  }
  let updated: Awaited<ReturnType<typeof updateWithRollbackRetry>>;
  if (missing.length > 0) {
    s.ctx.logger.debug(
      safeMsg`  Rollback: completing ${shownLogicalId(op.logicalId)}: ${missing.map((key) => displaySafe(key)).join(', ')}`
    );
    const previous = Object.fromEntries(
      Object.entries(desired).filter(([key]) => !missing.includes(key))
    );
    updated = await sendUpdate(s, desired, previous);
    if (updated !== undefined && updated.physicalId !== physicalId) {
      throw unfinishedCopyRefusal(s, 'completing it moved it to another id');
    }
  }
  return {
    physicalId,
    attributes: { ...(await liveAttributes(s, identity)), ...updated?.attributes },
    ...(updated?.effectiveProperties !== undefined && {
      effectiveProperties: updated.effectiveProperties,
    }),
  };
}

/** Never read back, and always part of the creating call: re-sending it would only redeploy it. */
const SENT_ONLY_BY_CREATE: ReadonlySet<string> = new Set(['Code']);

async function inTransition(s: MarkedCopyScope, names: ReadonlySet<string>): Promise<boolean> {
  const { provider, physicalId, op, oldType, desired } = s;
  const read =
    provider.unsettledInTransition !== undefined
      ? () => provider.unsettledInTransition!(physicalId, op.logicalId, oldType, names, desired)
      : provider.ownUpdateInTransition !== undefined
        ? () => provider.ownUpdateInTransition!(physicalId, oldType, names)
        : undefined;
  return read !== undefined && (await withGuardReadRetry(read, op.logicalId)).size > 0;
}

/** The attributes the old record held, read again: the copy's can differ from the deleted one's. */
async function liveAttributes(
  s: MarkedCopyScope,
  identity: string | undefined
): Promise<Record<string, unknown>> {
  const { provider, physicalId, oldType, op, prev } = s;
  const found = await withCurrentResourceSecrets(s.secrets, async () =>
    provider.import?.({
      logicalId: op.logicalId,
      resourceType: oldType,
      stackName: s.stackName,
      region: s.ctx.region,
      properties: s.desired,
      knownPhysicalId: physicalId,
    })
  );
  const attributes: Record<string, unknown> =
    found?.physicalId === physicalId ? { ...found.attributes } : {};
  for (const key of Object.keys(prev.attributes ?? {})) {
    if (Object.hasOwn(attributes, key) || provider.getAttribute === undefined) continue;
    const value = await provider
      .getAttribute(physicalId, oldType, key, op.logicalId)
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
  previous: Record<string, unknown>
): ReturnType<typeof updateWithRollbackRetry> {
  return updateWithRollbackRetry(
    s.provider,
    [
      s.op.logicalId,
      s.physicalId,
      s.oldType,
      desired,
      previous,
      {
        maskSecrets: createSecretMasker(s.secrets),
        expectedRegion: s.ctx.region,
        replayingState: true,
      },
    ],
    s.op.logicalId,
    s.ctx.logger,
    s.isInterrupted,
    s.secrets,
    s.mask,
    s.ctx.logOnlyNeedlesFor?.(s.op.logicalId)
  );
}

/** Best effort: the record and the journal already prove the copy, so a tag left behind is harmless. */
export async function removeRecreateMarker(s: MarkedCopyScope, token: string): Promise<void> {
  const marked = withRecreateMarker(s.desired, token);
  if (marked === undefined) return;
  try {
    await sendUpdate(s, s.desired, marked);
  } catch (error) {
    s.ctx.logger.warn(
      safeMsg`  Rollback: could not remove the tag ${RECREATE_MARKER_TAG_KEY} from the re-created ${shownLogicalId(s.op.logicalId)}: ${displaySafe(s.mask(describeAwsFailure(error).detail))}. The resource is restored; remove the tag by hand if you do not want it.`
    );
  }
}

function unfinishedCopyRefusal(s: MarkedCopyScope, why: string): Error {
  const rerun = rerunRollbackPhrase(s.ctx, cdkdRemedy('cdkd rollback'));
  return ownRemedyError(
    new CdkdError(
      `An earlier rollback re-created ${refusalLogicalId(s.op.logicalId)} ` +
        `(${refusalResourceType(s.oldType)}) and stopped before it was recorded, and ${why}. ` +
        `Nothing was created again and the journal is kept: wait until the resource is ready, then ` +
        `re-run ${rerun}.`,
      'ROLLBACK_RECREATE_UNFINISHED'
    )
  );
}
