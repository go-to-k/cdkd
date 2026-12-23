import type { Logger } from '../../types/config.js';
import type { ResourceProvider, ReadCurrentStateContext } from '../../types/resource.js';
import type { ResourceState } from '../../types/state.js';
import { type SettleBaseline, baselineHoldingExpected } from '../expected-baseline.js';
import { notInTransition } from '../deploy-engine/observed-capture-unapplied.js';
import { keyOrderFreeJson } from '../deploy-value-equality.js';
import { displaySafe, safeMsg } from '../../utils/display-safe.js';
import { cdkdRemedy, proseQuoted } from '../../utils/pasteable-command.js';

/** A key only a reverted bag holds counts too: the revert removes it. */
export function revertSentKeys(
  restored: Record<string, unknown> | undefined,
  reverted: readonly (Record<string, unknown> | undefined)[]
): Set<string> {
  const out = new Set<string>();
  if (restored === undefined) return out;
  const at = (bag: Record<string, unknown>, key: string): string | undefined =>
    keyOrderFreeJson(Object.hasOwn(bag, key) ? bag[key] : undefined);
  for (const bag of reverted) {
    if (bag === undefined) continue;
    for (const key of new Set([...Object.keys(restored), ...Object.keys(bag)])) {
      if (at(restored, key) !== at(bag, key)) out.add(key);
    }
  }
  return out;
}

/**
 * The baseline after an in-place revert: AWS's value, but the restored one where AWS did not take
 * the revert, and the earlier snapshot's where the revert sent nothing and drift sees a difference.
 */
export async function baselineAfterRevert(args: {
  logicalId: string;
  record: ResourceState;
  /** The restored record with the snapshot it holds, if any. */
  earlier: ResourceState | undefined;
  proof: Record<string, unknown> | undefined;
  reverted: readonly (Record<string, unknown> | undefined)[];
  /** Keys sent whatever the bags say. */
  converged: ReadonlySet<string>;
  read: Record<string, unknown>;
  provider: ResourceProvider;
  readContext?: ReadCurrentStateContext;
  settle?: SettleBaseline | undefined;
  logger: Pick<Logger, 'debug'> & Partial<Pick<Logger, 'warn'>>;
}): Promise<Record<string, unknown>> {
  const { logicalId, record, earlier, proof, read, provider } = args;
  const changed = revertSentKeys(record.properties, args.reverted);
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
    proof === undefined || process.env['CDKD_NO_WAIT'] === 'true' ? new Set() : changed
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
  const settle = args.settle ?? (async (baseline: Record<string, unknown>) => baseline);
  // With no bag to compare, the resource is a new one, or what the revert sent is unknown.
  const before = earlier?.observedProperties;
  if (
    earlier === undefined ||
    before === undefined ||
    args.reverted.every((bag) => bag === undefined)
  ) {
    return settle(expected.baseline);
  }
  const untouched = new Set(
    [...Object.keys(before), ...Object.keys(read)].filter(
      (key) => !changed.has(key) && !args.converged.has(key)
    )
  );
  const kept = await baselineHoldingExpected({
    ...common,
    record: earlier,
    read: expected.baseline,
    against: 'drift-baseline',
    keys: untouched,
  });
  // A key with a secret cannot be compared here. The snapshot holds it as state does.
  const secret = kept.unseeded.flatMap(({ key }) => (Object.hasOwn(before, key) ? [key] : []));
  const names = [...kept.seeded, ...secret];
  if (names.length === 0) return settle(expected.baseline);
  args.logger.debug(
    safeMsg`Rollback: ${displaySafe(logicalId)}: the drift baseline keeps its earlier value at ${displaySafe(names.sort().join(', '))}, which the revert did not send.`
  );
  return settle({
    ...kept.baseline,
    ...Object.fromEntries(secret.map((key) => [key, structuredClone(before[key])])),
  });
}
