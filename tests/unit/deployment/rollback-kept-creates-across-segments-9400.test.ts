/**
 * A created resource a newer journal segment's rollback keeps in state counts as a reader of what
 * it depends on when an older segment replays: within one run, and across runs through the
 * journal.
 */
import { describe, it, expect, vi } from 'vite-plus/test';
import { runScenario, T_NEW, type Scenario } from './_listed-copy-readers-driver.js';
import {
  keptCreatesFor,
  keptCreatesRecord,
  keptCreatesRunSoFar,
  noteJournaledKeptCreates,
  withKeptCreatesRun,
} from '../../../src/deployment/rollback-executor/kept-creates-run.js';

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

  it('deleted the copy before the run shared its kept set', async () => {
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

  it('a re-run after the newer segment popped still refuses, from what the pop carried', async () => {
    const run = await runScenario(issue({ rerunAfter: 1 }));
    expect(run.carried[0]).toEqual({ S: ['T'] });
    expect(run.deleted).toEqual([]);
    expect(run.state['A']?.physicalId).toBe('a-new');
    expect(run.warnings).toContainEqual(expect.stringContaining(REFUSAL));
  });

  it('reverses the older segment when nothing keeps T', async () => {
    const run = await runScenario(issue({ shape: 'settled' }));
    expect(run.deleted).toEqual([T_NEW, 'a-new']);
    expect(run.state['A']?.physicalId).toBe('a-old-2');
  });
});

describe('the kept-creates run store (#9400)', () => {
  it('answers a fresh set per call when no run is bound', () => {
    keptCreatesFor('S').add('T');
    expect(keptCreatesFor('S').size).toBe(0);
    expect(keptCreatesRunSoFar().size).toBe(0);
  });

  it('shares one set per record name within a run and reuses an enclosing run', () => {
    withKeptCreatesRun((outer) => {
      keptCreatesFor('S').add('T');
      keptCreatesFor('S~Child').add('U');
      withKeptCreatesRun((inner) => {
        expect(inner).toBe(outer);
        expect([...keptCreatesFor('S')]).toEqual(['T']);
      });
      expect(keptCreatesRecord(outer)).toEqual({ S: ['T'], 'S~Child': ['U'] });
    });
  });

  it('seeds the run from a segment’s journaled field, record names kept apart', () => {
    withKeptCreatesRun((run) => {
      noteJournaledKeptCreates({ S: ['B', 'A'], 'S~Child': ['C'] });
      noteJournaledKeptCreates(undefined);
      expect(keptCreatesRecord(run)).toEqual({ S: ['A', 'B'], 'S~Child': ['C'] });
    });
  });

  it('records no empty set', () => {
    withKeptCreatesRun((run) => {
      keptCreatesFor('S');
      expect(keptCreatesRecord(run)).toEqual({});
    });
  });
});
