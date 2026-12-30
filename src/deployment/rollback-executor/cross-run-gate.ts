import { AsyncLocalStorage } from 'node:async_hooks';
import { markNonRetryable } from '../retryable-errors.js';
import { markNotGone } from '../../provisioning/not-gone.js';
import { isSameIdentityValue } from '../recorded-identity-attributes.js';
import { safeMsg } from '../../utils/display-safe.js';
import { safe } from './messages.js';

/**
 * An op whose act only an earlier run's re-create link allows: the copy it acts on, the identities
 * that link's creates returned, and the live read. Checked again right before each send.
 */
export interface CrossRunGate {
  readonly logicalId: string;
  readonly physicalId: string;
  readonly expected: readonly string[];
  readonly read: () => Promise<string | undefined>;
}

const GATE = new AsyncLocalStorage<CrossRunGate>();

export function withCrossRunGate<T>(
  gate: CrossRunGate | undefined,
  fn: () => Promise<T>
): Promise<T> {
  return gate === undefined ? fn() : GATE.run(gate, fn);
}

/**
 * Called with nothing awaited between it and the provider call: the copy must still be the one an
 * earlier run re-created, as AWS answers now. Otherwise nothing is sent and the op fails, keeping
 * its journal.
 */
export async function confirmCrossRunCopy(logicalId: string, physicalId: string): Promise<void> {
  const gate = GATE.getStore();
  if (gate === undefined || gate.logicalId !== logicalId || gate.physicalId !== physicalId) return;
  const live = await gate.read();
  if (live !== undefined && gate.expected.some((identity) => isSameIdentityValue(identity, live))) {
    return;
  }
  throw markNonRetryable(
    markNotGone(
      new Error(
        safeMsg`The rollback did not send the change to ${safe(logicalId)}: AWS no longer answers the identity of the copy an earlier run of this rollback re-created (ids are reused), so it left the resource as it is and kept the journal.`
      )
    )
  );
}
