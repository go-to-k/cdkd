import type { Logger } from '../../types/config.js';
import type { ResourceState } from '../../types/state.js';
import type { ProviderRegistry } from '../../provisioning/provider-registry.js';
import type { ResourceProvider } from '../../types/resource.js';
import type { JournaledBaseline } from './journaled-baseline.js';
import {
  type ExpectedBaseline,
  type SettleBaseline,
  baselineHoldingExpected,
  keysNeverSeeded,
} from '../expected-baseline.js';
import { buildReadCurrentStateContext } from '../read-current-state-context.js';
import { markSameGenerationBag } from '../secret-redaction.js';
import { withKeptSiblings } from '../outside-members.js';
import { displaySafe, safeMsg } from '../../utils/display-safe.js';
import { withoutRedactedSiblingMembers } from '../../provisioning/sibling-owned-members/redacted-siblings.js';
import { keysReadDifferently, unsentKeys, withLeftOutKeys } from '../unsent-baseline.js';
import type { TagSend } from '../../provisioning/tag-sends.js';
import { withoutUnreadAt } from '../../provisioning/unread-keys.js';
import { changedTagKeys, withUnsentTags } from '../unsent-tags.js';
import { unsettledPropertiesOf } from '../../state/unsettled-properties.js';
import { deepEqualJsonValue } from '../secret-redaction/redact-path/json-equality.js';

export async function installExpectedBaseline(
  deps: {
    logger: Pick<Logger, 'debug'> & Partial<Pick<Logger, 'warn'>>;
    providerRegistry: ProviderRegistry;
  },
  logicalId: string,
  target: ResourceState,
  read: Record<string, unknown>,
  stateResources: Record<string, ResourceState>,
  prior?: ResourceState,
  settle?: SettleBaseline,
  keptInAws: readonly ResourceState[] = [],
  journaled?: JournaledBaseline,
  tagSends?: readonly TagSend[],
  leftOut?: readonly string[]
): Promise<void> {
  let provider: ResourceProvider | undefined;
  try {
    provider = deps.providerRegistry.getProviderFor({
      resourceType: target.resourceType,
      provisionedBy: target.provisionedBy,
    }).provider;
  } catch {
    // No route: the seeder answers the read itself.
  }
  const readContext = buildReadCurrentStateContext({ resources: stateResources }, logicalId);
  const unsentSince = (since: ResourceState): Set<string> =>
    unsentKeys(target.resourceType, since.properties, target.properties);
  const install = (
    held: Record<string, unknown>,
    since: ResourceState | undefined,
    keys: ReadonlySet<string> | undefined,
    last: boolean
  ): Promise<ExpectedBaseline> => {
    const recorded = since?.observedProperties;
    // An older snapshot may hold a member with a sibling's secret.
    const earlier =
      recorded &&
      withoutRedactedSiblingMembers(
        target.resourceType,
        target.physicalId,
        recorded,
        target.properties,
        readContext.siblings,
        { previous: recorded, context: { ...readContext, afterOwnWrite: true } }
      );
    const resent = unsettledPropertiesOf(since);
    const { unsettledProperties: _resent, ...settledSince } = since ?? {};
    return baselineHoldingExpected({
      logicalId,
      record: earlier === undefined ? target : { ...settledSince, ...target },
      read: held,
      settle: last ? settle : undefined,
      provider,
      readContext: withKeptSiblings(readContext, keptInAws),
      ...(keys !== undefined && {
        against: 'template' as const,
        keys: keysReadDifferently(keys, earlier, held),
        unsent: earlier,
        sentFrom: since?.properties === undefined ? [] : [since.properties],
        // The two routes spell a resource differently, and an unsettled key was sent again.
        byTemplate: (key: string) =>
          since?.provisionedBy !== target.provisionedBy || resent.has(key),
      }),
    });
  };
  /** The tags no write since `since` sent, in a property one of them changed. */
  const installTags = (
    into: ExpectedBaseline,
    since: ResourceState | undefined,
    before: readonly (Record<string, unknown> | undefined)[],
    holdsBaseline: boolean,
    unknown: readonly string[] = []
  ): void => {
    const bags = before.filter((bag) => bag !== undefined);
    if (since === undefined || bags.length === 0) return;
    const skipped = keysNeverSeeded(target, read);
    const held = since.observedProperties;
    for (const key of changedTagKeys(target.resourceType, bags, target.properties)) {
      if (skipped.has(key) || unknown.includes(key)) continue;
      const isComparable =
        holdsBaseline &&
        since.provisionedBy === target.provisionedBy &&
        !unsettledPropertiesOf(since).has(key);
      const next = withUnsentTags(into.baseline, {
        resourceType: target.resourceType,
        key,
        read,
        before: bags,
        after: target.properties,
        earlier: isComparable
          ? withoutUnreadAt(held, since, key, read, [target.properties])
          : undefined,
        sends: tagSends,
      });
      if (next === into.baseline) continue;
      into.baseline = next;
      into.seeded = [...new Set([...into.seeded, key])].sort();
      into.memberSeeded = (into.memberSeeded ?? []).filter((name) => name !== key);
    }
  };
  const unsentNow =
    prior && withLeftOutKeys(unsentSince(prior), leftOut, prior.properties, target.properties);
  let expected: ExpectedBaseline;
  if (journaled === undefined || prior?.observedProperties !== undefined) {
    expected = await install(read, prior, unsentNow, true);
    installTags(expected, prior, [prior?.properties], true);
  } else {
    const compared = unsentNow ?? new Set(Object.keys({ ...target.properties, ...read }));
    const unsentByAll = new Set(
      [...unsentSince(journaled.record)].filter(
        (key) =>
          unsentNow?.has(key) !== false &&
          journaled.later.every((bag) =>
            unsentKeys(target.resourceType, journaled.record.properties, bag).has(key)
          ) &&
          (!journaled.mayRepeat.includes(key) ||
            deepEqualJsonValue(journaled.record.observedProperties?.[key], read[key]))
      )
    );
    // An unfinished deploy sent the others, so only the template says what they should hold.
    const sentBefore = new Set([...compared].filter((key) => !unsentByAll.has(key)));
    const claimed = await install(read, prior, sentBefore, false);
    expected = await install(claimed.baseline, journaled.record, unsentByAll, true);
    expected.seeded = [...claimed.seeded, ...expected.seeded].sort();
    expected.memberSeeded = [...(claimed.memberSeeded ?? []), ...(expected.memberSeeded ?? [])];
    expected.compared &&= claimed.compared;
    installTags(expected, prior, [prior?.properties], false);
    const { record, later, mayRepeat } = journaled;
    const before = [prior?.properties, record.properties, ...later];
    installTags(expected, record, before, true, mayRepeat);
  }
  const baseline = expected.baseline;
  const seeded = expected.seeded.length > 0;
  if (seeded) {
    deps.logger.debug(
      safeMsg`${displaySafe(logicalId)}: AWS differs from the record at ${displaySafe(expected.seeded.join(', '))}; the drift baseline keeps the recorded value there, so 'cdkd drift' reports it.`
    );
  }
  if (!expected.compared && provider !== undefined && prior?.observedProperties === undefined) {
    warnUncompared(deps.logger, logicalId, target.resourceType);
  }
  // A refresh mixes in earlier values, so no same-generation mark; an update needs it or short
  // embedded secrets persist in plaintext.
  // Plain members beside a secret are template literals, so the bag stays this deploy's read.
  const mixed = expected.seeded.some((key) => !expected.memberSeeded?.includes(key));
  target.observedProperties =
    mixed && prior === undefined ? { ...baseline } : markSameGenerationBag({ ...baseline });
}

/** For a read stored with no earlier baseline to keep. */
export function warnUncompared(
  logger: Pick<Logger, 'debug'> & Partial<Pick<Logger, 'warn'>>,
  logicalId: string,
  resourceType: string
): void {
  (logger.warn ?? logger.debug).call(
    logger,
    safeMsg`${displaySafe(logicalId)} (${displaySafe(resourceType)}): cdkd could not compare what AWS holds with the record, so 'cdkd drift' does not report a property AWS holds differently now. Check the resource against its template.`
  );
}
