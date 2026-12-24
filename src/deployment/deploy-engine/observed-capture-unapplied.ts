import type { Logger } from '../../types/config.js';
import type { ResourceProvider } from '../../types/resource.js';
import type { ResourceState } from '../../types/state.js';
import { withUnsettledItems, withUnsettledProperties } from '../../state/unsettled-properties.js';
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
import { sentDesiredOf, sentValueComparator, sentValueUnheld } from '../unsettled-convergence.js';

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
      // Name an added key only when AWS cannot respell its value; otherwise AWS may already hold
      // it in another spelling.
      if (isAdded(previous, key) && !unrespellable(current[key], cmp.sentScalarTypes?.[key]))
        return false;
      if (sentValueUnheld(cmp, key, previous, sentPrevious, before)) return false;
      const moved = calculateResourceDrift(
        cmp.canonical({ [key]: before[key] }),
        cmp.canonical({ [key]: readback[key] }),
        {
          ignorePaths: cmp.ignorePaths,
          unorderedPaths: cmp.unorderedPaths,
          resourceType: cmp.resourceType,
          // Fold both reads under the previous template, which the baseline was written under.
          declaredProperties: previous,
          unionWalkObjects: true,
        }
      );
      if (moved.length > 0) return false;
      return sentValueUnheld(cmp, key, current, sentCurrent, readback);
    });
  } catch {
    return [];
  }
}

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
  if (process.env['CDKD_NO_WAIT'] === 'true') return;
  const named = await unappliedSentKeys({ provider, prior, record, readback });
  if (named.length === 0) return;
  const keys = await notInTransition(provider, logicalId, record, named);
  if (keys.length === 0) return;
  const marked = withUnsettledItems(
    withUnsettledProperties(record, keys),
    new Map(Object.entries(ownAliasItems(record.resourceType, keys, [prior.properties])))
  );
  if (marked.unsettledProperties !== undefined) {
    record.unsettledProperties = marked.unsettledProperties;
  }
  if (marked.unsettledItems !== undefined) record.unsettledItems = marked.unsettledItems;
  logger.warn(
    safeMsg`${displaySafe(logicalId)} (${displaySafe(record.resourceType)}): the update reported success, but the read right after it still shows the previous ${displaySafe(keys.join(', '))}; cdkd keeps ${keys.length === 1 ? 'it' : 'them'} unsettled, 'cdkd drift' reports ${keys.length === 1 ? 'it' : 'them'} against the template's value, and the next deploy sends ${keys.length === 1 ? 'it' : 'them'} again. If the template spells a value AWS normalizes, use AWS's spelling; to keep what AWS holds instead, run ${proseQuoted(cdkdRemedy('cdkd drift', '--accept'))} (go-to-k/cdkd#8610).`
  );
}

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
          // No `desiredProperties`: with it DocDB / Neptune answer none instead of reading AWS's
          // pending values.
          undefined
        ),
      logicalId
    );
    return names.filter((name) => !moving.has(name));
  } catch {
    return [];
  }
}
