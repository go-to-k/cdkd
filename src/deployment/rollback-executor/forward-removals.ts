/**
 * A Cloud Control revert must re-send removed properties: a late-applied removal can otherwise
 * land after the rollback.
 */
import { isDeepStrictEqual } from 'node:util';
import type { ResourceState } from '../../types/state.js';
import { MERGE_SEMANTICS_KEYS } from '../unsettled-convergence.js';
import { unsettledPropertiesOf } from '../../state/unsettled-properties.js';
import { ccUnsentRemovalReaddKeys } from '../../provisioning/cc-kept-removal-revert.js';
import { valueMentionsDynamicReference } from '../secret-redaction/recorded-secrecy.js';
import { holdsOnlyReadOnlyMembers } from '../../provisioning/cc-read-only-removal-proof.js';

interface UnsettledContext {
  unsettledProperties?: ReadonlySet<string>;
  unsettledItems?: ReadonlyMap<string, ReadonlySet<string>>;
}

function holdsSomething(value: unknown): boolean {
  if (value === undefined || value === null || value === '') return false;
  if (Array.isArray(value)) return value.length > 0;
  if (typeof value === 'object') return Object.keys(value).length > 0;
  return true;
}

export function snapshotReadModelKeys(record: ResourceState): Set<string> {
  const observed = record.provisionedBy === 'cc-api' ? record.observedProperties : undefined;
  const omitted = new Set([
    ...(record.ccReadModelOmittedKeys ?? []),
    ...unsettledPropertiesOf(record),
  ]);
  return new Set(
    Object.entries(observed ?? {})
      .filter(([name, value]) => !omitted.has(name) && holdsSomething(value))
      .map(([name]) => name)
  );
}

const membersOf = (value: unknown): Record<string, unknown> | undefined =>
  typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : undefined;

/** Whether the baseline holds, where the two templates differ, what the failed deploy sent. */
function showsForward(declared: unknown, sent: unknown, shown: unknown): boolean {
  if (isDeepStrictEqual(declared, sent)) return false;
  // A member the failed deploy left out, which the baseline lacks as well.
  if (sent == null || shown == null) return sent == null && shown == null;
  const [inSent, inShown] = [membersOf(sent), membersOf(shown)];
  if (inSent === undefined || inShown === undefined) return String(sent) === String(shown);
  const own = membersOf(declared) ?? {};
  return [...new Set([...Object.keys(own), ...Object.keys(inSent)])].some((key) =>
    showsForward(own[key], inSent[key], inShown[key])
  );
}

export function withForwardRemovals<C extends UnsettledContext>(
  context: C,
  restored: ResourceState,
  forward: ResourceState['properties'] | undefined,
  revertVia: string | undefined,
  attemptKnown: (name: string) => boolean = () => false
): C & {
  unsettledProperties?: ReadonlySet<string>;
  restoredReadModelKeys?: ReadonlySet<string>;
  attemptsKnown?: ReadonlySet<string>;
  restoredShownNames?: ReadonlySet<string>;
} {
  const declared = restored.properties;
  if (revertVia !== 'cc-api' || declared == null || forward == null) return context;
  const type = restored.resourceType;
  const unsent = ccUnsentRemovalReaddKeys(type, declared, forward, { replayingState: true });
  const removed = Object.keys(declared).filter(
    (name) =>
      !MERGE_SEMANTICS_KEYS.has(name) &&
      !unsent.has(name) &&
      !holdsOnlyReadOnlyMembers(type, name, declared[name]) &&
      declared[name] != null &&
      forward[name] == null
  );
  const unsettled = new Set([...(context.unsettledProperties ?? []), ...removed]);
  // A name the restored record already marks may hold the leftover of an earlier update.
  const earlier = unsettledPropertiesOf(restored);
  const known = [...unsettled].filter((name) => !earlier.has(name) && attemptKnown(name));
  const shown = [...unsettled].filter(
    (name) =>
      !earlier.has(name) &&
      restored.observedProperties?.[name] != null &&
      declared[name] != null &&
      !valueMentionsDynamicReference(declared[name]) &&
      !showsForward(declared[name], forward[name], restored.observedProperties[name])
  );
  const attempts = {
    ...(known.length > 0 && { attemptsKnown: new Set(known) }),
    ...(shown.length > 0 && { restoredShownNames: new Set(shown) }),
  };
  if (removed.length === 0) {
    return known.length + shown.length > 0 ? { ...context, ...attempts } : context;
  }
  const readKeys = snapshotReadModelKeys(restored);
  return {
    ...context,
    ...attempts,
    unsettledProperties: unsettled,
    ...(readKeys.size > 0 && { restoredReadModelKeys: readKeys }),
  };
}
