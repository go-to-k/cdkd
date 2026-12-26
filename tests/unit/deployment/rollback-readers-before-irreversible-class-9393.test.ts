/**
 * Over every reversal arm of `T` (and of `A`, which a created `T` reads), a listable or unlistable
 * new copy, and every way a copy reading it stays (listed by a failed delete before or after the
 * target's step, loaded listed, a created resource whose delete fails, a created resource kept for
 * a listed reader): after the rollback no copy the failed deploy made that state or the list still
 * names reads a new copy the rollback deleted, and no new copy is left live without a name.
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

/** The copy of each logical id the failed deploy made. */
const NEW_COPY: Record<string, string> = {
  T: 't-new',
  A: 'a-new',
  L: 'l-new',
  C: 'c-1',
};
const NEW_IDS = new Set(Object.values(NEW_COPY));

type Run = Awaited<ReturnType<typeof runScenario>>;

/** Each named, live copy of the failed deploy reading a new copy that is gone or unnamed. */
function brokenReads(run: Run): string[] {
  const named: ResourceState[] = [
    ...Object.values(run.saved.resources),
    ...supersededResourcesOf(run.saved).map((e) => e.state),
  ];
  const namedIds = new Set(named.map((r) => r.physicalId));
  const out: string[] = [];
  for (const record of named) {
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
  const named = new Set([
    ...Object.values(run.saved.resources).map((r) => r.physicalId),
    ...supersededResourcesOf(run.saved).map((e) => e.state.physicalId),
  ]);
  return [...NEW_IDS].filter((id) => run.live.has(id) && !named.has(id)).sort();
}

type Reader =
  | 'listed-before'
  | 'listed-after'
  | 'deleted-before'
  | 'deleted-after'
  | 'loaded'
  | 'created-fails'
  | 'none';

const READERS: readonly Reader[] = [
  'listed-before',
  'listed-after',
  'deleted-before',
  'deleted-after',
  'loaded',
  'created-fails',
  'none',
];

function targetScenario(
  arm: Scenario['arm'],
  deleteFirst: boolean,
  unlistable: boolean,
  reader: Reader,
  automatic: boolean
): Scenario {
  const base = { arm, automatic, unlistableTarget: unlistable, deleteFirst };
  switch (reader) {
    case 'listed-before':
    case 'listed-after':
      return {
        ...base,
        source: 'recorded',
        shape: 'unheld',
        oldReadsTarget: reader === 'listed-after',
      };
    case 'deleted-before':
    case 'deleted-after':
      return {
        ...base,
        source: 'recorded',
        shape: 'settled',
        oldReadsTarget: reader === 'deleted-after',
      };
    case 'loaded':
      return { ...base, source: 'loaded', shape: 'unheld' };
    case 'created-fails':
      return { ...base, source: 'loaded', shape: 'settled', failingCreatedReader: true };
    case 'none':
      return { ...base, source: 'loaded', shape: 'settled' };
  }
}

const TARGET_ARMS: ReadonlyArray<[Scenario['arm'], boolean]> = [
  ['create', false],
  ['renamed', false],
  ['inline', false],
  ['readopt', false],
  ['inline', true],
  ['renamed', true],
];
const CHAIN_ARMS: ReadonlyArray<NonNullable<Scenario['targetReadsReplaced']>> = [
  'delete-first',
  'renamed',
  'readopt',
];

describe('no copy a rollback keeps reads a new copy it deleted (#9393)', () => {
  let cases = 0;
  let deletedTargets = 0;
  for (const [arm, deleteFirst] of TARGET_ARMS) {
    for (const unlistable of [false, true]) {
      for (const reader of READERS) {
        for (const automatic of [false, true]) {
          cases++;
          const name = `${arm}${deleteFirst ? ' delete-first' : ''} T, ${unlistable ? 'unlistable' : 'listable'}, reader ${reader}, ${automatic ? 'automatic' : 'cdkd rollback'}`;
          it(name, async () => {
            const run = await runScenario(
              targetScenario(arm, deleteFirst, unlistable, reader, automatic)
            );
            expect(brokenReads(run)).toEqual([]);
            expect(untracked(run)).toEqual([]);
            if (run.deleted.includes('t-new')) deletedTargets++;
            // Nothing that could keep a reader: the target's new copy goes.
            if (reader === 'none') expect(run.deleted).toContain('t-new');
          });
        }
      }
    }
  }
  for (const how of CHAIN_ARMS) {
    for (const unlistable of [false, true]) {
      for (const shape of ['unheld', 'settled'] as const) {
        for (const automatic of [false, true]) {
          cases++;
          it(`${how} A read by a created T, ${unlistable ? 'unlistable' : 'listable'}, L ${shape}, ${automatic ? 'automatic' : 'cdkd rollback'}`, async () => {
            const run = await runScenario({
              arm: 'create',
              source: 'loaded',
              shape,
              automatic,
              targetReadsReplaced: how,
              unlistableRead: unlistable,
            });
            expect(brokenReads(run)).toEqual([]);
            expect(untracked(run)).toEqual([]);
            if (shape === 'settled') expect(run.deleted).toEqual(expect.arrayContaining(['t-new']));
          });
        }
      }
    }
  }

  it('covers every arm, listability, reader and shape, and deletes the target where it may', () => {
    expect(cases).toBe(TARGET_ARMS.length * 2 * READERS.length * 2 + CHAIN_ARMS.length * 2 * 2 * 2);
    expect(deletedTargets).toBeGreaterThanOrEqual(TARGET_ARMS.length * 2 * 2);
  });
});
