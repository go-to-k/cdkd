/**
 * go-to-k/cdkd#9447 class closure: every read that served a NoEcho value below the needle floor
 * (`subFloorReads`) positions every leaf embedding it, through every embedding intrinsic, and a
 * read not in the set positions nothing. Generated over read kind x embedding shape.
 */
import { describe, it, expect } from 'vite-plus/test';
import {
  crossStackSourceKey,
  noEchoComparison,
  noEchoCoordinatesOf,
  type NoEchoPositionSources,
  subFloorAttributeOwnerKey,
} from '../../../src/deployment/secret-redaction.js';

const READS: readonly (readonly [string, Record<string, unknown>, string?])[] = [
  ['Fn::ImportValue', { 'Fn::ImportValue': 'Tok' }],
  ['Fn::GetStackOutput', { 'Fn::GetStackOutput': { StackName: 'P', OutputName: 'O' } }],
  ['Fn::GetAtt (list)', { 'Fn::GetAtt': ['Cr', 'Token'] }, 'Cr.Token'],
  ['Fn::GetAtt (string)', { 'Fn::GetAtt': 'Cr.Token' }, 'Cr.Token'],
  ['Fn::GetAtt (attribute named by a Ref)', { 'Fn::GetAtt': ['Cr', { Ref: 'AttrName' }] }],
];

type Shape = (read: Record<string, unknown>, dotted?: string) => unknown;
const SHAPES: readonly (readonly [string, Shape])[] = [
  ['bare', (read) => read],
  ['Fn::Join', (read) => ({ 'Fn::Join': ['', ['u:', read, '@h']] })],
  ['Fn::Sub with a variable map', (read) => ({ 'Fn::Sub': ['s-${V}', { V: read }] })],
  ['Fn::Select', (read) => ({ 'Fn::Select': [0, [read, 'x']] })],
  ['Fn::If', (read) => ({ 'Fn::If': ['C', read, 'x'] })],
  ['Fn::Join inside Fn::If', (read) => ({ 'Fn::If': ['C', { 'Fn::Join': ['-', [read]] }, 'x'] })],
];

const sources = (reads: ReadonlySet<string>): NoEchoPositionSources => ({
  parameters: new Set(),
  subFloorReads: reads,
  conditions: { C: true },
});

describe('a sub-floor NoEcho read positions every leaf embedding it (go-to-k/cdkd#9447)', () => {
  for (const [readLabel, read, dotted] of READS) {
    const key = crossStackSourceKey(read) ?? subFloorAttributeOwnerKey('Cr');
    const shapes: (readonly [string, Shape])[] = [...SHAPES];
    if (dotted !== undefined) {
      shapes.push(['Fn::Sub placeholder', () => ({ 'Fn::Sub': `s-\${${dotted}}` })]);
    }
    for (const [shapeLabel, shape] of shapes) {
      it(`${readLabel} through ${shapeLabel}`, () => {
        const template = { Value: shape(read), Other: 'plain', Nested: { Deep: shape(read) } };
        const resolved = { Value: 'u:ab@h', Other: 'plain', Nested: { Deep: 'u:ab@h' } };

        expect(key).toBeDefined();
        expect(noEchoCoordinatesOf(template, resolved, sources(new Set([key])))).toEqual([
          ['Value'],
          ['Nested', 'Deep'],
        ]);
        expect(noEchoCoordinatesOf(template, resolved, sources(new Set(['other'])))).toEqual([]);

        const compared = noEchoComparison({
          sources: sources(new Set([key])),
          values: {},
          minNeedleLength: 4,
        })({ templateProperties: template, desired: resolved, current: resolved });
        expect(compared?.desired).toEqual({ Value: '***', Other: 'plain', Nested: { Deep: '***' } });
        expect([...(compared?.rechecked ?? [])].sort()).toEqual(['Nested', 'Value']);
      });
    }
  }
});
