/**
 * Every reading of a nested stack row's `Parameters` is what the deploy passes under some verdict
 * of the conditions it has none for, and each such verdict has its reading.
 */
import { describe, expect, it, vi } from 'vite-plus/test';

vi.mock('../../../src/utils/logger.js', async () =>
  (await import('./_held-reference-doubles.js')).loggerModule()
);

import { IntrinsicFunctionResolver } from '../../../src/deployment/intrinsic-function-resolver.js';
import {
  nestedRowParameterReadings,
  UNKNOWN_PASSED,
} from '../../../src/deployment/secret-redaction/nested-row-parameters.js';

const NO = { Ref: 'AWS::NoValue' };
const KEY = '/app/key';
const ifOf = (c: string, t: unknown, f: unknown) => ({ 'Fn::If': [c, t, f] });

const VALUES: unknown[] = [
  KEY,
  7,
  { Ref: 'K' },
  '{{resolve:ssm:/app/x}}',
  ifOf('A', KEY, NO),
  ifOf('B', ifOf('A', 'x', NO), KEY),
];
const MAPS: unknown[] = [{}, ...VALUES.flatMap((v) => [{ P: v }, { P: v, S: 'plain' }])];
const BLOCKS: unknown[] = [
  undefined,
  NO,
  ...MAPS,
  ...MAPS.flatMap((m) => [ifOf('A', m, NO), ifOf('A', m, { S: 'other' })]),
  ifOf('A', ifOf('B', { P: KEY }, NO), { S: 'x' }),
  ifOf('B', { P: { Ref: 'K' } }, ifOf('A', { P: 'y' }, NO)),
];
const VERDICTS = [true, false, undefined] as const;

const resolver = new IntrinsicFunctionResolver('us-east-1', { quiet: true });

async function passed(block: unknown, conditions: Record<string, boolean>): Promise<string> {
  if (block === undefined) return '{}';
  // The oracle reads no Parameter Store: a reference stands for what only the deploy resolves.
  const text = JSON.stringify(block).replaceAll('{{resolve:ssm:/app/x}}', 'DYNAMIC');
  const resolved = (await resolver.resolve(JSON.parse(text), {
    template: { Resources: {} },
    resources: {},
    parameters: { K: 'from-k' },
    conditions,
    skipDynamicReferences: true,
  } as never)) as Record<string, unknown> | undefined;
  const out: Record<string, unknown> = {};
  for (const [name, value] of Object.entries(resolved ?? {})) {
    if (value === undefined) continue;
    out[name] = value === 'from-k' || value === 'DYNAMIC' ? '?' : value;
  }
  return JSON.stringify(out, Object.keys(out).sort());
}

const shown = (reading: Readonly<Record<string, unknown>>): string => {
  const out: Record<string, unknown> = {};
  for (const [name, value] of Object.entries(reading)) {
    out[name] = value === UNKNOWN_PASSED ? '?' : value;
  }
  return JSON.stringify(out, Object.keys(out).sort());
};

const cases = BLOCKS.flatMap((block) =>
  VERDICTS.flatMap((a) => VERDICTS.map((b) => ({ block, a, b })))
);

describe('nestedRowParameterReadings', () => {
  it('covers a floor of shapes', () => {
    expect(cases.length).toBeGreaterThan(300);
  });

  it.each(cases)('$block under A=$a, B=$b', async ({ block, a, b }) => {
    const taken: Record<string, boolean> = {};
    if (a !== undefined) taken['A'] = a;
    if (b !== undefined) taken['B'] = b;
    const readings = nestedRowParameterReadings(block, taken);
    expect(readings).toBeDefined();
    const expected = new Set<string>();
    for (const av of a === undefined ? [true, false] : [a]) {
      for (const bv of b === undefined ? [true, false] : [b]) {
        expected.add(await passed(block, { A: av, B: bv }));
      }
    }
    expect(new Set(readings!.map(shown))).toEqual(expected);
  });

  it('reads no name from a block only the resolver can split', () => {
    expect(nestedRowParameterReadings({ 'Fn::Select': [0, [{ P: KEY }]] }, {})).toBeUndefined();
  });

  it('reads the taken branch when only an untaken one needs the resolver', () => {
    const block = ifOf('A', { P: KEY }, { 'Fn::Select': [0, [{ S: 'x' }]] });
    expect(nestedRowParameterReadings(block, { A: true })?.map(shown)).toEqual([
      JSON.stringify({ P: KEY }),
    ]);
    expect(nestedRowParameterReadings(block, {})).toBeUndefined();
    const none = ifOf('A', NO, { 'Fn::Select': [0, [{ P: KEY }]] });
    expect(nestedRowParameterReadings(none, { A: true })).toEqual([{}]);
    const inner = ifOf('B', ifOf('A', { P: KEY }, { 'Fn::Select': [0, [{ S: 'x' }]] }), NO);
    expect(nestedRowParameterReadings(inner, { A: true })?.map(shown).sort()).toEqual(
      [JSON.stringify({}), JSON.stringify({ P: KEY })].sort()
    );
  });
});
