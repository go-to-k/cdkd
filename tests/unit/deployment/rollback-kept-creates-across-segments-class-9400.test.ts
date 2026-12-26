/**
 * Over every reversal arm of `A` (delete-first, renamed, re-adopt; listable or not), whether `T`
 * is kept, and every way the journal splits `T` and `A` into segments (one segment, two, two with
 * an unrelated one between) and runs them (one run, or a re-run after each segment boundary):
 * no copy the failed deploy made that state or the list still names reads a new copy the rollback
 * deleted, and no new copy is left live without a name.
 */
import { describe, it, expect, vi } from 'vite-plus/test';
import { supersededResourcesOf } from '../../../src/deployment/superseded-resources.js';
import type { ResourceState } from '../../../src/types/state.js';
import { runScenario, type Scenario } from './_listed-copy-readers-driver.js';

vi.mock('../../../src/deployment/retry.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../src/deployment/retry.js')>();
  return { ...actual, withRetry: vi.fn((fn: () => Promise<unknown>) => fn()) };
});

vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({}),
  setAwsClients: vi.fn(),
  AwsClients: vi.fn(),
}));

const NEW_COPY: Record<string, string> = { T: 't-new', A: 'a-new' };
const NEW_IDS = new Set(Object.values(NEW_COPY));

type Run = Awaited<ReturnType<typeof runScenario>>;

function named(run: Run): ResourceState[] {
  return [
    ...Object.values(run.saved.resources),
    ...supersededResourcesOf(run.saved).map((e) => e.state),
  ];
}

function brokenReads(run: Run): string[] {
  const records = named(run);
  const namedIds = new Set(records.map((r) => r.physicalId));
  const out: string[] = [];
  for (const record of records) {
    if (!NEW_IDS.has(record.physicalId) || !run.live.has(record.physicalId)) continue;
    for (const dep of record.dependencies ?? []) {
      const read = NEW_COPY[dep];
      if (read === undefined) continue;
      if (!run.live.has(read) || !namedIds.has(read)) out.push(`${record.physicalId} -> ${read}`);
    }
  }
  return out.sort();
}

function untracked(run: Run): string[] {
  const ids = new Set(named(run).map((r) => r.physicalId));
  return [...NEW_IDS].filter((id) => run.live.has(id) && !ids.has(id)).sort();
}

const HOWS: ReadonlyArray<NonNullable<Scenario['targetReadsReplaced']>> = [
  'delete-first',
  'renamed',
  'readopt',
];

/** Oldest first; `RA` is the revert that keeps a renamed `A`'s two steps apart. */
const LAYOUTS: Record<string, readonly (readonly string[])[] | undefined> = {
  'one segment': undefined,
  'T newer': [['RA', 'A'], ['T']],
  'T newer, one between': [['RA', 'A'], [], ['T']],
};

function runsOf(layout: readonly (readonly string[])[] | undefined): (number | undefined)[] {
  if (layout === undefined) return [undefined];
  return [undefined, ...Array.from({ length: layout.length - 1 }, (_, i) => i + 1)];
}

describe('no kept copy reads a new copy an older segment deleted (#9400)', () => {
  let cases = 0;
  let split = 0;
  for (const how of HOWS) {
    for (const unlistable of [false, true]) {
      for (const shape of ['unheld', 'settled'] as const) {
        for (const [layoutName, segments] of Object.entries(LAYOUTS)) {
          for (const rerunAfter of runsOf(segments)) {
            cases++;
            if (segments !== undefined) split++;
            const runName = rerunAfter === undefined ? 'one run' : `re-run after ${rerunAfter}`;
            it(`${how} A, ${unlistable ? 'unlistable' : 'listable'}, L ${shape}, ${layoutName}, ${runName}`, async () => {
              const run = await runScenario({
                arm: 'create',
                source: 'loaded',
                shape,
                automatic: false,
                targetReadsReplaced: how,
                unlistableRead: unlistable,
                ...(segments !== undefined && { segments }),
                ...(rerunAfter !== undefined && { rerunAfter }),
              });
              expect(brokenReads(run)).toEqual([]);
              expect(untracked(run)).toEqual([]);
              if (shape === 'settled') expect(run.deleted).toContain('t-new');
              if (shape === 'unheld') expect(run.live.has('t-new')).toBe(true);
            });
          }
        }
      }
    }
  }

  it('covers every arm, listability, shape, layout and run split', () => {
    expect(cases).toBe(HOWS.length * 2 * 2 * (1 + 2 + 3));
    expect(split).toBe(HOWS.length * 2 * 2 * 5);
  });

  it('sees the defect: replays that keep their own kept sets break a read', async () => {
    let broken = 0;
    for (const how of HOWS) {
      for (const unlistable of [false, true]) {
        const run = await runScenario({
          arm: 'create',
          source: 'loaded',
          shape: 'unheld',
          automatic: false,
          targetReadsReplaced: how,
          unlistableRead: unlistable,
          segments: LAYOUTS['T newer'],
          unsharedSegments: true,
        });
        if (brokenReads(run).length > 0) broken++;
      }
    }
    expect(broken).toBeGreaterThanOrEqual(2);
  });
});
