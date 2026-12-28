/**
 * Over every reversal arm of A that can delete its new copy, a listable and an unlistable new copy,
 * both reader shapes, three segment layouts and both outcomes of T's revert: a reader left on its
 * new record never names a deleted copy of A, except where its own revert needed A's re-create
 * first, which the rollback warns of.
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

const ARMS = ['delete-first', 'collide', 'renamed', 'one-step', 'readopt'] as const;
/** `same`: T's update and A's reversal in one older segment; `older`: T's in the older one. */
const LAYOUTS = ['one', 'same', 'older'] as const;

const cases = ARMS.flatMap((arm) =>
  [false, true].flatMap((unlistable) =>
    [false, true].flatMap((oldReadsA) =>
      LAYOUTS.flatMap((layout) =>
        [false, true].map((fails) => ({ arm, unlistable, oldReadsA, layout, fails }))
      )
    )
  )
);

const warnedFor = (warnings: readonly string[]): boolean =>
  warnings.some((w) => /T may still name a copy of A (that no longer exists|that this rollback no longer keeps)/.test(w));

describe('no reader left silently naming a deleted copy (#9531)', () => {
  it('covers every arm, copy kind, layout and outcome', () => {
    expect(cases.length).toBe(120);
  });

  const reached = { warned: 0, held: 0 };
  for (const c of cases) {
    const name = `${c.arm}, ${c.unlistable ? 'unlistable' : 'listable'}, T's old record ${c.oldReadsA ? 'reads' : 'does not read'} A, ${c.layout} segment layout, T's revert ${c.fails ? 'fails' : 'succeeds'}`;
    it(name, async () => {
      const sc: Scenario = {
        arm: 'create',
        source: 'loaded',
        shape: 'settled',
        automatic: false,
        targetSkip: 'restored',
        targetReadsReplaced:
          c.arm === 'collide' || c.arm === 'one-step' ? 'renamed' : c.arm,
        ...(c.arm === 'collide' && { recreateCollides: true }),
        ...(c.arm === 'one-step' && { renamedOneStep: true }),
        unlistableRead: c.unlistable,
        targetRevertFails: c.fails,
        ...(!c.oldReadsA && { targetOldReadsNothing: true }),
        ...(c.layout !== 'one' && {
          targetSkip: 'absent-baseline' as const,
          segments: c.layout === 'same' ? [['RA', 'A'], ['T']] : [['T'], ['RA', 'A']],
          olderTargetUpdate: true,
          unsharedSegments: true,
        }),
      };
      const run = await runScenario(sc);
      // T's revert restores `t-before` (`t-older` from the older segment); a failed one leaves
      // T on the failed deploy's record, which reads A.
      const tReverted = ['t-before', 't-older'].includes(
        String(run.state['T']?.properties?.['DisplayName'])
      );
      const aNewGone = !run.live.has('a-new');
      if (!c.fails) {
        expect(tReverted).toBe(true);
        expect(warnedFor(run.warnings)).toBe(false);
        return;
      }
      expect(tReverted).toBe(false);
      expect(run.state['T']?.physicalId).toBe(T_NEW);
      expect(run.state['T']?.dependencies).toContain('A');
      if (aNewGone) {
        // Only a reader whose own revert needed A's re-create, and only with a warning.
        expect(c.oldReadsA || c.layout === 'older').toBe(true);
        expect(warnedFor(run.warnings)).toBe(true);
        reached.warned++;
      } else {
        reached.held++;
      }
    });
  }

  it('reached both a warned delete and a held copy', () => {
    expect(reached.warned).toBeGreaterThan(0);
    expect(reached.held).toBeGreaterThan(0);
  });
});
