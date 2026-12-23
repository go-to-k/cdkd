import type { Logger } from '../../types/config.js';
import type { ResourceProvider, ReadCurrentStateContext } from '../../types/resource.js';
import type { ResourceState } from '../../types/state.js';
import { type SettleBaseline, baselineHoldingExpected } from '../expected-baseline.js';
import { unchangedKeys, warnUncompared } from '../deploy-engine/observed-capture-expected.js';
import { notInTransition } from '../deploy-engine/observed-capture-unapplied.js';
import { keyOrderFreeJson } from '../deploy-value-equality.js';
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
 * the revert, and the earlier one (`kept`) at a declared key it did not send where drift differs.
 */
export async function baselineAfterRevert(args: {
  logicalId: string;
  record: ResourceState;
  /** The restored record with the newest snapshot of the resource, if any. */
  earlier: ResourceState | undefined;
  proof: Record<string, unknown> | undefined;
  reverted: readonly (Record<string, unknown> | undefined)[];
  /** Keys the revert sent beside those the bags show. */
  sent?: ReadonlySet<string> | undefined;
  /** Keys AWS may still be changing. */
  converged: ReadonlySet<string>;
  read: Record<string, unknown>;
  provider: ResourceProvider;
  readContext?: ReadCurrentStateContext;
  settle?: SettleBaseline | undefined;
  logger: Pick<Logger, 'debug'> & Partial<Pick<Logger, 'warn'>>;
}): Promise<{ baseline: Record<string, unknown>; kept: string[] }> {
  const { logicalId, record, earlier, proof, read, provider } = args;
  const changed = revertSentKeys(record.properties, args.reverted);
  for (const key of args.sent ?? []) changed.add(key);
  const common = {
    logicalId,
    provider,
    ...(args.readContext && { readContext: args.readContext }),
  };
  const seed = (keys: ReadonlySet<string>) =>
    baselineHoldingExpected({
      ...common,
      record,
      read,
      against: 'template',
      keys,
      ...(proof !== undefined && { proof }),
    });
  const first = await seed(
    earlier === undefined || process.env['CDKD_NO_WAIT'] === 'true' ? new Set() : changed
  );
  const settled =
    first.seeded.length === 0
      ? []
      : await notInTransition(provider, logicalId, record, first.seeded);
  const expected = await seed(new Set(settled));
  if (expected.seeded.length > 0) {
    const names = expected.seeded;
    (args.logger.warn ?? args.logger.debug).call(
      args.logger,
      safeMsg`Rollback: ${displaySafe(logicalId)} (${displaySafe(record.resourceType)}): the revert reported success, but the read right after it does not hold the restored ${displaySafe(names.join(', '))}; 'cdkd drift' reports ${names.length === 1 ? 'it' : 'them'}, and ${proseQuoted(cdkdRemedy('cdkd drift', '--revert'))} sends ${names.length === 1 ? 'it' : 'them'} again (go-to-k/cdkd#8661).`
    );
  }
  if (!first.compared || !expected.compared)
    warnUncompared(args.logger, logicalId, record.resourceType);
  const untouched = untouchedKeys(args, expected.baseline);
  const kept = await baselineHoldingExpected({
    ...common,
    record: earlier ?? record,
    read: expected.baseline,
    against: 'drift-baseline',
    keys: untouched,
    unsent: earlier?.observedProperties,
  });
  const before = earlier?.observedProperties ?? {};
  // A key with a secret cannot be compared here. The snapshot holds it as state does.
  const secret = kept.unseeded.flatMap(({ key }) => (Object.hasOwn(before, key) ? [key] : []));
  const names = [...kept.seeded, ...secret].sort();
  if (names.length > 0) {
    args.logger.debug(
      safeMsg`Rollback: ${displaySafe(logicalId)}: the drift baseline keeps its earlier value at ${displaySafe(names.join(', '))}, which the revert did not send.`
    );
  }
  const baseline = {
    ...kept.baseline,
    ...Object.fromEntries(secret.map((key) => [key, structuredClone(before[key])])),
  };
  return { baseline: args.settle ? await args.settle(baseline) : baseline, kept: names };
}

/** What a deploy that left these keys alone keeps too. With no bag, what was sent is unknown. */
function untouchedKeys(
  { record, earlier, reverted, converged }: Parameters<typeof baselineAfterRevert>[0],
  read: Record<string, unknown>
): Set<string> {
  const before = earlier?.observedProperties;
  if (before === undefined) return new Set();
  const unchanged = reverted.flatMap((bag) =>
    bag === undefined ? [] : [unchangedKeys(bag, record.properties, before, read)]
  );
  const [first = new Set<string>(), ...others] = unchanged;
  return new Set(
    [...first].filter((key) => !converged.has(key) && others.every((keys) => keys.has(key)))
  );
}
