/**
 * A NoEcho value is cut into log-only pieces only by the delimiters of a `Fn::Split` that reads
 * it. Another parameter's delimiter would mask unrelated text that spells its pieces.
 */
import { describe, it, expect } from 'vite-plus/test';
import { noEchoValueAndSplitPieceBag } from '../../../src/deployment/deploy-engine/masking.js';
import { logOnlyValuesOf } from '../../../src/deployment/secret-redaction/log-only.js';
import { recordNoEchoParameterNeedles } from '../../../src/cli/commands/diff-recursive/naming-judges.js';
import { noEchoParameterTextsOf } from '../../../src/deployment/deploy-engine/noecho/earlier-public-leaves.js';

const splitOf = (value: unknown) => ({ 'Fn::Select': [0, { 'Fn::Split': ['-', value] }] });

const template = (value: unknown) => ({
  Parameters: {
    Name: { Type: 'String', NoEcho: true },
    Count: { Type: 'String', NoEcho: true },
  },
  Resources: { R: { Type: 'AWS::SSM::Parameter', Properties: { Value: splitOf(value) } } },
});

const VALUES = { Name: 'cdkd-noecho-abc123', Count: '07-23' };

/** Every reader of a NoEcho value's split pieces, each answering the pieces it holds. */
const READERS: ReadonlyArray<readonly [string, (t: unknown) => ReadonlySet<string> | undefined]> = [
  ['the deploy bag', (t) => logOnlyValuesOf.get(noEchoValueAndSplitPieceBag(t as never, VALUES))],
  [
    "cdkd diff's naming judge",
    (t) => {
      const pieces = new Map<string, string>();
      recordNoEchoParameterNeedles(t as never, VALUES, new Map(), pieces);
      return logOnlyValuesOf.get(pieces);
    },
  ],
  [
    "the earlier record's public-leaf texts",
    (t) => noEchoParameterTextsOf(t as never, VALUES, new Set(['Name', 'Count'])),
  ],
];

describe('NoEcho split pieces come from the Splits that read each value', () => {
  for (const [reader, piecesOf] of READERS) {
    it(`${reader}: a Split over one parameter does not cut another's value`, () => {
      const pieces = piecesOf(template({ Ref: 'Count' }));
      for (const piece of ['07-23', '07', '23', 'cdkd-noecho-abc123']) {
        expect(pieces?.has(piece)).toBe(true);
      }
      for (const piece of ['cdkd', 'noecho', 'abc123']) expect(pieces?.has(piece)).toBe(false);
    });

    for (const [name, read] of [
      ['a Join of both', { 'Fn::Join': ['', [{ Ref: 'Name' }, { Ref: 'Count' }]] }],
      ['a Sub of both', { 'Fn::Sub': '${Name}${Count}' }],
    ] as const) {
      it(`${reader}: a Split over ${name} cuts each value it reads`, () => {
        const pieces = piecesOf(template(read));
        for (const piece of ['cdkd', 'noecho', 'abc123', '07', '23']) {
          expect(pieces?.has(piece)).toBe(true);
        }
      });
    }
  }
});
