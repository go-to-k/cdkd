import type { PendingMoveOut, StackState } from '../types/state.js';
import { CdkdError } from '../utils/error-handler.js';
import { markNonRetryable } from '../deployment/retryable-errors.js';
import { safeMsg } from '../utils/display-safe.js';
import { pasteableCommand, proseQuoted } from '../utils/pasteable-command.js';

/**
 * A malformed field must read as a pending move, never as none, or a deploy can delete a resource
 * another stack holds.
 */
export function pendingMovesOutOf(state: Pick<StackState, 'pendingMovesOut'>): {
  moves: PendingMoveOut[];
  malformed: boolean;
} {
  const raw = state.pendingMovesOut;
  if (raw === undefined) return { moves: [], malformed: false };
  if (!Array.isArray(raw)) return { moves: [], malformed: true };
  const moves: PendingMoveOut[] = [];
  let malformed = false;
  for (const entry of raw) {
    if (
      entry !== null &&
      typeof entry === 'object' &&
      typeof entry.from === 'string' &&
      typeof entry.toStack === 'string' &&
      typeof entry.toRegion === 'string' &&
      typeof entry.to === 'string'
    ) {
      moves.push(entry);
    } else {
      malformed = true;
    }
  }
  return { moves, malformed };
}

export function hasPendingMovesOut(state: Pick<StackState, 'pendingMovesOut'>): boolean {
  const { moves, malformed } = pendingMovesOutOf(state);
  return malformed || moves.length > 0;
}

export function pendingMovesRefusalMessage(
  state: Pick<StackState, 'pendingMovesOut'>,
  stackName: string,
  region: string,
  command: string
): string {
  const { moves } = pendingMovesOutOf(state);
  const listed =
    moves.length > 0
      ? moves.map((m) => `${m.from} -> ${m.toStack}.${m.to}`).join(', ')
      : 'a move this binary cannot read';
  const refactorCommand = pasteableCommand('cdkd refactor', [
    { value: stackName, hole: 'stack', opts: { patternMatched: true } },
  ]).command;
  return (
    safeMsg`${command} refused stack ${stackName} (${region}): a cdkd refactor that moved ` +
    safeMsg`resources out of it did not finish (${listed}). The destination may already hold ` +
    `them, so acting on this stack now could delete a resource another stack owns. Run ` +
    `${proseQuoted(refactorCommand)} to finish the move, then re-run.`
  );
}

export function refusePendingMovesOut(
  state: Pick<StackState, 'pendingMovesOut'>,
  stackName: string,
  region: string,
  command: string
): void {
  if (!hasPendingMovesOut(state)) return;
  throw markNonRetryable(
    new CdkdError(
      pendingMovesRefusalMessage(state, stackName, region, command),
      'REFACTOR_UNFINISHED'
    )
  );
}
