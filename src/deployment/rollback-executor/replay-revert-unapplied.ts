/**
 * go-to-k/cdkd#8661: a rollback's in-place revert that AWS reported applied
 * but did not take keeps the restored value in the drift baseline.
 *
 * The revert sends the restored record's properties, and its re-read becomes
 * the restored record's baseline (`replay-observed-refresh.ts`, #6526). A
 * provider `update()` that returns success without applying a key (as the
 * forward update did in #8603 / #8610) left the read holding the reverted
 * deploy's value there: drift compared AWS with that read, reported clean,
 * and the restored record claimed a value AWS never held. Each key the revert
 * SENT (its value differs from the reverted op's bag) where the read does not
 * hold the restored value takes that value in the baseline
 * (`deployment/expected-baseline.ts`), so `cdkd drift` reports it and
 * `--revert` sends it again. A key is judged only when the restored record's
 * earlier baseline held its value under the same comparison: proof the
 * comparator reads this key's spelling for this resource. A key the provider
 * reports AWS is still changing (`unsettledInTransition`) and a `--no-wait`
 * replay are no evidence. In-place reverts only: a re-created or replacing
 * revert left a new resource, whose read is its own. No AWS call unless a key
 * is named.
 */
import type { Logger } from '../../types/config.js';
import type { ResourceProvider, ReadCurrentStateContext } from '../../types/resource.js';
import type { ResourceState } from '../../types/state.js';
import { baselineHoldingExpected } from '../expected-baseline.js';
import { notInTransition } from '../deploy-engine/observed-capture-unapplied.js';
import { keyOrderFreeJson } from '../deploy-value-equality.js';
import { displaySafe, safeMsg } from '../../utils/display-safe.js';
import { cdkdRemedy, proseQuoted } from '../../utils/pasteable-command.js';

/** The top-level keys whose restored value differs from every reverted bag given. */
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
 * `read` with the restored value at each key the revert sent and AWS does
 * not hold; `read` itself when there is none or nothing can be proven.
 */
export async function withUnappliedRevertKeys(args: {
  logicalId: string;
  /** The restored record (its `properties` are what the revert sent). */
  record: ResourceState;
  /** The restored record's earlier baseline, the spelling proof. */
  proof: Record<string, unknown> | undefined;
  /** The reverted op's journaled bags. */
  reverted: readonly (Record<string, unknown> | undefined)[];
  read: Record<string, unknown>;
  provider: ResourceProvider;
  readContext?: ReadCurrentStateContext;
  logger: Pick<Logger, 'debug'> & Partial<Pick<Logger, 'warn'>>;
}): Promise<Record<string, unknown>> {
  const { logicalId, record, proof, read, provider } = args;
  const sent = revertSentKeys(record.properties, args.reverted);
  if (sent.size === 0 || proof === undefined || process.env['CDKD_NO_WAIT'] === 'true') return read;
  const seed = (keys: ReadonlySet<string>) =>
    baselineHoldingExpected({
      logicalId,
      record,
      read,
      provider,
      against: 'template',
      keys,
      proof,
      ...(args.readContext && { readContext: args.readContext }),
    });
  try {
    let expected = await seed(sent);
    if (expected.seeded.length === 0) return read;
    const settled = await notInTransition(provider, logicalId, record, expected.seeded);
    if (settled.length === 0) return read;
    if (settled.length < expected.seeded.length) expected = await seed(new Set(settled));
    (args.logger.warn ?? args.logger.debug).call(
      args.logger,
      safeMsg`Rollback: ${displaySafe(logicalId)} (${displaySafe(record.resourceType)}): the revert reported success, but the read right after it does not hold the restored ${displaySafe(expected.seeded.join(', '))}; 'cdkd drift' reports ${expected.seeded.length === 1 ? 'it' : 'them'}, and ${proseQuoted(cdkdRemedy('cdkd drift', '--revert'))} sends ${expected.seeded.length === 1 ? 'it' : 'them'} again (go-to-k/cdkd#8661).`
    );
    return expected.baseline;
  } catch {
    // No evidence is no claim: the read, as before go-to-k/cdkd#8661.
    return read;
  }
}
