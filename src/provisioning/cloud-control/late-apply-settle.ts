/**
 * Writes can become visible after SUCCESS, making a revert sent meanwhile a no-op; poll until
 * stable, re-sending.
 */
import { keysMissingFromIncompleteRead } from '../incomplete-cc-read.js';
import { isRefusedBeforeSend, noteLiveReadEvidence } from './update-live-read.js';
import { withoutKeptHeldBefore } from './elb-classic-held-before.js';
import type { ResourceUpdateResult, UpdateContext } from '../../types/resource.js';
import { ProvisioningError } from '../../utils/error-handler.js';
import { markNonRetryable } from '../../deployment/retryable-errors.js';
import { throwIfDeadlineExpired } from '../../deployment/resource-deadline.js';
import { cdkdRemedy, proseQuoted } from '../../utils/pasteable-command.js';
import type { IdLogSink } from './id-log.js';
import { markMovedIdentifier, previousAtMovedIdentifier } from './moved-identifier.js';
import { FEATURE_GROUP_TYPE, showsFeatures } from './feature-group-second-call.js';
import { InterruptedWaitError } from '../interrupt-watch.js';
import { waitUnlessInterrupted } from './handler-settle.js';
import { withoutDrainingTargets } from './lattice-draining-targets.js';
import { holdsStandIn, sameUncutValue, showsDesired, showsRestored } from './unapplied-update.js';
import { SEGMENT_TYPE, segmentTagsHeld } from './segment-tags.js';
import { SERVICE_TAG_TYPES, withListedTags } from './service-tag-types.js';
import {
  serviceTagBaseline,
  unprovenTagKeys,
  unprovenTagsWarning,
} from './rollback-tag-ownership.js';
import { failedUpdate, keepsOutside, outsideEntries, serviceHolds } from './service-api-update.js';
import { SERVICE_UPDATES } from './service-api-update-types.js';
import { HIDDEN_PROPERTY } from './service-steps.js';
import { canonicalizeRegion } from '../../utils/aws-partition.js';
import { withoutServiceAddedEntries } from '../cc-service-added-entries.js';
import {
  keptAliasEntriesWarning,
  unsettledAliasNames,
  withAliasesPrevious,
  withAliasesRead,
} from '../cc-read-model-aliases.js';
import { sentListShown, withConfirmedLists } from './settled-lists.js';
import { filledListNames } from './filled-list-members.js';
import { respelledNames } from './respelled-values.js';
import { neverAppliesUpdate, withNeverAppliedSettled } from './never-applied-updates.js';
import { respelledWatch, type RespelledWatch } from './whole-object-resend.js';
import { OMICS_WORKFLOW_FIELDS, omicsTagBaseline, omicsTagsHeld } from './omics-workflow-update.js';
import { resolvedResourceTimeoutMs } from '../resource-timeout-registry.js';
import { CC_READ_BACK_EXCLUSIVE_KEYS } from '../cc-read-back-exclusive-keys.js';
import { CC_TOP_LEVEL_REMOVALS, keepsRemovedValue } from '../cc-top-level-removals.js';
import { describeAwsFailure } from '../../utils/aws-failure-text.js';
import { TOP_LEVEL_DEFAULTS } from '../top-level-required.generated.js';
import {
  CC_SWITCHES,
  switchOwner,
  switchWarning,
  withSwitchStillRecorded,
} from '../cc-switch-removals.js';
import { showsRemovedHolder } from '../cc-nested-create-only-patch.js';
import { showsMeasuredRemovedShape } from '../cc-read-only-removal-proof.js';
import { isRedactedRecordedValue } from '../redacted-delete-address.js';
import {
  CLASSIC_ELB_RESOURCE_TYPE,
  buildClassicElbPolicyClient,
  holdsDesiredAttachments,
  classicElbPoliciesShown,
  previouslyManagedNames,
  type ClassicElbPolicyClient,
} from './elb-classic-policy-detach.js';
import { classicElbListenersShown } from './elb-classic-ownership.js';
import { sentAsRead } from './kms-key-spelling.js';

export const LATE_APPLY_STABLE_MS = 60_000;
export const LATE_APPLY_BOUND_MS = 300_000;
export const LATE_APPLY_DEPLOY_BOUND_MS = 180_000;
export const LATE_APPLY_POLL_MS = 5_000;

export interface LateApplySettleInput {
  logicalId: string;
  resourceType: string;
  physicalId: string;
  desired: Readonly<Record<string, unknown>>;
  previous?: Readonly<Record<string, unknown>>;
  context: UpdateContext | undefined;
  first: ResourceUpdateResult;
  read: () => Promise<Record<string, unknown> | undefined>;
  resend: (previous?: Record<string, unknown>) => Promise<ResourceUpdateResult>;
  sleep: (ms: number) => Promise<void>;
  pause?: (ms: number) => Promise<boolean>;
  now?: () => number;
  respelled?: RespelledWatch;
  /** Classic ELB: whether ELB attaches the sent policies; the read model cannot show it. */
  attachmentsHeld?: () => Promise<boolean | undefined>;
  debug: (message: string) => void;
  warn: (message: string) => void;
}

function boundMs(resourceType: string, replaying: boolean): number {
  const bound = replaying ? LATE_APPLY_BOUND_MS : LATE_APPLY_DEPLOY_BOUND_MS;
  const explicit = resolvedResourceTimeoutMs(resourceType);
  return explicit === undefined ? bound : Math.min(bound, Math.floor(explicit / 2));
}

function withConfirmed(
  result: ResourceUpdateResult,
  names: readonly string[],
  desired: Readonly<Record<string, unknown>>
): ResourceUpdateResult {
  if (result.leftUnsettled === undefined) return result;
  const left = result.leftUnsettled.filter((name) => !names.includes(name));
  const { leftUnsettled: _left, effectiveProperties, ...rest } = result;
  let confirmed: Record<string, unknown> | undefined;
  if (effectiveProperties !== undefined) {
    confirmed = { ...effectiveProperties };
    for (const name of names) {
      if (desired[name] === undefined) delete confirmed[name];
      else confirmed[name] = desired[name];
    }
  }
  return {
    ...rest,
    ...(confirmed !== undefined && { effectiveProperties: confirmed }),
    ...(left.length > 0 && { leftUnsettled: left }),
  };
}

function holdsNothing(value: unknown): boolean {
  if (value === undefined || value === null || value === '') return true;
  if (Array.isArray(value)) return value.length === 0;
  if (typeof value === 'object') return Object.keys(value).length === 0;
  return false;
}

/**
 * AWS reads a declared write-only spelling back under its read-back name, so that name never shows
 * as removed. Only the value the restored record observed can tell whether a revert landed.
 */
export function neverShowsRemoved(
  resourceType: string,
  name: string,
  desired: Readonly<Record<string, unknown>>,
  context: UpdateContext | undefined
): boolean {
  if (!Object.hasOwn(CC_READ_BACK_EXCLUSIVE_KEYS, resourceType)) return false;
  const respelled = CC_READ_BACK_EXCLUSIVE_KEYS[resourceType]!.some(
    (pair) => pair.readBack === name && pair.writtenAs.some((key) => desired[key] !== undefined)
  );
  return respelled && comparableObserved(name, context) === undefined;
}

function comparableObserved(name: string, context: UpdateContext | undefined): unknown {
  const restored =
    context?.replayingState === true ? context.restoredObservedProperties : undefined;
  if (restored === undefined || !Object.hasOwn(restored, name)) return undefined;
  const observed = restored[name];
  return holdsNothing(observed) || isRedactedRecordedValue(observed) ? undefined : observed;
}

export function confirmableRemovals(
  resourceType: string,
  desired: Readonly<Record<string, unknown>>,
  unsettled: ReadonlySet<string> | undefined
): string[] {
  const measured = CC_TOP_LEVEL_REMOVALS.get(resourceType) ?? {};
  const fixed = SERVICE_UPDATES.get(resourceType)?.fixed;
  return [...(unsettled ?? [])].filter(
    (name) =>
      desired[name] === undefined &&
      !fixed?.includes(name) &&
      name !== 'Tags' &&
      !(measured[name] && keepsRemovedValue(measured[name]))
  );
}

export function showsRemoved(
  resourceType: string,
  name: string,
  live: unknown,
  context: UpdateContext | undefined
): boolean {
  if (holdsNothing(live)) return true;
  if (showsMeasuredRemovedShape(resourceType, name, live)) return true;
  if (showsRemovedHolder(resourceType, name, live)) return true;
  const defaults = TOP_LEVEL_DEFAULTS.get(resourceType);
  if (defaults !== undefined && Object.hasOwn(defaults, name)) {
    if (sameUncutValue(defaults[name], live)) return true;
  }
  const observed = comparableObserved(name, context);
  return observed !== undefined && sameUncutValue(observed, live);
}

function showsSent(
  resourceType: string,
  name: string,
  sent: unknown,
  live: Record<string, unknown>,
  context: UpdateContext | undefined,
  previous: Readonly<Record<string, unknown>> | undefined
): boolean {
  // Check the removed shape before the snapshot branch, else a snapshot of that shape confirms a
  // re-add of another shape.
  if (showsMeasuredRemovedShape(resourceType, name, live[name])) {
    return showsMeasuredRemovedShape(resourceType, name, sent);
  }
  // SageMaker keeps a dropped feature; only a rollback or a revert must report it.
  if (
    resourceType === FEATURE_GROUP_TYPE &&
    name === 'FeatureDefinitions' &&
    context?.replayingState !== true &&
    context?.desiredFromAwsReadback !== true
  ) {
    return showsFeatures(sent, live[name]);
  }
  const update = SERVICE_UPDATES.get(resourceType);
  if (update?.fields.has(name)) return serviceHolds(update, name, sent, live);
  if (context?.restoredReadModelKeys?.has(name) === true) {
    if (live[name] === undefined && !holdsNothing(sent)) return false;
    const restored = context.restoredObservedProperties?.[name];
    if (
      context.replayingState === true &&
      live[name] !== undefined &&
      !holdsStandIn(restored) &&
      (sentListShown(resourceType, name, restored, live) ?? sameUncutValue(restored, live[name]))
    ) {
      return true;
    }
  }
  return (
    showsRestored(name, live, context) ||
    (sentListShown(resourceType, name, sent, live, previous, context) ??
      showsDesired(sent, live[name]))
  );
}

function withRemovalsToResend(
  previous: Readonly<Record<string, unknown>> | undefined,
  removals: ReadonlySet<string>,
  off: readonly string[],
  live: Record<string, unknown>
): Record<string, unknown> {
  const out: Record<string, unknown> = { ...(previous ?? {}) };
  for (const name of removals) {
    if (off.includes(name) && live[name] !== undefined) out[name] = live[name];
    else delete out[name];
  }
  return out;
}

export async function confirmLateApplyRevert(
  input: LateApplySettleInput
): Promise<ResourceUpdateResult> {
  const { desired, context } = input;
  const omics = OMICS_WORKFLOW_FIELDS.has(input.resourceType);
  const serviceTagged =
    input.resourceType === SEGMENT_TYPE || SERVICE_TAG_TYPES.has(input.resourceType);
  const segmentTags = (name: string) => name === 'Tags' && (serviceTagged || omics);
  const unsettled = new Set(
    [
      ...(context?.unsettledProperties ?? []),
      ...unsettledAliasNames(input.resourceType, context?.unsettledProperties),
    ].filter((name) => !neverAppliesUpdate(input.resourceType, name))
  );
  const removals = new Set(
    confirmableRemovals(input.resourceType, desired, unsettled).filter(
      (name) => !neverShowsRemoved(input.resourceType, name, desired, context)
    )
  );
  const kept = CC_SWITCHES.get(input.resourceType);
  if (
    kept !== undefined &&
    switchOwner(input.resourceType, input.physicalId, input.previous ?? {}, desired, context) ===
      'unknown'
  ) {
    removals.delete(kept.property);
  }
  const names = [...unsettled].filter(
    (name) => desired[name] !== undefined || segmentTags(name) || removals.has(name)
  );
  if (names.length === 0) return input.first;
  const replaying = context?.replayingState === true;
  const elbPolicies = (name: string) =>
    name === 'Policies' && input.resourceType === CLASSIC_ELB_RESOURCE_TYPE;
  const elbListeners = (name: string) =>
    name === 'Listeners' && input.resourceType === CLASSIC_ELB_RESOURCE_TYPE;
  // A live policy the previous sides never named is kept by the update too (out-of-band).
  const previouslyManaged = previouslyManagedNames(
    classicElbPreviousSides(input.previous, context),
    { ...desired },
    false
  );
  const bound = boundMs(input.resourceType, replaying);
  const now = input.now ?? Date.now;
  const pause =
    input.pause ??
    ((ms: number) => waitUnlessInterrupted(input.sleep, ms, 'the update confirmation'));
  const start = now();
  let result = input.first;
  let heldSince: number | undefined;
  let resends = 0;
  let unmade = 0;
  // Re-send only after a stable window since the last send: an in-flight send would restart the
  // service's write.
  let lastSend = start;
  let off: string[] = names;
  let lastLive: Record<string, unknown> | undefined;
  const service = SERVICE_UPDATES.get(input.resourceType);
  // The update can have sent others than the marked ones, and left them unsettled.
  const serviceNames = () =>
    [...new Set([...names, ...(result.leftUnsettled ?? [])])].filter((name) =>
      service?.fields.has(name)
    );
  const progressOf = (live: Record<string, unknown> | undefined) =>
    live && service?.progress?.(live);
  /** Judged at each read: a later send can leave names unsettled that this read says nothing about. */
  let failing = false;
  const failed = (live: Record<string, unknown> | undefined) =>
    serviceNames().length > 0 && progressOf(live) === 'failed';
  // A re-send detaches the Classic ELB policies again: only a read after it proves them attached.
  let attachmentsProven = false;
  let keptWarned = false;
  // Names a read of the window left out: nothing showed them held.
  const unshown = new Set<string>();
  for (;;) {
    const aliased = withAliasesRead(
      input.resourceType,
      withoutServiceAddedEntries(input.resourceType, await input.read(), desired),
      {
        desired,
        owners: [
          desired,
          input.previous,
          context?.unsettledRecordedValues,
          context?.unsettledForwardValues,
        ],
        attempted: context?.unsettledItems,
        unsettled: context?.unsettledProperties,
      }
    );
    if (aliased.kept !== undefined && !keptWarned) {
      keptWarned = true;
      input.warn(keptAliasEntriesWarning(input.logicalId, input.resourceType, aliased.kept));
    }
    const live = withoutHeldBeforeLive(
      input.resourceType,
      aliased.live,
      context,
      desired,
      input.previous
    );
    lastLive = live;
    const previous =
      live && serviceTagged
        ? serviceTagBaseline(input.previous ?? {}, desired, live, context)
        : live && omics
          ? omicsTagBaseline(input.previous ?? {}, live, desired, context)
          : undefined;
    off =
      live === undefined
        ? names
        : names.filter((name) =>
            segmentTags(name)
              ? !(omics ? omicsTagsHeld : segmentTagsHeld)(
                  previous?.[name],
                  desired[name],
                  live[name]
                )
              : elbPolicies(name)
                ? !classicElbPoliciesShown(
                    { ...desired },
                    live,
                    (n) => !previouslyManaged.has(n),
                    previouslyManaged
                  )
                : elbListeners(name)
                  ? !classicElbListenersShown(
                      { ...desired },
                      live[name],
                      previouslyManaged,
                      context?.classicElbAttachedPorts
                    )
                  : removals.has(name)
                    ? !showsRemoved(input.resourceType, name, live[name], context)
                    : !showsSent(
                        input.resourceType,
                        name,
                        sentAsRead(input.resourceType, input.physicalId, desired, live)[name],
                        live,
                        context,
                        input.previous
                      )
          );
    // An unread attachment is not held, but no reason to re-send (each re-send detaches again).
    let unread = false;
    if (
      live !== undefined &&
      input.attachmentsHeld !== undefined &&
      names.includes('Policies') &&
      !off.includes('Policies')
    ) {
      const attached = await input.attachmentsHeld();
      attachmentsProven = attached === true;
      if (attached !== true) {
        off = [...off, 'Policies'];
        unread = attached === undefined;
      }
    }
    const t = now();
    input.respelled?.see(live, t);
    // Right after the send, a read can still show the failure of an earlier update.
    failing = failed(live);
    if (service && failing && t - lastSend >= LATE_APPLY_STABLE_MS) {
      throw failedUpdate(service, serviceNames(), input);
    }
    if (off.length === 0) {
      if (heldSince === undefined) unshown.clear();
      heldSince ??= t;
      for (const name of names) if (live?.[name] === undefined) unshown.add(name);
      if (t - heldSince >= LATE_APPLY_STABLE_MS) {
        input.debug(
          `${input.logicalId}: AWS held the sent ${names.join(', ')} for ${LATE_APPLY_STABLE_MS / 1000}s after ${resends} re-send(s) (go-to-k/cdkd#8098)`
        );
        const shownNames = names.filter((name) => !unshown.has(name));
        const confirmed = withConfirmedLists(
          input.resourceType,
          withConfirmed(result, names, desired),
          names,
          live,
          [
            ...(input.respelled?.held(LATE_APPLY_STABLE_MS) ?? []),
            ...(await filledListNames(input.resourceType, names, desired, live, context)),
            ...(await respelledNames(
              input.resourceType,
              shownNames,
              desired,
              live,
              context,
              input.physicalId
            )),
          ]
        );
        return { ...confirmed, heldNames: shownNames };
      }
    } else {
      heldSince = undefined;
      const onlyUnread = unread && off.length === 1;
      const wait = onlyUnread || progressOf(live) === 'running';
      if (live !== undefined && !wait && t - lastSend >= LATE_APPLY_STABLE_MS) {
        resends += 1;
        input.debug(
          `${input.logicalId}: AWS shows ${off.join(', ')} other than the sent value; sending the update again (re-send ${resends}, go-to-k/cdkd#8098)`
        );
        throwIfDeadlineExpired();
        const base =
          previous ??
          (aliased.names === undefined ? undefined : withAliasesPrevious(input.previous, aliased));
        try {
          result = await input.resend(
            removals.size === 0
              ? base
              : withManagedClassicElbPolicies(
                  withRemovalsToResend(base ?? input.previous, removals, off, live),
                  elbPolicies('Policies') && removals.has('Policies')
                    ? previouslyManaged
                    : undefined
                )
          );
          lastSend = now();
          attachmentsProven = false;
        } catch (error) {
          if (!isRefusedBeforeSend(error)) throw error;
          resends -= 1;
          unmade += 1;
          input.debug(
            `${input.logicalId}: the re-send was not made: the model it needs could not be read (go-to-k/cdkd#8814)`
          );
        }
      }
    }
    if (now() - start >= bound) break;
    if (!(await pause(LATE_APPLY_POLL_MS))) {
      throw new InterruptedWaitError('the update confirmation');
    }
  }
  if (service && failing) {
    throw failedUpdate(service, serviceNames(), input);
  }
  const unproven =
    input.attachmentsHeld !== undefined && names.includes('Policies') && !attachmentsProven;
  const unheld = off.length > 0 ? [...new Set([...off, ...(unproven ? ['Policies'] : [])])] : names;
  const what =
    `Cloud Control accepted the update of ${input.logicalId}, but AWS did not hold the sent ` +
    `${unheld.join(', ')} for ${LATE_APPLY_STABLE_MS / 1000}s within ${bound / 1000}s ` +
    `(${resends} re-send(s)${unmade > 0 ? `; ${unmade} more not made, as the model each needs could not be read (go-to-k/cdkd#8814)` : ''}; ` +
    `the service applies these changes after reporting success, go-to-k/cdkd#8098)`;
  const accept = proseQuoted(cdkdRemedy('cdkd drift', '--accept'));
  const removed = unheld.filter((name) => removals.has(name));
  const removedAdvice = `AWS still holds the removed ${removed.join(', ')}; if AWS keeps ${removed.length === 1 ? 'it' : 'them'} when removed, record what it holds with ${accept}.`;
  const sentAdvice = `If the template spells a value AWS normalizes, use AWS's spelling; if AWS never applies this value, record what it holds with ${accept}.`;
  const advice =
    removed.length === 0
      ? sentAdvice
      : removed.length === unheld.length
        ? removedAdvice
        : `${removedAdvice} ${sentAdvice}`;
  if (!replaying) {
    input.warn(
      `${what}. cdkd keeps them unsettled and sends them again on the next deploy. ${advice}`
    );
    const left = withSwitchStillRecorded(input, context, {
      ...result,
      leftUnsettled: [...new Set([...(result.leftUnsettled ?? []), ...unheld])].sort(),
    });
    const held = names.filter((name) => !unheld.includes(name));
    const respelled = input.respelled?.held(LATE_APPLY_STABLE_MS);
    return withConfirmedLists(input.resourceType, left, held, lastLive, respelled);
  }
  throw markNonRetryable(
    new ProvisioningError(
      `Failed to restore ${input.logicalId}: ${what}. The record keeps them unsettled; run ` +
        `${proseQuoted(cdkdRemedy('cdkd rollback'))} again once AWS has settled. ${advice}`,
      input.resourceType,
      input.logicalId,
      input.physicalId
    )
  );
}

function changesTagsByService(resourceType: string): boolean {
  return (
    resourceType === SEGMENT_TYPE ||
    SERVICE_TAG_TYPES.has(resourceType) ||
    OMICS_WORKFLOW_FIELDS.has(resourceType)
  );
}

/**
 * The read with what only the service shows. A property Cloud Control's read never holds would
 * otherwise pass as removed, and as confirmed. Undefined when the service cannot be read.
 */
async function withServiceRead(
  ids: {
    logicalId: string;
    resourceType: string;
    desired: Readonly<Record<string, unknown>>;
    previous?: Readonly<Record<string, unknown>>;
    context: UpdateContext | undefined;
    log: IdLogSink;
  },
  model: Record<string, unknown>,
  physicalId: string,
  region: () => Promise<string | undefined> | undefined
): Promise<Record<string, unknown> | undefined> {
  const hidden = HIDDEN_PROPERTY.get(ids.resourceType);
  const update = SERVICE_UPDATES.get(ids.resourceType);
  const openRead = update?.openRead;
  if (!openRead || !hidden || !ids.context?.unsettledProperties?.has(hidden)) return model;
  try {
    const { client, read } = await openRead(canonicalizeRegion((await region())!), physicalId);
    try {
      const shown = await read();
      // Entries set outside the stack, which the update keeps, do not deny what it sent.
      const outside = keepsOutside(hidden, ids) ? outsideEntries(update, hidden, ids, shown) : [];
      const list = shown[hidden];
      const left =
        outside.length > 0 && Array.isArray(list)
          ? list.filter((entry: { Name?: unknown }) => !outside.includes(String(entry.Name)))
          : list;
      return { ...model, ...shown, [hidden]: left };
    } finally {
      client.destroy();
    }
  } catch (error) {
    ids.log.debug(
      `${ids.logicalId}: could not read ${hidden} from its service: ${describeAwsFailure(error).detail}`
    );
    return undefined;
  }
}

export async function confirmedUpdate(
  provider: {
    readCcResourceModel: (
      type: string,
      id: string,
      log: IdLogSink
    ) => Promise<Record<string, unknown> | undefined>;
    sleep: (ms: number) => Promise<void>;
    noteClassicElbAttachmentsHeld?: (
      physicalId: string,
      desired: Record<string, unknown> | undefined
    ) => void;
    noteClassicElbManagedNames?: (
      physicalId: string,
      names: ReadonlySet<string>,
      attachedPorts?: ReadonlyMap<string, ReadonlySet<string>>
    ) => void;
    cloudControlClient?: { config: { region: () => Promise<string | undefined> } };
    buildClassicElbClient?: typeof buildClassicElbPolicyClient;
  },
  ids: {
    logicalId: string;
    resourceType: string;
    physicalId: string;
    desired: Readonly<Record<string, unknown>>;
    previous?: Readonly<Record<string, unknown>>;
    context: UpdateContext | undefined;
    log: IdLogSink;
  },
  run: (previous?: Record<string, unknown>, physicalId?: string) => Promise<ResourceUpdateResult>
): Promise<ResourceUpdateResult> {
  let current = ids.physicalId;
  let elb: Promise<ClassicElbPolicyClient> | undefined;
  const attachmentsHeld =
    ids.resourceType === CLASSIC_ELB_RESOURCE_TYPE && provider.cloudControlClient !== undefined
      ? async (): Promise<boolean | undefined> => {
          const client = provider.cloudControlClient;
          if (client === undefined) return undefined;
          if (elb === undefined) {
            elb = (provider.buildClassicElbClient ?? buildClassicElbPolicyClient)(() =>
              client.config.region()
            );
            elb.catch((error: unknown) =>
              ids.log.warn(
                `${ids.logicalId}: cdkd cannot read the Classic ELB policy attachments, so it cannot confirm the sent Policies: ${describeAwsFailure(error).detail}`
              )
            );
          }
          try {
            const live = await (await elb).describe(current);
            return (
              live !== undefined &&
              holdsDesiredAttachments(
                { ...ids.desired },
                live,
                classicElbPreviousSides(ids.previous, ids.context),
                false,
                ids.context?.classicElbAttachedPorts
              )
            );
          } catch (error) {
            ids.log.debug(
              `${ids.logicalId}: could not read the Classic ELB attachments: ${describeAwsFailure(error).detail}`
            );
            return undefined;
          }
        }
      : undefined;
  const tracked = async (previous?: Record<string, unknown>) => {
    const moved = current !== ids.physicalId;
    const base = previous ?? (moved ? ids.previous : undefined);
    const result = await run(
      moved && base ? previousAtMovedIdentifier(ids.resourceType, base, ids.desired) : previous,
      current
    );
    current = result.physicalId;
    return result;
  };
  let confirmed = false;
  const evidence = {
    logicalId: ids.logicalId,
    baseline: ids.context?.observedBeforeUpdate,
    baselineFromCloudControl: true,
    // A property the update empties proves nothing: the read after it may lack it.
    properties: Object.fromEntries(
      Object.entries(ids.previous ?? ids.desired).filter(([key]) => !holdsNothing(ids.desired[key]))
    ),
  };
  noteLiveReadEvidence(ids.log, evidence);
  const read = async (listTags = ids.context?.unsettledProperties?.has('Tags')) => {
    const answer = await provider.readCcResourceModel(ids.resourceType, current, ids.log);
    // A property such an answer leaves out is neither removed nor refused.
    const incomplete =
      answer !== undefined &&
      (await keysMissingFromIncompleteRead({ ...ids, physicalId: current }, answer, evidence))
        .length > 0;
    const read = incomplete ? undefined : answer;
    const shown =
      read &&
      (await withServiceRead(ids, read, current, () =>
        provider.cloudControlClient?.config.region()
      ));
    const model =
      shown &&
      (await withoutDrainingTargets(ids.resourceType, shown, {
        physicalId: current,
        region: async () => provider.cloudControlClient?.config.region(),
        debug: (message) => ids.log.debug(message),
      }));
    if (!listTags) return model;
    const names = ids.context?.unsettledProperties;
    const others = [...(names ?? [])].some((name) => name !== 'Tags');
    return withListedTags(ids.resourceType, current, model, !others);
  };
  try {
    const result = await confirmLateApplyRevert({
      ...ids,
      first: await tracked(),
      read: () => read(),
      resend: tracked,
      respelled: respelledWatch(ids.log, ids.desired),
      sleep: (ms) => provider.sleep(ms),
      debug: (message) => ids.log.debug(message),
      warn: (message) => ids.log.warn(message),
      ...(attachmentsHeld === undefined ? {} : { attachmentsHeld }),
    });
    const unproven = changesTagsByService(ids.resourceType)
      ? unprovenTagKeys(ids.previous ?? {}, ids.desired, ids.context)
      : [];
    if (unproven.length > 0) {
      const live = await read(true).catch(() => undefined);
      const left = unprovenTagsWarning(ids.logicalId, unproven, live, ids.context);
      if (left !== undefined) ids.log.warn(left);
    }
    const switchNote = await switchWarning(ids, result, () => read(false));
    if (switchNote !== undefined) ids.log.warn(switchNote);
    confirmed = elb !== undefined && !(result.leftUnsettled ?? []).includes('Policies');
    return withNeverAppliedSettled(ids.resourceType, result, ids.context);
  } catch (error) {
    if (current === ids.physicalId) throw error;
    markMovedIdentifier(error, ids.logicalId, ids.resourceType, current);
    throw error instanceof Error ? markNonRetryable(error) : error;
  } finally {
    if (ids.resourceType === CLASSIC_ELB_RESOURCE_TYPE) {
      if (current !== ids.physicalId)
        provider.noteClassicElbAttachmentsHeld?.(ids.physicalId, undefined);
      provider.noteClassicElbAttachmentsHeld?.(current, confirmed ? { ...ids.desired } : undefined);
      provider.noteClassicElbManagedNames?.(
        current,
        previouslyManagedNames(
          classicElbPreviousSides(ids.previous, ids.context),
          { ...ids.desired },
          false
        ),
        ids.context?.classicElbAttachedPorts
      );
    }
    if (elb !== undefined) await elb.then((client) => client.destroy()).catch(() => undefined);
  }
}

/** Whether the read model shows a Classic ELB update's `Policies`, in its own spelling. */
export function classicElbPoliciesHeld(
  desired: Readonly<Record<string, unknown>>,
  live: Record<string, unknown>,
  previous: Readonly<Record<string, unknown>> | undefined,
  context: UpdateContext | undefined
): boolean {
  const managed = previouslyManagedNames(
    classicElbPreviousSides(previous, context),
    { ...desired },
    false
  );
  const held =
    withoutHeldBeforeLive(CLASSIC_ELB_RESOURCE_TYPE, live, context, desired, previous) ?? live;
  return classicElbPoliciesShown({ ...desired }, held, (n) => !managed.has(n), managed);
}

/** The update keeps each key's policies held before its failed predecessor: not its to confirm. */
function withoutHeldBeforeLive(
  resourceType: string,
  live: Record<string, unknown> | undefined,
  context: UpdateContext | undefined,
  desired: Readonly<Record<string, unknown>>,
  previous: Readonly<Record<string, unknown>> | undefined
): Record<string, unknown> | undefined {
  if (live === undefined) return live;
  return withoutKeptHeldBefore(
    resourceType,
    live,
    context?.unsettledItems,
    [{ ...desired }, ...classicElbPreviousSides(previous, context)],
    undefined,
    new Set(context?.unsettledProperties ?? [])
  );
}

/**
 * The sides a Classic ELB revert's managed policy names come from: a rollback replaces an unsettled
 * `Policies` in `previous` with AWS's read-back, so the recorded and forward values name them.
 */
function classicElbPreviousSides(
  previous: Readonly<Record<string, unknown>> | undefined,
  context: UpdateContext | undefined
): Record<string, unknown>[] {
  const base: Record<string, unknown> = { ...(previous ?? {}) };
  const recorded = context?.unsettledRecordedValues;
  // Each unsettled previous key is the read-back (Listeners list ELB's default SSL policy); the record says what cdkd sent.
  for (const name of context?.unsettledProperties ?? []) delete base[name];
  const sides = [{ ...base, ...(recorded ?? {}) }];
  if (context?.unsettledForwardValues !== undefined)
    sides.push({ ...context.unsettledForwardValues });
  return sides;
}

/** A re-send's previous `Policies` taken from AWS, less what cdkd never managed (kept by the update). */
function withManagedClassicElbPolicies(
  previous: Record<string, unknown>,
  managed: ReadonlySet<string> | undefined
): Record<string, unknown> {
  const policies = previous['Policies'];
  if (managed === undefined || !Array.isArray(policies)) return previous;
  return {
    ...previous,
    Policies: policies.filter((entry: unknown) => {
      const name = (entry as { PolicyName?: unknown } | null)?.PolicyName;
      return typeof name === 'string' && managed.has(name);
    }),
  };
}
