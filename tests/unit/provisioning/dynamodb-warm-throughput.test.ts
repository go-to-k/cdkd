import { describe, it, expect } from 'vite-plus/test';

import {
  WARM_THROUGHPUT_MEMBERS,
  coerceWarmThroughput,
  isWarmThroughputDecrease,
  toCfnInteger,
  toFiniteNumber,
} from '../../../src/provisioning/dynamodb-warm-throughput.js';
import { coerceCfnInteger } from '../../../src/provisioning/config-shape.js';

describe('toFiniteNumber (the ONE CFn-numeric rule, issue #1857 PR review)', () => {
  it.each([
    ['a number', 12000, 12000],
    ['a zero', 0, 0],
    ['a negative (AWS decides, not this reader)', -1, -1],
    ['a YAML-borne numeric string', '12000', 12000],
    ['a numeric string with surrounding space', ' 12000 ', 12000],
    ['a decimal string', '0.5', 0.5],
    ['undefined', undefined, undefined],
    ['null', null, undefined],
    ['an empty string', '', undefined],
    ['a whitespace-only string', '   ', undefined],
    ['a non-numeric string', 'twelve', undefined],
    ['an empty array', [], undefined],
    ['a populated array', [1], undefined],
    ['false', false, undefined],
    ['true', true, undefined],
    ['an object (an unresolved intrinsic)', { 'Fn::If': ['c', 1, 2] }, undefined],
    ['NaN', Number.NaN, undefined],
    ['Infinity', Number.POSITIVE_INFINITY, undefined],
  ])('reads %s', (_label, input, expected) => {
    expect(toFiniteNumber(input)).toBe(expected);
  });
});

describe('toCfnInteger (CloudFormation\'s MEASURED Integer grammar, issue #2698)', () => {
  it.each([
    ['a JSON number', 30, 30],
    ['a decimal string', '60', 60],
    ['a signed string', '+30', 30],
    ['a padded string', ' 30 ', 30],
    ['a padded signed string', '\t+30\n', 30],
    ['a leading-zero string (coerceCfnInteger measurement, 007)', '007', 7],
    ['a negative (a caller decides, not this reader)', -1, -1],
    ['a negative string', '-1', -1],
    ['a zero (a caller decides, not this reader)', 0, 0],
    ['a string zero', '0', 0],
  ])('reads %s as the integer CloudFormation reads', (_label, input, expected) => {
    expect(toCfnInteger(input)).toBe(expected);
  });

  it.each([
    ['a hex string', '0x1e', 30],
    ['an exponent string', '1e3', 1000],
    ['a decimal-point string', '30.5', 30.5],
    ['a decimal-point string spelling an integer', '30.0', 30],
    ['an octal string', '0o36', 30],
    ['a binary string', '0b11110', 30],
    ['a non-integer number', 30.5, 30.5],
  ])('REFUSES %s, which Number() would have forwarded as %s', (_label, input, viaNumber) => {
    expect(toCfnInteger(input)).toBeUndefined();
    // Proves `Number()` treats this spelling differently; without it any always-`undefined` reader
    // passes the row.
    expect(toFiniteNumber(input)).toBe(viaNumber);
  });

  it.each([
    ['an empty string (CloudFormation: property ABSENT)', ''],
    ['a whitespace-only string (CloudFormation: property ABSENT)', '   '],
    ['undefined', undefined],
    ['null', null],
    ['a non-numeric string', 'abc'],
    ['true', true],
    ['false', false],
    ['an empty array', []],
    ['an object (an unresolved intrinsic)', { Ref: 'X' }],
    ['NaN', Number.NaN],
    ['Infinity', Number.POSITIVE_INFINITY],
    ['an unsafe integer', 2 ** 53],
    ['an unsafe integer string', '9007199254740993'],
  ])('answers undefined for %s (absent or unusable is the CALLER\'s question)', (_label, input) => {
    expect(toCfnInteger(input)).toBeUndefined();
  });

  it('is coerceCfnInteger plus a trim and nothing else — the two grammars cannot drift', () => {
    const unpadded: unknown[] = [30, '30', '+30', '007', '0x1e', '1e3', '30.5', '', 'abc', null, 0, '0', -1, 30.5];
    for (const input of unpadded) {
      expect(toCfnInteger(input), `unpadded ${JSON.stringify(input)}`).toBe(coerceCfnInteger(input));
    }
    expect(toCfnInteger(' 30 ')).toBe(30);
    expect(coerceCfnInteger(' 30 ')).toBeUndefined();
  });
});

describe('coerceWarmThroughput (issue #1857 / #1808)', () => {
  it('coerces a stringly-typed CFn member to a number', () => {
    expect(coerceWarmThroughput({ ReadUnitsPerSecond: '12000' })).toEqual({
      spec: { ReadUnitsPerSecond: 12000 },
      droppedMembers: [],
    });
  });

  it('produces a wire-identical block for a quoted and an already-numeric value', () => {
    // Compare serialized: a member ORDER difference changes the wire bytes and `toEqual` misses
    // it.
    const quoted = coerceWarmThroughput({
      ReadUnitsPerSecond: '12000',
      WriteUnitsPerSecond: '4000',
    });
    const numeric = coerceWarmThroughput({
      ReadUnitsPerSecond: 12000,
      WriteUnitsPerSecond: 4000,
    });
    expect(JSON.stringify(quoted.spec)).toBe(JSON.stringify(numeric.spec));
    expect(JSON.stringify(quoted.spec)).toBe(
      '{"ReadUnitsPerSecond":12000,"WriteUnitsPerSecond":4000}'
    );
  });

  it('emits members in a fixed order regardless of the template order', () => {
    const reversed = coerceWarmThroughput({
      WriteUnitsPerSecond: 4000,
      ReadUnitsPerSecond: 12000,
    });
    expect(JSON.stringify(reversed.spec)).toBe(
      '{"ReadUnitsPerSecond":12000,"WriteUnitsPerSecond":4000}'
    );
    expect([...WARM_THROUGHPUT_MEMBERS]).toEqual(['ReadUnitsPerSecond', 'WriteUnitsPerSecond']);
  });

  it('drops only the unusable member and NAMES it, sending the usable one', () => {
    expect(
      coerceWarmThroughput({
        ReadUnitsPerSecond: '12000',
        WriteUnitsPerSecond: { Ref: 'Unresolved' },
      })
    ).toEqual({
      spec: { ReadUnitsPerSecond: 12000 },
      droppedMembers: ['WriteUnitsPerSecond'],
    });
  });

  it('refuses the whole block when no member is usable', () => {
    expect(coerceWarmThroughput({ ReadUnitsPerSecond: { Ref: 'Unresolved' } })).toEqual({
      droppedMembers: ['ReadUnitsPerSecond'],
    });
    expect(coerceWarmThroughput('nonsense')).toEqual({ droppedMembers: [] });
    expect(coerceWarmThroughput([12000])).toEqual({ droppedMembers: [] });
    expect(coerceWarmThroughput({})).toEqual({ droppedMembers: [] });
  });

  it('reports an ABSENT member as absent rather than as dropped', () => {
    expect(coerceWarmThroughput({ ReadUnitsPerSecond: 12000 })).toEqual({
      spec: { ReadUnitsPerSecond: 12000 },
      droppedMembers: [],
    });
  });

  it('ignores a non-member key such as the live block`s Status', () => {
    expect(coerceWarmThroughput({ ReadUnitsPerSecond: 12000, Status: 'ACTIVE' })).toEqual({
      spec: { ReadUnitsPerSecond: 12000 },
      droppedMembers: [],
    });
    expect(coerceWarmThroughput({ Status: 'UPDATING' })).toEqual({ droppedMembers: [] });
  });

  it('answers sendability through the ONE predicate — the presence of `spec`', () => {
    expect(coerceWarmThroughput({ ReadUnitsPerSecond: '12000' }).spec).toBeDefined();
    expect(coerceWarmThroughput({ ReadUnitsPerSecond: { Ref: 'X' } }).spec).toBeUndefined();
    expect(coerceWarmThroughput(undefined).spec).toBeUndefined();
  });

  it('refuses a WHITESPACE-only member instead of reading it as zero', () => {
    expect(coerceWarmThroughput({ ReadUnitsPerSecond: '   ' })).toEqual({
      droppedMembers: ['ReadUnitsPerSecond'],
    });
    expect(coerceWarmThroughput({ ReadUnitsPerSecond: '\t\n', WriteUnitsPerSecond: 4000 })).toEqual(
      {
        spec: { WriteUnitsPerSecond: 4000 },
        droppedMembers: ['ReadUnitsPerSecond'],
      }
    );
  });

  it('refuses every other `Number()`-coerces-to-zero shape too', () => {
    for (const value of [null, '', [], false, true, {}]) {
      expect(coerceWarmThroughput({ ReadUnitsPerSecond: value }).spec).toBeUndefined();
    }
    expect(coerceWarmThroughput({ ReadUnitsPerSecond: null }).droppedMembers).toEqual([
      'ReadUnitsPerSecond',
    ]);
    expect(coerceWarmThroughput({ ReadUnitsPerSecond: undefined }).droppedMembers).toEqual([]);
  });

  describe('reads a member through the measured DynamoDB Integer grammar (issue #3135)', () => {
    it.each([
      ['a padded string', ' 7 ', 7],
      ['a trailing-space string', '7 ', 7],
      ['a hex string', '0x9', 9],
      ['an exponent string', '1e1', 10],
      ['a decimal-point string', '6.5', 6.5],
      ['a whole-valued decimal string', '6.0', 6],
      ['a fractional NUMBER', 6.5, 6.5],
    ])('DROPS %s and NAMES the member, never reading it as absent', (_label, value, numberReading) => {
      // Proves the wider reader accepts this spelling, so the case cannot become vacuous.
      expect(toFiniteNumber(value)).toBe(numberReading);

      const coercion = coerceWarmThroughput({
        ReadUnitsPerSecond: value,
        WriteUnitsPerSecond: 4000,
      });
      expect(coercion.spec).toEqual({ WriteUnitsPerSecond: 4000 });
      expect(coercion.droppedMembers).toEqual(['ReadUnitsPerSecond']);
    });

    it('still accepts every spelling CloudFormation accepts: a signed and a zero-padded digit string', () => {
      expect(coerceWarmThroughput({ ReadUnitsPerSecond: '+8', WriteUnitsPerSecond: '010' })).toEqual({
        spec: { ReadUnitsPerSecond: 8, WriteUnitsPerSecond: 10 },
        droppedMembers: [],
      });
    });

    it('refuses the whole block when its only member is a rejected spelling', () => {
      expect(coerceWarmThroughput({ WriteUnitsPerSecond: ' 12000 ' })).toEqual({
        droppedMembers: ['WriteUnitsPerSecond'],
      });
    });
  });
});

describe('isWarmThroughputDecrease (issue #1857 / #1768)', () => {
  it('is a decrease when every declared member is at-or-below live and one is strictly below', () => {
    expect(
      isWarmThroughputDecrease(
        { ReadUnitsPerSecond: 12000, WriteUnitsPerSecond: 4000 },
        { ReadUnitsPerSecond: 20000, WriteUnitsPerSecond: 4000 }
      )
    ).toBe(true);
  });

  it('is NOT a decrease when the value is unchanged', () => {
    expect(
      isWarmThroughputDecrease({ ReadUnitsPerSecond: 12000 }, { ReadUnitsPerSecond: 12000 })
    ).toBe(false);
  });

  it('is NOT a decrease when the value rises — the increase must still be sent', () => {
    expect(
      isWarmThroughputDecrease({ ReadUnitsPerSecond: 20000 }, { ReadUnitsPerSecond: 12000 })
    ).toBe(false);
  });

  it('fails OPEN on a MIXED block: one member down, one up is a real increase', () => {
    expect(
      isWarmThroughputDecrease(
        { ReadUnitsPerSecond: 8000, WriteUnitsPerSecond: 9000 },
        { ReadUnitsPerSecond: 12000, WriteUnitsPerSecond: 4000 }
      )
    ).toBe(false);
  });

  it('considers DECLARED members only — an absent member cannot lower anything', () => {
    expect(
      isWarmThroughputDecrease(
        { ReadUnitsPerSecond: 8000 },
        { ReadUnitsPerSecond: 12000, WriteUnitsPerSecond: 4000 }
      )
    ).toBe(true);
  });

  it('fails OPEN when the live side is absent or has no counterpart', () => {
    expect(isWarmThroughputDecrease({ ReadUnitsPerSecond: 8000 }, undefined)).toBe(false);
    expect(
      isWarmThroughputDecrease({ ReadUnitsPerSecond: 8000 }, { WriteUnitsPerSecond: 4000 })
    ).toBe(false);
  });

  it('fails OPEN when nothing is declared', () => {
    expect(isWarmThroughputDecrease({}, { ReadUnitsPerSecond: 12000 })).toBe(false);
    expect(isWarmThroughputDecrease(undefined, { ReadUnitsPerSecond: 12000 })).toBe(false);
  });
});
