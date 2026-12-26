/**
 * Over every arm writing L's configuration before the deploy (an in-place revert, a re-create, a
 * delete-first reversal, a re-adopt, a failed update deferred past the completed replay, a late
 * failed-op re-create) and every way T's reversal does or does not run (restored, refused for a
 * reader whose delete fails, its re-create failing, held for a listed copy, `--orphan`): L is
 * never put back onto T's old copy while that copy is gone, is reverted whenever T is restored,
 * and a hold is counted as the re-run needs it (#9401).
 */
import { describe, it, expect, vi } from 'vite-plus/test';
import {
  DEPENDENT_ARMS,
  TARGET_ARMS,
  TARGET_MODES,
  forwardDependentId,
  runHold,
  targetOldId,
  targetRestored,
  type DependentArm,
  type TargetMode,
} from './_unrestored-dependency-driver.js';

vi.mock('../../../src/deployment/retry.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../src/deployment/retry.js')>();
  return { ...actual, withRetry: vi.fn((fn: () => Promise<unknown>) => fn()) };
});

vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({}),
  setAwsClients: vi.fn(),
  AwsClients: vi.fn(),
}));

const FAILED_ARMS: ReadonlySet<DependentArm> = new Set(['failed-revert', 'late-recreate']);
/** T's reversal failed and stays journaled, so a re-run retries both. */
const RETRIED: ReadonlySet<TargetMode> = new Set(['refused', 'recreate-fails']);

describe('a revert naming an old copy its replacement did not restore is held (#9401)', () => {
  const byMode = new Map<string, number>();
  const byDependent = new Map<string, number>();
  const byTarget = new Map<string, number>();
  const reverted = new Map<string, number>();
  const bump = (m: Map<string, number>, k: string): void => void m.set(k, (m.get(k) ?? 0) + 1);
  for (const target of TARGET_ARMS) {
    for (const mode of TARGET_MODES) {
      for (const dependent of DEPENDENT_ARMS) {
        for (const automatic of [false, true]) {
          it(`${target} T ${mode}, L by ${dependent}, ${automatic ? 'automatic' : 'cdkd rollback'}`, async () => {
            const run = await runHold({ target, mode, dependent, automatic });
            const restored = targetRestored(run);
            if (restored) {
              expect(run.dependentWritten).toBe(true);
              bump(reverted, mode);
              return;
            }
            if (run.dependentWritten) {
              // Only a completed L ordered before a re-adopted T's step, which must move it off T's
              // new copy first, while T's old copy is still live (the PR's stated boundary).
              expect(target).toBe('readopt');
              expect(FAILED_ARMS.has(dependent)).toBe(false);
              expect(run.live.has(targetOldId(target))).toBe(true);
              return;
            }
            bump(byMode, mode);
            bump(byDependent, dependent);
            bump(byTarget, target);
            expect(run.state['L']?.physicalId).toBe(forwardDependentId(dependent));
            const lines = run.warnings.filter((w) => /\bL\b/.test(w));
            if (RETRIED.has(mode)) {
              // T stays journaled, and L with it: a re-run reverts both, or `--orphan T` leaves both.
              expect(lines).toContainEqual(expect.stringContaining('Not reverting L:'));
              if (FAILED_ARMS.has(dependent)) {
                expect(run.failedFailures).toBe(1);
                expect(run.failedRemaining.map((op) => op.logicalId)).toEqual(['L']);
              } else {
                expect(lines).toContainEqual(
                  expect.stringContaining('Rollback failed for L (UPDATE): Not reverting L:')
                );
              }
            } else {
              // T stays as the deploy made it on every re-run: L is settled, never retried.
              expect(lines).toContainEqual(
                expect.stringContaining('Rollback: leaving L as the deploy left it')
              );
              expect(lines.filter((w) => w.includes('Rollback failed'))).toEqual([]);
              if (FAILED_ARMS.has(dependent)) {
                // Unsent, so a kept segment replays it once T may be restored.
                expect(run.failedFailures).toBe(0);
                expect(run.failedRemaining.map((op) => op.logicalId)).toEqual(['L']);
              }
            }
          });
        }
      }
    }
  }
  it('reaches a hold in every mode, through every arm of L and of T', () => {
    for (const mode of ['refused', 'recreate-fails', 'held', 'orphan']) {
      expect(byMode.get(mode) ?? 0).toBeGreaterThan(0);
    }
    for (const dependent of DEPENDENT_ARMS) {
      expect(byDependent.get(dependent) ?? 0).toBeGreaterThan(0);
    }
    for (const target of TARGET_ARMS) expect(byTarget.get(target) ?? 0).toBeGreaterThan(0);
    expect(reverted.get('restored') ?? 0).toBe(TARGET_ARMS.length * DEPENDENT_ARMS.length * 2);
  });
});
