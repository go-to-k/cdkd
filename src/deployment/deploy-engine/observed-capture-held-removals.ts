/** Decided on reads the deploy already made, so it costs no AWS call. */
import type { Logger } from '../../types/config.js';
import type { ResourceProvider } from '../../types/resource.js';
import type { ResourceState } from '../../types/state.js';
import { unsettledPropertiesOf } from '../../state/unsettled-properties.js';
import { calculateResourceDrift } from '../../analyzer/drift-calculator.js';
import { displaySafe, safeMsg } from '../../utils/display-safe.js';
import { sentDesiredOf, sentValueComparator, sentValueUnheld } from '../unsettled-convergence.js';
import { comparableRecordedValue } from './observed-capture-unapplied.js';

function tagMap(value: unknown): Map<string, unknown> {
  const map = new Map<string, unknown>();
  if (!Array.isArray(value)) {
    // Some types take tags as a map, such as AWS::MSK::Cluster.
    return typeof value === 'object' && value !== null ? new Map(Object.entries(value)) : map;
  }
  for (const entry of value) {
    const tag = entry as { Key?: unknown; Value?: unknown } | null;
    if (typeof tag?.Key === 'string') map.set(tag.Key, tag.Value);
  }
  return map;
}

/** Tag keys the template dropped, from `Tags` or with it, that AWS still holds at the old value. */
export function heldRemovedTagKeys(
  previous: Readonly<Record<string, unknown>>,
  current: Readonly<Record<string, unknown>>,
  readback: Readonly<Record<string, unknown>>
): string[] {
  const kept = tagMap(current['Tags']);
  const live = tagMap(readback['Tags']);
  return [...tagMap(previous['Tags'])]
    .filter(
      ([key, value]) =>
        !kept.has(key) &&
        live.has(key) &&
        comparableRecordedValue(value) &&
        String(live.get(key)) === String(value)
    )
    .map(([key]) => key)
    .sort();
}

/**
 * `record.ccRemovalShownKeys` already leaves out what CloudFormation keeps too and a schema default;
 * a key AWS reset to some other value is dropped here.
 */
export async function heldRemovedKeys(args: {
  provider: ResourceProvider;
  prior: ResourceState | undefined;
  record: ResourceState;
  readback: Record<string, unknown>;
}): Promise<string[]> {
  const { provider, prior, record, readback } = args;
  const previous = prior?.properties;
  if (previous === undefined) return [];
  const before = prior?.observedProperties;
  const candidates = (record.ccRemovalShownKeys ?? []).filter(
    (key) =>
      key !== 'Tags' &&
      comparableRecordedValue(previous[key]) &&
      comparableRecordedValue(readback[key])
  );
  if (candidates.length === 0) return [];
  try {
    const cmp = await sentValueComparator(provider, record.resourceType, record.physicalId);
    const sentPrevious = sentDesiredOf(cmp, previous);
    return candidates.filter((key) => {
      const sent = sentPrevious[key];
      // An empty list left nothing for AWS to hold.
      if (sent === undefined || (Array.isArray(sent) && sent.length === 0)) return false;
      if (before !== undefined && Object.hasOwn(before, key)) {
        if (!comparableRecordedValue(before[key])) return false;
        const moved = calculateResourceDrift(
          cmp.canonical({ [key]: before[key] }),
          cmp.canonical({ [key]: readback[key] }),
          {
            ignorePaths: cmp.ignorePaths,
            unorderedPaths: cmp.unorderedPaths,
            resourceType: cmp.resourceType,
            declaredProperties: previous,
            unionWalkObjects: true,
          }
        );
        if (moved.length > 0) return false;
      }
      return !sentValueUnheld(cmp, key, previous, sentPrevious, readback);
    });
  } catch {
    return [];
  }
}

/** Never marks the keys unsettled: AWS may hold the type's default, and a re-send would not end. */
export async function warnHeldRemovals(
  logger: Pick<Logger, 'warn'>,
  route: { provider: ResourceProvider } | undefined,
  logicalId: string,
  record: ResourceState,
  prior: ResourceState | undefined,
  readback: Record<string, unknown>,
  mask: (text: string) => string
): Promise<void> {
  if (route === undefined || prior === undefined || record.provisionedBy !== 'cc-api') return;
  if (process.env['CDKD_NO_WAIT'] === 'true') return;
  const keys = await heldRemovedKeys({ provider: route.provider, prior, record, readback });
  const tags = heldRemovedTagKeys(prior.properties ?? {}, record.properties ?? {}, readback);
  // The update's own confirmation already named what it left unsettled.
  const unsettled = unsettledPropertiesOf(record);
  const named = [
    ...keys.filter((key) => !unsettled.has(key)),
    ...(tags.length > 0 && !unsettled.has('Tags') ? [`Tags (${tags.join(', ')})`] : []),
  ];
  if (named.length === 0) return;
  logger.warn(
    safeMsg`${displaySafe(logicalId)} (${displaySafe(record.resourceType)}): the template no longer declares ${displaySafe(mask(named.join(', ')))}, and the update reported success, but the read right after it still shows the previous value. If that value is the default of the property, nothing is left to do. Otherwise check the resource: to change what AWS holds, declare the value you want and deploy (go-to-k/cdkd#8876).`
  );
}
