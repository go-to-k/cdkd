import type { Logger } from '../../types/config.js';
import type { ResourceProvider, ReadCurrentStateContext } from '../../types/resource.js';
import type { ResourceState } from '../../types/state.js';
import {
  type SettleBaseline,
  baselineHoldingExpected,
  keysNeverSeeded,
} from '../expected-baseline.js';
import { keysReadDifferently, unsentKeys, withLeftOutKeys } from '../unsent-baseline.js';
import type { TagSend } from '../../provisioning/tag-sends.js';
import { withoutUnreadAt } from '../../provisioning/unread-keys.js';
import { changedTagKeys, withUnsentTags } from '../unsent-tags.js';
import { changedMemberKeys, withUnsentMembers } from '../unsent-members.js';
import { warnUncompared } from '../deploy-engine/observed-capture-expected.js';
import { notInTransition } from '../deploy-engine/observed-capture-unapplied.js';
import { keyOrderFreeJson } from '../deploy-value-equality.js';
import { inSentOrder } from '../aws-own-order.js';
import { defineOwnKey } from '../../utils/own-keys.js';
import { displaySafe, safeMsg } from '../../utils/display-safe.js';
import { cdkdRemedy, proseQuoted } from '../../utils/pasteable-command.js';

export function revertSentKeys(
  restored: Record<string, unknown> | undefined,
  reverted: readonly (Record<string, unknown> | undefined)[]
): Set<string> {
  const out = new Set<string>();
  if (restored === undefined) return out;
  for (const bag of reverted) {
    if (bag === undefined) continue;
    for (const key of Object.keys(restored)) {
      const was = Object.hasOwn(bag, key) ? bag[key] : undefined;
      if (keyOrderFreeJson(restored[key]) !== keyOrderFreeJson(was)) out.add(key);
    }
  }
  return out;
}

/**
 * The baseline after an in-place revert: AWS's value, but the restored one where AWS did not take
 * the revert, and the earlier one (`kept`) at a key it did not send where drift differs.
 */
export async function baselineAfterRevert(args: {
  logicalId: string;
  record: ResourceState;
  /** The newest snapshot of the resource, if any. */
  earlier: Record<string, unknown> | undefined;
  proof: Record<string, unknown> | undefined;
  reverted: readonly (Record<string, unknown> | undefined)[];
  /** Keys the revert sent beside those the bags show. */
  sent?: ReadonlySet<string> | undefined;
  /** The tag plans of the revert. */
  tagSends?: readonly TagSend[] | undefined;
  /** Keys the revert says it did not send. */
  leftOut?: readonly string[] | undefined;
  /** Keys AWS may still be changing. */
  converged: ReadonlySet<string>;
  read: Record<string, unknown>;
  /** The revert ran through another route than the earlier baseline's, which spells it otherwise. */
  otherRoute?: boolean | undefined;
  provider: ResourceProvider;
  readContext?: ReadCurrentStateContext;
  settle?: SettleBaseline | undefined;
  logger: Pick<Logger, 'debug'> & Partial<Pick<Logger, 'warn'>>;
}): Promise<{ baseline: Record<string, unknown>; kept: string[] }> {
  const { logicalId, record, earlier, read, provider } = args;
  const proof = args.proof && withoutStaleKeys(args.proof, args);
  const changed = revertSentKeys(record.properties, args.reverted);
  for (const key of args.sent ?? []) changed.add(key);
  const common = {
    logicalId,
    provider,
    ...(args.readContext && { readContext: args.readContext }),
  };
  const inOrder = inRestoredOrder(args, changed);
  const seed = (keys: ReadonlySet<string>) =>
    baselineHoldingExpected({
      ...common,
      record,
      read: Object.keys(inOrder).length === 0 ? read : { ...read, ...inOrder },
      against: 'template',
      keys,
      ...(proof !== undefined && { proof }),
    });
  const expected = await seed(earlier === undefined ? new Set() : changed);
  // A key that is as restored keeps the order AWS answered.
  for (const key of Object.keys(inOrder)) {
    if (!expected.seeded.includes(key)) defineOwnKey(expected.baseline, key, read[key]);
  }
  // A key AWS is still changing holds the restored value too, with no warning.
  const settled =
    expected.seeded.length === 0 || process.env['CDKD_NO_WAIT'] === 'true'
      ? []
      : await notInTransition(provider, logicalId, record, expected.seeded);
  if (settled.length > 0) {
    const names = settled;
    (args.logger.warn ?? args.logger.debug).call(
      args.logger,
      safeMsg`Rollback: ${displaySafe(logicalId)} (${displaySafe(record.resourceType)}): the revert reported success, but the read right after it does not hold the restored ${displaySafe(names.join(', '))}; 'cdkd drift' reports ${names.length === 1 ? 'it' : 'them'}, and ${proseQuoted(cdkdRemedy('cdkd drift', '--revert'))} sends ${names.length === 1 ? 'it' : 'them'} again (go-to-k/cdkd#8661).`
    );
  }
  if (!expected.compared) warnUncompared(args.logger, logicalId, record.resourceType);
  const untouched = untouchedKeys(args, expected.baseline);
  const kept = await baselineHoldingExpected({
    ...common,
    record,
    read: expected.baseline,
    keys: untouched,
    // With nothing reverted in place, the resource is a new one.
    unsent: args.reverted.length > 0 ? earlier : undefined,
    sentFrom: args.reverted.filter((bag) => bag !== undefined),
    byTemplate: () => args.otherRoute === true,
    settle: args.settle,
  });
  const tagged = withUnsentTagsKept(kept.baseline, args);
  const members = await withUnsentMembersKept(tagged.baseline, args, untouched);
  const names = [...new Set([...kept.seeded, ...tagged.kept, ...members.kept])].sort();
  if (names.length > 0) {
    args.logger.debug(
      safeMsg`Rollback: ${displaySafe(logicalId)}: the drift baseline keeps its earlier value at ${displaySafe(names.join(', '))}, which the revert did not send.`
    );
  }
  // Tags the revert sent can hold a secret, so such a property is redacted like the read.
  return { baseline: members.baseline, kept: kept.seeded };
}

/** The changed keys whose lists AWS answers in an order of its own, in the restored order. */
function inRestoredOrder(
  { record, read, reverted }: Parameters<typeof baselineAfterRevert>[0],
  changed: ReadonlySet<string>
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  const bags = reverted.filter((bag) => bag !== undefined);
  // What an update nobody recorded sent may be what AWS still shows.
  if (bags.length === 0 || bags.length < reverted.length) return out;
  for (const name of changed) {
    const [sent, shown] = [record.properties?.[name], read[name]];
    const earlier = bags.map((bag) => bag[name]);
    const own = inSentOrder({ resourceType: record.resourceType, name, sent, shown, earlier });
    if (own !== shown) defineOwnKey(out, name, own);
  }
  return out;
}

/** The same, for each tag the revert did not send of a property it changed. */
function withUnsentTagsKept(
  baseline: Record<string, unknown>,
  args: Parameters<typeof baselineAfterRevert>[0]
): { baseline: Record<string, unknown>; kept: string[] } {
  const before = args.reverted.filter((bag) => bag !== undefined);
  const kept: string[] = [];
  let out = baseline;
  if (before.length === 0 || before.length < args.reverted.length) return { baseline, kept };
  const skipped = keysNeverSeeded(args.record, args.read);
  for (const key of changedTagKeys(args.record.resourceType, before, args.record.properties)) {
    if (skipped.has(key) || args.sent?.has(key) === true) continue;
    const isKnown = args.otherRoute !== true && !args.converged.has(key);
    const next = withUnsentTags(out, {
      resourceType: args.record.resourceType,
      key,
      read: args.read,
      before,
      after: args.record.properties,
      earlier: isKnown
        ? withoutUnreadAt(args.earlier, args.record, key, args.read, args.reverted)
        : undefined,
      sends: args.tagSends,
    });
    if (next !== out) kept.push(key);
    out = next;
  }
  return { baseline: out, kept };
}

/** The same, for each other member. */
async function withUnsentMembersKept(
  baseline: Record<string, unknown>,
  args: Parameters<typeof baselineAfterRevert>[0],
  untouched: ReadonlySet<string>
): Promise<{ baseline: Record<string, unknown>; kept: string[] }> {
  const { record, read, logicalId, provider, readContext } = args;
  const before = args.reverted.filter((bag) => bag !== undefined);
  if (before.length === 0 || before.length < args.reverted.length) return { baseline, kept: [] };
  const skipped = keysNeverSeeded(record, read);
  const keys = changedMemberKeys(before, record.properties).filter(
    (key) => !skipped.has(key) && !untouched.has(key) && args.sent?.has(key) !== true
  );
  return withUnsentMembers(baseline, {
    logicalId,
    record,
    provider,
    ...(readContext && { readContext }),
    read,
    keys,
    before,
    earlierOf: (key) =>
      args.otherRoute !== true && !args.converged.has(key)
        ? withoutUnreadAt(args.earlier, record, key, read, args.reverted)
        : undefined,
  });
}

const holdsBlock = (value: unknown): boolean =>
  Array.isArray(value) ? value.some(holdsBlock) : typeof value === 'object' && value !== null;

/** A template may spell a number or a boolean as a string. */
function plain(value: unknown): string {
  return keyOrderFreeJson(
    JSON.parse(JSON.stringify(value ?? null), (_key, v: unknown) =>
      typeof v === 'number' || typeof v === 'boolean' ? String(v) : v
    )
  );
}

/**
 * A read holding exactly what the reverted update sent, where the proof holds something else, is
 * stale rather than AWS's spelling: such a key is judged as if the proof held the restored value.
 * Not a block, where AWS may instead have kept a member the revert left out.
 */
function withoutStaleKeys(
  proof: Record<string, unknown>,
  {
    record,
    reverted,
    read,
  }: Pick<Parameters<typeof baselineAfterRevert>[0], 'record' | 'reverted' | 'read'>
): Record<string, unknown> {
  const out = { ...proof };
  for (const [key, restored] of Object.entries(record.properties ?? {})) {
    if (!Object.hasOwn(read, key) || holdsBlock(read[key])) continue;
    const now = plain(read[key]);
    if (
      now !== plain(proof[key]) &&
      now !== plain(restored) &&
      reverted.some((bag) => bag !== undefined && plain(bag[key]) === now)
    ) {
      out[key] = restored;
    }
  }
  return out;
}

/** What a deploy that left these keys alone keeps too. With no bag, what was sent is unknown. */
function untouchedKeys(
  { record, earlier, reverted, converged, leftOut }: Parameters<typeof baselineAfterRevert>[0],
  read: Record<string, unknown>
): Set<string> {
  if (earlier === undefined) return new Set();
  const unsent = reverted.flatMap((bag) =>
    bag === undefined
      ? []
      : [
          withLeftOutKeys(
            unsentKeys(record.resourceType, bag, record.properties),
            leftOut,
            bag,
            record.properties
          ),
        ]
  );
  const [first = new Set<string>(), ...others] = unsent;
  const alone = [...first].filter(
    (key) => !converged.has(key) && others.every((keys) => keys.has(key))
  );
  return keysReadDifferently(new Set(alone), earlier, read);
}
