/**
 * Over every reversal arm of `A` (delete-first, renamed, re-adopt; listable or not), every way a
 * newer segment leaves `T` (reading `A`) in state or deletes it, and every split of the journal:
 * an older segment that would act on what `T` reads is refused before it runs, one
 * whose op on `T` puts it back runs, and one nothing newer reads replays as one segment would.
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
const LAYOUTS: Record<string, readonly (readonly string[])[]> = {
  'T newer': [['RA', 'A'], ['T']],
  'T newer, one between': [['RA', 'A'], [], ['T']],
};

const oneSegment = new Map<string, Promise<boolean>>();
/** The one-segment verdict, which no newer segment changes. */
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

/** A, the renamed A's reader RA, and T when the older op on T is a replacement T's record meets. */
const heldOf = (how: string, mismatch?: string): string[] => [
  'A',
  ...(how === 'renamed' ? ['RA'] : []),
  ...(mismatch === 'replace' ? ['T'] : []),
];

/** The older segment finished with A held: A untouched on its new copy, nothing held sent. */
function expectRefused(run: Run, held: readonly string[]): void {
  expect(run.refusal).toBeUndefined();
  expect(run.held?.held.has('A')).toBe(true);
  expect([...run.held!.held].sort()).toEqual([...held].sort());
  expect(run.touched.filter((id) => run.held!.held.has(id))).toEqual([]);
  expect(run.live.has('a-new')).toBe(true);
  expect(run.state['A']?.physicalId).toBe('a-new');
}

describe('a record a newer segment left in state stops an older segment that would delete what it reads (#9400)', () => {
  let cases = 0;
  for (const how of HOWS) {
    for (const unlistable of [false, true]) {
      for (const shape of ['unheld', 'settled'] as const) {
        for (const [layoutName, segments] of Object.entries(LAYOUTS)) {
          cases++;
          it(`${how} A, ${unlistable ? 'unlistable' : 'listable'}, L ${shape}, ${layoutName}`, async () => {
            const run = await runScenario({
              arm: 'create',
              source: 'loaded',
              shape,
              automatic: false,
              targetReadsReplaced: how,
              unlistableRead: unlistable,
              segments,
            });
            if (shape === 'unheld') {
              // T kept for L stays on the newer deploy's copy, reading A.
              expectRefused(run, heldOf(how));
              expect(run.live.has('t-new')).toBe(true);
            } else {
              // T deleted with the newer segment: nothing newer reads A, so the replay runs as one
              // segment would.
              expect(run.refusal).toBeUndefined();
              expect(run.held).toBeUndefined();
              expect(run.deleted).toContain('t-new');
              expect(brokenReads(run)).toEqual([]);
              expect(untracked(run)).toEqual([]);
              expect(run.result.failures > 0).toBe(await failsInOneSegment(how, unlistable, shape));
            }
          });
        }
      }
    }
  }

  it('covers every arm, listability, shape and layout', () => {
    expect(cases).toBe(HOWS.length * 2 * 2 * 2);
  });

  it('sees the defect: without the pre-flight a read breaks', async () => {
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
          segments: LAYOUTS['T newer']!,
          unsharedSegments: true,
        });
        if (brokenReads(run).length > 0) broken++;
      }
    }
    expect(broken).toBeGreaterThanOrEqual(2);
  });
});

describe('every way a newer segment leaves T in state stops the older segment (#9400)', () => {
  let cases = 0;
  for (const skip of [...TARGET_SKIPS, 'restored' as const]) {
    for (const how of HOWS) {
      for (const [layoutName, segments] of Object.entries(LAYOUTS)) {
        cases++;
        it(`T ${skip}, ${how} A, ${layoutName}`, async () => {
          const run = await runScenario({
            arm: 'create',
            source: 'loaded',
            shape: 'settled',
            automatic: false,
            targetReadsReplaced: how,
            targetSkip: skip,
            segments,
          });
          if (skip === 'gone') {
            expect(run.refusal).toBeUndefined();
            expect(run.held).toBeUndefined();
            expect(run.deleted).toContain('a-new');
          } else {
            expect(run.state['T']).toBeDefined();
            expectRefused(run, heldOf(how));
          }
        });
      }
    }
  }

  it('covers every way T stays, every A arm and layout', () => {
    expect(cases).toBe((TARGET_SKIPS.length + 1) * HOWS.length * 2);
  });
});

describe('an older segment that replays T again (#9400)', () => {
  let cases = 0;
  for (const variant of ['kept', 'skipped'] as const) {
    for (const how of HOWS) {
      const base: Scenario = {
        arm: 'create',
        source: 'loaded',
        shape: variant === 'kept' ? 'unheld' : 'settled',
        automatic: false,
        targetReadsReplaced: how,
        segments: LAYOUTS['T newer']!,
        ...(variant === 'skipped' && { targetSkip: 'absent-baseline' as const }),
      };
      cases++;
      it(`runs when its op reverts T in place: T ${variant} by the newer segment, ${how} A`, async () => {
        const run = await runScenario({ ...base, olderTargetUpdate: true });
        expect(run.refusal).toBeUndefined();
        expect(run.held).toBeUndefined();
        expect(run.state['T']?.properties).toEqual({ DisplayName: 't-older' });
      });
      for (const mismatch of ['create', 'replace', 'stale'] as const) {
        cases++;
        it(`refuses when its op is a ${mismatch} mismatch: T ${variant} by the newer segment, ${how} A`, async () => {
          const run = await runScenario({ ...base, olderTargetMismatch: mismatch });
          expectRefused(run, heldOf(how, mismatch));
          expect(run.state['T']?.physicalId).toBe('t-new');
        });
      }
    }
  }

  it('covers both ways T stays, every older op on T and every A arm', () => {
    expect(cases).toBe(2 * HOWS.length * 4);
  });
});
