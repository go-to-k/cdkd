import { describe, expect, it } from 'vite-plus/test';
import { looselyEqual } from '../../../src/analyzer/refactor-pairing.js';

/**
 * go-to-k/cdkd#7389 (recurrence of #6797), as an invariant over the class: a
 * `Fn::Join` / `Fn::Sub` pairs with a recorded string exactly when the string
 * is a value the intrinsic can resolve to. Every combination of literal and
 * intrinsic parts, each resolved to an arbitrary value, must match; changing
 * any ONE literal character must not, whatever the intrinsics resolve to.
 */

const LITERALS = ['arn:', '/*/*/b', '.', '-', '(x)', '$', 'a b', '${Lit}'];
const VALUES = ['', 'aws', 'abc123', '/*/*/c', 'b'];

type Part = { literal: string } | { value: string };

/** Every 1- to 3-part sequence of literals and intrinsics, with their values. */
function partSequences(): Part[][] {
  const single: Part[] = [
    ...LITERALS.map((literal) => ({ literal })),
    ...VALUES.map((value) => ({ value })),
  ];
  const out: Part[][] = single.map((p) => [p]);
  for (const a of single) for (const b of single) out.push([a, b]);
  for (const a of single.slice(0, 4)) for (const b of single) for (const c of single.slice(-3)) out.push([a, b, c]);
  return out;
}

const render = (parts: Part[], delimiter: string): string =>
  parts.map((p) => ('literal' in p ? p.literal : p.value)).join(delimiter);

const asJoin = (parts: Part[], delimiter: string) => ({
  'Fn::Join': [delimiter, parts.map((p, i) => ('literal' in p ? p.literal : { Ref: `R${i}` }))],
});

const asSub = (parts: Part[]) => ({
  'Fn::Sub': parts
    .map((p, i) => ('literal' in p ? p.literal.replace(/\$\{/g, '${!') : `\${R${i}}`))
    .join(''),
});

/** The rendering with ONE literal character changed, or undefined without a literal. */
function mutated(parts: Part[], delimiter: string): string | undefined {
  const i = parts.findIndex((p) => 'literal' in p && p.literal.length > 0);
  if (i < 0) return undefined;
  const changed = parts.map((p, j) =>
    j === i && 'literal' in p ? { literal: `#${p.literal.slice(1)}` } : p
  );
  // Only a change no intrinsic value could absorb proves anything: with an
  // intrinsic part, a value may contain the changed text.
  if (parts.some((p) => 'value' in p)) {
    return render(changed, delimiter).includes('#') && !VALUES.some((v) => v.includes('#'))
      ? render(changed, delimiter)
      : undefined;
  }
  return render(changed, delimiter);
}

describe('looselyEqual over Fn::Join / Fn::Sub literal text (#7389)', () => {
  const sequences = partSequences();

  it('matches every value a Fn::Join can resolve to', () => {
    for (const delimiter of ['', ':', '/']) {
      for (const parts of sequences) {
        expect(looselyEqual(asJoin(parts, delimiter), render(parts, delimiter))).toBe(true);
      }
    }
  });

  it('matches every value a Fn::Sub can resolve to', () => {
    for (const parts of sequences) {
      expect(looselyEqual(asSub(parts), render(parts, ''))).toBe(true);
    }
  });

  it('refuses a string differing in one literal character, for a Fn::Join and a Fn::Sub', () => {
    let refused = 0;
    for (const parts of sequences) {
      if (parts.some((p) => 'value' in p)) continue;
      const wrong = mutated(parts, '');
      if (wrong === undefined || wrong === render(parts, '')) continue;
      expect(looselyEqual(asJoin(parts, ''), wrong)).toBe(false);
      expect(looselyEqual(asSub(parts), wrong)).toBe(false);
      refused++;
    }
    // Floor: the loop must have checked a real population.
    expect(refused).toBeGreaterThan(40);
  });

  it('refuses a string whose literal text differs, whatever the intrinsics resolve to', () => {
    let refused = 0;
    for (const parts of sequences) {
      if (!parts.some((p) => 'value' in p) || !parts.some((p) => 'literal' in p)) continue;
      const wrong = mutated(parts, '/');
      if (wrong === undefined) continue;
      expect(looselyEqual(asJoin(parts, '/'), wrong)).toBe(false);
      refused++;
    }
    expect(refused).toBeGreaterThan(40);
  });

  const base64 = (text: string): string => Buffer.from(text, 'utf8').toString('base64');
  const other = { Ref: 'Elsewhere' };

  // go-to-k/cdkd#9033: an intrinsic that only wraps or selects a readable value.
  it('reads through Fn::Base64 and Fn::If exactly as it reads the value itself', () => {
    let refused = 0;
    for (const parts of sequences) {
      for (const [text, wrongDelimiter] of [
        [asJoin(parts, '/'), '/'],
        [asSub(parts), ''],
      ] as const) {
        const right = render(parts, wrongDelimiter);
        expect(looselyEqual({ 'Fn::Base64': text }, base64(right))).toBe(true);
        expect(looselyEqual({ 'Fn::If': ['C', text, 'zz'] }, right)).toBe(true);
        expect(looselyEqual({ 'Fn::If': ['C', 'zz', text] }, right)).toBe(true);
        expect(looselyEqual({ 'Fn::If': ['C', { K: [text] }, 'zz'] }, { K: [right] })).toBe(true);
        const wrong = mutated(parts, wrongDelimiter);
        if (wrong === undefined || looselyEqual(text, wrong)) continue;
        expect(looselyEqual({ 'Fn::Base64': text }, base64(wrong))).toBe(false);
        expect(looselyEqual({ 'Fn::If': ['C', text, 'zz'] }, wrong)).toBe(false);
        expect(looselyEqual({ 'Fn::If': ['C', { K: [text] }, 'zz'] }, { K: [wrong] })).toBe(false);
        refused++;
      }
    }
    expect(refused).toBeGreaterThan(100);
  });

  it('compares both branches of an Fn::If inside Fn::Base64', () => {
    const value = { 'Fn::Base64': { 'Fn::If': ['C', 'new-a', { 'Fn::Sub': 'new-${X}' }] } };
    expect(looselyEqual(value, base64('new-a'))).toBe(true);
    expect(looselyEqual(value, base64('new-zz'))).toBe(true);
    expect(looselyEqual(value, base64('old'))).toBe(false);
  });

  it('keeps matching what cannot be compared: a masked, unreadable or referenced value', () => {
    expect(looselyEqual({ 'Fn::Base64': 'a' }, '***')).toBe(true);
    expect(looselyEqual({ 'Fn::Base64': 'pw=x' }, base64('pw=***'))).toBe(true);
    expect(looselyEqual({ 'Fn::Base64': 'a' }, 'not base64!')).toBe(true);
    expect(looselyEqual({ 'Fn::Base64': 'a' }, '/w==')).toBe(true);
    expect(looselyEqual({ 'Fn::Base64': other }, base64('anything'))).toBe(true);
    expect(looselyEqual({ 'Fn::Base64': 'x{{resolve:ssm:p}}' }, base64('xsecret'))).toBe(true);
    expect(looselyEqual({ 'Fn::If': ['C', other, 'b'] }, 'anything')).toBe(true);
    expect(looselyEqual({ 'Fn::If': ['C', '{{resolve:ssm:p}}', 'b'] }, 'anything')).toBe(true);
  });
});
