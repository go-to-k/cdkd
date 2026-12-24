/**
 * go-to-k/cdkd#9108: over generated update results, `unsettledReplacedField` names exactly the
 * provider-left names whose recorded value is not the sent one, and the reader only ever answers
 * names the record still marks unsettled.
 */
import { describe, it, expect } from 'vite-plus/test';
import fc from 'fast-check';
import {
  unsettledReplacedField,
  unsettledReplacedKeysOf,
  withoutUnsettledProperties,
  withUnsettledProperties,
} from '../../../src/state/unsettled-properties.js';
import type { ResourceState } from '../../../src/types/state.js';

const NAMES = ['A', 'B', 'C', 'D'] as const;
const value = fc.oneof(
  fc.constant(undefined),
  fc.integer({ min: 0, max: 2 }),
  fc.constantFrom('x', 'y'),
  fc.constantFrom({ p: 1, q: 2 }, { q: 2, p: 1 }, { p: 2 }),
  fc.constantFrom([1, 2], [2, 1])
);
const bag = fc.record({ A: value, B: value, C: value, D: value }, { requiredKeys: [] });
const names = fc.subarray([...NAMES]);

const sortedJson = (v: unknown): string =>
  JSON.stringify(v, (_k, node: unknown) =>
    node !== null && typeof node === 'object' && !Array.isArray(node)
      ? Object.fromEntries(Object.entries(node as object).sort(([a], [b]) => a.localeCompare(b)))
      : node
  ) ?? 'undefined';

describe('unsettledReplacedField over generated results (go-to-k/cdkd#9108)', () => {
  it('names a left name iff the provider left it and the record does not hold the sent value', () => {
    fc.assert(
      fc.property(
        names,
        names,
        fc.boolean(),
        bag,
        bag,
        (left, providerLeft, wasReplaced, sent, recorded) => {
          const result = { wasReplaced, leftUnsettled: providerLeft };
          const field = unsettledReplacedField(left, result, sent, recorded);
          const expected = left
            .filter(
              (n) =>
                !wasReplaced &&
                providerLeft.includes(n) &&
                sortedJson(sent[n as keyof typeof sent]) !==
                  sortedJson(recorded[n as keyof typeof recorded])
            )
            .sort();
          expect(field.unsettledReplacedKeys ?? []).toEqual(expected);
          if (expected.length === 0) expect(field).toEqual({});
        }
      ),
      { numRuns: 500 }
    );
  });

  it('the reader answers only names still unsettled, and the mark clearer drops the field', () => {
    fc.assert(
      fc.property(names, fc.array(fc.oneof(fc.constantFrom(...NAMES), fc.anything())), (marked, raw) => {
        const record = {
          physicalId: 'p',
          resourceType: 'AWS::X::Y',
          properties: {},
          ...(marked.length > 0 && { unsettledProperties: marked }),
          unsettledReplacedKeys: raw,
        } as unknown as ResourceState;
        const read = unsettledReplacedKeysOf(record);
        for (const n of read) expect(marked).toContain(n);
        for (const n of raw) if (typeof n === 'string' && marked.includes(n as never)) expect(read.has(n)).toBe(true);
        expect(withoutUnsettledProperties(record)).not.toHaveProperty('unsettledReplacedKeys');
        // Re-marking a name never revives a dropped entry.
        expect(unsettledReplacedKeysOf(withUnsettledProperties(withoutUnsettledProperties(record), marked)).size).toBe(0);
      }),
      { numRuns: 300 }
    );
  });

  it('a stale entry an older binary left beside a settled name never returns with a new mark', () => {
    fc.assert(
      fc.property(names, names, names, (marked, stale, added) => {
        const record = {
          physicalId: 'p',
          resourceType: 'AWS::X::Y',
          properties: {},
          ...(marked.length > 0 && { unsettledProperties: marked }),
          unsettledReplacedKeys: [...marked, ...stale],
        } as unknown as ResourceState;
        const after = unsettledReplacedKeysOf(withUnsettledProperties(record, added));
        expect([...after].sort()).toEqual([...marked].sort());
      }),
      { numRuns: 300 }
    );
  });

  it('a malformed field reads as none', () => {
    for (const bad of [undefined, null, 'A', 7, { A: true }]) {
      const record = { unsettledProperties: ['A'], unsettledReplacedKeys: bad };
      expect(unsettledReplacedKeysOf(record).size).toBe(0);
    }
  });
});
