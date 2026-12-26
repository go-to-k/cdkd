/**
 * Every way a rollback deletes a copy the failed deploy made (a created resource, the new copy of a
 * reversal in two steps or in one, a re-adopt's new copy) keeps it while a copy listed in
 * `supersededResources` and held by no record records a dependency on it, whichever way that copy
 * came to be listed, with and without a loaded list and a shared cleanup queue (the shapes
 * `cdkd rollback` and the automatic rollback pass); and deletes it when no listed copy reads it.
 */
import { describe, it, expect, vi } from 'vite-plus/test';
import { supersededResourcesOf } from '../../../src/deployment/superseded-resources.js';
import {
  runScenario,
  targetKept,
  L_NEW,
  SHAPES,
  T_NEW,
  type ListedSource,
  type TargetArm,
} from './_listed-copy-readers-driver.js';

vi.mock('../../../src/deployment/retry.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../src/deployment/retry.js')>();
  return { ...actual, withRetry: vi.fn((fn: () => Promise<unknown>) => fn()) };
});

vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({}),
  setAwsClients: vi.fn(),
  AwsClients: vi.fn(),
}));

const ARMS: readonly TargetArm[] = ['create', 'renamed', 'inline', 'readopt'];
const SOURCES: readonly ListedSource[] = ['loaded', 'recorded', 'residue', 'deferred'];

describe('a listed copy keeps what it reads through the rollback (#9390)', () => {
  let cases = 0;
  for (const arm of ARMS) {
    for (const source of SOURCES) {
      for (const shape of SHAPES[source]) {
        for (const automatic of [false, true]) {
          cases++;
          const reader = shape === 'unheld';
          const name = `${arm} target, ${source} ${shape} copy, ${automatic ? 'automatic' : 'cdkd rollback'}`;
          it(`${name}: ${reader ? 'kept' : 'deleted'}`, async () => {
            const run = await runScenario({ arm, source, shape, automatic });
            const listed = supersededResourcesOf(run.saved).map((e) => e.state.physicalId);
            // The scenario reached the shape it names: L's record is back on its old copy, and T's
            // reversal ran in the steps its arm names.
            expect(run.state['L']?.physicalId).toMatch(/^l-old/);
            expect(run.parts).toEqual(arm === 'renamed' ? ['recreate', 'delete-new'] : ['all']);
            expect(listed.includes(L_NEW)).toBe(shape === 'unheld' || shape === 'credential');
            // Only the re-adopt whose undo save fails counts a failure; T's step never does.
            expect(run.result.failures).toBe(source === 'residue' && shape === 'unheld' ? 1 : 0);
            // T's step itself ran: a reversal's record is back on the old copy.
            if (arm !== 'create') expect(run.state['T']?.physicalId).toMatch(/^t-old/);
            else expect(run.state['T']?.physicalId).toBe(reader ? T_NEW : undefined);
            if (reader) {
              expect(run.deleted).not.toContain(T_NEW);
              expect(targetKept(run)).toBe(true);
              if (arm !== 'create') expect(listed).toContain(T_NEW);
            } else {
              expect(run.deleted).toContain(T_NEW);
              expect(run.live.has(T_NEW)).toBe(false);
            }
          });
        }
      }
    }
  }

  it('covers every arm, source and shape', () => {
    expect(cases).toBe(ARMS.length * 2 * (4 + 2 + 2 + 1));
  });
});
