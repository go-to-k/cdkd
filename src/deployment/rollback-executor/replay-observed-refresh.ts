import { withoutRedactedSiblingMembers } from '../../provisioning/sibling-owned-members/redacted-siblings.js';
import { withDriftOnlyKeysCarried } from '../../provisioning/drift-only-read-keys.js';
import { stampObservedCaptureMissed } from '../observed-capture-missed.js';
import { RESOURCE_NOT_FOUND, type ResourceProvider } from '../../types/resource.js';
import {
  listAcceptedRemovals,
  stampCcUnsetKeysAtCapture,
} from '../../provisioning/cc-unset-at-capture.js';
import {
  isReplacedByRevert,
  stampUndeclaredWrittenKeys,
  undeclaredWrittenKeysOf,
} from '../../provisioning/undeclared-unset-recapture.js';
import type { ResourceState } from '../../types/state.js';
import { unsettledPropertiesOf } from '../../state/unsettled-properties.js';
import type { OtherStackMembers } from '../other-stack-members.js';
import { hasAddressablePhysicalId } from '../../state/malformed-resources-bag.js';
import { describeAwsFailure } from '../../utils/aws-failure-text.js';
import { asIsMessage, safeMsg } from '../../utils/display-safe.js';
import { listedAsKept, withKeptSiblings } from '../outside-members.js';
import { buildReadCurrentStateContext } from '../read-current-state-context.js';
import { baselineHoldingExpected } from '../expected-baseline.js';
import { keptUndeclaredKeys, unsentKeys } from '../unsent-baseline.js';
import { baselineAfterRevert } from './replay-revert-unapplied.js';
import { withCurrentResourceSecrets } from '../resource-secrets-scope.js';
import {
  maskedLeafCoordinatesOf,
  scrubResourceRecord,
  withOffTemplateEchoesMasked,
  type PriorSecretRecord,
  type RecordedSecretValues,
} from '../secret-redaction.js';

export interface ObservedBaselineRefresh {
  provider: ResourceProvider;
  routedTo?: ResourceState['provisionedBy'];
  op: {
    readonly logicalId: string;
    readonly resourceType: string;
    readonly properties?: Record<string, unknown> | undefined;
    readonly attemptedProperties?: Record<string, unknown> | undefined;
  };
  /** What the revert undid, where that is not every key the failed update attempted. */
  sent?:
    | { readonly from: Record<string, unknown>; readonly names: ReadonlySet<string> }
    | undefined;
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
  otherStacks?: OtherStackMembers | undefined;
  publicTokens: ReadonlySet<string>;
}

/**
 * When unsure, keep the existing baseline: absent `observedProperties` also means a refused import
 * baseline, which a refresh must not refill.
 */
export async function withRefreshedObservedBaseline(
  replayed: ResourceState,
  refresh: ObservedBaselineRefresh
): Promise<ResourceState> {
  const { provider, restored } = refresh;
  const record = await withNewestSnapshot(replayed, refresh);
  // Without a read, a snapshot of only some keys would report every other one.
  const unreadRecord = replayed.observedProperties === undefined ? replayed : record;
  if (refresh.capture === false) return unread(unreadRecord, refresh);
  if (record.observedBaselineRefused === true) return record;
  if (record.observedProperties === undefined && refresh.recreated !== true)
    return unread(unreadRecord, refresh);
  if (!provider.readCurrentState || !hasAddressablePhysicalId(record))
    return unread(unreadRecord, refresh);
  const noEchoFields = restored as { noEchoLeaves?: unknown; noEchoAttributeNames?: unknown };
  if (
    marksNoEchoLeaf(noEchoFields.noEchoLeaves) ||
    noEchoFields.noEchoAttributeNames !== undefined ||
    refresh.noEcho.substituted.length > 0 ||
    maskedLeafCoordinatesOf(restored.properties).length > 0 ||
    maskedLeafCoordinatesOf(record.observedProperties).length > 0
  ) {
    return unread(unreadRecord, refresh);
  }
  const readCurrentState = provider.readCurrentState.bind(provider);
  // The record being restored must stand for its own id, not the failed deploy's record still held
  // there.
  const readContext = buildReadCurrentStateContext(
    {
      ...refresh.otherStacks?.droppedRecords(),
      resources: { ...refresh.stateResources, [refresh.op.logicalId]: record },
    },
    refresh.op.logicalId
  );
  let observed: Record<string, unknown> | typeof RESOURCE_NOT_FOUND | undefined;
  try {
    observed = await withCurrentResourceSecrets(refresh.secrets, () =>
      refresh.inScope(() =>
        readCurrentState(
          record.physicalId,
          refresh.op.logicalId,
          refresh.op.resourceType,
          refresh.desiredProps ?? {},
          { ...readContext, afterOwnWrite: true }
        )
      )
    );
  } catch (err) {
    refresh.logger.debug(
      safeMsg`Rollback: observedProperties refresh for ${refresh.mask(refresh.op.logicalId)} (${refresh.mask(refresh.op.resourceType)}) failed: ${asIsMessage(refresh.mask(describeAwsFailure(err).detail))}; ${refresh.recreated === true || isReplacedByRevert(record) ? 'the re-created record has no drift baseline until a deploy captures one' : 'the restored record keeps its previous drift baseline'}.`
    );
    return unread(unreadRecord, refresh, true);
  }
  if (observed === undefined || observed === RESOURCE_NOT_FOUND) {
    return unread(unreadRecord, refresh, observed === RESOURCE_NOT_FOUND);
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
  // Only a completed forward op's bag is evidence AWS holds a key; a failed op's attempted bag is
  // not.
  const forward = forwardRecordOf(refresh);
  if (inPlace) {
    observed = withDriftOnlyKeysCarried(
      observed,
      provider,
      refresh.op.resourceType,
      restored.properties,
      record,
      [forward?.properties, refresh.op.properties, refresh.op.attemptedProperties],
      refresh.op.properties
    );
  }
  let held = observed;
  const { otherStacks } = refresh;
  const reading = {
    record: { ...record, properties: refresh.desiredProps ?? record.properties },
    previous: record.observedProperties,
    siblings: () => readContext.siblings,
  };
  const settle =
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
  const { baseline: baselineRead, kept } = await baselineAfterRevert({
    logicalId: refresh.op.logicalId,
    record,
    earlier: record.observedProperties && withoutRedacted(record.observedProperties),
    proof: restored.observedProperties,
    reverted: inPlace ? revertedBags(refresh) : [],
    sent: refresh.sent?.names,
    converged: unsettledPropertiesOf(forward),
    read: held,
    otherRoute:
      refresh.routedTo !== undefined &&
      record.provisionedBy !== undefined &&
      refresh.routedTo !== record.provisionedBy,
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
      properties: restored.properties,
      observedProperties: baselineRead,
    },
    refresh.secrets,
    undefined,
    undefined,
    { observed: 'same-generation' }
  ).observedProperties;
  if (scrubbed === undefined) return unread(unreadRecord, refresh);
  // An earlier value is in state form already, and the claim above is about the read.
  const carried = pick(baselineRead, kept);
  const refreshed = withOffTemplateEchoesMasked(
    { ...record, observedProperties: { ...scrubbed, ...carried } },
    { properties: restored.properties, readback: held },
    refresh.publicTokens,
    forwardGenerationsOf(record, refresh)
  );
  const stamped = { ...refreshed };
  stampCcUnsetKeysAtCapture(stamped, refresh.provider, refresh.routedTo);
  stampUndeclaredWrittenKeys(stamped, writtenKeys);
  return stamped;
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
    current?.physicalId !== record.physicalId ||
    current.observedBaselineRefused === true ||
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
    if (before !== undefined && !Object.hasOwn(before, key) && !undeclared.includes(key)) continue;
    // The record lists masked positions by path, so a key with one stays as the journal has it.
    if (maskedLeafCoordinatesOf([before?.[key], now[key]]).length > 0) continue;
    if (Object.hasOwn(now, key)) observed[key] = now[key];
    else delete observed[key];
  }
  const newest = { ...record, observedProperties: observed };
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
  return withOffTemplateEchoesMasked(
    withoutReplacedBaseline(record),
    {},
    refresh.publicTokens,
    forwardGenerationsOf(record, refresh)
  );
}

function withoutReplacedBaseline(record: ResourceState): ResourceState {
  if (!isReplacedByRevert(record)) return record;
  const {
    observedProperties: _staleObserved,
    observedMaskedLeaves: _staleMaskedLeaves,
    noEchoValueMacs: _staleMacs,
    ccReadModelOmittedKeys: _staleReadModelKeys,
    ccUnsetKeysAtCapture: _staleUnsetKeys,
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
