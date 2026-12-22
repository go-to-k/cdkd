import { isUsableAttemptedName } from '../../state/unsettled-properties.js';
import type { UpdateContext } from '../../types/resource.js';
import { displaySafe, safeMsg } from '../../utils/display-safe.js';
import { maskerOrIdentity } from '../masked-retry-logger.js';
import { readTagList } from '../tag-list.js';

type Model = Readonly<Record<string, unknown>>;

/**
 * Which tags `cdkd rollback --revert-failed` may remove when cdkd changes the tags through the
 * service's own API; an update Cloud Control applies is outside this rule. The previous side holds what the failed update meant to send, and only the
 * record of the tags it added proves ownership: a value AWS shows proves nothing, since another
 * owner can hold the same one. A tag without that proof stays, and the rollback names it.
 */
export function unprovenTagKeys(
  previous: Model,
  desired: Model,
  context: UpdateContext | undefined
): string[] {
  if (context?.previousIsAttempted === undefined) return [];
  const attempted = tagKeys(previous['Tags']);
  const restored = tagKeys(desired['Tags']);
  if (attempted === undefined || restored === undefined) return [];
  const added = context.unsettledItems?.get('Tags');
  return [...attempted].filter((key) => !restored.has(key) && added?.has(key) !== true);
}

/**
 * The tags to diff the template against, for every type whose tags a service step changes.
 * A failed update's accepted tag additions can appear after settleUnsettledPrevious reads, so
 * resend just those live keys.
 */
export function serviceTagBaseline(
  previous: Record<string, unknown>,
  desired: Model,
  live: Model,
  context?: UpdateContext
): Record<string, unknown> {
  previous = withoutUnprovenTags(previous, desired, context);
  const attempted = context?.unsettledItems?.get('Tags');
  const recorded = readTagList(previous['Tags'], 'recorded');
  const held = readTagList(live['Tags'], 'recorded');
  if (recorded.kind !== 'tags' || held.kind !== 'tags') return previous;
  if (!attempted?.size) return previous;
  const additions = held.tags.filter(
    ({ Key }) =>
      attempted.has(Key) && isUsableAttemptedName(Key) && !recorded.tags.some((t) => t.Key === Key)
  );
  return additions.length
    ? { ...previous, Tags: [...((previous['Tags'] as unknown[]) ?? []), ...additions] }
    : previous;
}

export function withoutUnprovenTags(
  previous: Record<string, unknown>,
  desired: Model,
  context: UpdateContext | undefined
): Record<string, unknown> {
  const unproven = new Set(unprovenTagKeys(previous, desired, context));
  if (unproven.size === 0) return previous;
  const tags = previous['Tags'];
  const Tags = Array.isArray(tags)
    ? tags.filter((tag: { Key: string }) => !unproven.has(tag.Key))
    : Object.fromEntries(Object.entries(tags as object).filter(([key]) => !unproven.has(key)));
  return { ...previous, Tags };
}

/** Name the tags a rollback left. `live` is undefined when AWS could not be read. */
export function unprovenTagsWarning(
  logicalId: string,
  unproven: readonly string[],
  live: Model | undefined,
  context: UpdateContext | undefined
): string | undefined {
  const shown = live && tagKeys(live['Tags']);
  // A tag whose marks a force quit lost can still appear after this read.
  const all = shown === undefined || context?.previousIsAttempted === 'marks-lost';
  const named = all ? unproven : unproven.filter((key) => shown.has(key));
  if (named.length === 0) return undefined;
  const keys = maskerOrIdentity(context?.maskSecrets)(named.join(', '));
  return safeMsg`${displaySafe(logicalId)}: the failed update asked for a tag with the key ${displaySafe(keys)}, but cdkd has no record that it added one, so the tag can be another owner's. If AWS still shows it and nothing else needs it, remove it yourself (go-to-k/cdkd#8876).`;
}

/** The keys of a CloudFormation tag list or tag map; undefined when it is neither. */
function tagKeys(value: unknown): Set<string> | undefined {
  if (value !== null && typeof value === 'object' && !Array.isArray(value))
    return new Set(Object.keys(value));
  const read = readTagList(value, 'recorded');
  return read.kind === 'tags' ? new Set(read.tags.map((tag) => tag.Key)) : undefined;
}
