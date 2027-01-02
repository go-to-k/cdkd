/**
 * A record a newer journal segment's deploy wrote, which this segment does not put back, may
 * still read that deploy's copies: a segment whose rollback acts on anything that record reaches
 * through its dependencies is refused before any of its ops runs.
 */
import { describe, it, expect, vi } from 'vite-plus/test';
import { runScenario, T_NEW, type Scenario } from './_listed-copy-readers-driver.js';
import { addRecreatedCopies } from '../../../src/deployment/rollback-executor/revision-readers.js';
import { ROLLBACK_SEGMENT_READ_BY_NEWER } from '../../../src/deployment/rollback-executor/newer-readers-preflight.js';
import { noteRunLink } from '../../../src/deployment/rollback-executor/recreated-copy-vouch.js';

vi.mock('../../../src/deployment/retry.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../src/deployment/retry.js')>();
  return { ...actual, withRetry: vi.fn((fn: () => Promise<unknown>) => fn()) };
});

vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({}),
  setAwsClients: vi.fn(),
  AwsClients: vi.fn(),
}));

/** Newer segment: CREATE T reading A, kept for the listed copy of L. Older: A's replacement. */
const issue = (extra: Partial<Scenario> = {}): Scenario => ({
  arm: 'create',
  source: 'loaded',
  shape: 'unheld',
  automatic: false,
  targetReadsReplaced: 'delete-first',
  segments: [['RA', 'A'], ['T']],
  ...extra,
});

type Run = Awaited<ReturnType<typeof runScenario>>;

/**
 * Inside a nested child, refused before the older segment ran: nothing of it touched. Elsewhere
 * the older segment finished with `target` held: nothing held touched, A still on its new copy.
 */
function expectRefused(
  run: Run,
  reader: string,
  target: string,
  nested = false,
  olderOnly: readonly string[] = ['A', 'RA', 'R'],
  /** The older segment's held set, when it ran. */
  held: readonly string[] = ['A']
): void {
  if (nested) {
    expect(run.refusal).toBeDefined();
    expect((run.refusal as { code?: string }).code).toBe(ROLLBACK_SEGMENT_READ_BY_NEWER);
    expect(run.refusal!.message).toContain(
      `Not rolling back this journal segment: ${reader}, which a newer deploy wrote and its rollback left in state, depends on ${target},`
    );
    expect(run.refusal!.message).toContain('Re-deploy the top-level stack');
    expect(run.result.failures).toBe(1);
    expect(run.touched.filter((id) => olderOnly.includes(id))).toEqual([]);
  } else {
    expect(run.refusal).toBeUndefined();
    expect(run.held?.hits.some((hit) => hit.reader === reader && hit.target === target)).toBe(true);
    expect(run.held?.held.has(target)).toBe(true);
    expect(run.held?.held.has('A')).toBe(true);
    expect([...run.held!.held].sort()).toEqual([...held].sort());
    // A newer segment's run may send an older op's id a call of its own.
    expect(run.touched.filter((id) => olderOnly.includes(id) && run.held!.held.has(id))).toEqual([]);
  }
  expect(run.live.has('a-new')).toBe(true);
  expect(run.state['A']?.physicalId).toBe('a-new');
}

describe('an older segment finishes with what a newer record reads held (#9400)', () => {
  for (const how of ['delete-first', 'renamed', 'readopt'] as const) {
    for (const unlistable of [false, true]) {
      it(`the issue's repro: ${how} A, ${unlistable ? 'unlistable' : 'listable'}`, async () => {
        const run = await runScenario(issue({ targetReadsReplaced: how, unlistableRead: unlistable }));
        expectRefused(run, 'T', 'A', false, undefined, how === 'renamed' ? ['A', 'RA'] : ['A']);
        expect(run.state['T']?.physicalId).toBe(T_NEW);
      });
    }
  }

  it('deleted the copy T reads before the pre-flight', async () => {
    const run = await runScenario(issue({ unsharedSegments: true }));
    expect(run.deleted).toContain('a-new');
    expect(run.state['T']?.physicalId).toBe(T_NEW);
  });

  it('hands each segment the ids newer segments wrote', async () => {
    const run = await runScenario(issue({ shape: 'settled' }));
    expect(run.newerSeen).toEqual([[], ['T']]);
  });

  for (const mismatch of ['create', 'replace', 'stale'] as const) {
    it(`holds when the older segment's ${mismatch} op on T meets the newer record`, async () => {
      const run = await runScenario(issue({ olderTargetMismatch: mismatch }));
      expectRefused(run, 'T', 'A', false, undefined, mismatch === 'replace' ? ['A', 'T'] : ['A']);
    });
  }

  it('leaves --orphan T to the hold every segment already gives an orphaned reader', async () => {
    const run = await runScenario(issue({ olderTargetUpdate: true, orphanOlderTarget: true }));
    expect(run.refusal).toBeUndefined();
    expect(run.held).toBeUndefined();
    expect(run.live.has('a-new')).toBe(true);
    expect(run.state['A']?.physicalId).toBe('a-new');
  });

  for (const chain of ['plain', 'updated', 'record'] as const) {
    for (const stale of [false, true]) {
      it(`T reads R, which reads A (${chain}${stale ? ', T refused by #9440 too' : ''})`, async () => {
        const run = await runScenario(
          issue({
            segments: [['RA', 'A', 'R'], ['T']],
            chainReader: chain,
            ...(stale && { olderTargetMismatch: 'stale' as const }),
          })
        );
        if (chain === 'record') {
          // R is the older deploy's record, untouched here: the walk stops at it.
          expect(run.refusal).toBeUndefined();
          expect(run.held).toBeUndefined();
          return;
        }
        // The first reader the walk meets, by id: R itself when the newer deploy wrote it too.
        if (chain === 'updated') expectRefused(run, 'R', 'A', false, ['A', 'RA'], ['A', 'R']);
        else expectRefused(run, 'T', 'R', false, undefined, ['A', 'R']);
        expect(run.state['R']?.physicalId).toBe('r-new');
        expect(run.live.has('r-new')).toBe(true);
      });
    }
  }

  it("names re-deploying the top-level stack inside a nested stack's revert", async () => {
    expectRefused(await runScenario(issue({ nested: true })), 'T', 'A', true);
  });
});

describe('a segment whose newer records it owns, or which read nothing it deletes, runs (#9400)', () => {
  const owned = (extra: Partial<Scenario>) =>
    runScenario(issue({ shape: 'settled', targetSkip: 'absent-baseline', ...extra }));

  it('revert: the older op reverts T in place', async () => {
    const run = await owned({ olderTargetUpdate: true });
    expect(run.refusal).toBeUndefined();
    expect(run.held).toBeUndefined();
    expect(run.state['T']?.properties).toEqual({ DisplayName: 't-older' });
    expect(run.deleted).toContain('a-new');
  });

  it('skip-already-done: T already holds the older record', async () => {
    const run = await owned({ olderTargetSame: 'already-done' });
    expect(run.refusal).toBeUndefined();
    expect(run.held).toBeUndefined();
    expect(run.deleted).toContain('a-new');
  });

  it('restore-policies: T holds the older properties under another DeletionPolicy', async () => {
    const run = await owned({ olderTargetSame: 'policies' });
    expect(run.refusal).toBeUndefined();
    expect(run.held).toBeUndefined();
    expect(run.deleted).toContain('a-new');
  });

  it("reads T's record through this run's moves and re-create evidence before asking", async () => {
    const revisionMoves = new Map([['X', new Map([['x-old', 'x-moved']])]]);
    noteRunLink(revisionMoves, 'T', { from: 't-0', to: T_NEW });
    const run = await owned({ olderTargetMoved: true, revisionMoves });
    expect(run.refusal).toBeUndefined();
    expect(run.held).toBeUndefined();
    expect(run.deleted).toContain('a-new');
  });

  // Equal properties modulo a move are no evidence a reversal re-created T (#9446).
  it("does not own T's record on the moves alone", async () => {
    const revisionMoves = new Map([['X', new Map([['x-old', 'x-moved']])]]);
    const run = await owned({ olderTargetMoved: true, revisionMoves });
    expect(run.held?.held.has('A')).toBe(true);
    expect(run.deleted).not.toContain('a-new');
  });

  it('a newer record that reads nothing of A lets A go', async () => {
    const run = await runScenario(
      issue({ shape: 'settled', targetSkip: 'absent-baseline', targetReadsNothing: true })
    );
    expect(run.refusal).toBeUndefined();
    expect(run.held).toBeUndefined();
    expect(run.state['T']).toBeDefined();
    expect(run.deleted).toContain('a-new');
    expect(run.state['A']?.physicalId).toBe('a-old-2');
  });

  it('a newer deploy whose rollback deleted T lets A go', async () => {
    const run = await runScenario(issue({ shape: 'settled' }));
    expect(run.refusal).toBeUndefined();
    expect(run.held).toBeUndefined();
    expect(run.deleted).toEqual([T_NEW, 'a-new']);
  });
});

describe('the re-adopt refusal within one segment names the way out (#9400)', () => {
  const one = (extra: Partial<Scenario> = {}): Scenario => ({
    ...issue({ targetReadsReplaced: 'readopt', unlistableRead: true, ...extra }),
    segments: undefined,
  });
  const refusalOf = (run: Run): string | undefined =>
    run.warnings.find((w) => w.includes('Not re-adopting the surviving old A yet'));

  it('names cdkd deploy for a kept record', async () => {
    const refusal = refusalOf(await runScenario(one()));
    expect(refusal).toContain('T stays as the deploy left it on every re-run, so run');
    expect(refusal).toContain('cdkd deploy S');
    expect(refusal).not.toContain('reverts it first');
  });

  it('names cdkd deploy when a kept record and a listed copy both hold it', async () => {
    const refusal = refusalOf(await runScenario(one({ listedReadsA: true })));
    expect(refusal).toMatch(/L, T did not revert/);
    expect(refusal).toContain('T stays as the deploy left it on every re-run, so run');
    expect(refusal).not.toContain('reverts them first');
  });

  for (const nested of ['revert', 'engine'] as const) {
    it(`names re-deploying the top-level stack in a nested stack (${nested})`, async () => {
      const refusal = refusalOf(
        await runScenario(one(nested === 'revert' ? { nested: true } : { nestedChildStack: 'S~C' }))
      );
      expect(refusal).toContain('so re-deploy the top-level stack to re-converge it.');
      expect(refusal).not.toContain('cdkd deploy S');
    });
  }
});
