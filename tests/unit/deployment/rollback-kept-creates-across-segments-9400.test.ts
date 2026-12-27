/**
 * A record a newer journal segment's deploy wrote, which that segment's rollback left in state,
 * counts as a reader of what it depends on when an older segment replays.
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

const REFUSAL =
  "not reversing the replacement of A: T, which this rollback keeps in state, still uses its new resource (a-new), which this reversal cannot keep, so it is left as the deploy made it. Run 'cdkd deploy S' to re-converge it.";

/** Newer segment: CREATE T reading A, kept for the listed copy of L. Older: A's replacement. */
const issue = (extra: Partial<Scenario> = {}): Scenario => ({
  arm: 'create',
  source: 'loaded',
  shape: 'unheld',
  automatic: false,
  targetReadsReplaced: 'delete-first',
  segments: [['A'], ['T']],
  ...extra,
});

describe('a kept created resource in a newer segment (#9400)', () => {
  it('refuses the older segment’s delete-first reversal of what it reads', async () => {
    const run = await runScenario(issue());
    expect(run.deleted).toEqual([]);
    expect(run.state['T']?.physicalId).toBe(T_NEW);
    expect(run.state['A']?.physicalId).toBe('a-new');
    expect(run.result.failures).toBe(0);
    expect(run.warnings).toContainEqual(expect.stringContaining(REFUSAL));
  });

  it('deleted the copy before the replay was told the newer ids', async () => {
    const run = await runScenario(issue({ unsharedSegments: true }));
    expect(run.deleted).toContain('a-new');
    expect(run.state['T']?.physicalId).toBe(T_NEW);
  });

  it('refuses the deferred delete of an unlistable new copy too', async () => {
    const run = await runScenario(issue({ targetReadsReplaced: 'renamed', unlistableRead: true }));
    expect(run.deleted).not.toContain('a-new');
    expect(run.live.has('a-new')).toBe(true);
    const pre = await runScenario(
      issue({ targetReadsReplaced: 'renamed', unlistableRead: true, unsharedSegments: true })
    );
    expect(pre.deleted).toContain('a-new');
  });

  it('tells the older segment which ids the newer deploy wrote', async () => {
    const run = await runScenario(issue());
    expect(run.newerSeen).toEqual([[], ['T']]);
  });

  it('counts T when the older segment created another copy of it that a later attempt replaced', async () => {
    const run = await runScenario(issue({ olderTargetMismatch: 'create' }));
    expect(run.live.has('a-new')).toBe(true);
    expect(run.state['A']?.physicalId).toBe('a-new');
    expect(run.result.failures).toBe(0);
  });

  it('lets A go when the older segment reverts T onto its own record', async () => {
    const run = await runScenario(issue({ olderTargetUpdate: true }));
    expect(run.state['T']?.properties).toEqual({ DisplayName: 't-older' });
    expect(run.deleted).toContain('a-new');
    expect(run.result.failures).toBe(0);
  });

  for (const how of ['delete-first', 'renamed', 'readopt'] as const) {
    for (const mismatch of ['replace', 'stale'] as const) {
      it(`keeps A's copy when the older segment's ${mismatch} op on T meets the newer record (${how})`, async () => {
        const run = await runScenario(issue({ targetReadsReplaced: how, olderTargetMismatch: mismatch }));
        expect(run.live.has('a-new')).toBe(true);
        expect(run.state['T']?.physicalId).toBe(T_NEW);
        if (mismatch === 'stale') {
          // #9440: the older in-place update refuses on the newer record, keeping the journal.
          expect(run.result.failures).toBeGreaterThan(0);
          expect(run.warnings.join('\n')).toContain('Cannot revert the in-place update of T');
        } else {
          expect(run.result.failures).toBe(0);
        }
        const pre = await runScenario(
          issue({ targetReadsReplaced: how, olderTargetMismatch: mismatch, unsharedSegments: true })
        );
        // A deferred delete (renamed, re-adopt) already waits for T's skip within the segment.
        if (how === 'delete-first') expect(pre.live.has('a-new')).toBe(false);
      });
    }
  }

  it('reverses A when the newer record in state reads no copy of A', async () => {
    const run = await runScenario(
      issue({ shape: 'settled', targetSkip: 'absent-baseline', targetReadsNothing: true })
    );
    expect(run.state['T']).toBeDefined();
    expect(run.deleted).toContain('a-new');
    expect(run.state['A']?.physicalId).toBe('a-old-2');
    expect(run.result.failures).toBe(0);
  });

  it("names re-deploying the top-level stack inside a nested stack's revert", async () => {
    const run = await runScenario(
      issue({ targetReadsReplaced: 'readopt', unlistableRead: true, nested: true })
    );
    const refusal = run.warnings.find((w) => w.includes('Not re-adopting the surviving old A yet'));
    expect(refusal).toContain('so re-deploy the top-level stack to re-converge it.');
    expect(refusal).not.toContain('cdkd deploy S');
  });

  it('names cdkd deploy when a kept record and a listed copy both hold the re-adopt', async () => {
    const run = await runScenario(
      issue({ targetReadsReplaced: 'readopt', unlistableRead: true, listedReadsA: true })
    );
    const refusal = run.warnings.find((w) => w.includes('Not re-adopting the surviving old A yet'));
    expect(refusal).toMatch(/L, T did not revert/);
    expect(refusal).toContain('T stays as the deploy left it on every re-run, so run');
    expect(refusal).toContain('cdkd deploy S');
    expect(refusal).not.toContain('reverts them first');
  });

  it('an older segment run with --orphan T keeps the copy T reads', async () => {
    const run = await runScenario(issue({ olderTargetUpdate: true, orphanOlderTarget: true }));
    expect(run.live.has('a-new')).toBe(true);
    expect(run.state['A']?.physicalId).toBe('a-new');
  });

  it('a re-adopt that cannot list the new copy T reads keeps the journal and names cdkd deploy', async () => {
    const run = await runScenario(issue({ targetReadsReplaced: 'readopt', unlistableRead: true }));
    expect(run.result.failures).toBe(1);
    expect(run.live.has('a-new')).toBe(true);
    const refusal = run.warnings.find((w) => w.includes('Not re-adopting the surviving old A yet'));
    expect(refusal).toContain('T stays as the deploy left it on every re-run, so run');
    expect(refusal).toContain('cdkd deploy S');
    expect(refusal).not.toContain('reverts it first');
  });

  it('reverses the older segment when nothing keeps T', async () => {
    const run = await runScenario(issue({ shape: 'settled' }));
    expect(run.deleted).toEqual([T_NEW, 'a-new']);
    expect(run.state['A']?.physicalId).toBe('a-old-2');
  });
});

describe('an older op that owns T lets A go, by each verdict that owns it (#9400)', () => {
  const owned = (extra: Partial<Scenario>) =>
    runScenario(issue({ shape: 'settled', targetSkip: 'absent-baseline', ...extra }));

  it('skip-already-done: T already holds the older record', async () => {
    const run = await owned({ olderTargetSame: 'already-done' });
    expect(run.deleted).toContain('a-new');
    expect(run.result.failures).toBe(0);
  });

  it('restore-policies: T holds the older properties under another DeletionPolicy', async () => {
    const run = await owned({ olderTargetSame: 'policies' });
    expect(run.deleted).toContain('a-new');
    expect(run.result.failures).toBe(0);
  });

  it('revert: the older op reverts T in place', async () => {
    const run = await owned({ olderTargetUpdate: true });
    expect(run.deleted).toContain('a-new');
  });

  for (const retained of [false, true]) {
    it(`${retained ? 're-adopt (already done by A\'s step)' : 'reverse-replacement'}: R, which the newer deploy updated, is reversed by the older op with nothing holding it`, async () => {
      const run = await runScenario(
        issue({
          shape: 'settled',
          segments: [['A', 'R'], ['T']],
          chainReader: 'updated',
          ...(retained && { chainReaderRetained: true }),
        })
      );
      expect(run.state['T']).toBeUndefined();
      expect(run.deleted).toContain('a-new');
      expect(run.deleted).toContain('r-new');
    });
  }

  it("reads T's record through this run's moves before asking", async () => {
    const run = await owned({
      olderTargetMoved: true,
      revisionMoves: new Map([['X', new Map([['x-old', 'x-moved']])]]),
    });
    expect(run.deleted).toContain('a-new');
    expect(run.result.failures).toBe(0);
  });
});

describe('a reader whose own reversal a kept record holds keeps A (#9400)', () => {
  for (const chain of ['plain', 'updated'] as const) {
    for (const stale of [false, true]) {
      it(`T keeps R, which reads A (${chain}${stale ? ', T refused by #9440' : ''})`, async () => {
        const run = await runScenario(
          issue({
            segments: [['A', 'R'], ['T']],
            chainReader: chain,
            ...(stale && { olderTargetMismatch: 'stale' as const }),
          })
        );
        expect(run.live.has('a-new')).toBe(true);
        expect(run.state['A']?.physicalId).toBe('a-new');
        expect(run.live.has('r-new')).toBe(true);
        expect(run.state['R']?.physicalId).toBe('r-new');
        expect(run.result.failures > 0).toBe(stale);
        const pre = await runScenario(
          issue({
            segments: [['A', 'R'], ['T']],
            chainReader: chain,
            ...(stale && { olderTargetMismatch: 'stale' as const }),
            unsharedSegments: true,
          })
        );
        expect(pre.live.has('a-new')).toBe(false);
      });
    }
  }
});

