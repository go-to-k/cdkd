/**
 * go-to-k/cdkd#8241: the moved-attribute lifetimes (`moved-attr-lifetime.ts`,
 * #7673) cover every row of the in-place derived-attribute tables, whose
 * population is the whole spec (`gen-in-place-attr-coverage.ts`: SDK pairs by
 * hand, Cloud Control pairs by rule or its shrink-only `ccBaseline`).
 * `moved-attr-lifetime-7673.test.ts` fails on a row with no verdict.
 *
 * The one in-place table outside those rows is the PREFIX twin,
 * `IN_PLACE_UPDATE_DERIVED_ATTR_PREFIXES`: an open family of attributes, which
 * `derivedAttrRows()` cannot enumerate. Each prefix carries a reviewed verdict
 * here, so a new one fails until someone decides what happens to its old values.
 */
import { describe, it, expect } from 'vite-plus/test';
import { IN_PLACE_UPDATE_DERIVED_ATTR_PREFIXES } from '../../../src/analyzer/diff-calculator/shared.js';
import { derivedAttrRows } from '../../../src/analyzer/diff-calculator/moved-attr-lifetime.js';

/** `<type> <prefix>` -> why it needs no lifetime of its own. */
const REVIEWED_PREFIXES: Readonly<Record<string, string>> = {
  'AWS::CloudFormation::Stack Outputs.':
    "an open family: which outputs move, and what an output holds (a literal, a Ref, a child resource's attribute), " +
    "is decided by the child's own deploy, so every reader is promoted and re-resolved after it (#3631); " +
    'none is in TAKEN_AWAY_MOVED_ATTRS, so the rollback replay and drift --revert name no reader of one',
};

describe('moved-attribute lifetimes: the prefix table (#8241)', () => {
  it('every derived-attribute prefix has a reviewed verdict, and every verdict a prefix', () => {
    const prefixes = Object.entries(IN_PLACE_UPDATE_DERIVED_ATTR_PREFIXES).flatMap(([type, list]) =>
      list.map((prefix) => `${type} ${prefix}`)
    );
    expect(prefixes.length).toBeGreaterThanOrEqual(1);
    expect(prefixes.sort()).toEqual(Object.keys(REVIEWED_PREFIXES).sort());
  });

  it('no enumerated row sits under a prefix, so the two do not overlap', () => {
    const under = derivedAttrRows().filter((r) =>
      (Object.hasOwn(IN_PLACE_UPDATE_DERIVED_ATTR_PREFIXES, r.type)
        ? IN_PLACE_UPDATE_DERIVED_ATTR_PREFIXES[r.type]!
        : []
      ).some((prefix) => r.attribute.startsWith(prefix))
    );
    expect(under).toEqual([]);
  });
});
