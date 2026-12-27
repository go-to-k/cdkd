/**
 * Over every reversal arm of `A` (delete-first, renamed, re-adopt; listable or not), whether `T`
 * is kept, and every way the journal splits `T` and `A` into segments (one segment, two, two with
 * an unrelated one between) and runs them (one run, or a re-run after each segment boundary):
 * no copy the failed deploy made that state or the list still names reads a new copy the rollback
 * deleted, and no new copy is left live without a name. The same holds for `T` left in state by
 * every skip arm a segment still pops after.
 */
import { describe, it, expect, vi } from 'vite-plus/test';
import { supersededResourcesOf } from '../../../src/deployment/superseded-resources.js';
import type { ResourceState } from '../../../src/types/state.js';
import { runScenario, TARGET_SKIPS, type Scenario } from './_listed-copy-readers-driver.js';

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

const oneSegment = new Map<string, Promise<boolean>>();
/**
 * The one-segment verdict: a re-adopt whose new copy cannot be listed fails while a kept copy reads
 * it (`replay-revert.ts`), keeping the journal that alone names the surviving old copy.
 */
function failsInOneSegment(
  how: NonNullable<Scenario['targetReadsReplaced']>,
  unlistable: boolean,
  shape: Scenario['shape']
): Promise<boolean> {
  const key = `${how} ${unlistable} ${shape}`;
  let verdict = oneSegment.get(key);
  if (verdict === undefined) {
    verdict = runScenario({
      arm: 'create',
      source: 'loaded',
      shape,
      automatic: false,
      targetReadsReplaced: how,
      unlistableRead: unlistable,
    }).then((run) => run.result.failures > 0);
    oneSegment.set(key, verdict);
  }
  return verdict;
}

describe('no kept copy reads a new copy an older segment deleted (#9400)', () => {
  let cases = 0;
  let split = 0;
  for (const how of HOWS) {
    for (const unlistable of [false, true]) {
      for (const shape of ['unheld', 'settled'] as const) {
        for (const [layoutName, segments] of Object.entries(LAYOUTS)) {
          {
            cases++;
            if (segments !== undefined) split++;
            it(`${how} A, ${unlistable ? 'unlistable' : 'listable'}, L ${shape}, ${layoutName}`, async () => {
              const run = await runScenario({
                arm: 'create',
                source: 'loaded',
                shape,
                automatic: false,
                targetReadsReplaced: how,
                unlistableRead: unlistable,
                ...(segments !== undefined && { segments }),
              });
              expect(brokenReads(run)).toEqual([]);
              expect(untracked(run)).toEqual([]);
              if (shape === 'settled') expect(run.deleted).toContain('t-new');
              if (shape === 'unheld') expect(run.live.has('t-new')).toBe(true);
              // Splitting the journal never fails where one segment does not, or the reverse.
              expect(run.result.failures > 0).toBe(await failsInOneSegment(how, unlistable, shape));
              if (shape === 'settled') expect(run.result.failures).toBe(0);
            });
          }
        }
      }
    }
  }

  it('fails in one segment only where a re-adopt cannot list the new copy a kept copy reads', async () => {
    const failing: string[] = [];
    for (const how of HOWS) {
      for (const unlistable of [false, true]) {
        for (const shape of ['unheld', 'settled'] as const) {
          if (await failsInOneSegment(how, unlistable, shape)) failing.push(`${how} ${unlistable} ${shape}`);
        }
      }
    }
    expect(failing).toEqual(['readopt true unheld']);
  });

  it('covers every arm, listability, shape and layout', () => {
    expect(cases).toBe(HOWS.length * 2 * 2 * 3);
    expect(split).toBe(HOWS.length * 2 * 2 * 2);
  });

  it('sees the defect: replays not told the newer ids break a read', async () => {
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

describe('no record a newer segment skipped reads a new copy an older segment deleted (#9400)', () => {
  let cases = 0;
  const layouts = Object.entries(LAYOUTS).filter(([, segments]) => segments !== undefined);
  for (const skip of TARGET_SKIPS) {
    for (const how of HOWS) {
      for (const [layoutName, segments] of layouts) {
        {
          cases++;
          it(`T skipped (${skip}), ${how} A, ${layoutName}`, async () => {
            const run = await runScenario({
              arm: 'create',
              source: 'loaded',
              shape: 'settled',
              automatic: false,
              targetReadsReplaced: how,
              targetSkip: skip,
              segments: segments!,
            });
            expect(run.result.failures).toBe(0);
            const namedIds = new Set(named(run).map((r) => r.physicalId));
            if (skip === 'gone') {
              expect(run.deleted).toContain('a-new');
            } else {
              expect(run.state['T']).toBeDefined();
              expect(run.live.has('a-new') && namedIds.has('a-new')).toBe(true);
            }
          });
        }
      }
    }
  }

  it('covers every skip arm, A arm and layout', () => {
    expect(cases).toBe(TARGET_SKIPS.length * HOWS.length * 2);
  });

  it('sees the defect: replays not told the newer ids delete the copy a skipped record reads', async () => {
    let broken = 0;
    for (const skip of TARGET_SKIPS.filter((s) => s !== 'gone')) {
      for (const how of HOWS) {
        const run = await runScenario({
          arm: 'create',
          source: 'loaded',
          shape: 'settled',
          automatic: false,
          targetReadsReplaced: how,
          targetSkip: skip,
          segments: LAYOUTS['T newer']!,
          unsharedSegments: true,
        });
        if (!run.live.has('a-new')) broken++;
      }
    }
    expect(broken).toBe((TARGET_SKIPS.length - 1) * HOWS.length);
  });
});

describe('an older segment that replays T again (#9400)', () => {
  let cases = 0;
  for (const variant of ['kept', 'skipped'] as const) {
    for (const how of HOWS) {
      cases++;
      it(`lets A go once it reverts T onto its own record: T ${variant} by the newer segment, ${how} A`, async () => {
        const run = await runScenario({
          arm: 'create',
          source: 'loaded',
          shape: variant === 'kept' ? 'unheld' : 'settled',
          automatic: false,
          targetReadsReplaced: how,
          segments: LAYOUTS['T newer']!,
          olderTargetUpdate: true,
          ...(variant === 'skipped' && { targetSkip: 'absent-baseline' as const }),
        });
        expect(run.result.failures).toBe(0);
        expect(run.state['T']?.properties).toEqual({ DisplayName: 't-older' });
        expect(run.deleted).toContain('a-new');
        expect(untracked(run)).toEqual([]);
      });
      for (const mismatch of ['create', 'replace', 'stale'] as const) {
      cases++;
      it(`still counts T when its older op is a ${mismatch} mismatch: T ${variant} by the newer segment, ${how} A`, async () => {
        const run = await runScenario({
          arm: 'create',
          source: 'loaded',
          shape: variant === 'kept' ? 'unheld' : 'settled',
          automatic: false,
          targetReadsReplaced: how,
          segments: LAYOUTS['T newer']!,
          olderTargetMismatch: mismatch,
          ...(variant === 'skipped' && { targetSkip: 'absent-baseline' as const }),
        });
        // #9440: a stale in-place update refuses, keeping the journal; the others are skips.
        expect(run.result.failures > 0).toBe(mismatch === 'stale');
        expect(run.live.has('a-new')).toBe(true);
        expect(run.state['T']?.physicalId).toBe('t-new');
      });
      }
    }
  }

  it('covers both ways T stays, every older op on T and every A arm', () => {
    expect(cases).toBe(2 * HOWS.length * 4);
  });
});

/**
 * The derived rule's false positive: a record a newer segment's deploy wrote and its rollback
 * restored cleanly still counts as a reader. The outcome must be the safe one.
 */
describe('a newer record restored cleanly still holds A, safely (#9400)', () => {
  for (const how of HOWS) {
    for (const unlistable of [false, true]) {
      it(`${how} A, ${unlistable ? 'unlistable' : 'listable'}`, async () => {
        const run = await runScenario({
          arm: 'create',
          source: 'loaded',
          shape: 'settled',
          automatic: false,
          targetReadsReplaced: how,
          unlistableRead: unlistable,
          targetSkip: 'restored',
          segments: LAYOUTS['T newer']!,
        });
        expect(run.state['T']?.properties).toEqual({ DisplayName: 't-before' });
        expect(run.live.has('a-new')).toBe(true);
        expect(untracked(run)).toEqual([]);
        expect(run.result.failures > 0).toBe(await failsInOneSegment(how, unlistable, 'unheld'));
        if (how === 'delete-first') {
          expect(run.state['A']?.physicalId).toBe('a-new');
          expect(run.warnings).toContainEqual(
            expect.stringContaining('not reversing the replacement of A: T, which this rollback keeps in state')
          );
        }
      });
    }
  }
});
