/**
 * go-to-k/cdkd#8729, class closure: over EVERY (type, property) row of the
 * production `CC_TOP_LEVEL_REMOVALS`, the unnamed-refusal re-send removes a
 * held, undeclared member exactly when its removal is measured as a no-op
 * (`kept-cfn-parity` with a plain Cloud Control `remove`), and never a
 * member whose removal resets it, is refused, or is measured only in another
 * shape. A row added later is decided by the same rule without an edit here.
 */
import { describe, expect, it } from 'vite-plus/test';
import { keptUndeclaredRemovals } from '../../../src/provisioning/cc-kept-undeclared-retry.js';
import {
  CC_TOP_LEVEL_REMOVALS,
  type CcRemovalMeasurement,
} from '../../../src/provisioning/cc-top-level-removals.js';

const rows: Array<[string, string, CcRemovalMeasurement]> = [...CC_TOP_LEVEL_REMOVALS].flatMap(
  ([type, measured]) =>
    Object.entries(measured).map(([property, m]) => [type, property, m] as [string, string, CcRemovalMeasurement])
);

const noOpRemoval = (m: CcRemovalMeasurement): boolean =>
  m.verdict === 'kept-cfn-parity' && m.omitRemoval === undefined && m.onlyWhileValue === undefined;

describe('keptUndeclaredRemovals over the whole ledger (go-to-k/cdkd#8729)', () => {
  it('walks the ledger, both arms populated', () => {
    expect(rows.filter(([, , m]) => noOpRemoval(m)).length).toBeGreaterThan(100);
    expect(rows.filter(([, , m]) => !noOpRemoval(m)).length).toBeGreaterThan(50);
  });

  for (const value of ['v', 1, false, ['x'], { K: 'v' }]) {
    it(`a held ${JSON.stringify(value)}: removed iff its removal is a measured no-op`, () => {
      for (const [type, property, m] of rows) {
        const live = { [property]: value };
        const removed = keptUndeclaredRemovals(type, [], {}, live).map((op) => op.path);
        const expected =
          noOpRemoval(m) && !(m.onlyWhileUndeclared ?? []).includes(property) ? [`/${property}`] : [];
        expect(removed, `${type}.${property}`).toEqual(expected);
      }
    });
  }

  it('never a member the template declares, an op touches, or a sibling condition excludes', () => {
    for (const [type, property, m] of rows) {
      const live = { [property]: 'v' };
      const at = `${type}.${property}`;
      expect(keptUndeclaredRemovals(type, [], { [property]: 'w' }, live), at).toEqual([]);
      for (const path of [`/${property}`, `/${property}/Inner`]) {
        expect(keptUndeclaredRemovals(type, [{ op: 'remove', path }], {}, live), at).toEqual([]);
      }
      for (const sibling of m.onlyWhileUndeclared ?? []) {
        expect(keptUndeclaredRemovals(type, [], { [sibling]: 'x' }, live), at).toEqual([]);
      }
    }
  });
});
