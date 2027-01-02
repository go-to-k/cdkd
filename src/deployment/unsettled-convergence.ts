import { isDeepStrictEqual } from 'node:util';
import { cdkdRemedy, proseQuoted } from '../utils/pasteable-command.js';
import { calculateResourceDrift } from '../analyzer/drift-calculator.js';
import { scalarTypeTreeFor } from '../provisioning/schema-scalar-coerce.js';
import { getSettledWriteOnlyPropertyPaths } from '../provisioning/write-only-properties.js';
import { CloudControlProvider } from '../provisioning/cloud-control-provider.js';
import { withAliasesPrevious, withAliasesRead } from '../provisioning/cc-read-model-aliases.js';
import { dropDeclaredReadOnlyPaths } from '../provisioning/cc-declared-read-only-paths.js';
import { tagFlagsHeld } from '../provisioning/late-read-list-members.js';
import { sentAsRead } from '../provisioning/cloud-control/kms-key-spelling.js';
import { ignoredReadOnlyPaths } from '../provisioning/cloud-control/declared-read-only.js';
import {
  unknownListPaths,
  withoutUnreadWriteOnlyLeaves,
} from '../cli/commands/drift/write-only-gaps.js';
import { alignCidrSpellings } from '../provisioning/providers/ec2/cidr-spelling.js';
import { withoutServiceAddedEntries } from '../provisioning/cc-service-added-entries.js';
import {
  IncompleteReadError,
  type ResourceProvider,
  type ResourceUpdateResult,
} from '../types/resource.js';
import { refuseIncompleteRead } from './complete-live-read.js';
import { readSaysGone } from './deleted-outside-cdkd.js';
import { DELETED_RESOURCE_REMEDY } from './deleted-resource-remedy.js';
import { ProvisioningError } from '../utils/error-handler.js';
import { isRedactedRecordedValue } from '../provisioning/redacted-delete-address.js';

import type { ResourceState } from '../types/state.js';
import {
  HOLDS_FAILED_VALUE,
  isUsableAttemptedName,
  unsettledPropertiesOf,
  withUnsettledItems,
  withUnsettledProperties,
} from '../state/unsettled-properties.js';
import { safeMsg } from '../utils/display-safe.js';
import { withGuardReadRetry } from './guard-read-retry.js';
import {
  withoutKeptHeldBefore,
  withStickinessReadUnderPolicies,
} from '../provisioning/cloud-control/elb-classic-held-before.js';
import { withDeclaredShells, withoutForeignMembers, withSentMembers } from './sent-members.js';
import {
  droppedMembers,
  droppedMembersPath,
  type EarlierSides,
  withoutAwsFilledMembers,
  withoutFilledInEntries,
} from './aws-filled-members.js';
import { foldedAsDrift, inOwnOrder } from './shown-spelling.js';
import {
  type FailedPosition,
  failedPositions,
  type KeptMember,
  withKeptMembers,
  withoutFailedValues,
} from './kept-members.js';
import { keptPositions } from '../provisioning/kept-list-members.js';
import { isThrottlingError } from './retryable-errors/marks.js';
import { scopedFsxRoutes } from '../provisioning/fsx-route-tables.js';
import { deadlineSleep } from './resource-deadline.js';

/** Keys whose update merges into what AWS holds rather than replacing it. */
export const MERGE_SEMANTICS_KEYS: ReadonlySet<string> = new Set(['Tags']);

interface Identity {
  fsxRouteScope?: ResourceUpdateResult['fsxRouteScope'];
  provider: ResourceProvider;
  logicalId: string;
  physicalId: string;
  resourceType: string;
  recordedProperties: Record<string, unknown>;
  /** The drift baseline a Cloud Control read recorded. */
  ccBaseline?: Readonly<Record<string, unknown>> | undefined;
}

export async function readLive(
  args: Identity & {
    desired?: Record<string, unknown>;
    attemptedItems?: ReadonlyMap<string, ReadonlySet<string>>;
  },
  names: ReadonlySet<string>
): Promise<Record<string, unknown> | 'unreadable' | undefined> {
  const { provider, physicalId, logicalId, resourceType, recordedProperties } = args;
  let live: unknown;
  if (provider.readUnsettled !== undefined) {
    const read = provider.readUnsettled.bind(provider);
    live = await withGuardReadRetry(
      () =>
        read(
          physicalId,
          logicalId,
          resourceType,
          names,
          recordedProperties,
          args.desired,
          args.attemptedItems
        ),
      logicalId
    );
  } else if (provider.readCurrentState !== undefined) {
    const read = provider.readCurrentState.bind(provider);
    live = await withGuardReadRetry(
      () => read(physicalId, logicalId, resourceType, recordedProperties),
      logicalId
    );
  } else {
    return undefined;
  }
  if (typeof live !== 'object' || live === null || Array.isArray(live)) return 'unreadable';
  // Cloud Control never reads back an empty model, so treat it as unreadable, not as "AWS holds
  // none".
  if (Object.keys(live).length === 0 && provider instanceof CloudControlProvider) {
    return 'unreadable';
  }
  try {
    await refuseIncompleteRead(provider, args, live, {
      baseline: args.ccBaseline,
      baselineFromCloudControl: true,
      properties: recordedProperties,
    });
  } catch (error) {
    if (error instanceof IncompleteReadError) return 'unreadable';
    throw error;
  }
  return live as Record<string, unknown>;
}

async function isGone(args: Identity): Promise<boolean> {
  const { provider, physicalId, logicalId, resourceType, recordedProperties } = args;
  if (provider.readCurrentState === undefined) return false;
  return readSaysGone(async () =>
    provider.readCurrentState!(physicalId, logicalId, resourceType, recordedProperties)
  );
}

function goneRefusal(args: Identity): ProvisioningError {
  return new ProvisioningError(
    `${args.logicalId} (${args.resourceType}): AWS reports this resource no longer exists, ` +
      `so nothing was updated. ${DELETED_RESOURCE_REMEDY}`,
    args.resourceType,
    args.logicalId,
    args.physicalId
  );
}

function refusal(args: Identity, names: Iterable<string>, why: string): ProvisioningError {
  const list = [...names].sort().join(', ');
  return new ProvisioningError(
    `${args.logicalId} (${args.resourceType}): an earlier failed update left ${list} unsettled, ` +
      `and ${why} — nothing was updated. Re-run the deploy once the resource has settled` +
      (args.provider.readCurrentState !== undefined
        ? `, or, to keep what AWS holds instead, run ${proseQuoted(cdkdRemedy('cdkd drift', '--accept'))} once it has.`
        : '.'),
    args.resourceType,
    args.logicalId,
    args.physicalId
  );
}

export async function settleUnsettledPrevious(
  args: Identity & {
    names: ReadonlySet<string>;
    /** The record to judge ownership by, where `recordedProperties` is what was attempted. */
    owned?: Record<string, unknown> | undefined;
    /** What failed updates sent, newest first. */
    sent?: ReadonlyArray<Readonly<Record<string, unknown>>>;
    previous: Record<string, unknown>;
    desired?: Record<string, unknown>;
    attemptedItems?: ReadonlyMap<string, ReadonlySet<string>>;
    /**
     * The record's drift baseline, to tell the members only AWS filled in. A drift revert passes
     * none: it is there to reset what someone else set.
     */
    observed?: Readonly<Record<string, unknown>> | undefined;
    /** Gets the previous side with every member AWS holds, where this returns a narrower one. */
    onShown?: (shown: Record<string, unknown>) => void;
    warn?: (message: string) => void;
  }
): Promise<Record<string, unknown>> {
  const { names, previous, provider } = args;
  if (names.size === 0) return previous;
  const hides = provider.unsettledReadHides?.bind(provider) ?? ((): boolean => false);
  const sent = provider.unsettledReadHides === undefined ? [] : (args.sent ?? []);
  if (provider.unsettledInTransition !== undefined) {
    const inTransition = provider.unsettledInTransition.bind(provider);
    const moving = await withGuardReadRetry(
      () =>
        inTransition(
          args.physicalId,
          args.logicalId,
          args.resourceType,
          names,
          args.recordedProperties
        ),
      args.logicalId
    ).catch((error: unknown) => {
      if (isThrottlingError(error)) return names;
      throw error;
    });
    if (moving.size > 0) {
      if (await isGone(args)) throw goneRefusal(args);
      throw refusal(args, moving, 'AWS is still changing it or cdkd could not confirm it settled');
    }
  }
  const substituted = new Set([...names].filter((name) => !MERGE_SEMANTICS_KEYS.has(name)));
  const attemptedTags = [...(args.attemptedItems?.get('Tags') ?? [])].filter(isUsableAttemptedName);
  const mergeNeedsLive = names.has('Tags') && attemptedTags.length > 0;
  if (substituted.size === 0 && !mergeNeedsLive) return previous;
  const known = withDeclaredShells(args.recordedProperties, args.desired, sent, substituted);
  let live: Awaited<ReturnType<typeof readLive>>;
  try {
    const recordedProperties = withSentMembers(known, sent, substituted, hides);
    live = await readLive(
      { ...args, recordedProperties },
      substituted.size > 0 ? substituted : new Set(['Tags'])
    );
  } catch (error) {
    if (substituted.size === 0) return previous;
    if (error instanceof ProvisioningError) throw error;
    const wrapped = refusal(args, substituted, 'the resource could not be read to converge it');
    if (error instanceof Error) (wrapped as { cause?: unknown }).cause = error;
    throw wrapped;
  }
  if (live === undefined) return previous;
  if (live === 'unreadable') {
    if (substituted.size === 0) return previous;
    if (await isGone(args)) throw goneRefusal(args);
    throw refusal(args, substituted, 'the resource could not be read to converge it');
  }
  const nested = [...substituted].filter((name) =>
    [args.recordedProperties[name], args.desired?.[name]].some(
      (value) => typeof value === 'object' && value !== null
    )
  );
  if (provider.unsettledReadHides !== undefined && sent.length === 0 && nested.length > 0) {
    args.warn?.(
      safeMsg`${args.logicalId} (${args.resourceType}): an earlier failed update left ${nested.sort().join(', ')} unsettled, and cdkd no longer has what it sent. A setting it added there that the template does not declare may still be in AWS: check for one and remove it, because drift detection does not show it.`
    );
  }
  if (provider.unsettledReadHides !== undefined) {
    const own = withoutForeignMembers({
      live,
      recorded:
        args.owned === undefined
          ? known
          : withDeclaredShells(args.owned, args.desired, sent, substituted),
      desired: args.desired,
      sent,
      names: substituted,
      hides,
    });
    if (own.unsure.length > 0) {
      throw new ProvisioningError(
        `${args.logicalId} (${args.resourceType}): an earlier failed update set ${own.unsure.join(', ')}, and ` +
          `cdkd cannot tell whether AWS still holds what it sent there, so nothing was updated. ` +
          `Look at it in AWS and remove it there, or declare it in the template to keep it, then re-run.`,
        args.resourceType,
        args.logicalId,
        args.physicalId
      );
    }
    live = own.live;
    const { foreign } = own;
    if (foreign.length > 0) {
      args.warn?.(
        safeMsg`${args.logicalId} (${args.resourceType}): an earlier failed update set ${foreign.join(', ')}, and AWS holds something other than what that update sent, so cdkd left it as it is. If it should not be there, remove it in AWS; drift detection may not show it.`
      );
    }
  }
  let out = { ...previous };
  for (const name of substituted) {
    if (Object.hasOwn(live, name) && live[name] !== undefined) out[name] = live[name];
    else delete out[name];
  }
  if (provider instanceof CloudControlProvider) {
    out = withAliasesPrevious(
      out,
      withAliasesRead(args.resourceType, live, {
        desired: args.desired,
        owners: [args.recordedProperties, previous, args.desired],
        attempted: args.attemptedItems,
        unsettled: names,
      })
    );
  }
  // A policy the record or the template defines is cdkd's, whatever an older read held.
  out = withoutKeptHeldBefore(
    args.resourceType,
    out,
    args.attemptedItems,
    [previous, ...(args.desired !== undefined ? [args.desired] : [])],
    substituted
  );
  out = withStickinessReadUnderPolicies(
    args.resourceType,
    out,
    live,
    args.attemptedItems,
    args.desired,
    substituted
  );
  if (mergeNeedsLive) {
    const withAttempted = withAttemptedTags(
      out['Tags'],
      live['Tags'],
      args.desired?.['Tags'],
      attemptedTags
    );
    if (withAttempted !== undefined) out['Tags'] = withAttempted;
  }
  // Cloud Control sends a patch, and its resender keeps AWS's own members itself.
  if (provider instanceof CloudControlProvider) return out;
  args.onShown?.(out);
  const own = { ...out };
  for (const name of substituted) {
    if (!Object.hasOwn(out, name)) continue;
    own[name] = withoutAwsFilledMembers({
      live: out[name],
      desired: args.desired?.[name],
      previous: previous[name],
      known: [args.recordedProperties, args.owned, ...(args.sent ?? [])].map((bag) => bag?.[name]),
      observed: args.observed?.[name],
      dropped: args.attemptedItems?.get(droppedMembersPath(name)) ?? new Set(),
    });
  }
  return own;
}

/**
 * What the updates of the unsettled `names` dropped, for the next re-send: AWS may still hold it,
 * and neither the record nor the template names it any more.
 */
export function droppedMemberItems(
  provider: ResourceProvider,
  names: Iterable<string>,
  sides: readonly (Readonly<Record<string, unknown>> | undefined)[],
  desired: Readonly<Record<string, unknown>>
): Map<string, ReadonlySet<string>> {
  const items = new Map<string, ReadonlySet<string>>();
  if (provider instanceof CloudControlProvider) return items;
  for (const name of names) {
    const dropped = droppedMembers(
      sides.map((bag) => bag?.[name]),
      desired[name]
    );
    if (dropped.length > 0) items.set(droppedMembersPath(name), new Set(dropped));
  }
  return items;
}

function withAttemptedTags(
  recorded: unknown,
  live: unknown,
  desired: unknown,
  attempted: readonly string[]
): unknown | undefined {
  const isMap = (v: unknown): v is Record<string, unknown> =>
    typeof v === 'object' && v !== null && !Array.isArray(v);
  const absent = (v: unknown): boolean => v === undefined || v === null;
  if (isMap(live) && (absent(recorded) || isMap(recorded)) && (absent(desired) || isMap(desired))) {
    const held = (v: unknown, k: string) => isMap(v) && Object.hasOwn(v, k);
    const keys = Object.keys(live).filter(
      (k) => attempted.includes(k) && !held(recorded, k) && !held(desired, k)
    );
    if (keys.length === 0) return undefined;
    return {
      ...(isMap(recorded) ? recorded : {}),
      ...Object.fromEntries(keys.map((k) => [k, live[k]])),
    };
  }
  const keysOf = (value: unknown): Set<string> | undefined => {
    if (value === undefined || value === null) return new Set();
    if (!Array.isArray(value)) return undefined;
    const keys = new Set<string>();
    for (const entry of value) {
      const key = (entry as { Key?: unknown } | null)?.Key;
      if (typeof key !== 'string') return undefined;
      keys.add(key);
    }
    return keys;
  };
  const recordedKeys = keysOf(recorded);
  const desiredKeys = keysOf(desired);
  if (recordedKeys === undefined || desiredKeys === undefined || !Array.isArray(live))
    return undefined;
  const removable = live.filter((entry) => {
    const key = (entry as { Key?: unknown } | null)?.Key;
    return (
      typeof key === 'string' &&
      attempted.includes(key) &&
      !recordedKeys.has(key) &&
      !desiredKeys.has(key)
    );
  });
  if (removable.length === 0) return undefined;
  return [...((recorded as unknown[] | undefined) ?? []), ...removable];
}

/** AWS answers a number or a boolean of the template as text, and a value left out as an empty one. */
const tagText = (value: unknown): string =>
  typeof value === 'object' && value !== null ? JSON.stringify(value) : String(value ?? '');

export function tagsHeld(desired: unknown, live: unknown): boolean {
  const asMap = (value: unknown): Map<string, unknown> | undefined => {
    if (value === undefined || value === null) return new Map();
    if (Array.isArray(value)) {
      const map = new Map<string, unknown>();
      for (const entry of value) {
        if (typeof entry !== 'object' || entry === null) return undefined;
        const { Key, Value } = entry as { Key?: unknown; Value?: unknown };
        if (typeof Key !== 'string') return undefined;
        map.set(Key, Value);
      }
      return map;
    }
    if (typeof value === 'object') return new Map(Object.entries(value as Record<string, unknown>));
    return undefined;
  };
  const want = asMap(desired);
  const have = asMap(live);
  if (want === undefined || have === undefined) return false;
  for (const [key, value] of want) {
    if (!have.has(key) || tagText(have.get(key)) !== tagText(value)) return false;
  }
  return tagFlagsHeld(desired, live);
}

function sentFold(
  provider: ResourceProvider,
  resourceType: string,
  bag: Record<string, unknown>
): Record<string, unknown> {
  try {
    return provider.canonicalizeDesiredProperties?.(resourceType, bag) ?? bag;
  } catch {
    return bag;
  }
}

function holdsSomething(value: unknown): boolean {
  if (value === undefined || value === null || value === '') return false;
  if (Array.isArray(value)) return value.length > 0;
  if (typeof value === 'object') return Object.keys(value).length > 0;
  return true;
}

function heldWhereFoldDropped(declared: unknown, sent: unknown, held: unknown): boolean {
  if (sent === undefined) return declared !== undefined && holdsSomething(held);
  if (Array.isArray(declared) && Array.isArray(sent)) {
    if (declared.length !== sent.length || !Array.isArray(held)) return false;
    return declared.some((item, i) => heldWhereFoldDropped(item, sent[i], held[i]));
  }
  if (!isRecord(declared) || !isRecord(sent) || !isRecord(held)) return false;
  return Object.keys(declared).some((key) =>
    heldWhereFoldDropped(declared[key], Object.hasOwn(sent, key) ? sent[key] : undefined, held[key])
  );
}

function usableRestoredValue(
  restored: Readonly<Record<string, unknown>> | undefined,
  name: string
): unknown {
  if (restored === undefined || !Object.hasOwn(restored, name)) return undefined;
  const value = restored[name];
  if (!holdsSomething(value) || isRedactedRecordedValue(value)) return undefined;
  return value;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export interface SentValueComparator {
  readonly provider: ResourceProvider;
  readonly resourceType: string;
  readonly physicalId: string | undefined;
  readonly ignorePaths: readonly string[];
  readonly unorderedPaths: readonly string[];
  readonly writeOnlyPaths: ReadonlyArray<readonly string[]>;
  readonly canonical: (bag: Record<string, unknown>) => Record<string, unknown>;
  readonly sentScalarTypes: Awaited<ReturnType<typeof scalarTypeTreeFor>>;
}

export async function sentValueComparator(
  provider: ResourceProvider,
  resourceType: string,
  physicalId: string | undefined,
  /** The template's properties: a provider compares some keys only where they are declared. */
  declared?: Record<string, unknown>
): Promise<SentValueComparator> {
  const ignorePaths = provider.getDriftUnknownPaths?.(resourceType, declared) ?? [];
  const unorderedPaths = provider.getDriftUnorderedPaths?.(resourceType) ?? [];
  const listPaths = unknownListPaths(ignorePaths);
  // Cloud Control reads never return write-only values; SDK reads may, so only CC paths are
  // dropped here.
  const writeOnlyPaths =
    provider instanceof CloudControlProvider ? getSettledWriteOnlyPropertyPaths(resourceType) : [];
  // An update never sends these, so what AWS holds there says nothing about the update.
  const neverSent =
    provider instanceof CloudControlProvider ? await ignoredReadOnlyPaths(resourceType) : [];
  const canonical = (bag: Record<string, unknown>): Record<string, unknown> => {
    const sendable = { ...bag };
    dropDeclaredReadOnlyPaths([sendable], neverSent);
    return withoutUnreadWriteOnlyLeaves(
      provider.canonicalizeUnsettledProperties?.(resourceType, sendable) ?? sendable,
      {},
      listPaths
    );
  };
  const sentScalarTypes = await scalarTypeTreeFor(resourceType);
  return {
    provider,
    resourceType,
    physicalId,
    ignorePaths,
    unorderedPaths,
    writeOnlyPaths,
    canonical,
    sentScalarTypes,
  };
}

export function sentDesiredOf(
  cmp: SentValueComparator,
  desired: Record<string, unknown>
): Record<string, unknown> {
  return sentFold(cmp.provider, cmp.resourceType, desired);
}

export function sentValueUnheld(
  cmp: SentValueComparator,
  name: string,
  desired: Record<string, unknown>,
  sentDesired: Record<string, unknown>,
  shown: Record<string, unknown>,
  physicalId?: string,
  /** Without it, a member only AWS shows inside a list entry counts as not sent. */
  earlier?: EarlierSides
): boolean {
  let live = withoutServiceAddedEntries(cmp.resourceType, shown, desired);
  if (cmp.provider instanceof CloudControlProvider) {
    live = withAliasesRead(cmp.resourceType, live, {
      desired,
      owners: [],
      attempted: undefined,
      unsettled: new Set([name]),
    }).live;
  }
  live = alignCidrSpellings(cmp.resourceType, sentDesired, live);
  if (MERGE_SEMANTICS_KEYS.has(name)) return !tagsHeld(desired[name], live[name]);
  if (heldWhereFoldDropped(desired[name], sentDesired[name], live[name])) return true;
  if (sentDesired[name] === undefined) return false;
  const verdict = cmp.provider.unsettledValueSettled?.(
    cmp.resourceType,
    name,
    desired,
    live[name],
    live,
    physicalId
  );
  if (verdict !== undefined) return !verdict;
  const sent = sentAsRead(cmp.resourceType, cmp.physicalId, sentDesired, live);
  // An empty list AWS answers with a value of its own.
  if (sent[name] === undefined) return false;
  const differs = (value: unknown, read: unknown): boolean =>
    calculateResourceDrift(
      cmp.canonical(
        withoutUnreadWriteOnlyLeaves({ [name]: value }, { [name]: read }, cmp.writeOnlyPaths)
      ),
      cmp.canonical({ [name]: read }),
      {
        ignorePaths: cmp.ignorePaths,
        unorderedPaths: cmp.unorderedPaths,
        resourceType: cmp.resourceType,
        declaredProperties: sentDesired,
        sentScalarTypes: cmp.sentScalarTypes,
        // A bare task definition family names the newest revision, which no read proves was applied.
        ...(cmp.physicalId !== undefined &&
          name !== 'TaskDefinition' && { ownArns: [cmp.physicalId] }),
      }
    ).length > 0;
  if (!differs(sent[name], live[name])) return false;
  if (earlier === undefined) return true;
  const own = inOwnOrder(
    cmp.resourceType,
    name,
    sent[name],
    withoutFilledInEntries(live[name], sent[name], { ...earlier, declared: desired[name] }),
    earlier
  );
  if (!differs(sent[name], own)) return false;
  // What the fold for sending leaves out was still declared.
  if (!isDeepStrictEqual(desired[name], sentDesired[name])) return true;
  const folded = foldedAsDrift(cmp.provider, cmp.resourceType, name, sent[name], own, earlier);
  return folded === undefined || differs(folded.sent[name], folded.shown[name]);
}

type SameValue = (a: unknown, b: unknown) => boolean;

/** What AWS showed for the recorded values while they were deployed, in AWS's own spelling. */
export interface HeldBaseline {
  readonly observed: Readonly<Record<string, unknown>> | undefined;
  /** Whether `observed` was read for the value this update sent, and the match is no stale read. */
  readonly trusts: (name: string, same: SameValue) => boolean;
}

const sentAsRecorded = (
  record: ResourceState,
  sent: Readonly<Record<string, unknown>>,
  name: string
): boolean => sent[name] !== undefined && isDeepStrictEqual(record.properties?.[name], sent[name]);

/**
 * The baseline of the record a rollback goes back to, as journaled: it predates every name it does
 * not mark itself, and a value the replay kept instead was never observed with it.
 */
export function restoredBaseline(
  restored: ResourceState,
  sent: Readonly<Record<string, unknown>>
): HeldBaseline {
  const marked = unsettledPropertiesOf(restored);
  return {
    observed: restored.observedProperties,
    trusts: (name) => !marked.has(name) && sentAsRecorded(restored, sent, name),
  };
}

/**
 * The baseline of the record a deploy updates. A read taken after the marks may hold what AWS
 * still has to change, so trust it only where the update moved AWS to it.
 */
export function deployedBaseline(
  record: ResourceState,
  sent: Readonly<Record<string, unknown>>,
  before: Readonly<Record<string, unknown>>
): HeldBaseline {
  const observed = record.observedProperties;
  return {
    observed,
    trusts: (name, same) =>
      sentAsRecorded(record, sent, name) && !same(before[name], observed?.[name]),
  };
}

export async function unsettledAfterUpdate(
  args: Identity & {
    names: ReadonlySet<string>;
    desired: Record<string, unknown>;
    attemptedItems?: ReadonlyMap<string, ReadonlySet<string>>;
    restoredObserved?: Readonly<Record<string, unknown>> | undefined;
    forwardProperties?: Readonly<Record<string, unknown>> | undefined;
    baseline?: HeldBaseline | undefined;
    /** Cloud Control: the names whose reads the update saw hold still. */
    heldNames?: readonly string[] | undefined;
    /** What the update sent for members the template does not declare. */
    keptMembers?: readonly KeptMember[] | undefined;
    /** What earlier failed updates sent. */
    sent?: ReadonlyArray<Readonly<Record<string, unknown>>> | undefined;
  }
): Promise<string[]> {
  return (await unsettledAfterUpdateWithItems(args)).kept;
}

export async function unsettledAfterUpdateWithItems(
  args: Identity & {
    names: ReadonlySet<string>;
    desired: Record<string, unknown>;
    attemptedItems?: ReadonlyMap<string, ReadonlySet<string>>;
    restoredObserved?: Readonly<Record<string, unknown>> | undefined;
    forwardProperties?: Readonly<Record<string, unknown>> | undefined;
    baseline?: HeldBaseline | undefined;
    /** Cloud Control: the names whose reads the update saw hold still. */
    heldNames?: readonly string[] | undefined;
    /** What the update sent for members the template does not declare. */
    keptMembers?: readonly KeptMember[] | undefined;
    /** What earlier failed updates sent. */
    sent?: ReadonlyArray<Readonly<Record<string, unknown>>> | undefined;
  }
): Promise<{
  kept: string[];
  heldItems: Map<string, ReadonlySet<string>>;
  keptOverRestore: Set<string>;
  /** `args.keptMembers`, less those only a failed update may have set. */
  keptMembers: readonly KeptMember[];
  failed: readonly FailedPosition[];
}> {
  const heldItems = new Map<string, ReadonlySet<string>>();
  const keptOverRestore = new Set<string>();
  // A rollback that sent the saved value reports nothing.
  const positions = [
    ...keptPositions(args.resourceType, args.desired),
    ...(args.keptMembers ?? []),
  ];
  // Cloud Control sends a removal, and confirms the lists it settles.
  const isCloudControl = positions.length > 0 && args.provider instanceof CloudControlProvider;
  const failed = failedPositions(isCloudControl ? [] : positions, {
    desired: args.desired,
    baseline: args.baseline?.observed ?? args.restoredObserved,
    failed: [args.forwardProperties, ...(args.sent ?? [])],
    // A secret of the same characters masks the entry.
    known: (name) =>
      [...(args.attemptedItems?.get(droppedMembersPath(name)) ?? [])].some(
        (entry) => entry === HOLDS_FAILED_VALUE || !isUsableAttemptedName(entry)
      ),
  });
  const keptMembers = withoutFailedValues(args.keptMembers, failed);
  const kept = await keptAfterUpdate({ ...args, keptMembers }, heldItems, keptOverRestore);
  const out = { kept, heldItems, keptOverRestore, keptMembers, failed };
  if (kept.length === 0) return out;
  const sides = [args.recordedProperties, args.forwardProperties, ...(args.sent ?? [])];
  for (const [path, dropped] of droppedMemberItems(args.provider, kept, sides, args.desired)) {
    heldItems.set(path, dropped);
  }
  // Whatever AWS shows now: it may still apply the failed update.
  const held = new Set(failed.map(({ path }) => path[0]));
  for (const name of kept.filter((unsettled) => held.has(unsettled))) {
    const path = droppedMembersPath(name);
    heldItems.set(path, new Set([...(heldItems.get(path) ?? []), HOLDS_FAILED_VALUE]));
  }
  return out;
}

async function keptAfterUpdate(
  args: Identity & {
    names: ReadonlySet<string>;
    desired: Record<string, unknown>;
    attemptedItems?: ReadonlyMap<string, ReadonlySet<string>>;
    restoredObserved?: Readonly<Record<string, unknown>> | undefined;
    forwardProperties?: Readonly<Record<string, unknown>> | undefined;
    baseline?: HeldBaseline | undefined;
    /** Cloud Control: the names whose reads the update saw hold still. */
    heldNames?: readonly string[] | undefined;
    /** What the update sent for members the template does not declare. */
    keptMembers?: readonly KeptMember[] | undefined;
    /** What earlier failed updates sent. */
    sent?: ReadonlyArray<Readonly<Record<string, unknown>>> | undefined;
  },
  heldItems: Map<string, ReadonlySet<string>>,
  keptOverRestore: Set<string>
): Promise<string[]> {
  const { names, provider } = args;
  if (names.size === 0) return [];
  try {
    const moving =
      provider.unsettledInTransition === undefined
        ? new Set<string>()
        : await withGuardReadRetry(
            () =>
              provider.unsettledInTransition!(
                args.physicalId,
                args.logicalId,
                args.resourceType,
                names,
                args.recordedProperties,
                args.desired
              ),
            args.logicalId
          );
    const read = await readLive(args, names);
    if (read === undefined) return [...moving].sort();
    if (read === 'unreadable') return [...names].sort();
    const shown = args.fsxRouteScope ? scopedFsxRoutes(read, args.fsxRouteScope) : read;
    const live = withoutKeptHeldBefore(args.resourceType, shown, args.attemptedItems, [
      args.desired,
      args.recordedProperties,
    ]);
    const target = args.fsxRouteScope
      ? scopedFsxRoutes(args.desired, args.fsxRouteScope)
      : args.desired;
    const desired = withKeptMembers(target, args.keptMembers, live);
    const cmp = await sentValueComparator(provider, args.resourceType, args.physicalId);
    const { ignorePaths, unorderedPaths, canonical } = cmp;
    const sentDesired = sentFold(provider, args.resourceType, desired);
    const kept: string[] = [];
    const earlierOf = (name: string): EarlierSides => ({
      named: [args.recordedProperties, args.forwardProperties, ...(args.sent ?? [])].map(
        (bag) => bag?.[name]
      ),
      before: (args.baseline?.observed ?? args.restoredObserved)?.[name],
      beforeRead: true,
      unsettled: true,
      dropped: args.attemptedItems?.get(droppedMembersPath(name)),
    });
    // AWS spells some values its own way for good (a policy principal), so also take what it
    // showed while the same value was deployed as proof.
    const shownAsBefore = (name: string): boolean => {
      const observed = usableRestoredValue(args.baseline?.observed, name);
      if (observed === undefined) return false;
      // A Cloud Control read can still show the value before the update.
      if (provider instanceof CloudControlProvider && args.heldNames?.includes(name) !== true) {
        return false;
      }
      const same: SameValue = (a, b) =>
        a !== undefined &&
        b !== undefined &&
        calculateResourceDrift(canonical({ [name]: a }), canonical({ [name]: b }), {
          ignorePaths,
          unorderedPaths,
          resourceType: args.resourceType,
          declaredProperties: sentDesired,
          unionWalkObjects: true,
        }).length === 0;
      return same(observed, live[name]) && args.baseline!.trusts(name, same);
    };
    for (const name of names) {
      if (moving.has(name)) {
        kept.push(name);
        continue;
      }
      if (MERGE_SEMANTICS_KEYS.has(name)) {
        if (sentValueUnheld(cmp, name, desired, sentDesired, live, args.physicalId))
          kept.push(name);
        continue;
      }
      if (!Object.hasOwn(live, name)) continue;
      if (desired[name] === undefined) {
        const removed = provider.unsettledValueSettled?.(
          args.resourceType,
          name,
          desired,
          live[name],
          live
        );
        if (removed === false) {
          kept.push(name);
          const held = provider.unsettledHeldItems?.(args.resourceType, name, live[name]);
          if (held !== undefined && held.length > 0) heldItems.set(name, new Set(held));
          continue;
        }
        // Keep the name unsettled only if the read shows the forward value, not the restored one:
        // keeping an out-of-band value makes the next retry overwrite it.
        if (removed === undefined && !(provider instanceof CloudControlProvider)) {
          const restored = usableRestoredValue(args.restoredObserved, name);
          const forward = args.forwardProperties?.[name];
          // Fold each side under the template its value was written under (forward or restored).
          const same = (value: unknown, declared: Record<string, unknown> | undefined): boolean =>
            calculateResourceDrift(
              canonical({ [name]: value }),
              canonical({ [name]: live[name] }),
              {
                ignorePaths,
                unorderedPaths,
                resourceType: args.resourceType,
                ...(declared !== undefined && { declaredProperties: declared }),
                unionWalkObjects: true,
              }
            ).length === 0;
          if (
            restored !== undefined &&
            forward !== undefined &&
            same(
              forward,
              args.forwardProperties === undefined ? undefined : { ...args.forwardProperties }
            ) &&
            !same(restored, desired)
          ) {
            kept.push(name);
            keptOverRestore.add(name);
          }
        }
        continue;
      }
      if (
        sentValueUnheld(cmp, name, desired, sentDesired, live, args.physicalId, earlierOf(name)) &&
        !shownAsBefore(name)
      )
        kept.push(name);
    }
    return kept.sort();
  } catch {
    return [...names].sort();
  }
}

export async function withUnprovenUnsettled<R extends ResourceState>(
  record: R,
  args: Identity & {
    names: ReadonlySet<string>;
    desired: Record<string, unknown>;
    attemptedItems?: ReadonlyMap<string, ReadonlySet<string>>;
    restoredObserved?: Readonly<Record<string, unknown>> | undefined;
    forwardProperties?: Readonly<Record<string, unknown>> | undefined;
    baseline?: HeldBaseline | undefined;
    /** Cloud Control: the names whose reads the update saw hold still. */
    heldNames?: readonly string[] | undefined;
    /** What the update sent for members the template does not declare. */
    keptMembers?: readonly KeptMember[] | undefined;
    /** What earlier failed updates sent. */
    sent?: ReadonlyArray<Readonly<Record<string, unknown>>> | undefined;
  },
  warn: (message: string) => void
): Promise<R> {
  const { kept, heldItems, keptOverRestore } = await unsettledAfterUpdateWithItems(args);
  if (kept.length === 0) return record;
  warn(
    safeMsg`${args.logicalId} (${args.resourceType}): the update succeeded, but AWS does not yet show the requested ${kept.join(', ')}; cdkd keeps ${kept.length === 1 ? 'it' : 'them'} unsettled and converges again on the next deploy.`
  );
  const withNames = withRestoredSnapshotOfKept(
    withUnsettledProperties(record, kept),
    keptOverRestore,
    args.restoredObserved
  );
  return withUnsettledItems(
    withUnsettledItems(withNames, args.attemptedItems ?? new Map()),
    heldItems
  );
}

function withRestoredSnapshotOfKept<R extends ResourceState>(
  record: R,
  keptOverRestore: ReadonlySet<string>,
  restored: Readonly<Record<string, unknown>> | undefined
): R {
  const observed = record.observedProperties;
  if (observed === undefined) return record;
  let out: Record<string, unknown> | undefined;
  for (const name of keptOverRestore) {
    const value = usableRestoredValue(restored, name);
    if (value === undefined) continue;
    out ??= { ...observed };
    out[name] = value;
  }
  return out === undefined ? record : { ...record, observedProperties: out };
}

export async function waitForUnsettledSettled(
  args: Identity & {
    names: ReadonlySet<string>;
    timeoutMs: number;
    pollMs: number;
    isInterrupted: () => boolean;
    running?: Promise<unknown> | undefined;
  }
): Promise<'settled' | 'moving' | 'interrupted'> {
  const { provider, names } = args;
  const deadline = Date.now() + args.timeoutMs;
  if (args.running !== undefined) {
    let returned = false;
    const done = args.running.then(
      () => {
        returned = true;
      },
      () => {
        returned = true;
      }
    );
    while (!returned) {
      if (args.isInterrupted()) return 'interrupted';
      const left = deadline - Date.now();
      if (left <= 0) return 'moving';
      await Promise.race([
        done,
        new Promise((resolve) => setTimeout(resolve, Math.min(250, left))),
      ]);
    }
  }
  if (provider.unsettledInTransition === undefined || names.size === 0) return 'settled';
  for (;;) {
    if (args.isInterrupted()) return 'interrupted';
    let moving = true;
    try {
      const inTransition = await provider.unsettledInTransition(
        args.physicalId,
        args.logicalId,
        args.resourceType,
        names,
        args.recordedProperties
      );
      moving = inTransition.size > 0;
    } catch {
      // Unconfirmed: keep waiting
    }
    // A resource that is gone never settles; the revert decides what to do about it.
    if (!moving || (await isGone(args))) return 'settled';
    const left = deadline - Date.now();
    if (left <= 0) return 'moving';
    const until = Date.now() + Math.min(args.pollMs, left);
    while (Date.now() < until) {
      if (args.isInterrupted()) return 'interrupted';
      await deadlineSleep(Math.min(250, until - Date.now()));
    }
  }
}

export function splitUnhandledRemovals(
  unhandled: readonly string[],
  recordedPrevious: Record<string, unknown>,
  unsettled: ReadonlySet<string>
): { removedFromTemplate: string[]; addedByFailedUpdate: string[] } {
  const addedByFailedUpdate = unhandled.filter(
    (name) => unsettled.has(name) && !Object.hasOwn(recordedPrevious, name)
  );
  return {
    removedFromTemplate: unhandled.filter((name) => !addedByFailedUpdate.includes(name)),
    addedByFailedUpdate,
  };
}

export function addedByFailedUpdateWarning(
  logicalId: string,
  resourceType: string,
  names: readonly string[]
): string {
  const one = names.length === 1;
  return safeMsg`${logicalId} (${resourceType}): ${one ? 'property' : 'properties'} ${names.join(', ')} ${one ? 'is' : 'are'} set on the resource but in no template: an earlier failed update applied ${one ? 'it' : 'them'}. cdkd has no default to reset ${one ? 'it' : 'them'} to, so the value stays; remove it by hand if it should not be there.`;
}
