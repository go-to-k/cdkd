/**
 * The restore rewrites a string only where it holds a transient value: every other node of an
 * expanded template comes back as it was (go-to-k/cdkd#9574).
 *
 * Replay a failure with the `{ seed, path, endOnFailure: true }` fast-check prints, pasted into
 * the `fc.assert` parameters below.
 */
import { describe, it, expect } from 'vite-plus/test';
import fc from 'fast-check';
import {
  numberSentinel,
  restoreTransientValues,
  stringSentinel,
  type TransientValue,
} from '../../../src/synthesis/transient-stack-values.js';

const NAME = 'cdkd-macro-expand-eea8ffb4-3580-42';
const TOKEN = '0123456789abcdef';
const VALUES: TransientValue[] = [
  { sentinel: stringSentinel(TOKEN, '0'), ref: 'Text' },
  { sentinel: numberSentinel(TOKEN, 1), ref: 'Count' },
];
const TRANSIENT = [
  { text: VALUES[0]!.sentinel, ref: 'Text' },
  { text: VALUES[1]!.sentinel, ref: 'Count' },
  { text: NAME, ref: 'AWS::StackName' },
];

const plain = fc.oneof(
  fc.constantFrom('', ' ', '0', ',', '${A}', '{}', '[]', 'AWS::StackName'),
  fc.string({ maxLength: 12 })
);
const scalar = fc.oneof(plain, fc.integer({ min: -999, max: 999 }), fc.boolean(), fc.constant(null));
const key = fc.oneof(
  fc.constantFrom('', '__proto__', 'Ref', 'Fn::Join', 'Fn::Split', 'Fn::Equals', 'Fn::Sub'),
  fc.string({ maxLength: 12 })
);
const node = fc.letrec<{ node: unknown }>((tie) => ({
  node: fc.oneof(
    { maxDepth: 5, withCrossShrink: true },
    scalar,
    fc.array(tie('node'), { maxLength: 4 }),
    fc.dictionary(key, tie('node'), { maxKeys: 3, noNullPrototype: true }),
    fc.tuple(plain, fc.array(tie('node'), { maxLength: 4 })).map((args) => ({ 'Fn::Join': args }))
  ),
})).node;
const section = fc.constantFrom('Conditions', 'Mappings', 'Resources', 'Outputs', 'Rules');

/** What a restored string reads as once each reference is replaced by its transient text. */
function asText(value: unknown): unknown {
  if (value === null || typeof value !== 'object') return value;
  const record = value as { Ref?: string; 'Fn::Join'?: [unknown, unknown[]] };
  if (record.Ref !== undefined) return TRANSIENT.find(({ ref }) => ref === record.Ref)?.text;
  const [delimiter, parts] = record['Fn::Join']!;
  expect(delimiter).toBe('');
  return parts.map(asText).join('');
}

describe('restoreTransientValues leaves what the expansion did not write', () => {
  it('returns a template without a transient value unchanged', () => {
    fc.assert(
      fc.property(fc.dictionary(section, node, { noNullPrototype: true }), (template) => {
        const before = JSON.stringify(template);
        expect(JSON.stringify(restoreTransientValues(template, NAME, VALUES))).toBe(before);
      }),
      {
        numRuns: 1000,
        examples: [
          [{ Outputs: { O: { Value: { 'Fn::Join': ['', ['a', { Ref: 'Q' }]] } } } }],
          [JSON.parse('{"Resources":{"R":{"__proto__":{"a":""}}}}') as Record<string, unknown>],
        ],
      }
    );
  });

  it('keeps every plain string beside one it restores', () => {
    const piece = fc.oneof(plain, fc.constantFrom(...TRANSIENT.map(({ text }) => text)));
    fc.assert(
      fc.property(fc.array(piece, { maxLength: 5 }), plain, (pieces, beside) => {
        const written = pieces.join('');
        const out = restoreTransientValues(
          { Outputs: { O: { Value: { 'Fn::Join': [beside, [written, beside]] } } } },
          NAME,
          VALUES
        ) as unknown as { Outputs: { O: { Value: { 'Fn::Join': [unknown, unknown[]] } } } };
        const [delimiter, [restored, kept]] = out.Outputs.O.Value['Fn::Join'];
        expect(delimiter).toBe(beside);
        expect(kept).toBe(beside);
        expect(asText(restored)).toBe(written);
        const rewritten = TRANSIENT.some(({ text }) => written.includes(text));
        expect(typeof restored).toBe(rewritten ? 'object' : 'string');
      }),
      { numRuns: 1000 }
    );
  });
});
