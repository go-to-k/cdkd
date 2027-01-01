import { describe, expect, it } from 'vite-plus/test';
import { parkedReads } from '../../../src/synthesis/parked-reads.js';

describe('what a parked function reads', () => {
  const Mappings = { Red: { a: { v: 'r' } }, Blue: { a: { v: 'b' } } };
  const Conditions = { CRed: { 'Fn::Equals': [{ Ref: 'P' }, 'x'] } };
  const of = (entry: unknown): string => parkedReads(JSON.stringify(entry), { Conditions, Mappings }, new Map([['P', 'value-of-p']]));
  const lookup = (map: unknown) => ({ 'Fn::FindInMap': [map, 'a', 'v'] });
  const parked = (name: string, args: unknown) => ['path', { CdkdFn: name, args }];

  it.each([
    ['a loop variable', '${N}'],
    ['a stripped loop variable', '&{N}'],
    ['part of a name', 'Bl${N}'],
    ['a function', { 'Fn::Sub': '${N}' }],
  ])('counts every mapping for a map named by %s, also beside a literal one', (_name, map) => {
    expect(of(lookup(map))).toContain('Blue');
    expect(of([lookup('Red'), lookup(map)])).toContain('Blue');
    expect(of([lookup(map), lookup('Red')])).toContain('Blue');
    expect(of(parked('Fn::FindInMap', [map, 'a', 'v']))).toContain('Blue');
  });

  it('counts only the mapping a literal names', () => {
    expect(of([lookup('Red'), 'x'])).not.toContain('Blue');
    expect(of(parked('Fn::FindInMap', ['Red', 'a', 'v']))).not.toContain('Blue');
  });

  it('counts every condition for one a loop variable names, with what it reads', () => {
    const entries = [{ 'Fn::If': ['C${N}', 1, 2] }, { Condition: 'C&{N}' }, parked('Fn::If', ['${N}', 1, 2])];
    for (const entry of entries) expect(of(entry)).toContain('value-of-p');
    expect(of({ 'Fn::If': ['Other', '${N}', 2] })).not.toContain('value-of-p');
  });
});
