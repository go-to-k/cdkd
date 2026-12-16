import { describe, expect, it } from 'vite-plus/test';
import { pairCompletedBaseline, seedMissingContainer } from '../../../src/cli/commands/drift/accept-seed.js';

// go-to-k/cdkd#8439: `--accept` seeds a container the stored baseline lacks
// from the baseline the pair rule completed, before writing an accepted member.

describe('seedMissingContainer', () => {
  const completed = { A: { B: { x: 1, y: 2 } } };

  it('copies the first missing container on the path', () => {
    const target: Record<string, unknown> = { A: {} };
    seedMissingContainer(target, completed, 'A.B.x');
    expect(target).toEqual({ A: { B: { x: 1, y: 2 } } });
    expect((target['A'] as Record<string, unknown>)['B']).not.toBe(completed.A.B);
  });

  it('leaves a held container alone, malformed or not', () => {
    const held: Record<string, unknown> = { A: { B: { x: 9 } } };
    seedMissingContainer(held, completed, 'A.B.x');
    expect(held).toEqual({ A: { B: { x: 9 } } });
    const malformed: Record<string, unknown> = { A: { B: 'text' } };
    seedMissingContainer(malformed, completed, 'A.B.x');
    expect(malformed).toEqual({ A: { B: 'text' } });
  });

  it('seeds nothing for a top-level path or a container the completed baseline lacks', () => {
    const target: Record<string, unknown> = {};
    seedMissingContainer(target, completed, 'Top');
    seedMissingContainer(target, completed, 'C.D');
    expect(target).toEqual({});
  });
});

describe('pairCompletedBaseline', () => {
  const stored = { A: {} };
  it('answers undefined without a pair rule, when it changes nothing, or when it throws', async () => {
    expect(await pairCompletedBaseline({}, 'T', stored, {}, {})).toBeUndefined();
    expect(
      await pairCompletedBaseline(
        { canonicalizeDriftPair: async (_t, baseline, aws) => ({ baseline, aws }) },
        'T',
        stored,
        {},
        {}
      )
    ).toBeUndefined();
    expect(
      await pairCompletedBaseline(
        {
          canonicalizeDriftPair: async () => {
            throw new Error('x');
          },
        },
        'T',
        stored,
        {},
        {}
      )
    ).toBeUndefined();
  });

  it('answers the completed baseline', async () => {
    const completed = { A: { B: 1 } };
    expect(
      await pairCompletedBaseline(
        { canonicalizeDriftPair: async (_t, _b, aws) => ({ baseline: completed, aws }) },
        'T',
        stored,
        {},
        {}
      )
    ).toBe(completed);
  });
});
