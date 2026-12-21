/**
 * go-to-k/cdkd#8610: the top-level keys an in-place update SENT that the read
 * right after it shows AWS never took.
 *
 * The record of an update holds the template's new value; the drift baseline
 * is the read taken right after the write. A provider `update()` that returns
 * success without applying a value (a member its API has no field for, a
 * provider bug) leaves the two disagreeing, and `cdkd drift`, comparing the
 * live resource against that read, saw no drift. The deploy's drain asks this
 * module, with the read it already took (no AWS call), and the record names
 * each such key in `unsettledProperties`, as a Cloud Control update reported
 * applied but not seen applied does (go-to-k/cdkd#7099 / #8098): the next
 * deploy sends it again, and drift compares it against the record
 * (`cli/commands/drift/unsettled-changes.ts`).
 *
 * A key is named only on evidence that holds whatever AWS's spelling is, all
 * through ONE comparator (`sentValueUnheld`, the unsettled convergence's):
 *
 * 1. the update CHANGED it: the record's value differs from the previous
 *    record's, or the previous record did not declare it (an ADDED key); a
 *    removal is excluded (CloudFormation keeps several removed values, and
 *    cdkd follows it);
 * 2. for a key both records declare, the PREVIOUS record's value was held by
 *    the previous baseline: proof the comparator reads this key's spelling
 *    for this resource (an ARN for a name, a default AWS fills, a reordered
 *    list), so a key it cannot compare is never named. An added key has no
 *    previous value to prove it with; the previous baseline must hold the key
 *    (AWS's value before the add is known), its sent value must be a number
 *    or a boolean (in its own JSON type, or as text for a schema number /
 *    boolean), which AWS cannot respell, and steps 3-4 decide. A string,
 *    object or list added key is NOT named: the template may newly declare a
 *    value AWS already holds in a spelling the comparator does not equate
 *    (an RDS `EngineVersion` '8.0' read back as '8.0.35', a prefix, case, a
 *    name for an ARN), which would re-send and warn on every deploy;
 * 3. the read right after the update still equals the previous baseline under
 *    drift's comparator: AWS did not move;
 * 4. the new value is not held by that read.
 *
 * A value carrying a dynamic reference or one of cdkd's masks is never
 * compared (its plaintext is not in the record). Names only, never a value.
 */
import type { Logger } from '../../types/config.js';
import type { ResourceProvider } from '../../types/resource.js';
import type { ResourceState } from '../../types/state.js';
import { withUnsettledProperties } from '../../state/unsettled-properties.js';
import { displaySafe, safeMsg } from '../../utils/display-safe.js';
import { cdkdRemedy, proseQuoted } from '../../utils/pasteable-command.js';
import { withGuardReadRetry } from '../guard-read-retry.js';
import { calculateResourceDrift } from '../../analyzer/drift-calculator.js';
import { keyOrderFreeJson } from '../deploy-value-equality.js';
import {
  mentionsMask,
  mentionsMaskedIdSegment,
  valueMentionsDynamicReference,
} from '../secret-redaction/recorded-secrecy.js';
import { sentDesiredOf, sentValueComparator, sentValueUnheld } from '../unsettled-convergence.js';

/** Whether `value` is one cdkd can compare as written: no reference, no mask. */
export function comparableRecordedValue(value: unknown): boolean {
  return (
    value !== undefined &&
    value !== null &&
    !valueMentionsDynamicReference(value) &&
    !mentionsMask(value) &&
    !mentionsMaskedIdSegment(value)
  );
}

/** Whether the previous record did not declare `key` (#8610: an added key). */
function isAdded(previous: Record<string, unknown>, key: string): boolean {
  return !Object.hasOwn(previous, key) || previous[key] === undefined;
}

/**
 * A number or a boolean, in its JSON type or as the text CloudFormation
 * converts for a schema `integer` / `number` / `boolean` (`kind`).
 */
function unrespellable(value: unknown, kind: unknown): boolean {
  if (typeof value === 'number' || typeof value === 'boolean') return true;
  return typeof value === 'string' && (kind === 'i' || kind === 'n' || kind === 'b');
}

/**
 * The keys of {@link unappliedSentKeys}' step 1 a read can answer: changed
 * (or added) by the update, comparable on every side present, and present in
 * both reads. Cheap
 * (no comparator), so an update whose read moved nothing it sent costs only
 * this walk.
 */
export function unappliedSentCandidates(
  prior: ResourceState | undefined,
  record: ResourceState,
  readback: Record<string, unknown>
): string[] {
  const before = prior?.observedProperties;
  const previous = prior?.properties;
  const current = record.properties;
  if (before === undefined || previous === undefined || current === undefined) return [];
  return Object.keys(current)
    .filter(
      (key) =>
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

/**
 * The top-level keys the in-place update of `record` (from `prior`) sent and
 * AWS did not take, per the header's four steps; sorted. `readback` is the
 * read the drain took right after the write. Any throw from a provider hook
 * names nothing: no evidence is no claim.
 */
export async function unappliedSentKeys(args: {
  provider: ResourceProvider;
  prior: ResourceState | undefined;
  record: ResourceState;
  readback: Record<string, unknown>;
}): Promise<string[]> {
  const { provider, prior, record, readback } = args;
  const candidates = unappliedSentCandidates(prior, record, readback);
  if (candidates.length === 0) return [];
  try {
    const cmp = await sentValueComparator(provider, record.resourceType);
    const previous = prior!.properties!;
    const before = prior!.observedProperties!;
    const current = record.properties!;
    const sentPrevious = sentDesiredOf(cmp, previous);
    const sentCurrent = sentDesiredOf(cmp, current);
    return candidates.filter((key) => {
      // An added key: only a value AWS cannot respell (step 2's note).
      if (isAdded(previous, key) && !unrespellable(current[key], cmp.sentScalarTypes?.[key]))
        return false;
      // Step 2; an added key passes it (the comparator holds an undeclared value).
      if (sentValueUnheld(cmp, key, previous, sentPrevious, before)) return false;
      const moved = calculateResourceDrift(
        cmp.canonical({ [key]: before[key] }),
        cmp.canonical({ [key]: readback[key] }),
        {
          ignorePaths: cmp.ignorePaths,
          unorderedPaths: cmp.unorderedPaths,
          resourceType: cmp.resourceType,
          // go-to-k/cdkd#8834: two reads, but a spelling fold keyed on the
          // template (#8711's zone pair) must fold both under the template
          // the baseline was written under (the previous one), or an
          // `--accept`ed baseline holding only its spelling reads as moved.
          declaredProperties: previous,
          unionWalkObjects: true,
        }
      );
      if (moved.length > 0) return false; // step 3
      return sentValueUnheld(cmp, key, current, sentCurrent, readback); // step 4
    });
  } catch {
    return [];
  }
}

/**
 * The drain's step: add {@link unappliedSentKeys} to `record`'s
 * `unsettledProperties` (in place, as the drain installs the baseline) and say
 * so at `warn`. A missing route or `prior` (a create, a replacement), a
 * `--no-wait` deploy (`CDKD_NO_WAIT`) and a key AWS is still changing name
 * nothing.
 */
export async function markUnappliedSentKeys(
  logger: Pick<Logger, 'warn'>,
  route: { provider: ResourceProvider } | undefined,
  logicalId: string,
  record: ResourceState,
  prior: ResourceState | undefined,
  readback: Record<string, unknown>
): Promise<void> {
  const provider = route?.provider;
  if (provider === undefined || prior === undefined) return;
  // `--no-wait` returns before AWS applies: a read showing the old value
  // proves nothing then.
  if (process.env['CDKD_NO_WAIT'] === 'true') return;
  const named = await unappliedSentKeys({ provider, prior, record, readback });
  if (named.length === 0) return;
  const keys = await notInTransition(provider, logicalId, record, named);
  if (keys.length === 0) return;
  const marked = withUnsettledProperties(record, keys);
  if (marked.unsettledProperties !== undefined) {
    record.unsettledProperties = marked.unsettledProperties;
  }
  logger.warn(
    safeMsg`${displaySafe(logicalId)} (${displaySafe(record.resourceType)}): the update reported success, but the read right after it still shows the previous ${displaySafe(keys.join(', '))}; cdkd keeps ${keys.length === 1 ? 'it' : 'them'} unsettled, 'cdkd drift' reports ${keys.length === 1 ? 'it' : 'them'} against the template's value, and the next deploy sends ${keys.length === 1 ? 'it' : 'them'} again. If the template spells a value AWS normalizes, use AWS's spelling; to keep what AWS holds instead, run ${proseQuoted(cdkdRemedy('cdkd drift', '--accept'))} (go-to-k/cdkd#8610).`
  );
}

/**
 * `names` less those the provider reports AWS is still changing
 * (`unsettledInTransition`, an async apply such as a DocDB instance class):
 * the read right after such an update shows the old value until it lands.
 * Asked only for named keys, so an ordinary deploy makes no call; a hook that
 * throws names nothing (no evidence is no claim).
 */
export async function notInTransition(
  provider: ResourceProvider,
  logicalId: string,
  record: ResourceState,
  names: readonly string[]
): Promise<string[]> {
  if (provider.unsettledInTransition === undefined) return [...names];
  const inTransition = provider.unsettledInTransition.bind(provider);
  try {
    const moving = await withGuardReadRetry(
      () =>
        inTransition(
          record.physicalId,
          logicalId,
          record.resourceType,
          new Set(names),
          record.properties,
          // No `desiredProperties`: that argument asks for the post-update
          // proof, where DocDB / Neptune answer none and leave the verdict to
          // a value comparison. This IS that comparison's caller, so the
          // provider must read AWS's status (pending modified values included).
          undefined
        ),
      logicalId
    );
    return names.filter((name) => !moving.has(name));
  } catch {
    return [];
  }
}
