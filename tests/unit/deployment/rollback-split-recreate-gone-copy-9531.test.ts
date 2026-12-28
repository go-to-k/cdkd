/**
 * A split create-first reversal whose new copy no entry can list finds that copy already gone at
 * its deferred delete: a reader whose revert failed is still warned that it names a copy the
 * rollback no longer keeps, without the rollback claiming it deleted it.
 */
import { describe, it, expect, vi } from 'vite-plus/test';
import { runScenario, T_NEW } from './_listed-copy-readers-driver.js';

vi.mock('../../../src/deployment/retry.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../src/deployment/retry.js')>();
  return { ...actual, withRetry: vi.fn((fn: () => Promise<unknown>) => fn()) };
});

vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({}),
  setAwsClients: vi.fn(),
  AwsClients: vi.fn(),
}));

vi.mock('../../../src/deployment/replacement-name-holder.js', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('../../../src/deployment/replacement-name-holder.js')>();
  return {
    ...actual,
    reverseReplacementNewHoldsName: vi.fn(() => ({
      holds: true,
      known: true,
      diagnosis: 'the new resource holds the name',
    })),
  };
});

// The identity read that proves a copy gone is the provider's; the driver's delete stands in.
vi.mock('../../../src/deployment/old-copy-mismatch.js', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('../../../src/deployment/old-copy-mismatch.js')>();
  return {
    ...actual,
    oldCopyGoneCause: vi.fn((error: unknown, resourceType: string) =>
      (error as { goneForTest?: boolean } | undefined)?.goneForTest === true
        ? 'the copy is gone'
        : actual.oldCopyGoneCause(error, resourceType)
    ),
  };
});

describe('a split reversal that finds its new copy already gone (#9531)', () => {
  it('warns of the failed reader without saying the rollback deleted the copy', async () => {
    const run = await runScenario({
      arm: 'create',
      source: 'loaded',
      shape: 'settled',
      automatic: false,
      targetSkip: 'restored',
      targetReadsReplaced: 'renamed',
      unlistableRead: true,
      targetRevertFails: true,
      newCopyGoneOnDelete: true,
    });
    expect(run.steps).toEqual(['A:recreate', 'T:all', 'RA:all', 'A:delete-new']);
    expect(run.deleted).not.toContain('a-new');
    expect(run.state['T']?.physicalId).toBe(T_NEW);
    expect(run.warnings).toContain(
      "  Rollback: T may still name a copy of A that this rollback no longer keeps: it found the new one already gone when it re-created the old one. Re-running `cdkd rollback` retries its revert, or `cdkd deploy S` re-converges it."
    );
  });
});
