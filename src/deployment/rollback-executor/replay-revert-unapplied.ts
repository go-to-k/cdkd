import type { Logger } from '../../types/config.js';
import type { ResourceProvider, ReadCurrentStateContext } from '../../types/resource.js';
import type { ResourceState } from '../../types/state.js';
import { type SettleBaseline, baselineHoldingExpected } from '../expected-baseline.js';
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

export async function withUnappliedRevertKeys(args: {
  logicalId: string;
  record: ResourceState;
  proof: Record<string, unknown> | undefined;
  reverted: readonly (Record<string, unknown> | undefined)[];
  read: Record<string, unknown>;
  provider: ResourceProvider;
  readContext?: ReadCurrentStateContext;
  settle?: SettleBaseline | undefined;
  /** Keys `settle` would ask about: one the revert left as declared is stored as declared. */
  settleKeys?: readonly string[] | undefined;
  logger: Pick<Logger, 'debug'> & Partial<Pick<Logger, 'warn'>>;
}): Promise<Record<string, unknown>> {
  const { logicalId, record, proof, read, provider } = args;
  const sent =
    proof === undefined || process.env['CDKD_NO_WAIT'] === 'true'
      ? new Set<string>()
      : revertSentKeys(record.properties, args.reverted);
  const seed = (keys: ReadonlySet<string>, settle?: SettleBaseline) =>
    baselineHoldingExpected({
      logicalId,
      record,
      read,
      provider,
      against: 'template',
      keys,
      settle,
      ...(proof !== undefined && { proof }),
      ...(args.readContext && { readContext: args.readContext }),
    });
  const first = await seed(sent);
  const settled =
    first.seeded.length === 0
      ? []
      : await notInTransition(provider, logicalId, record, first.seeded);
  const changed = revertSentKeys(record.properties, args.reverted);
  const leftAlone = (args.settleKeys ?? []).filter(
    (key) => Object.hasOwn(record.properties ?? {}, key) && !changed.has(key)
  );
  const expected = await seed(new Set([...settled, ...leftAlone]), args.settle);
  const unapplied = expected.seeded.filter((key) => settled.includes(key));
  if (unapplied.length > 0) {
    (args.logger.warn ?? args.logger.debug).call(
      args.logger,
      safeMsg`Rollback: ${displaySafe(logicalId)} (${displaySafe(record.resourceType)}): the revert reported success, but the read right after it does not hold the restored ${displaySafe(unapplied.join(', '))}; 'cdkd drift' reports ${unapplied.length === 1 ? 'it' : 'them'}, and ${proseQuoted(cdkdRemedy('cdkd drift', '--revert'))} sends ${unapplied.length === 1 ? 'it' : 'them'} again (go-to-k/cdkd#8661).`
    );
  }
  return expected.baseline;
}
