/**
 * Mirrors `adoptKeyRegion` in `src/state/s3-state-backend.ts`; keep in sync, including
 * `divergentBodyRegion`.
 */
import type { StackState } from '../../src/types/state.js';

export function readAtKeyRegion(
  state: StackState,
  region: string
): {
  state: StackState;
  etag: string;
  migrationPending: undefined;
  divergentBodyRegion?: unknown;
} {
  const raw = (state as { region?: unknown }).region;
  const diverged = raw !== undefined && raw !== region;
  return {
    // Keep object identity when regions agree; callers assert it with `toBe`.
    state: raw === region ? state : { ...state, region },
    etag: '"mock"',
    migrationPending: undefined,
    ...(diverged && { divergentBodyRegion: raw }),
  };
}
