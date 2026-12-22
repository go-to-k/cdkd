import { describe, expect, it } from 'vite-plus/test';
import {
  hasReadableExportSet,
  importableOutputKeys,
  importableOutputs,
} from '../../../src/types/state.js';
import type { StackState } from '../../../src/types/state.js';

type ExportSetView = Pick<StackState, 'outputs' | 'exportNames'>;

function record(outputs: unknown, exportNames?: unknown): ExportSetView {
  return {
    outputs: outputs as StackState['outputs'],
    ...(exportNames !== undefined && { exportNames: exportNames as StackState['exportNames'] }),
  };
}

/** `undefined` is an ordinary record, not damage; it is listed to show it also publishes nothing. */
const UNREADABLE_BAGS: ReadonlyArray<readonly [string, unknown]> = [
  ['null', null],
  ['absent', undefined],
  ['a string', 'abcdef'],
  ['a list', ['a', 'b']],
  ['a number', 5],
  ['a boolean', true],
];

const UNREADABLE_EXPORT_NAMES: ReadonlyArray<readonly [string, unknown]> = [
  ['null', null],
  ['a string', 'abc'],
  ['a number', 5],
  ['an object', { Vpc: true }],
  ['a boolean', true],
];

describe('importableOutputKeys — the `outputs` bag arm (go-to-k/cdkd#3192)', () => {
  for (const [label, bag] of UNREADABLE_BAGS) {
    it(`publishes NOTHING when the bag is ${label}`, () => {
      expect(importableOutputKeys(record(bag))).toEqual([]);
      expect(importableOutputKeys(record(bag, ['Anything']))).toEqual([]);
      expect(importableOutputs(record(bag))).toEqual({});
      expect(importableOutputs(record(bag, ['Anything']))).toEqual({});
    });
  }

  it('is the STRING case that fabricated, so pin what it used to produce', () => {
    const keys = importableOutputKeys(record('abcdef'));
    expect(keys).toEqual([]);
    expect(keys).not.toContain('0');
    expect(Object.keys(importableOutputs(record('abcdef')))).toEqual([]);
  });

  it('FLOOR: a healthy pre-v9 record still publishes every key', () => {
    const bag = { VpcId: 'vpc-1', 'prod:VpcId': 'vpc-1' };
    expect(importableOutputKeys(record(bag)).sort()).toEqual(['VpcId', 'prod:VpcId']);
    expect(importableOutputs(record(bag))).toEqual(bag);
  });

  it('FLOOR: a healthy v9 record still publishes the intersection, and only it', () => {
    const bag = { VpcId: 'vpc-1', 'prod:VpcId': 'vpc-1' };
    expect(importableOutputKeys(record(bag, ['prod:VpcId']))).toEqual(['prod:VpcId']);
    expect(importableOutputs(record(bag, ['prod:VpcId']))).toEqual({ 'prod:VpcId': 'vpc-1' });
    expect(importableOutputKeys(record(bag, ['prod:VpcId', 'Gone']))).toEqual(['prod:VpcId']);
  });

  it('FLOOR: an EMPTY bag and an EMPTY set both still mean "exports nothing"', () => {
    expect(importableOutputKeys(record({}))).toEqual([]);
    expect(importableOutputKeys(record({ A: 1 }, []))).toEqual([]);
    expect(importableOutputs(record({ A: 1 }, []))).toEqual({});
  });
});

describe('importableOutputKeys — the `exportNames` arm (go-to-k/cdkd#3192)', () => {
  for (const [label, names] of UNREADABLE_EXPORT_NAMES) {
    it(`reads ${label} as an EMPTY export set rather than throwing`, () => {
      const bag = { VpcId: 'vpc-1', Topic: 'topic-1' };
      expect(() => importableOutputKeys(record(bag, names))).not.toThrow();
      expect(importableOutputKeys(record(bag, names))).toEqual([]);
      expect(importableOutputs(record(bag, names))).toEqual({});
    });
  }

  it('reads a corrupt set as EMPTY, never as UNKNOWN — the fail-open direction', () => {
    const keys = importableOutputKeys(record({ VpcId: 'vpc-1' }, 'not-an-array'));
    expect(keys).toEqual([]);
    expect(keys, 'a corrupt exportNames fell back to the legacy every-key rule').not.toContain(
      'VpcId'
    );
  });

  it('a set whose EVERY element is a non-string is DAMAGED, not exports-nothing', () => {
    expect(hasReadableExportSet(record({ '0': 'fabricated' }, [0]))).toBe(false);
    expect(hasReadableExportSet(record({ A: 1 }, [null, 5, {}]))).toBe(false);
    expect(importableOutputKeys(record({ '0': 'fabricated' }, [0]))).toEqual([]);
  });

  it('FLOOR: `[]` and a PARTIALLY non-string set both stay READABLE', () => {
    expect(hasReadableExportSet(record({ A: 1 }, []))).toBe(true);
    expect(hasReadableExportSet(record({ '0': 'f', Real: 'v' }, ['Real', 0]))).toBe(true);
    expect(importableOutputKeys(record({ '0': 'f', Real: 'v' }, ['Real', 0]))).toEqual(['Real']);
    expect(hasReadableExportSet(record({ A: 1 }, ['Gone']))).toBe(true);
  });

  it('drops a NON-STRING element instead of coercing it into a key', () => {
    const bag = { '0': 'fabricated', Real: 'value' };
    expect(importableOutputKeys(record(bag, [0, 'Real']))).toEqual(['Real']);
    expect(importableOutputs(record(bag, [0, 'Real']))).toEqual({ Real: 'value' });
  });

  it('FLOOR: the non-string filter is the IDENTITY on a healthy string set', () => {
    const bag = { A: 1, B: 2, C: 3 };
    expect(importableOutputKeys(record(bag, ['C', 'A', 'B']))).toEqual(['C', 'A', 'B']);
  });

  it('FLOOR: a `__proto__` export name still survives the rebuild (#2193 review)', () => {
    const bag = JSON.parse('{"__proto__":"payload","Other":"o"}') as Record<string, unknown>;
    const picked = importableOutputs(record(bag, ['__proto__']));
    expect(Object.keys(picked)).toEqual(['__proto__']);
    expect(Object.getPrototypeOf(picked)).toBeNull();
  });
});

describe('hasReadableExportSet', () => {
  it('answers the question `[]` cannot: damaged versus exports-nothing', () => {
    expect(hasReadableExportSet(record({ A: 1 }, []))).toBe(true);
    expect(hasReadableExportSet(record('abcdef'))).toBe(false);
    expect(hasReadableExportSet(record({ A: 1 }, 'nope'))).toBe(false);
  });

  it('agrees with importableOutputKeys on every shape in both tables', () => {
    expect(UNREADABLE_BAGS.length, 'UNREADABLE_BAGS shrank').toBeGreaterThanOrEqual(5);
    expect(
      UNREADABLE_EXPORT_NAMES.length,
      'UNREADABLE_EXPORT_NAMES shrank'
    ).toBeGreaterThanOrEqual(4);
    for (const [label, bag] of UNREADABLE_BAGS) {
      expect(hasReadableExportSet(record(bag)), `bag ${label}`).toBe(false);
      expect(importableOutputKeys(record(bag)), `bag ${label}`).toEqual([]);
    }
    for (const [label, names] of UNREADABLE_EXPORT_NAMES) {
      expect(hasReadableExportSet(record({ A: 1 }, names)), `exportNames ${label}`).toBe(false);
      expect(importableOutputKeys(record({ A: 1 }, names)), `exportNames ${label}`).toEqual([]);
    }
    expect(hasReadableExportSet(record({ A: 1 }))).toBe(true);
    expect(importableOutputKeys(record({ A: 1 }))).toEqual(['A']);
  });

  it('answers FALSE for an ABSENT bag, which is NOT what hasReadableOutputs says', () => {
    expect(hasReadableExportSet(record(undefined))).toBe(false);
    expect(importableOutputKeys(record(undefined))).toEqual([]);
  });
});
