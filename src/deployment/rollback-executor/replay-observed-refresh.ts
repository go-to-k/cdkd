import { withoutRecreateMarkerTag } from './recreate-marker-tag.js';
import { withGuardReadRetry } from '../guard-read-retry.js';
import { withTakenWriteNotes } from '../../provisioning/taken-write-notes.js';
import {
  withDeclaredTagsWhereNeverRead,
  settleUnreadKeysAtCapture,
  unreadKeyOf,
  withUnreadFromBaseline,
  withoutUnreadAt,
} from '../../provisioning/unread-keys.js';
import { holdsOnlyReadOnlyMembers } from '../../provisioning/cc-read-only-removal-proof.js';
import { isDeepStrictEqual } from 'node:util';
import { withoutRedactedSiblingMembers } from '../../provisioning/sibling-owned-members/redacted-siblings.js';
import {
  driftOnlyReadKeysOf,
  withDriftOnlyKeysCarried,
} from '../../provisioning/drift-only-read-keys.js';
import { stampObservedCaptureMissed } from '../observed-capture-missed.js';
import {
  RESOURCE_NOT_FOUND,
  type ResourceProvider,
  type ResourceUpdateResult,
} from '../../types/resource.js';
import {
  isCapturedEmpty,
  listAcceptedRemovals,
  stampCcUnsetKeysAtCapture,
  stampProviderOf,
} from '../../provisioning/cc-unset-at-capture.js';
import {
  isReplacedByRevert,
  stampUndeclaredWrittenKeys,
  undeclaredWrittenKeysOf,
} from '../../provisioning/undeclared-unset-recapture.js';
import { settledWithDropped } from './dropped-before.js';
import type { ResourceState } from '../../types/state.js';
import { scalingOwnedPaths } from '../../provisioning/sibling-owned-members/scaling-owned.js';
import { withClusterDecidedValues } from '../../provisioning/db-cluster-member-baseline.js';
import { withoutMirroredValues } from '../../cli/commands/drift/baseline-keys.js';
import { customResourceWrittenDriftKeys } from '../../cli/commands/drift/custom-resource-written-keys.js';
import {
  unsettledPropertiesOf,
  withLeftUnsettled,
  withUnsettledProperties,
} from '../../state/unsettled-properties.js';
import type { OtherStackMembers } from '../other-stack-members.js';
import { hasAddressablePhysicalId } from '../../state/malformed-resources-bag.js';
import { describeAwsFailure } from '../../utils/aws-failure-text.js';
import { asIsMessage, safeMsg } from '../../utils/display-safe.js';
import { listedAsKept, withKeptSiblings } from '../outside-members.js';
import { buildReadCurrentStateContext } from '../read-current-state-context.js';
import { baselineHoldingExpected } from '../expected-baseline.js';
import { withoutDroppedTags } from '../dropped-tags.js';
import { keepRecordedIdentity } from '../recorded-identity-attributes.js';
import { keptUndeclaredKeys, unsentKeys } from '../unsent-baseline.js';
import { getCreateOnlyPropertyPaths } from '../../provisioning/create-only-properties.js';
import { cdkdRemedy, proseQuoted } from '../../utils/pasteable-command.js';
import {
  canLeaveBehind,
  changedBefore,
  changedOutside,
  forwardLeftovers,
  isEarlierSpelling,
  isPutBack,
  isSetBy,
  isUnmoved,
  movedByPutBack,
  possibleLeftovers,
  stillLeft,
  isWrittenBySibling,
  leftoverName,
  putBackBags,
  sendableLeftovers,
  withLeftovers,
  type ForwardLeftover,
  type LeftoverBags,
} from './forward-leftovers.js';
import { type PriorBaseline, withPriorSnapshot } from './prior-baseline.js';
import { withRevertedPlainKeys } from './replay-masked-baseline.js';
import { withVersionsPutBack } from '../same-content-versions.js';
import { baselineAfterRevert } from './replay-revert-unapplied.js';
import { OWN_WRITE_REREAD_DELAYS_MS } from '../../provisioning/settle-after-own-write.js';
import { deadlineSleep } from '../resource-deadline.js';
import { withCurrentResourceSecrets } from '../resource-secrets-scope.js';
import type { TagSend } from '../../provisioning/tag-sends.js';
import { changedTagKeys, withNewerUnsentTags, withStaleTagsMasked } from '../unsent-tags.js';
import { withChosenNoted } from '../mirrored-members.js';
import { withNewerUnsentMembers } from '../unsent-members.js';
import {
  createSecretMasker,
  recordNoEchoAttributeValues,
  maskedLeafCoordinatesOf,
  scrubResourceRecord,
  withOffTemplateEchoesMasked,
  type PriorSecretRecord,
  type RecordedSecretValues,
} from '../secret-redaction.js';
import { replaceUnheldBaselineSecrets } from '../secret-redaction/redact-state/unheld-secrets.js';

export interface ObservedBaselineRefresh {
  provider: ResourceProvider;
  routedTo?: ResourceState['provisionedBy'];
  providerRegistry?: Parameters<typeof stampProviderOf>[0] | undefined;
  /** Values the revert sent that the restored template does not declare. */
  sentBeside?: Readonly<Record<string, unknown>> | undefined;
  op: {
    readonly logicalId: string;
    readonly resourceType: string;
    readonly properties?: Record<string, unknown> | undefined;
    readonly attemptedProperties?: Record<string, unknown> | undefined;
    readonly previousState?: ResourceState | undefined;
  };
  /** What the revert undid, where that is not every key the failed update attempted. */
  sent?:
    | { readonly from: Record<string, unknown>; readonly names: ReadonlySet<string> }
    | undefined;
  /** The tag plans of the revert. */
  tagSends?: readonly TagSend[] | undefined;
  /** What the revert says it left as AWS held it. */
  leftOut?: readonly string[] | undefined;
  desiredProps: Record<string, unknown> | undefined;
  restored: ResourceState;
  stateResources: Record<string, ResourceState>;
  secrets: RecordedSecretValues;
  noEcho: { readonly substituted: readonly unknown[] };
  mask: (text: string) => string;
  logger: { debug(message: string): void; warn?(message: string): void };
  inScope: <T>(fn: () => Promise<T>) => Promise<T>;
  // Only `false` skips the capture.
  capture: boolean | undefined;
  recreated?: true | undefined;
  /** The re-create's marker, which the copy still carries when it is read. */
  recreateToken?: string | undefined;
  otherStacks?: OtherStackMembers | undefined;
  publicTokens: ReadonlySet<string>;
  /** The failed update's bag, resolved. */
  forwardProps?: Record<string, unknown> | undefined;
  /** Whether the failed deploy's update of the resource completed. */
  applied?: boolean | undefined;
  priorBaseline?: ((record: ResourceState) => PriorBaseline | undefined) | undefined;
  /** Sends one more update, from the second bag to the first. */
  resend?:
    | ((
        desired: Record<string, unknown>,
        previous: Record<string, unknown>,
        markUnsettled: (name: string) => void
      ) => Promise<ResourceUpdateResult | undefined>)
    | undefined;
  isInterrupted?: (() => boolean) | undefined;
}

/**
 * When unsure, keep the existing baseline: absent `observedProperties` also means a refused import
 * baseline, which a refresh must not refill.
 */
export async function withRefreshedObservedBaseline(
  replayed: ResourceState,
  reverted: ObservedBaselineRefresh
): Promise<ResourceState> {
  const refresh = onRecordedRoute(replayed, reverted);
  const { provider, restored } = refresh;
  let record = await withNewestSnapshot(replayed, refresh);
  // A change accepted since the failed deploy: the template still holds the value before it.
  const accepted = Object.keys(record.observedProperties ?? {}).filter(
    (key) =>
      !isDeepStrictEqual(record.observedProperties?.[key], replayed.observedProperties?.[key])
  );
  // Without a read, a snapshot of only some keys would report every other one.
  const unreadRecord = replayed.observedProperties === undefined ? replayed : record;
  if (refresh.capture === false) return unread(unreadRecord, refresh);
  if (record.observedBaselineRefused === true) return record;
  if (!provider.readCurrentState || !hasAddressablePhysicalId(record))
    return unread(unreadRecord, refresh);
  const noEchoFields = restored as { noEchoLeaves?: unknown; noEchoAttributeNames?: unknown };
  let prior: PriorBaseline | undefined;
  const hasSnapshot = record.observedProperties !== undefined;
  if (!hasSnapshot && refresh.recreated !== true) {
    if (isReplacedByRevert(record)) return unread(unreadRecord, refresh);
    prior = refresh.priorBaseline?.(record);
    record = withPriorSnapshot(record, prior);
  }
  // Such a read is never stored: it is only looked at for what the failed deploy left.
  const lookOnly =
    (!hasSnapshot && refresh.recreated !== true && prior === undefined) ||
    marksNoEchoLeaf(noEchoFields.noEchoLeaves) ||
    noEchoFields.noEchoAttributeNames !== undefined ||
    refresh.noEcho.substituted.length > 0 ||
    maskedLeafCoordinatesOf(restored.properties).length > 0 ||
    maskedLeafCoordinatesOf(record.observedProperties).length > 0;
  const settlesPlainKeys =
    lookOnly &&
    replayed.observedProperties !== undefined &&
    refresh.recreated !== true &&
    !isReplacedByRevert(record) &&
    !isOtherRoute(record, refresh, undefined);
  if ((lookOnly && !settlesPlainKeys) || prior !== undefined) {
    const bags = leftoverBagsOf(record, refresh, undefined, prior);
    const known =
      carriedOf(record, refresh).length > 0 ||
      (refresh.applied === true && prior !== undefined && bags?.forwardRead !== undefined);
    const again = prior !== undefined &&
      bags !== undefined && { ...bags, earlier: refresh.desiredProps ?? {} };
    if (
      bags === undefined ||
      !(known || canLeaveBehind(bags) || (again !== false && canLeaveBehind(again)))
    ) {
      return unread(unreadRecord, refresh);
    }
  }
  const readCurrentState = provider.readCurrentState.bind(provider);
  // The record being restored stands for its own id, not the failed deploy's record held there.
  const readContext = buildReadCurrentStateContext(
    {
      ...refresh.otherStacks?.droppedRecords(),
      resources: { ...refresh.stateResources, [refresh.op.logicalId]: record },
    },
    refresh.op.logicalId
  );
  const undone = refresh.op.attemptedProperties ?? refresh.op.properties;
  const unreadIn = new WeakMap<object, ReadonlySet<string>>();
  const readLive = async (): Promise<Read> => {
    const notes = new Map<string, unknown>();
    const live = await withCurrentResourceSecrets(refresh.secrets, () =>
      refresh.inScope(() =>
        withGuardReadRetry(
          () => {
            const unreadKeys = new Set<string>();
            readContext.unreadKeys = unreadKeys;
            return withTakenWriteNotes(notes, () =>
              readCurrentState(
                record.physicalId,
                refresh.op.logicalId,
                refresh.op.resourceType,
                refresh.desiredProps ?? {},
                {
                  ...readContext,
                  unreadKeys,
                  afterOwnWrite: true,
                  ...(undone !== undefined && { previousProperties: undone }),
                  ...(refresh.recreated !== true &&
                    !isReplacedByRevert(record) &&
                    record.observedProperties !== undefined && {
                      previousBaseline: record.observedProperties,
                    }),
                }
              )
            );
          },
          refresh.op.logicalId,
          { silent: true }
        )
      )
    );
    const answer =
      refresh.recreateToken !== undefined && typeof live === 'object'
        ? withoutRecreateMarkerTag(live, refresh.recreateToken)
        : live;
    if (typeof answer === 'object') unreadIn.set(answer, readContext.unreadKeys ?? new Set());
    return answer;
  };
  let observed: Record<string, unknown> | typeof RESOURCE_NOT_FOUND | undefined;
  let leftovers: ForwardLeftover[] = [];
  let putBack: PutBack = { sent: false, unsettled: [] };
  try {
    observed = await readLive();
    if (observed !== undefined && observed !== RESOURCE_NOT_FOUND) {
      leftovers = leftoversIn(observed, record, refresh, readContext.siblings, prior);
      putBack = await putBackLeftovers(
        observed,
        record,
        leftovers,
        refresh,
        readContext.siblings,
        prior,
        accepted
      );
      if (putBack.sent) {
        const before = leftovers;
        const first = leftoverBagsOf(record, refresh, readContext.siblings, prior, observed);
        const again = await settledRead(await readLive(), putBack, readLive, refresh);
        if (again !== undefined && again !== RESOURCE_NOT_FOUND) {
          observed = again;
          leftovers = leftoversIn(again, record, refresh, readContext.siblings, prior);
          const earlier = record.observedProperties ?? {};
          const read = withUnreadFromBaseline(again, earlier, unreadIn.get(again) ?? new Set());
          const moved = first === undefined ? [] : movedByPutBack(first, read, before);
          leftovers.push(...moved);
          warnMoved(moved, refresh);
          putBack.unsettled = putBack.unsettled.filter((name) => {
            const own = before.filter(({ path }) => path[0] === name);
            return own.length === 0 || own.some((left) => !isPutBack(again, left));
          });
        }
      }
    }
  } catch (err) {
    refresh.logger.debug(
      safeMsg`Rollback: observedProperties refresh for ${refresh.mask(refresh.op.logicalId)} (${refresh.mask(refresh.op.resourceType)}) failed: ${asIsMessage(refresh.mask(describeAwsFailure(err).detail))}; ${refresh.recreated === true || isReplacedByRevert(record) ? 'the re-created record has no drift baseline until a deploy captures one' : 'the restored record keeps its previous drift baseline'}.`
    );
    const compared = unreadRecord.observedProperties !== undefined;
    if (observed === undefined) {
      const bags = leftoverBagsOf(record, refresh, readContext.siblings, prior);
      warnUnchecked(bags, record, refresh, compared);
    } else {
      warnLeftovers(leftovers, record, refresh, compared);
    }
    return afterPutBack(unread(unreadRecord, refresh, true), putBack);
  }
  if (observed === undefined || observed === RESOURCE_NOT_FOUND) {
    if (observed === undefined) {
      const bags = leftoverBagsOf(record, refresh, readContext.siblings, prior);
      warnUnchecked(bags, record, refresh, unreadRecord.observedProperties !== undefined);
    }
    return unread(unreadRecord, refresh, observed === RESOURCE_NOT_FOUND);
  }
  // A later read that failed is not the one kept.
  const unreadKeys = unreadIn.get(observed) ?? new Set();
  if (lookOnly || (prior !== undefined && leftovers.length === 0)) {
    warnLeftovers(leftovers, record, refresh, unreadRecord.observedProperties !== undefined);
    const settled = settlesPlainKeys
      ? await withRevertedPlainKeys({
          logicalId: refresh.op.logicalId,
          record,
          read: observed,
          reverted: revertedBags(refresh),
          keptAsIs: new Set([
            ...leftovers.flatMap(({ path }) => (typeof path[0] === 'string' ? [path[0]] : [])),
            ...putBack.unsettled,
            ...[...unreadKeys].map(unreadKeyOf),
          ]),
          secrets: refresh.secrets,
          provider,
          readContext,
        })
      : unreadRecord;
    return afterPutBack(unread(settled, refresh), putBack);
  }
  const inPlace = refresh.recreated !== true && !isReplacedByRevert(record);
  // Now, not only at the save: this rollback may delete the sibling's record before it.
  const withoutRedacted = (bag: Record<string, unknown>): Record<string, unknown> =>
    withoutRedactedSiblingMembers(
      refresh.op.resourceType,
      record.physicalId,
      bag,
      refresh.desiredProps,
      readContext.siblings,
      {
        previous: record.observedProperties,
        context: { ...readContext, afterOwnWrite: true },
      }
    );
  observed = withoutRedacted(observed);
  // Only a completed forward op's bag, not an attempted one, is evidence AWS holds a key.
  const forward = forwardRecordOf(refresh);
  if (inPlace) {
    const read = observed;
    observed = withDriftOnlyKeysCarried(
      observed,
      provider,
      refresh.op.resourceType,
      restored.properties,
      record,
      [forward?.properties, refresh.op.properties, refresh.op.attemptedProperties],
      refresh.op.properties
    );
    // The read never answers these keys, but AWS keeps them.
    for (const [key, live] of Object.entries(observed)) {
      const earlier = record.observedProperties?.[key];
      if (Object.hasOwn(read, key) || isDeepStrictEqual(live, earlier)) continue;
      if (isCapturedEmpty(live) && isCapturedEmpty(earlier)) continue;
      if (leftovers.some(({ path }) => path.length === 1 && path[0] === key)) continue;
      leftovers.push({
        path: [key],
        live,
        sendable: false,
        secret: false,
        ...(earlier !== undefined && { earlier }),
      });
    }
  }
  warnLeftovers(leftovers, record, refresh, true);
  let held = inPlace
    ? withoutDroppedTags(observed, revertedBags(refresh), {
        ...record.properties,
        ...refresh.sentBeside,
      })
    : observed;
  const { otherStacks } = refresh;
  const reading = {
    record: { ...record, properties: refresh.desiredProps ?? record.properties },
    previous: record.observedProperties,
    siblings: () => readContext.siblings,
  };
  const settleOthers =
    inPlace && otherStacks
      ? async (baseline: Record<string, unknown>): Promise<Record<string, unknown>> => {
          const settled = await otherStacks.withoutOthersSecrets({
            ...reading,
            logicalId: refresh.op.logicalId,
            readback: baseline,
            mask: refresh.mask,
          });
          held = withChangedKeys(held, baseline, settled);
          return settled;
        }
      : undefined;
  // The earlier value stays the expected one, so `cdkd drift` reports what is still there.
  const reported = leftovers.filter(({ secret }) => !secret);
  const settle =
    settleOthers === undefined && reported.length === 0
      ? undefined
      : async (baseline: Record<string, unknown>): Promise<Record<string, unknown>> => {
          const settled = (await settleOthers?.(baseline)) ?? baseline;
          // An entry removed from one must leave the other, whose list positions place the masks.
          held = withLeftovers(held, reported, 'earlier');
          return withLeftovers(settled, reported, 'earlier');
        };
  const { baseline: baselineRead, kept } = await baselineAfterRevert({
    logicalId: refresh.op.logicalId,
    record,
    earlier: record.observedProperties && withoutRedacted(record.observedProperties),
    proof: restored.observedProperties,
    reverted: inPlace ? [...revertedBags(refresh), ...(prior?.later ?? [])] : [],
    sent: refresh.sent?.names,
    tagSends: refresh.tagSends,
    leftOut: inPlace && prior === undefined ? refresh.leftOut : undefined,
    converged: unsettledPropertiesOf(forward),
    read: held,
    otherRoute: isOtherRoute(record, refresh, prior),
    provider,
    readContext: withKeptSiblings(readContext, listedAsKept(refresh.otherStacks?.droppedRecords())),
    settle,
    logger: refresh.logger,
  });
  const writtenKeys = undeclaredWrittenKeysOf(
    baselineRead,
    { ...record, provisionedBy: refresh.routedTo ?? record.provisionedBy },
    inPlace ? restored : undefined
  );
  const scrubbed = scrubResourceRecord(
    {
      resourceType: record.resourceType,
      properties: restored.properties,
      observedProperties: baselineRead,
    },
    refresh.secrets,
    undefined,
    undefined,
    { observed: 'same-generation' }
  ).observedProperties;
  if (scrubbed === undefined) return afterPutBack(unread(unreadRecord, refresh), putBack);
  // An earlier value is in state form already, and the claim above is about the read.
  const refreshed = withOffTemplateEchoesMasked(
    { ...record, observedProperties: { ...scrubbed, ...pick(baselineRead, kept) } },
    { properties: restored.properties, readback: held },
    refresh.publicTokens,
    forwardGenerationsOf(record, refresh)
  );
  const stamped = { ...afterPutBack(refreshed, putBack) };
  replaceUnheldBaselineSecrets(stamped, restored.properties, refresh.secrets, {
    isCreated: !inPlace,
    ...(inPlace && { earlier: withoutStaleTags(record, refresh, held) }),
  });
  stampCcUnsetKeysAtCapture(stamped, refresh.provider, refresh.routedTo);
  stampUndeclaredWrittenKeys(stamped, writtenKeys);
  settleUnreadKeysAtCapture(stamped, unreadKeys, inPlace ? record : undefined);
  if (!inPlace) return stamped;
  return withChosenNoted(stamped, revertedBags(refresh), held, forward, record);
}

/** The earlier record as evidence only, never stored. */
const withoutStaleTags = (
  record: ResourceState,
  refresh: ObservedBaselineRefresh,
  read: Record<string, unknown>
): ResourceState =>
  record.observedProperties === undefined
    ? record
    : {
        ...record,
        observedProperties: withStaleTagsMasked(record.observedProperties, {
          resourceType: record.resourceType,
          read,
          before: revertedBags(refresh).filter((bag) => bag !== undefined),
          after: record.properties,
        }),
      };

/**
 * The refresh through the route the restored record names, which read its snapshot and which
 * `cdkd drift` reads by. The failed deploy can have moved the resource to the other one.
 */
function onRecordedRoute(
  record: ResourceState,
  refresh: ObservedBaselineRefresh
): ObservedBaselineRefresh {
  const { providerRegistry } = refresh;
  if (providerRegistry === undefined || !isOtherRoute(record, refresh, undefined)) return refresh;
  if (refresh.recreated === true || isReplacedByRevert(record)) return refresh;
  const own = stampProviderOf(providerRegistry, record);
  if (own?.provisionedBy !== record.provisionedBy || !own?.provider.readCurrentState)
    return refresh;
  // The put-back runs through the revert's route, which can spell the earlier value otherwise.
  return { ...refresh, provider: own.provider, routedTo: own.provisionedBy, resend: undefined };
}

type Read = Record<string, unknown> | typeof RESOURCE_NOT_FOUND | undefined;

/** `first`, read again while it holds none of what the second update sent: AWS can answer late. */
async function settledRead(
  first: Read,
  { result, sentBack = [] }: PutBack,
  read: () => Promise<Read>,
  { isInterrupted }: ObservedBaselineRefresh
): Promise<Read> {
  let answer = first;
  const left = new Set(withLeftUnsettled([], result));
  const waited = sentBack.filter(({ path }) => !left.has(path[0] as string));
  for (const delayMs of OWN_WRITE_REREAD_DELAYS_MS) {
    if (answer === undefined || answer === RESOURCE_NOT_FOUND || isInterrupted?.() === true) break;
    const held = answer;
    if (!waited.some((one) => isUnmoved(held, one) && !isPutBack(held, one))) break;
    await deadlineSleep(delayMs);
    const next = await read().catch(() => undefined);
    if (next === undefined) break;
    answer = next;
  }
  return answer;
}

interface PutBack {
  sent: boolean;
  /** What an accepted second update sent. */
  sentBack?: readonly ForwardLeftover[] | undefined;
  unsettled: string[];
  result?: ResourceUpdateResult | undefined;
}

/** The caller redacts the attributes with the rest of the record. */
function afterPutBack(record: ResourceState, { unsettled, result }: PutBack): ResourceState {
  const settled = unsettled.length === 0 ? record : withUnsettledProperties(record, unsettled);
  if (result?.attributes === undefined) return settled;
  const next = {
    ...settled,
    attributes: keepRecordedIdentity(record.resourceType, record.attributes, {
      ...record.attributes,
      ...result.attributes,
    }),
  };
  return withVersionsPutBack(next, record, unsettled.length === 0);
}

type Siblings = ReturnType<typeof buildReadCurrentStateContext>['siblings'];

/** What only the failed deploy declared and AWS still holds, in a resource the revert updated. */
function leftoversIn(
  live: Record<string, unknown>,
  record: ResourceState,
  refresh: ObservedBaselineRefresh,
  siblings: Siblings,
  prior: PriorBaseline | undefined
): ForwardLeftover[] {
  const bags = leftoverBagsOf(record, refresh, siblings, prior, live);
  if (bags === undefined) return [];
  const left = forwardLeftovers(bags);
  // A deploy in between that also set it can have moved it, so its earlier value is not proven.
  const moved = (one: ForwardLeftover): boolean =>
    prior?.later.some((bag) => isSetBy(bag, one)) === true;
  const own = [
    ...left.map((one) =>
      bags.otherRoute === true || moved(one) ? { ...one, sendable: false } : one
    ),
  ];
  const before = refresh.applied === true ? changedBefore(bags) : [];
  const newer = stillLeft(carriedOf(record, refresh), bags, own);
  const { provider } = refresh;
  const canonicalize = provider.canonicalizeDriftProperties?.bind(provider, record.resourceType);
  const all = [...own, ...newer, ...stillLeft(before, bags, [...own, ...newer])].filter(
    (one) => !isEarlierSpelling(live, one, canonicalize)
  );
  if (prior === undefined) return all;
  return settledWithDropped(all, bags, {
    ...{ before: prior.declared, later: prior.later, after: record.properties ?? {} },
    onCloudControl: refresh.routedTo === 'cc-api',
  });
}

/** What the reverts of newer deploys left, per run: the state bag is one object through it. */
const carriedLeftovers = new WeakMap<object, Map<string, readonly ForwardLeftover[]>>();

/** By the AWS resource: an older deploy's record can name another copy. */
const carryKey = (record: ResourceState, { op }: ObservedBaselineRefresh): string =>
  JSON.stringify([op.logicalId, record.physicalId]);

const carriedOf = (
  record: ResourceState,
  refresh: ObservedBaselineRefresh
): readonly ForwardLeftover[] =>
  carriedLeftovers.get(refresh.stateResources)?.get(carryKey(record, refresh)) ?? [];

function carryLeftovers(
  leftovers: readonly ForwardLeftover[],
  record: ResourceState,
  refresh: ObservedBaselineRefresh
): void {
  const all =
    carriedLeftovers.get(refresh.stateResources) ?? new Map<string, readonly ForwardLeftover[]>();
  carriedLeftovers.set(refresh.stateResources, all.set(carryKey(record, refresh), leftovers));
}

const isOtherRoute = (
  record: ResourceState,
  { routedTo }: ObservedBaselineRefresh,
  prior: PriorBaseline | undefined
): boolean =>
  prior?.otherRoute === true ||
  (routedTo !== undefined &&
    record.provisionedBy !== undefined &&
    routedTo !== record.provisionedBy);

/** Whether `current`'s snapshot is of the same resource, read through the route this one uses. */
const isReadAlike = (
  current: ResourceState | undefined,
  record: ResourceState,
  { routedTo }: ObservedBaselineRefresh
): boolean =>
  current?.physicalId === record.physicalId &&
  (routedTo === undefined ||
    current.provisionedBy === undefined ||
    current.provisionedBy === routedTo);

/** Undefined for a new resource, which holds nothing of the failed deploy's. */
function leftoverBagsOf(
  record: ResourceState,
  refresh: ObservedBaselineRefresh,
  siblings: Siblings,
  prior: PriorBaseline | undefined,
  live: Record<string, unknown> = {}
): LeftoverBags | undefined {
  if (refresh.recreated === true || isReplacedByRevert(record)) return undefined;
  const names = refresh.sent?.names;
  const { forwardProps } = refresh;
  const resolved = forwardProps && names ? pick(forwardProps, [...names]) : forwardProps;
  const current = forwardRecordOf(refresh);
  const { resourceType, physicalId } = record;
  const own = record.observedProperties;
  const maskSecrets = createSecretMasker(refresh.secrets);
  const types = new Set(
    Object.entries(refresh.stateResources)
      .filter(([id]) => id !== refresh.op.logicalId)
      .map(([, { resourceType: type }]) => type)
  );
  const sendable = (bag: Record<string, unknown> | undefined): typeof bag =>
    bag &&
    Object.fromEntries(
      Object.entries(bag).filter(
        ([key, value]) => !holdsOnlyReadOnlyMembers(resourceType, key, value)
      )
    );
  const forward = [
    ...revertedBags(refresh).map((bag) => (names ? pick(bag, [...names]) : bag)),
    resolved,
    // The automatic revert of a failed update starts from the record, which lacks what it sent.
    ...(names ? [refresh.op.attemptedProperties] : []),
  ].map(sendable);
  const withoutCopies = <T extends Record<string, unknown> | undefined>(bag: T) =>
    bag && withoutMirroredValues(resourceType, bag, record.properties);
  live = withoutCopies(live);
  return {
    resourceType,
    desired: refresh.desiredProps,
    forward,
    // A match proves what is left on any route, so another route's spelling only misses one.
    forwardRead:
      (current?.physicalId === record.physicalId || undefined) &&
      withoutCopies(current?.observedProperties),
    earlier:
      own &&
      withoutCopies(
        withClusterDecidedValues(resourceType, refresh.desiredProps, own, live, siblings)
      ),
    live,
    otherRoute: isOtherRoute(record, refresh, prior),
    unorderedPaths: refresh.provider.getDriftUnorderedPaths?.(resourceType),
    unread: new Set(
      [refresh.desiredProps, ...revertedBags(refresh)].flatMap((bag) =>
        driftOnlyReadKeysOf(refresh.provider, resourceType, bag ?? {})
      )
    ),
    isSecret: (value) =>
      stringLeavesOf(value).some((text) => refresh.mask(maskSecrets(text)) !== text),
    written: new Set([
      ...scalingOwnedPaths(resourceType, physicalId, refresh.desiredProps, {
        siblings: siblings ?? {},
      }).map(({ path }) => path[0] as string),
      ...customResourceWrittenDriftKeys(resourceType, physicalId, refresh.desiredProps, siblings),
      ...[live, ...forward]
        .flatMap((bag) => Object.keys(bag ?? {}))
        .filter((key) => isWrittenBySibling(resourceType, key, types)),
    ]),
  };
}

/** A failure leaves the setting to the warning and to `cdkd drift`. */
async function putBackLeftovers(
  live: Record<string, unknown>,
  record: ResourceState,
  leftovers: readonly ForwardLeftover[],
  refresh: ObservedBaselineRefresh,
  siblings: Siblings,
  prior: PriorBaseline | undefined,
  accepted: readonly string[]
): Promise<PutBack> {
  const { desiredProps, resend, op, mask, logger, isInterrupted } = refresh;
  const none = { sent: false, unsettled: [] };
  if (
    !leftovers.some(({ sendable }) => sendable) ||
    resend === undefined ||
    desiredProps === undefined
  )
    return none;
  // The update sends every declared property, so it would undo such a change.
  const bags = leftoverBagsOf(record, refresh, siblings, prior, live);
  if (bags === undefined) return none;
  const written = new Set([...(bags.written ?? []), ...accepted]);
  if (changedOutside({ ...bags, written }, leftovers)) return none;
  let sent = false;
  const marked = new Set<string>();
  try {
    const sendable = sendableLeftovers(
      op.resourceType,
      leftovers,
      await getCreateOnlyPropertyPaths(op.resourceType)
    );
    if (sendable.length === 0 || isInterrupted?.() === true) return none;
    logger.debug(
      safeMsg`Rollback: ${mask(op.logicalId)}: putting back ${mask(sendable.map(leftoverName).join(', '))}, which the revert left as the failed deploy set it.`
    );
    const { desired, previous } = putBackBags(desiredProps, sendable);
    sent = true;
    const result = await resend(desired, previous, (name) => marked.add(name));
    if (result) recordNoEchoAttributeValues(result, refresh.secrets, desired);
    return { sent, sentBack: sendable, unsettled: withLeftUnsettled([], result), result };
  } catch (err) {
    logger.debug(
      safeMsg`Rollback: ${mask(op.logicalId)}: the update putting those settings back failed: ${asIsMessage(mask(describeAwsFailure(err).detail))}.`
    );
    return { sent, unsettled: [...marked] };
  }
}

function warnLeftovers(
  leftovers: readonly ForwardLeftover[],
  record: ResourceState,
  refresh: ObservedBaselineRefresh,
  /** Whether the record has a drift baseline to report them against. */
  compared: boolean
): void {
  const { op, mask, logger } = refresh;
  carryLeftovers(leftovers, record, refresh);
  const say = (all: readonly ForwardLeftover[], next: string): void => {
    for (const reset of [undefined, true] as const) {
      const left = all.filter((one) => one.reset === reset);
      if (left.length === 0) continue;
      const what =
        reset === true
          ? 'the rollback left AWS at another value than before the failed deploy at'
          : 'AWS still holds what the failed deploy left at';
      (logger.warn ?? logger.debug).call(
        logger,
        safeMsg`Rollback: ${mask(op.logicalId)} (${mask(op.resourceType)}): ${asIsMessage(what)} ${mask(left.map(leftoverName).join(', '))}, which the restored template does not declare. ${asIsMessage(next)} (go-to-k/cdkd#9067).`
      );
    }
  };
  const news = leftovers.filter(({ known }) => known !== true);
  const declare = 'declare the value you want there and deploy';
  // Drift skips a key that held nothing, as another resource may fill it.
  const isCompared = ({ path, earlier }: ForwardLeftover): boolean =>
    compared && !(path.length === 1 && earlier !== undefined && isCapturedEmpty(earlier));
  const open = news.filter(({ secret }) => !secret);
  say(
    open.filter(isCompared),
    `'cdkd drift' reports it where it compares that setting, and ${proseQuoted(cdkdRemedy('cdkd drift', '--revert'))} puts back what it can`
  );
  say(
    open.filter((left) => !isCompared(left)),
    `${compared ? '' : 'It may have been there before, as cdkd recorded no earlier value. '}'cdkd drift' has nothing to compare it with: ${declare}`
  );
  say(
    news.filter(({ secret }) => secret),
    `It holds a secret, so 'cdkd drift' does not compare it: ${declare}`
  );
}

function warnMoved(
  moved: readonly ForwardLeftover[],
  { op, mask, logger }: ObservedBaselineRefresh
): void {
  if (moved.length === 0) return;
  (logger.warn ?? logger.debug).call(
    logger,
    safeMsg`Rollback: ${mask(op.logicalId)} (${mask(op.resourceType)}): the update that put a setting back also changed ${mask(moved.map(leftoverName).join(', '))}, which AWS held otherwise than the template declares. 'cdkd drift' reports it where it compares that setting (go-to-k/cdkd#9067).`
  );
}

/** The read failed: names what may be left, and keeps it for the reverts of older deploys. */
function warnUnchecked(
  bags: LeftoverBags | undefined,
  record: ResourceState,
  refresh: ObservedBaselineRefresh,
  compared: boolean
): void {
  const { op, mask, logger } = refresh;
  const carried = carriedOf(record, refresh);
  const named = new Set(carried.map(leftoverName));
  const possible = (bags === undefined ? [] : possibleLeftovers(bags)).filter(
    (left) => !named.has(leftoverName(left))
  );
  if (possible.length === 0) return;
  carryLeftovers([...carried, ...possible], record, refresh);
  (logger.warn ?? logger.debug).call(
    logger,
    safeMsg`Rollback: ${mask(op.logicalId)} (${mask(op.resourceType)}): reading it back failed, so cdkd did not check whether AWS still holds what the failed deploy set at ${mask(possible.map(leftoverName).join(', '))}, which the restored template does not declare. ${asIsMessage(compared ? "'cdkd drift' compares it" : 'Check it in AWS')} (go-to-k/cdkd#9067).`
  );
}

/**
 * `record` with what the current record's snapshot holds at the declared keys no reverted bag
 * changed: that one is newer where `--accept` or `state refresh-observed` ran in between.
 */
async function withNewestSnapshot(
  record: ResourceState,
  refresh: ObservedBaselineRefresh
): Promise<ResourceState> {
  const current = forwardRecordOf(refresh);
  const [before, now] = [record.observedProperties, current?.observedProperties];
  if (
    refresh.recreated === true ||
    isReplacedByRevert(record) ||
    record.observedBaselineRefused === true ||
    now === undefined ||
    !isReadAlike(current, record, refresh) ||
    current?.observedBaselineRefused === true ||
    (before === undefined && maskedLeafCoordinatesOf(now).length > 0)
  ) {
    return record;
  }
  const bags = revertedBags(refresh);
  const undeclared = keptUndeclaredKeys(record.resourceType, record.properties);
  const leftAlone = [...Object.keys(record.properties ?? {}), ...undeclared].filter(
    (key) =>
      !refresh.sent?.names.has(key) &&
      bags.every((bag) => unsentKeys(record.resourceType, bag, record.properties).has(key))
  );
  if (before === undefined) {
    // Such a record is not read, unless that would lose a value recorded since.
    const { seeded } = await baselineHoldingExpected({
      logicalId: refresh.op.logicalId,
      record,
      read: now,
      provider: refresh.provider,
      readContext: buildReadCurrentStateContext(
        { resources: refresh.stateResources },
        refresh.op.logicalId
      ),
      against: 'template',
      keys: new Set(leftAlone),
    });
    if (seeded.length === 0) return record;
  }
  const observed = { ...before };
  for (const key of leftAlone) {
    // A block the revert keeps for Cloud Control was not declared before: no read model is copied.
    if (
      before !== undefined &&
      !Object.hasOwn(before, key) &&
      !undeclared.includes(key) &&
      !Object.hasOwn(refresh.op.previousState?.properties ?? {}, key)
    ) {
      continue;
    }
    // The record lists masked positions by path, so a key with one stays as the journal has it.
    if (maskedLeafCoordinatesOf([before?.[key], now[key]]).length > 0) continue;
    if (Object.hasOwn(now, key)) observed[key] = now[key];
    else delete observed[key];
  }
  let tagged: Record<string, unknown> = observed;
  if (before !== undefined) {
    // Only the older baseline can hold tags that an older cdkd never read.
    tagged = withDeclaredTagsWhereNeverRead(observed, record, now);
    const { resourceType, properties: after } = record;
    for (const key of changedTagKeys(resourceType, bags, after)) {
      if (refresh.sent?.names.has(key)) continue;
      // What the newer capture could not read is unknown, not absent.
      const newer = withoutUnreadAt(now, current!, key);
      if (newer === undefined) continue;
      tagged = withNewerUnsentTags(tagged, newer, { resourceType, key, before: bags, after });
    }
  }
  const merged = await withNewerUnsentMembers(
    tagged,
    (key) => withoutUnreadAt(now, current!, key),
    { resourceType: record.resourceType, before: bags, after: record.properties },
    (key) => before === undefined || refresh.sent?.names.has(key) === true
  );
  const newest = { ...record, observedProperties: merged };
  listAcceptedRemovals(newest, before);
  return newest;
}

function revertedBags(refresh: ObservedBaselineRefresh): Record<string, unknown>[] {
  const { op, sent } = refresh;
  const bags = sent
    ? [sent.from]
    : [op.properties, op.attemptedProperties, forwardRecordOf(refresh)?.properties];
  return bags.filter((bag) => bag !== undefined);
}

const forwardRecordOf = ({
  stateResources,
  op,
}: Pick<ObservedBaselineRefresh, 'stateResources' | 'op'>): ResourceState | undefined =>
  Object.hasOwn(stateResources, op.logicalId) ? stateResources[op.logicalId] : undefined;

/** `bag` with each key that differs between `before` and `after` as `after` has it. */
function withChangedKeys(
  bag: Record<string, unknown>,
  before: Record<string, unknown>,
  after: Record<string, unknown>
): Record<string, unknown> {
  const changed = Object.keys(before).filter((key) => before[key] !== after[key]);
  if (changed.length === 0) return bag;
  const kept = Object.entries(bag).filter(([key]) => !changed.includes(key));
  const taken = Object.entries(after).filter(([key]) => changed.includes(key));
  return Object.fromEntries([...kept, ...taken]);
}

const stringLeavesOf = (value: unknown): string[] =>
  typeof value === 'string'
    ? [value]
    : typeof value === 'object' && value !== null
      ? Object.values(value).flatMap(stringLeavesOf)
      : [];

const pick = (bag: Record<string, unknown>, keys: readonly string[]): Record<string, unknown> =>
  Object.fromEntries(keys.flatMap((key) => (Object.hasOwn(bag, key) ? [[key, bag[key]]] : [])));

function unread(
  record: ResourceState,
  refresh: ObservedBaselineRefresh,
  missed = false
): ResourceState {
  if (missed && (refresh.recreated === true || isReplacedByRevert(record))) {
    // Copy first: `unread` may return `record` itself.
    const copy = { ...unread(record, refresh) };
    stampObservedCaptureMissed(copy, true);
    return copy;
  }
  if (refresh.recreated === true) return record;
  const kept = withOffTemplateEchoesMasked(
    withoutReplacedBaseline(record),
    {},
    refresh.publicTokens,
    forwardGenerationsOf(record, refresh)
  );
  if (kept.observedProperties === undefined) return kept;
  return withChosenNoted(kept, revertedBags(refresh), undefined);
}

function withoutReplacedBaseline(record: ResourceState): ResourceState {
  if (!isReplacedByRevert(record)) return record;
  const {
    observedProperties: _staleObserved,
    observedMaskedLeaves: _staleMaskedLeaves,
    noEchoValueMacs: _staleMacs,
    ccReadModelOmittedKeys: _staleReadModelKeys,
    ccUnsetKeysAtCapture: _staleUnsetKeys,
    acceptedRemovedKeys: _staleAcceptedRemovals,
    unreadKeysAtCapture: _staleUnreadKeys,
    lateReadPathsUnsetAtCapture: _staleLateReadPaths,
    undeclaredWrittenKeys: _staleWrittenKeys,
    observedCaptureMissed: _staleCaptureMissed,
    ...rest
  } = record;
  return rest as ResourceState;
}

/** A keep-on-removal revert leaves forward-set keys in AWS, so their secrets still need masking. */
function forwardGenerationsOf(
  record: ResourceState,
  refresh: ObservedBaselineRefresh
): PriorSecretRecord[] {
  if (refresh.recreated === true) return [];
  const out: PriorSecretRecord[] = [refresh.restored];
  const held = forwardRecordOf(refresh);
  if (held !== undefined && held.physicalId === record.physicalId) out.push(held);
  if (refresh.op.properties !== undefined) out.push({ properties: refresh.op.properties });
  if (refresh.op.attemptedProperties !== undefined) {
    out.push({ properties: refresh.op.attemptedProperties });
  }
  return out;
}

/** An empty `noEchoLeaves` array marks nothing; a malformed value still counts as marked. */
function marksNoEchoLeaf(field: unknown): boolean {
  return field !== undefined && !(Array.isArray(field) && field.length === 0);
}
