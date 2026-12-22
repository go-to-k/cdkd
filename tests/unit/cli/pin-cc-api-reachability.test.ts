import { describe, it, expect } from 'vite-plus/test';
import { analyzePinCcApiReachability } from '../../../src/cli/commands/pin-cc-api-reachability.js';

const stack = (stackName: string, ...logicalIds: string[]) => ({ stackName, logicalIds });

describe('analyzePinCcApiReachability', () => {
  it('errors on an id present in no stack', () => {
    const r = analyzePinCcApiReachability(['Ghost'], [stack('A', 'X'), stack('B', 'Y')]);
    expect(r.unmatched).toEqual(['Ghost']);
    expect(r.errorMessage).toContain('present in no stack');
    expect(r.errorMessage).toContain('Ghost');
    expect(r.errorMessage).toContain('A, B');
  });

  it('is silent for an id present in every stack', () => {
    const r = analyzePinCcApiReachability(['X'], [stack('A', 'X'), stack('B', 'X')]);
    expect(r.unmatched).toEqual([]);
    expect(r.partial).toEqual([]);
    expect(r.errorMessage).toBe('');
  });

  it('reports a PARTIAL match once, not once per non-matching stack', () => {
    const r = analyzePinCcApiReachability(
      ['X'],
      [stack('A', 'X'), stack('B', 'Y'), stack('C', 'Z'), stack('D', 'W')]
    );
    expect(r.unmatched).toEqual([]);
    expect(r.partial).toHaveLength(1);
    expect(r.partial[0]!.logicalId).toBe('X');
    expect(r.partial[0]!.appliesTo).toEqual(['A']);
    expect(r.partial[0]!.absentFrom).toEqual(['B', 'C', 'D']);
  });

  it('a single-stack deploy still errors on a typo', () => {
    const r = analyzePinCcApiReachability(['Typo'], [stack('Only', 'Real')]);
    expect(r.unmatched).toEqual(['Typo']);
  });

  it('a single-stack deploy reports no partial match', () => {
    const r = analyzePinCcApiReachability(['Real'], [stack('Only', 'Real')]);
    expect(r.partial).toEqual([]);
  });

  it('separates the two shapes when both are present', () => {
    const r = analyzePinCcApiReachability(
      ['X', 'Ghost'],
      [stack('A', 'X'), stack('B', 'Y')]
    );
    expect(r.unmatched).toEqual(['Ghost']);
    expect(r.partial.map((p) => p.logicalId)).toEqual(['X']);
  });

  it('de-duplicates a repeated id so one typo reads as one problem', () => {
    const r = analyzePinCcApiReachability(['Ghost', 'Ghost'], [stack('A', 'X')]);
    expect(r.unmatched).toEqual(['Ghost']);
    expect(r.errorMessage).toContain('named 1 logical id');
  });

  it('reports every unmatched id, not just the first', () => {
    const r = analyzePinCcApiReachability(['G1', 'G2'], [stack('A', 'X')]);
    expect(r.unmatched).toEqual(['G1', 'G2']);
    expect(r.errorMessage).toContain('named 2 logical id');
  });

  it('handles a stack with no resources without treating it as a match', () => {
    const r = analyzePinCcApiReachability(['X'], [stack('A', 'X'), stack('Empty')]);
    expect(r.unmatched).toEqual([]);
    expect(r.partial[0]!.absentFrom).toEqual(['Empty']);
  });
});
