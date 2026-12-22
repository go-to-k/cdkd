/**
 * go-to-k/cdkd#5380 / #5487: converging what an earlier failed update left
 * unsettled (`ResourceState.unsettledProperties`), for every caller that hands
 * a provider's `update()` a previous bag — the deploy's in-place update, the
 * rollback revert arms and `cdkd drift --revert`.
 *
 * Two halves, each provider-agnostic:
 *
 * - BEFORE the removal step ({@link settleUnsettledPrevious}): a name AWS is
 *   still changing (`ResourceProvider.unsettledInTransition`) refuses the
 *   update — a moving value is never diffed. Otherwise each unsettled name's
 *   previous value becomes what AWS holds now (`readUnsettled`, else
 *   `readCurrentState`), or is removed when the read does not report it, and
 *   the EXISTING `prepareRemovalForUpdate` then derives removals and reset
 *   values from that bag, so a key the template omits but AWS now carries is
 *   reset like any removal. Only the unsettled names are touched.
 * - AFTER `update()` resolved ({@link unsettledAfterUpdate}): a name stays
 *   unsettled unless AWS is no longer changing it AND holds what the template
 *   declares under drift's comparator. The success of the call alone is not
 *   the proof.
 *
 * A merge-semantics key (`Tags`) is never substituted: CloudFormation removes
 * only the recorded tags the template dropped and leaves every other tag on
 * the resource, so the record's tags stay the previous side and the key is
 * re-sent (upserting the template's tags) because it is still in
 * `changedProperties`. A tag the failed update recorded adding (#5498, list or
 * map) that neither the record nor the template holds goes on the previous side
 * to be removed; an unrecorded one, or any on a failed read, stays (warned).
 */
import { cdkdRemedy, proseQuoted } from '../utils/pasteable-command.js';
import { calculateResourceDrift } from '../analyzer/drift-calculator.js';
import { scalarTypeTreeFor } from '../provisioning/schema-scalar-coerce.js';
import { getSettledWriteOnlyPropertyPaths } from '../provisioning/write-only-properties.js';
import { CloudControlProvider } from '../provisioning/cloud-control-provider.js';
import {
  unknownListPaths,
  withoutUnreadWriteOnlyLeaves,
} from '../cli/commands/drift/write-only-gaps.js';
import type { ResourceProvider } from '../types/resource.js';
import { ProvisioningError } from '../utils/error-handler.js';
import { isRedactedRecordedValue } from '../provisioning/redacted-delete-address.js';

import type { ResourceState } from '../types/state.js';
import {
  isUsableAttemptedName,
  withUnsettledItems,
  withUnsettledProperties,
} from '../state/unsettled-properties.js';
import { safeMsg } from '../utils/display-safe.js';
import { withGuardReadRetry } from './guard-read-retry.js';
import { isThrottlingError } from './retryable-errors/marks.js';
import { deadlineSleep } from './resource-deadline.js';

/** Keys whose update merges into what AWS holds rather than replacing it. */
export const MERGE_SEMANTICS_KEYS: ReadonlySet<string> = new Set(['Tags']);

interface Identity {
  provider: ResourceProvider;
  logicalId: string;
  physicalId: string;
  resourceType: string;
  /** The record's own `properties`, for a read needing a parent id. */
  recordedProperties: Record<string, unknown>;
}

async function readLive(
  args: Identity & {
    desired?: Record<string, unknown>;
    attemptedItems?: ReadonlyMap<string, ReadonlySet<string>>;
  },
  names: ReadonlySet<string>
): Promise<Record<string, unknown> | 'unreadable' | undefined> {
  const { provider, physicalId, logicalId, resourceType, recordedProperties } = args;
  let live: unknown;
  // go-to-k/cdkd#7269: a throttled read is asked again, never a refusal at once.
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
    // No read at all: the provider converges from `unsettledProperties`
    // itself, or not at all; nothing to substitute.
    return undefined;
  }
  if (typeof live !== 'object' || live === null || Array.isArray(live)) return 'unreadable';
  // No Cloud Control resource reads back as an empty model (go-to-k/cdkd#8811):
  // it is unanswered, never "AWS holds none of the names".
  if (Object.keys(live).length === 0 && provider instanceof CloudControlProvider) {
    return 'unreadable';
  }
  return live as Record<string, unknown>;
}

function refusal(args: Identity, names: Iterable<string>, why: string): ProvisioningError {
  const list = [...names].sort().join(', ');
  return new ProvisioningError(
    `${args.logicalId} (${args.resourceType}): an earlier failed update left ${list} unsettled, ` +
      `and ${why} — nothing was updated. Re-run the deploy once the resource has settled` +
      // The escape hatch is named only where it exists: `cdkd drift` reads a
      // resource through `readCurrentState`, and its --accept records what AWS
      // holds (clearing the names) once nothing is still changing.
      (args.provider.readCurrentState !== undefined
        ? `, or, to keep what AWS holds instead, run ${proseQuoted(cdkdRemedy('cdkd drift', '--accept'))} once it has.`
        : '.'),
    args.resourceType,
    args.logicalId,
    args.physicalId
  );
}

/**
 * The previous bag to hand `prepareRemovalForUpdate` and `update()`, with each
 * unsettled non-merge name replaced by what AWS holds now. Refuses (before any
 * write, so the names stay unsettled) when a name is still in transition or
 * the resource cannot be read. Returns `previous` itself when nothing is
 * unsettled.
 */
export async function settleUnsettledPrevious(
  args: Identity & {
    names: ReadonlySet<string>;
    previous: Record<string, unknown>;
    /** The bag the update sends, for a read that projects onto what it names. */
    desired?: Record<string, unknown>;
    /** go-to-k/cdkd#5498: the record's attempted names per member path. */
    attemptedItems?: ReadonlyMap<string, ReadonlySet<string>>;
  }
): Promise<Record<string, unknown>> {
  const { names, previous, provider } = args;
  if (names.size === 0) return previous;
  if (provider.unsettledInTransition !== undefined) {
    const inTransition = provider.unsettledInTransition.bind(provider);
    // go-to-k/cdkd#7269: a throttled hook (it rethrows a throttle) is asked
    // again; one that outlasts the retry answers every name, as its own
    // failed read does.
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
    // The hook answers every name when its own read fails, so the message
    // covers both causes rather than claiming the resource is moving.
    if (moving.size > 0) {
      throw refusal(args, moving, 'AWS is still changing it or cdkd could not confirm it settled');
    }
  }
  const substituted = new Set([...names].filter((name) => !MERGE_SEMANTICS_KEYS.has(name)));
  // go-to-k/cdkd#5498: an unsettled merge key (`Tags`) with attempted names
  // needs the live read too, to remove exactly the attempted entries AWS holds.
  const attemptedTags = [...(args.attemptedItems?.get('Tags') ?? [])].filter(isUsableAttemptedName);
  const mergeNeedsLive = names.has('Tags') && attemptedTags.length > 0;
  if (substituted.size === 0 && !mergeNeedsLive) return previous;
  let live: Awaited<ReturnType<typeof readLive>>;
  try {
    live = await readLive(args, substituted.size > 0 ? substituted : new Set(['Tags']));
  } catch (error) {
    // Only the attempted tags needed the read: a missing name only KEEPS a
    // tag, so a failed read converges as before #5498 (the record's side).
    if (substituted.size === 0) return previous;
    if (error instanceof ProvisioningError) throw error;
    const wrapped = refusal(args, substituted, 'the resource could not be read to converge it');
    if (error instanceof Error) (wrapped as { cause?: unknown }).cause = error;
    throw wrapped;
  }
  if (live === undefined) return previous;
  if (live === 'unreadable') {
    if (substituted.size === 0) return previous;
    throw refusal(args, substituted, 'the resource could not be read to converge it');
  }
  const out = { ...previous };
  for (const name of substituted) {
    if (Object.hasOwn(live, name) && live[name] !== undefined) out[name] = live[name];
    else delete out[name];
  }
  if (mergeNeedsLive) {
    const withAttempted = withAttemptedTags(
      out['Tags'],
      live['Tags'],
      args.desired?.['Tags'],
      attemptedTags
    );
    if (withAttempted !== undefined) out['Tags'] = withAttempted;
  }
  return out;
}

/**
 * go-to-k/cdkd#5498: the recorded tags plus each live tag an earlier failed
 * update was accepted for adding (exact key, not redacted) that neither the
 * record nor the template declares — so the provider's own diff (previous vs
 * desired) removes exactly those and nothing else. List shape (`[{Key,
 * Value}]`), or a `{key: value}` map (#8798, Omics) when all three are maps;
 * any other shape is left as recorded (`undefined`).
 */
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

/** Every desired tag (CFn `[{Key, Value}]` or a `{key: value}` map) is on the resource. */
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
    if (!have.has(key) || JSON.stringify(have.get(key)) !== JSON.stringify(value)) return false;
  }
  return true;
}

/**
 * `bag` folded onto what the provider's writer sends
 * (`canonicalizeDesiredProperties`, the diff's fold). A fold that throws
 * leaves the bag as it is, as in the diff.
 */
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

/** Whether `value` holds anything: not absent, `null`, `''`, `[]` or `{}`. */
function holdsSomething(value: unknown): boolean {
  if (value === undefined || value === null || value === '') return false;
  if (Array.isArray(value)) return value.length > 0;
  if (typeof value === 'object') return Object.keys(value).length > 0;
  return true;
}

/**
 * Whether `held` (AWS) holds something at a position the sent fold dropped
 * from `declared`: an object member missing from `sent`, walked through
 * objects and same-length lists.
 */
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

/**
 * go-to-k/cdkd#8464: `restored[name]` (`UpdateContext.restoredObservedProperties`)
 * when it is a value a revert could have sent: present, holding something, and
 * not cdkd's own redaction. Anything else answers `undefined`.
 */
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

/**
 * Drift's comparator for one resource type, as the unsettled convergence
 * applies it to a sent value against a read (go-to-k/cdkd#8610: the deploy's
 * post-write capture and `cdkd drift` ask the SAME question through it).
 */
export interface SentValueComparator {
  readonly provider: ResourceProvider;
  readonly resourceType: string;
  readonly ignorePaths: readonly string[];
  readonly unorderedPaths: readonly string[];
  readonly writeOnlyPaths: ReadonlyArray<readonly string[]>;
  readonly canonical: (bag: Record<string, unknown>) => Record<string, unknown>;
  readonly sentScalarTypes: Awaited<ReturnType<typeof scalarTypeTreeFor>>;
}

/** The {@link SentValueComparator} of `resourceType` on `provider`. */
export async function sentValueComparator(
  provider: ResourceProvider,
  resourceType: string
): Promise<SentValueComparator> {
  const ignorePaths = provider.getDriftUnknownPaths?.(resourceType) ?? [];
  const unorderedPaths = provider.getDriftUnorderedPaths?.(resourceType) ?? [];
  // go-to-k/cdkd#8428: an unknown path through a list (a listener OIDC
  // action's write-only `ClientSecret`) leaves both sides, as in drift.
  const listPaths = unknownListPaths(ignorePaths);
  // A Cloud Control read never returns a write-only value and that provider
  // declares only its masked members (#8506): there, the write-only positions (list
  // ones included) leave the sent side wherever the read holds nothing. An
  // SDK read may return one (S3 `ExpiredObjectDeleteMarker`), whose absence
  // is then unsettled: its provider's unknown paths above decide.
  const writeOnlyPaths =
    provider instanceof CloudControlProvider ? getSettledWriteOnlyPropertyPaths(resourceType) : [];
  const canonical = (bag: Record<string, unknown>): Record<string, unknown> =>
    withoutUnreadWriteOnlyLeaves(
      provider.canonicalizeUnsettledProperties?.(resourceType, bag) ?? bag,
      {},
      listPaths
    );
  const sentScalarTypes = await scalarTypeTreeFor(resourceType);
  return {
    provider,
    resourceType,
    ignorePaths,
    unorderedPaths,
    writeOnlyPaths,
    canonical,
    sentScalarTypes,
  };
}

/** `desired` folded onto what the provider's writer sends ({@link sentFold}). */
export function sentDesiredOf(
  cmp: SentValueComparator,
  desired: Record<string, unknown>
): Record<string, unknown> {
  return sentFold(cmp.provider, cmp.resourceType, desired);
}

/**
 * Whether `live` does NOT hold what `desired[name]` (declared, not removed)
 * sends, under drift's comparator: the convergence's "stays unsettled" for one
 * name. `sentDesired` is `desired` through {@link sentDesiredOf}. A name the
 * fold drops is held while AWS holds nothing there; `Tags` merge (a desired
 * tag missing from the resource); the provider's `unsettledValueSettled`
 * verdict wins; otherwise the read differs from the sent value (the read's
 * write-only gaps and the provider's unknown paths leave both sides, the
 * sent scalars compare by text, go-to-k/cdkd#8430). Pure: no AWS call.
 */
export function sentValueUnheld(
  cmp: SentValueComparator,
  name: string,
  desired: Record<string, unknown>,
  sentDesired: Record<string, unknown>,
  live: Record<string, unknown>,
  physicalId?: string
): boolean {
  if (MERGE_SEMANTICS_KEYS.has(name)) return !tagsHeld(desired[name], live[name]);
  // A name or member the fold drops is never sent: settled only while AWS
  // holds nothing there (an emptied S3 notification list still holding the
  // old targets is not).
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
  return (
    calculateResourceDrift(
      cmp.canonical(
        withoutUnreadWriteOnlyLeaves(
          { [name]: sentDesired[name] },
          { [name]: live[name] },
          cmp.writeOnlyPaths
        )
      ),
      cmp.canonical({ [name]: live[name] }),
      {
        ignorePaths: cmp.ignorePaths,
        unorderedPaths: cmp.unorderedPaths,
        resourceType: cmp.resourceType,
        declaredProperties: sentDesired,
        // go-to-k/cdkd#8430: the desired bag is what the update sent.
        sentScalarTypes: cmp.sentScalarTypes,
      }
    ).length > 0
  );
}

/**
 * The unsettled names that stay unsettled after a successful `update()`: one
 * AWS is still changing, or whose live value does not match what the update
 * sent (the template folded by `canonicalizeDesiredProperties`, go-to-k/cdkd#8445)
 * under drift's comparator (`Tags`: a desired tag missing from the resource). A name
 * the read does not report (a write-only property) is proven by the call that
 * sent it. A name `desired` omits is proven by the provider's removal verdict
 * (go-to-k/cdkd#8453); else, on a rollback revert, kept while the read still
 * shows the forward value (`forwardProperties`) rather than the restored
 * snapshot (`restoredObserved`, go-to-k/cdkd#8464); else proven by the call. A
 * failed read keeps every name.
 */
export async function unsettledAfterUpdate(
  args: Identity & {
    names: ReadonlySet<string>;
    desired: Record<string, unknown>;
    attemptedItems?: ReadonlyMap<string, ReadonlySet<string>>;
    /** go-to-k/cdkd#8464: a rollback revert's `restoredObservedProperties`. */
    restoredObserved?: Readonly<Record<string, unknown>> | undefined;
    /** go-to-k/cdkd#8464: the bag the reverted forward update sent. */
    forwardProperties?: Readonly<Record<string, unknown>> | undefined;
  }
): Promise<string[]> {
  return (await unsettledAfterUpdateWithItems(args)).kept;
}

/**
 * {@link unsettledAfterUpdate}, plus the item names each kept REMOVED name
 * still reads back with (`ResourceProvider.unsettledHeldItems`,
 * go-to-k/cdkd#8453), for the record's `unsettledItems`: the rebuilt record
 * no longer declares them, so without these the next convergence would not
 * read them.
 */
export async function unsettledAfterUpdateWithItems(
  args: Identity & {
    names: ReadonlySet<string>;
    desired: Record<string, unknown>;
    attemptedItems?: ReadonlyMap<string, ReadonlySet<string>>;
    /** go-to-k/cdkd#8464: a rollback revert's `restoredObservedProperties`. */
    restoredObserved?: Readonly<Record<string, unknown>> | undefined;
    /** go-to-k/cdkd#8464: the bag the reverted forward update sent. */
    forwardProperties?: Readonly<Record<string, unknown>> | undefined;
  }
): Promise<{
  kept: string[];
  heldItems: Map<string, ReadonlySet<string>>;
  /** go-to-k/cdkd#8464: the kept names a revert's read still shows at the forward value. */
  keptOverRestore: Set<string>;
}> {
  const heldItems = new Map<string, ReadonlySet<string>>();
  const keptOverRestore = new Set<string>();
  const kept = await keptAfterUpdate(args, heldItems, keptOverRestore);
  return { kept, heldItems, keptOverRestore };
}

async function keptAfterUpdate(
  args: Identity & {
    names: ReadonlySet<string>;
    desired: Record<string, unknown>;
    attemptedItems?: ReadonlyMap<string, ReadonlySet<string>>;
    /** go-to-k/cdkd#8464: a rollback revert's `restoredObservedProperties`. */
    restoredObserved?: Readonly<Record<string, unknown>> | undefined;
    /** go-to-k/cdkd#8464: the bag the reverted forward update sent. */
    forwardProperties?: Readonly<Record<string, unknown>> | undefined;
  },
  heldItems: Map<string, ReadonlySet<string>>,
  keptOverRestore: Set<string>
): Promise<string[]> {
  const { names, desired, provider } = args;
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
                desired
              ),
            args.logicalId
          );
    const live = await readLive(args, names);
    if (live === undefined) return [...moving].sort();
    if (live === 'unreadable') return [...names].sort();
    const cmp = await sentValueComparator(provider, args.resourceType);
    const { ignorePaths, unorderedPaths, canonical } = cmp;
    // go-to-k/cdkd#8445: what the update SENT, in the read's spelling, folded
    // over the WHOLE bag, since a fold may read siblings.
    const sentDesired = sentFold(provider, args.resourceType, desired);
    const kept: string[] = [];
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
      // go-to-k/cdkd#8453: a name the desired side omits was REMOVED, which
      // the update sent as the provider's removal (S3: `DeleteBucketLifecycle`,
      // an empty notification Put). Only the provider knows what a read shows
      // once that landed: its verdict keeps the name while the read still
      // holds it. No verdict (a removal that sends nothing, as CloudFormation
      // keeps the value) proves it, as before.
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
        // go-to-k/cdkd#8464: a rollback revert restoring a record that omits
        // the name may have SENT the value AWS held after that record's deploy
        // (a keep-on-removal restore, `s3-bucket/accelerate-restore.ts`), so a
        // read still showing the FORWARD value, not that snapshot, is no
        // proof. Any other read (an out-of-band value the revert sent nothing
        // over) is proven by the call, as before: keeping it would make the
        // next deploy's retry overwrite it. A Cloud Control update confirmed
        // its removals itself (`cloud-control/late-apply-settle.ts`).
        if (removed === undefined && !(provider instanceof CloudControlProvider)) {
          const restored = usableRestoredValue(args.restoredObserved, name);
          const forward = args.forwardProperties?.[name];
          // go-to-k/cdkd#8834: each side folds under the template its value
          // was written under (forward: the forward template; restored: the
          // restored one), as `unappliedSentKeys` folds under the baseline's.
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
      if (sentValueUnheld(cmp, name, desired, sentDesired, live, args.physicalId)) kept.push(name);
    }
    return kept.sort();
  } catch {
    return [...names].sort();
  }
}

/**
 * `record` (one a successful `update()` just rebuilt, carrying no unsettled
 * names) with the names {@link unsettledAfterUpdate} could not prove settled
 * put back, warning about them. The rollback revert arms and `cdkd drift
 * --revert` call it after their update, as the deploy's in-place update does.
 */
export async function withUnprovenUnsettled<R extends ResourceState>(
  record: R,
  args: Identity & {
    names: ReadonlySet<string>;
    desired: Record<string, unknown>;
    /**
     * go-to-k/cdkd#5498: the attempted names of every record the caller read
     * (`unsettledContextOf(...)`); a kept key keeps its own.
     */
    attemptedItems?: ReadonlyMap<string, ReadonlySet<string>>;
    /** go-to-k/cdkd#8464: a rollback revert's `restoredObservedProperties`. */
    restoredObserved?: Readonly<Record<string, unknown>> | undefined;
    /** go-to-k/cdkd#8464: the bag the reverted forward update sent. */
    forwardProperties?: Readonly<Record<string, unknown>> | undefined;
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
  // go-to-k/cdkd#5498: only the kept keys' attempted names, never the others'.
  // `withUnsettledItems` writes a path only under a name the record holds.
  // go-to-k/cdkd#8453: plus the items a kept removal still reads back with.
  return withUnsettledItems(
    withUnsettledItems(withNames, args.attemptedItems ?? new Map()),
    heldItems
  );
}

/**
 * go-to-k/cdkd#8464: `record` with each name a revert's read still showed at
 * the forward value (`keptOverRestore`, the snapshot comparison's kept names
 * only) holding the restored snapshot's value in `observedProperties`, not
 * the read the revert's refresh took: AWS has not shown that read settled,
 * and a later convergence restoring from the snapshot must restore what AWS
 * held before the failed deploy. Only a record that has a snapshot, and only
 * a usable value.
 */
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

/**
 * go-to-k/cdkd#5505: the automatic rollback's bounded wait before it reverts
 * what a failed update left unsettled. Polls `unsettledInTransition` until no
 * name is moving (`'settled'`), the bound passes (`'moving'`), or
 * `isInterrupted` answers true (`'interrupted'`). A provider without the hook
 * has nothing to wait for. A hook that throws counts as moving: the revert
 * never diffs a value it could not confirm at rest. `running` (the failed
 * update's own call, when the deadline abandoned it) is waited for first,
 * inside the same bound: until it returns it may still write.
 */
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
      // A plain timer raced against the running call: it sends nothing, and
      // a rejecting loser would surface unhandled (go-to-k/cdkd#8837).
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
      // Unconfirmed: keep waiting, then keep the names.
    }
    if (!moving) return 'settled';
    const left = deadline - Date.now();
    if (left <= 0) return 'moving';
    // Slept in short slices so a Ctrl-C ends the wait promptly.
    const until = Date.now() + Math.min(args.pollMs, left);
    while (Date.now() < until) {
      if (args.isInterrupted()) return 'interrupted';
      await deadlineSleep(Math.min(250, until - Date.now()));
    }
  }
}

/**
 * go-to-k/cdkd#5487: `prepareRemovalForUpdate`'s unhandled removals, split by
 * cause. A name the convergence step put on the previous side from AWS — the
 * record never held it, so no template declared it — was not "removed from the
 * template": a failed update added it. Each list gets its own warning.
 */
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

/** The warning for {@link splitUnhandledRemovals}' `addedByFailedUpdate`. */
export function addedByFailedUpdateWarning(
  logicalId: string,
  resourceType: string,
  names: readonly string[]
): string {
  const one = names.length === 1;
  return safeMsg`${logicalId} (${resourceType}): ${one ? 'property' : 'properties'} ${names.join(', ')} ${one ? 'is' : 'are'} set on the resource but in no template: an earlier failed update applied ${one ? 'it' : 'them'}. cdkd has no default to reset ${one ? 'it' : 'them'} to, so the value stays; remove it by hand if it should not be there.`;
}
