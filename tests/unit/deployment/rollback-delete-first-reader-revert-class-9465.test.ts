/**
 * Over every reversal arm of A that can delete its new copy, both reader shapes, one or two
 * segments and both outcomes of T's revert: a reader left on its new record never names a deleted
 * copy of A, except where its own revert needed A's re-create first, which the rollback warns of.
 */
import { describe, it, expect, vi } from 'vite-plus/test';
import { runScenario, T_NEW, type Scenario } from './_listed-copy-readers-driver.js';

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

const ARMS = ['delete-first', 'collide', 'renamed', 'readopt'] as const;

const cases = ARMS.flatMap((arm) =>
  [false, true].flatMap((oldReadsA) =>
    [false, true].flatMap((seg) =>
      [false, true].map((fails) => ({ arm, oldReadsA, seg, fails }))
    )
  )
);

describe('no reader left naming a deleted copy (#9465)', () => {
  it('covers every arm and shape', () => {
    expect(cases.length).toBe(32);
  });

  for (const c of cases) {
    const name = `${c.arm}, T's old record ${c.oldReadsA ? 'reads' : 'does not read'} A, ${c.seg ? 'two segments' : 'one segment'}, T's revert ${c.fails ? 'fails' : 'succeeds'}`;
    it(name, async () => {
      const sc: Scenario = {
        arm: 'create',
        source: 'loaded',
        shape: 'settled',
        automatic: false,
        targetSkip: 'restored',
        targetReadsReplaced: c.arm === 'collide' ? 'renamed' : c.arm,
        ...(c.arm === 'collide' && { recreateCollides: true }),
        targetRevertFails: c.fails,
        ...(!c.oldReadsA && { targetOldReadsNothing: true }),
        ...(c.seg && {
          targetSkip: 'absent-baseline' as const,
          segments: [['RA', 'A'], ['T']],
          olderTargetUpdate: true,
          unsharedSegments: true,
        }),
      };
      const run = await runScenario(sc);
      const tOnNew =
        run.state['T']?.physicalId === T_NEW && run.state['T']?.dependencies?.includes('A');
      const aNewGone = !run.live.has('a-new');
      // The scenario reached the shape: T's revert either ran and failed, or completed.
      expect(run.touched).toContain('T');
      if (!c.fails) {
        // The reversal ran: A's new copy is gone and nothing failed.
        expect(run.result.failures).toBe(0);
        expect(aNewGone).toBe(true);
        expect(run.warnings.join('\n')).not.toContain('may still name a copy');
        return;
      }
      expect(tOnNew).toBe(true);
      if (aNewGone) {
        // Only a reader whose own revert needed A's re-create, and only with a warning.
        expect(c.oldReadsA).toBe(true);
        expect(run.warnings.join('\n')).toContain('T may still name a copy of A that no longer exists');
      }
    });
  }
});
