import {
  routeBaseline,
  scopedFsxRoutes,
  writtenFsxRoutes,
} from '../../provisioning/fsx-route-tables.js';
import type { Logger } from '../../types/config.js';
import type {
  ReadCurrentStateContext,
  ResourceProvider,
  ResourceUpdateResult,
} from '../../types/resource.js';
import type { ResourceState } from '../../types/state.js';
import {
  HOLDS_FAILED_VALUE,
  unsettledItemsOf,
  unsettledItemsTopKey,
  unsettledPropertiesOf,
  unsettledReplacedKeysOf,
  withoutUnsettledProperties,
  withUnsettledItems,
  withUnsettledProperties,
} from '../../state/unsettled-properties.js';
import { sentUnshownKeysOf, setSentUnshownKeys } from '../../state/sent-unshown-keys.js';
import { displaySafe, safeMsg } from '../../utils/display-safe.js';
import { cdkdRemedy, proseQuoted } from '../../utils/pasteable-command.js';
import { ownAliasItems } from '../../provisioning/cc-read-model-aliases.js';
import { listsOwnTags } from '../../provisioning/cloud-control/service-tag-types.js';
import { withGuardReadRetry } from '../guard-read-retry.js';
import { calculateResourceDrift } from '../../analyzer/drift-calculator.js';
import { keyOrderFreeJson } from '../deploy-value-equality.js';
import {
  mentionsMask,
  mentionsMaskedIdSegment,
  valueMentionsDynamicReference,
} from '../secret-redaction/recorded-secrecy.js';
import { baselineHoldingExpected, tagMap } from '../expected-baseline.js';
import { OWN_TAGS, tagsNotSentIn, type TagSend } from '../../provisioning/tag-sends.js';
import { isTagListKey } from '../../cli/commands/drift/revert-merge.js';
import { withoutDroppedTags } from '../dropped-tags.js';
import { neverAppliesUpdate } from '../../provisioning/cloud-control/never-applied-updates.js';
import { markSameGenerationBag } from '../secret-redaction.js';
import { withUnsentAsDeclared } from '../unsent-members.js';
import {
  droppedMemberItems,
  sentDesiredOf,
  sentValueComparator,
  sentValueUnheld,
} from '../unsettled-convergence.js';
import { holdsOther, type KeptMember, withKeptMembers } from '../kept-members.js';
import { droppedMembersPath, type EarlierSides } from '../aws-filled-members.js';
import { repickedPaths } from '../../provisioning/repicked-members.js';
import { unreadKeyOf } from '../../provisioning/unread-keys.js';
import type { OwnWriteSent } from './own-write-omissions.js';
import { keptPositions } from '../../provisioning/kept-list-members.js';
import {
  sentNestedTagsOnly,
  sentTagsOnly,
  withoutUntouchedListEntries,
} from './untouched-list-entries.js';

type Bag = Record<string, unknown>;

export function comparableRecordedValue(value: unknown): boolean {
  return (
    value !== undefined &&
    value !== null &&
    !valueMentionsDynamicReference(value) &&
    !mentionsMask(value) &&
    !mentionsMaskedIdSegment(value)
  );
}

function isAdded(previous: Record<string, unknown>, key: string): boolean {
  return !Object.hasOwn(previous, key) || previous[key] === undefined;
}

function unrespellable(value: unknown, kind: unknown): boolean {
  if (typeof value === 'number' || typeof value === 'boolean') return true;
  return typeof value === 'string' && (kind === 'i' || kind === 'n' || kind === 'b');
}

export function unappliedSentCandidates(
  prior: ResourceState | undefined,
  record: ResourceState,
  readback: Record<string, unknown>
): string[] {
  // The read shows no tags of these types, whatever AWS holds.
  const unread = listsOwnTags(record.resourceType);
  const before = prior?.observedProperties;
  const previous = prior?.properties;
  const current = record.properties;
  if (before === undefined || previous === undefined || current === undefined) return [];
  return Object.keys(current)
    .filter(
      (key) =>
        !(unread && key === 'Tags') &&
        !neverAppliesUpdate(record.resourceType, key) &&
        Object.hasOwn(before, key) &&
        Object.hasOwn(readback, key) &&
        comparableRecordedValue(current[key]) &&
        comparableRecordedValue(before[key]) &&
        comparableRecordedValue(readback[key]) &&
        (isAdded(previous, key) ||
          (comparableRecordedValue(previous[key]) &&
            keyOrderFreeJson(current[key]) !== keyOrderFreeJson(previous[key])))
    )
    .sort();
}

/** Comparable keys this write changed or added, a read of which may still lag. */
export function changedComparableKeys(
  prior: ResourceState | undefined,
  record: ResourceState
): string[] {
  const previous = prior?.properties;
  const current = record.properties;
  if (previous === undefined || current === undefined) return [];
  const unread = listsOwnTags(record.resourceType);
  return Object.keys(current)
    .filter(
      (key) =>
        !(unread && key === 'Tags') &&
        comparableRecordedValue(current[key]) &&
        (isAdded(previous, key) ||
          (comparableRecordedValue(previous[key]) &&
            keyOrderFreeJson(current[key]) !== keyOrderFreeJson(previous[key])))
    )
    .sort();
}

const sameContent = (a: unknown, b: unknown): boolean =>
  keyOrderFreeJson(a) === keyOrderFreeJson(b);

/** Whether `now` can be the recorded value: what is recorded as a mask or a reference can be any. */
function mayBeRecorded(recorded: unknown, now: unknown): boolean {
  if (Array.isArray(recorded) && Array.isArray(now)) {
    return recorded.length === now.length && recorded.every((v, i) => mayBeRecorded(v, now[i]));
  }
  if (isPlainBag(recorded) && isPlainBag(now)) {
    const keys = new Set([...Object.keys(recorded), ...Object.keys(now)]);
    return [...keys].every((key) => mayBeRecorded(recorded[key], now[key]));
  }
  return (
    sameContent(recorded, now) || (recorded !== undefined && !comparableRecordedValue(recorded))
  );
}

const isPlainBag = (value: unknown): value is Bag =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/**
 * Keys an earlier write left unshown and this one did not send, where the baseline is still the read
 * taken after that write and AWS (`readback`, or nothing where it was not read) has moved on.
 */
function stillUnshownKeys(
  prior: ResourceState | undefined,
  record: ResourceState,
  readback: Record<string, unknown> | undefined
): string[] {
  // Nothing but the note tells a member AWS chooses again from one a late write moved.
  const chosen = new Set(
    repickedPaths(record.resourceType, record.properties ?? {}).map(({ path: [key] }) => key)
  );
  const [resent, unsettled] = [unsettledPropertiesOf(prior), unsettledPropertiesOf(record)];
  // The save puts the earlier baseline of a key that holds a secret back, after this, unless AWS
  // shows the template itself. A key sent again and settled since is no longer late, unless this
  // read can still be the late one.
  const isSecretStillLate = (key: string): boolean =>
    !(
      resent.has(key) &&
      !unsettled.has(key) &&
      (readback === undefined || !mayBeRecorded(prior?.observedProperties?.[key], readback[key]))
    ) &&
    (readback === undefined || !sameContent(readback[key], record.properties![key]));
  return [...sentUnshownKeysOf(prior)].filter((key) => {
    const [recorded, taken] = [prior?.properties?.[key], prior?.observedProperties?.[key]];
    return (
      record.properties?.[key] !== undefined &&
      mayBeRecorded(recorded, record.properties[key]) &&
      (comparableRecordedValue(recorded)
        ? sameContent(taken, record.observedProperties?.[key])
        : isSecretStillLate(key)) &&
      (readback === undefined || chosen.has(key) || !sameContent(taken, readback[key]))
    );
  });
}

/** What to name where no read could be compared with what was sent. */
export function unshownWithoutRead(
  prior: ResourceState | undefined,
  record: ResourceState
): string[] {
  return [...changedComparableKeys(prior, record), ...stillUnshownKeys(prior, record, undefined)];
}

interface StillShownKeys {
  /** AWS still shows the replaced value. */
  readonly proven: string[];
  /** AWS may instead spell the sent value its own way: only a resource it is changing shows more. */
  readonly possible: string[];
  /** The read does not show the sent value, and nothing proves AWS still holds the replaced one. */
  readonly unshown: string[];
}

/** What says which declared tags this write did not send. */
interface TagsNotSent {
  noted?: ReadonlySet<string> | undefined;
  sends?: readonly TagSend[] | undefined;
}

/** What says how the write differs from the template. */
interface WriteNotes extends TagsNotSent {
  kept?: readonly KeptMember[] | undefined;
}

function notSentOf(
  { noted, sends }: TagsNotSent,
  holder: string,
  declared: unknown
): ReadonlySet<string> | undefined {
  if (noted !== undefined || sends === undefined) return noted;
  const tags = tagMap(declared);
  return (
    tags &&
    tagsNotSentIn(
      sends,
      holder,
      new Map([...tags].map(([name, value]) => [name, String(value ?? '')]))
    )
  );
}

/** For the read a settled record was deployed with: only AWS can have added a member there. */
const NOTHING_EARLIER: EarlierSides = {
  named: [],
  before: undefined,
  beforeRead: true,
  unsettled: false,
};

interface SentReadback {
  provider: ResourceProvider;
  prior: ResourceState | undefined;
  record: ResourceState;
  readback: Record<string, unknown>;
  tagsNotSent?: WriteNotes | undefined;
  fsxRouteScope?: ResourceUpdateResult['fsxRouteScope'];
}

export async function unappliedSentKeys(args: SentReadback): Promise<string[]> {
  return (await stillShownKeys(args)).proven;
}

async function stillShownKeys(args: SentReadback): Promise<StillShownKeys> {
  const { provider, prior, record, readback, tagsNotSent } = args;
  const candidates = unappliedSentCandidates(prior, record, readback);
  const changed = changedComparableKeys(prior, record);
  const out: StillShownKeys = { proven: [], possible: [], unshown: [] };
  if (changed.length === 0) return out;
  try {
    const cmp = await sentValueComparator(
      provider,
      record.resourceType,
      record.physicalId,
      record.properties
    );
    const previous = prior!.properties!;
    const target = args.fsxRouteScope
      ? scopedFsxRoutes(record.properties, args.fsxRouteScope)
      : record.properties;
    const current = withKeptMembers(target, tagsNotSent?.kept, readback);
    const sentCurrent = sentDesiredOf(cmp, current);
    // An unsettled key's update starts from the live read, so it may remove entries neither
    // template names.
    const liveStart = unsettledPropertiesOf(prior!);
    const unread = new Set((prior!.unreadKeysAtCapture ?? []).map(unreadKeyOf));
    const items = unsettledItemsOf(prior!);
    const noted = sentUnshownKeysOf(prior);
    const earlierOf = (key: string, only = (bag: Bag): Bag => bag): EarlierSides | undefined => {
      // The last write was not seen applied either, so the read may predate a value not named here.
      if (noted.has(key) && sameContent(prior!.observedProperties?.[key], readback[key])) {
        return undefined;
      }
      return {
        named: [only(previous)[key]],
        before: prior!.observedProperties && only(prior!.observedProperties)[key],
        beforeRead:
          prior!.observedProperties !== undefined &&
          prior!.observedCaptureMissed !== true &&
          !unread.has(key),
        unsettled: liveStart.has(key),
        dropped: items.get(droppedMembersPath(key)),
      };
    };
    const written = args.fsxRouteScope
      ? scopedFsxRoutes(readback, args.fsxRouteScope)
      : record.resourceType === 'AWS::FSx::FileSystem'
        ? writtenFsxRoutes(prior!, record, readback, items)
        : readback;
    const shows = async (key: string): Promise<boolean> => {
      if (liveStart.has(key)) {
        return !sentValueUnheld(cmp, key, current, sentCurrent, written, undefined, earlierOf(key));
      }
      const only = isTagListKey(key)
        ? sentTagsOnly(key, previous, current, notSentOf(tagsNotSent ?? {}, OWN_TAGS, current[key]))
        : sentNestedTagsOnly(record.resourceType, key, previous, current, (holder, tags) =>
            notSentOf({ sends: tagsNotSent?.sends }, holder, tags)
          );
      // A change made outside cdkd beside what the write sent says nothing about the write.
      const sentRead = await withUnsentAsDeclared(written, {
        resourceType: record.resourceType,
        key,
        before: [previous],
        after: current,
      });
      return !sentValueUnheld(
        cmp,
        key,
        only(current),
        only(sentCurrent),
        only(withoutUntouchedListEntries(record.resourceType, key, sentRead, previous, current)),
        undefined,
        earlierOf(key, only)
      );
    };
    if (candidates.length > 0) {
      const before = prior!.observedProperties!;
      // AWS may have removed the dropped tags already, and not have applied the rest.
      const [was, now] = [before, readback].map((bag) =>
        withoutDroppedTags(bag, [previous], current)
      );
      const held = withKeptMembers(previous, keptPositions(record.resourceType, previous), before);
      const sentHeld = sentDesiredOf(cmp, held);
      for (const key of candidates) {
        const proven = isAdded(previous, key)
          ? unrespellable(current[key], cmp.sentScalarTypes?.[key])
          : !sentValueUnheld(cmp, key, held, sentHeld, before, undefined, NOTHING_EARLIER);
        const moved = calculateResourceDrift(
          cmp.canonical({ [key]: was![key] }),
          cmp.canonical({ [key]: now![key] }),
          {
            ignorePaths: cmp.ignorePaths,
            unorderedPaths: cmp.unorderedPaths,
            resourceType: cmp.resourceType,
            // Fold both reads under the previous template, which the baseline was written under.
            declaredProperties: previous,
            unionWalkObjects: true,
          }
        );
        if (moved.length > 0 || (await shows(key))) continue;
        if (proven) out.proven.push(key);
        // An added string is often AWS's own value under another name (a KMS alias).
        else if (!isAdded(previous, key) || Array.isArray(current[key])) out.possible.push(key);
      }
    }
    const proven = new Set(out.proven);
    for (const key of changed) {
      if (!proven.has(key) && !(await shows(key))) out.unshown.push(key);
    }
    return out;
  } catch {
    return { proven: [], possible: [], unshown: changed };
  }
}

/**
 * Unsettled keys a revert must leave alone: the record's value is not in the baseline, or it is the
 * value a deploy replaced while AWS may still apply the sent one.
 */
export async function unappliedMarkKeys(
  record: ResourceState,
  provider: ResourceProvider
): Promise<string[]> {
  const unheld = await sentUnheldMarkKeys(record, provider);
  const replaced = unsettledReplacedKeysOf(record);
  if (replaced.size === 0) return unheld;
  return [...new Set([...unheld, ...replaced])].sort();
}

/** Unsettled keys whose sent value the baseline does not hold. */
async function sentUnheldMarkKeys(
  record: ResourceState,
  provider: ResourceProvider
): Promise<string[]> {
  const properties = record.properties;
  const baseline = record.observedProperties;
  if (properties === undefined || baseline === undefined) return [];
  const keys = [...unsettledPropertiesOf(record)]
    .filter((key) => comparableRecordedValue(properties[key]))
    .sort();
  if (keys.length === 0) return [];
  try {
    const cmp = await sentValueComparator(
      provider,
      record.resourceType,
      record.physicalId,
      properties
    );
    const sent = sentDesiredOf(cmp, properties);
    return keys.filter((key) =>
      sentValueUnheld(
        cmp,
        key,
        properties,
        sent,
        withoutUntouchedListEntries(record.resourceType, key, baseline, properties, properties)
      )
    );
  } catch {
    return keys;
  }
}

/**
 * Marks a property where this read shows a failed update's value, or is `late` to show what was sent:
 * the check after the update may have read AWS too early, or not have seen the property.
 */
async function markFailedValues(
  provider: ResourceProvider,
  record: ResourceState,
  prior: ResourceState,
  readback: Record<string, unknown>,
  { keptMembers, failed = [] }: OwnWriteSent,
  late: ReadonlySet<string>
): Promise<void> {
  const properties = record.properties ?? {};
  const names = [
    ...new Set(
      failed
        .filter(
          (position) =>
            late.has(String(position.path[0])) || holdsOther(readback, properties, position)
        )
        .map(({ path }) => String(path[0]))
    ),
  ];
  if (names.length === 0) return;
  const { resourceType, physicalId } = record;
  const cmp = await sentValueComparator(provider, resourceType, physicalId, properties);
  const current = withKeptMembers(properties, keptMembers, readback);
  const sent = sentDesiredOf(cmp, current);
  const held = names.filter((name) => sentValueUnheld(cmp, name, current, sent, readback));
  if (held.length === 0) return;
  const marked = withUnsettledItems(
    withUnsettledItems(
      withUnsettledProperties(record, held),
      new Map(
        [...unsettledItemsOf(prior)].filter(([path]) => held.includes(unsettledItemsTopKey(path)))
      )
    ),
    new Map(held.map((name) => [droppedMembersPath(name), [HOLDS_FAILED_VALUE]]))
  );
  record.unsettledProperties = marked.unsettledProperties!;
  record.unsettledItems = marked.unsettledItems!;
}

export async function markUnappliedSentKeys(
  logger: Pick<Logger, 'warn'>,
  route: { provider: ResourceProvider } | undefined,
  logicalId: string,
  record: ResourceState,
  prior: ResourceState | undefined,
  readback: Record<string, unknown>,
  readContext?: () => ReadCurrentStateContext,
  notes?: TagsNotSent & { own?: OwnWriteSent }
): Promise<void> {
  const tagsNotSent = notes && { ...notes, kept: notes.own?.keptMembers };
  const provider = route?.provider;
  if (prior === undefined) {
    setSentUnshownKeys(record, []);
    return;
  }
  if (provider === undefined) {
    setSentUnshownKeys(record, unshownWithoutRead(prior, record));
    return;
  }
  // The recorded mask positions are the read's.
  if (record.observedProperties !== undefined && record.observedMaskedLeaves === undefined) {
    const read = record.observedProperties;
    const left = withoutDroppedTags(read, [prior.properties], record.properties);
    if (left !== read) record.observedProperties = markSameGenerationBag(left);
  }
  const { proven, possible, unshown } = await stillShownKeys({
    provider,
    prior,
    record,
    readback,
    tagsNotSent,
    fsxRouteScope: notes?.own?.fsxRouteScope,
  });
  setSentUnshownKeys(record, [...unshown, ...stillUnshownKeys(prior, record, readback)]);
  const waits = process.env['CDKD_NO_WAIT'] !== 'true';
  const asked = waits ? [...proven, ...possible] : possible;
  const moving =
    asked.length === 0 ? new Set<string>() : await movingKeys(provider, logicalId, record, asked);
  await holdSentValues(
    provider,
    logicalId,
    record,
    prior,
    [
      ...proven,
      ...possible.filter((key) => moving?.has(key) === true),
      // A Cloud Control record keeps the replaced value in `properties` instead.
      ...(record.provisionedBy === 'cc-api' ? [] : await sentUnheldMarkKeys(record, provider)),
    ],
    readContext,
    notes?.own?.fsxRouteAttempts
  );
  if (notes?.own !== undefined) {
    const late = new Set([...proven, ...possible]);
    await markFailedValues(provider, record, prior, readback, notes.own, late);
  }
  const keys = waits && moving !== undefined ? proven.filter((key) => !moving.has(key)) : [];
  if (keys.length === 0) return;
  const marked = withUnsettledItems(
    withUnsettledProperties(record, keys),
    new Map<string, Iterable<string>>([
      ...Object.entries(ownAliasItems(record.resourceType, keys, [prior.properties])),
      ...droppedMemberItems(provider, keys, [prior.properties], record.properties),
    ])
  );
  if (marked.unsettledProperties !== undefined) {
    record.unsettledProperties = marked.unsettledProperties;
  }
  if (marked.unsettledItems !== undefined) record.unsettledItems = marked.unsettledItems;
  logger.warn(
    safeMsg`${displaySafe(logicalId)} (${displaySafe(record.resourceType)}): the update reported success, but the read right after it still shows the previous ${displaySafe(keys.join(', '))}; cdkd keeps ${keys.length === 1 ? 'it' : 'them'} unsettled, 'cdkd drift' reports ${keys.length === 1 ? 'it' : 'them'} against the template's value, and the next deploy sends ${keys.length === 1 ? 'it' : 'them'} again. If the template spells a value AWS normalizes, use AWS's spelling; to keep what AWS holds instead, run ${proseQuoted(cdkdRemedy('cdkd drift', '--accept'))} (go-to-k/cdkd#8610).`
  );
}

/**
 * The read holds the values the update replaced. Kept as the baseline they would be drift once AWS
 * applies the update, and `drift --revert` would undo it.
 */
async function holdSentValues(
  provider: ResourceProvider,
  logicalId: string,
  record: ResourceState,
  prior: ResourceState,
  keys: readonly string[],
  readContext: (() => ReadCurrentStateContext) | undefined,
  fsxRouteAttempts?: readonly string[][]
): Promise<void> {
  if (keys.length === 0 || record.observedProperties === undefined) return;
  const { baseline, seeded } = await baselineHoldingExpected({
    logicalId,
    // A marked key is never seeded otherwise.
    record: withoutUnsettledProperties(record),
    read: record.observedProperties,
    provider,
    ...(readContext && { readContext: readContext() }),
    against: 'template',
    keys: new Set(keys),
  });
  if (seeded.length === 0) return;
  const routes =
    record.resourceType === 'AWS::FSx::FileSystem' &&
    routeBaseline(record, record.observedProperties, prior, undefined, fsxRouteAttempts);
  record.observedProperties = markSameGenerationBag({ ...(routes ? routes(baseline) : baseline) });
}

export async function notInTransition(
  provider: ResourceProvider,
  logicalId: string,
  record: ResourceState,
  names: readonly string[]
): Promise<string[]> {
  const moving = await movingKeys(provider, logicalId, record, names);
  return moving === undefined ? [] : names.filter((name) => !moving.has(name));
}

/** The keys the provider says AWS is still changing; undefined when it could not tell. */
async function movingKeys(
  provider: ResourceProvider,
  logicalId: string,
  record: ResourceState,
  names: readonly string[]
): Promise<ReadonlySet<string> | undefined> {
  if (
    provider.ownUpdateInTransition === undefined &&
    provider.unsettledInTransition === undefined
  ) {
    return new Set();
  }
  const { physicalId, resourceType, properties } = record;
  const asked = new Set(names);
  try {
    return await withGuardReadRetry(
      () =>
        provider.ownUpdateInTransition !== undefined
          ? provider.ownUpdateInTransition(physicalId, resourceType, asked)
          : provider.unsettledInTransition!(
              physicalId,
              logicalId,
              resourceType,
              asked,
              properties,
              // No `desiredProperties`: with it DocDB / Neptune answer none instead of reading
              // AWS's pending values.
              undefined
            ),
      logicalId
    );
  } catch {
    return undefined;
  }
}
