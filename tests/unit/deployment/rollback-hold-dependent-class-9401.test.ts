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
  const held = new Map<string, number>();
  const reverted = new Map<string, number>();
  const bump = (m: Map<string, number>, k: string): void => void m.set(k, (m.get(k) ?? 0) + 1);
  for (const target of TARGET_ARMS) {
    for (const mode of TARGET_MODES) {
      for (const dependent of DEPENDENT_ARMS) {
        for (const automatic of [false, true]) {
          it(`${target} T ${mode}, L by ${dependent}, ${automatic ? 'automatic' : 'cdkd rollback'}`, async () => {
            const run = await runHold({ target, mode, dependent, automatic });
            const restored = targetRestored(run);
            // Never a configuration naming a copy that is gone.
            if (run.dependentWritten)
              expect(restored || run.live.has(targetOldId(target))).toBe(true);
            if (restored) {
              expect(run.dependentWritten).toBe(true);
              bump(reverted, mode);
              return;
            }
            if (run.dependentWritten) return;
            bump(held, mode);
            bump(held, dependent);
            bump(held, target);
            expect(run.state['L']?.physicalId).toBe(forwardDependentId(dependent));
            const lines = run.warnings.filter((w) => /\bL\b/.test(w));
            if (FAILED_ARMS.has(dependent)) {
              // A failed op stays journaled: a re-run retries it, or `--orphan` leaves it.
              expect(run.failedFailures).toBe(1);
              expect(run.failedRemaining.map((op) => op.logicalId)).toEqual(['L']);
              expect(lines).toContainEqual(expect.stringContaining('Not reverting L:'));
            } else if (RETRIED.has(mode)) {
              expect(lines).toContainEqual(
                expect.stringContaining('Rollback failed for L (UPDATE): Not reverting L:')
              );
            } else {
              // T stays as the deploy made it on every re-run: L is settled, never retried.
              expect(lines).toContainEqual(
                expect.stringContaining('Rollback: leaving L as the deploy made it')
              );
              expect(lines.filter((w) => w.includes('Rollback failed for L'))).toEqual([]);
            }
          });
        }
      }
    }
  }
  it('reaches a hold in every mode that leaves T unrestored and through every arm', () => {
    for (const mode of ['refused', 'recreate-fails', 'held', 'orphan']) {
      expect(held.get(mode) ?? 0).toBeGreaterThan(0);
    }
    for (const dependent of DEPENDENT_ARMS) expect(held.get(dependent) ?? 0).toBeGreaterThan(0);
    expect(reverted.get('restored') ?? 0).toBe(TARGET_ARMS.length * DEPENDENT_ARMS.length * 2);
    // A same-id copy left as the deploy made it is still under the id L names: L is reverted.
    expect(held.get('same-id') ?? 0).toBeGreaterThan(0);
  });
});
