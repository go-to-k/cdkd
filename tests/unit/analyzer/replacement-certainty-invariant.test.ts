import { describe, it, expect } from 'vite-plus/test';
import { findDestructiveChanges } from '../../../src/analyzer/destructive-changes.js';
import { dropSupersededProviderReplacements } from '../../../src/analyzer/diff-calculator/provider-replacement.js';
import type { PropertyChange, ResourceChange, ResourceState } from '../../../src/types/state.js';

/**
 * go-to-k/cdkd#7851: dropping a provider-replacement mark because another
 * verdict covers it must never WEAKEN the change's destructive impact. Walks
 * every combination of the flags a property change can carry (a certain
 * replacement, the two propagated ceilings, a `NoEcho` promotion, none), for
 * one and two property changes, with and without the mark, and asserts the
 * impact after the drop is at least the impact before it.
 */

const RANK: Record<string, number> = { none: 0, MAY_REPLACE: 1, WILL_REPLACE: 2 };

type Flags = Pick<
  PropertyChange,
  'requiresReplacement' | 'inPlacePropagated' | 'replacementPropagated' | 'noEchoPromoted'
>;

function flagSpace(): Flags[] {
  const out: Flags[] = [];
  for (const requiresReplacement of [false, true])
    for (const inPlacePropagated of [undefined, true])
      for (const replacementPropagated of [undefined, true])
        for (const noEchoPromoted of [undefined, true as const])
          out.push({
            requiresReplacement,
            ...(inPlacePropagated && { inPlacePropagated }),
            ...(replacementPropagated && { replacementPropagated }),
            ...(noEchoPromoted && { noEchoPromoted }),
          });
  return out;
}

const TYPE = 'AWS::Route53::RecordSet';
const RECORD: ResourceState = {
  physicalId: 'Z|a.example.|A',
  resourceType: TYPE,
  properties: {},
  attributes: {},
  dependencies: [],
};

function impactOf(change: ResourceChange): string {
  return findDestructiveChanges('S', [change], { R: RECORD })[0]?.impact ?? 'none';
}

function cases(): { label: string; change: ResourceChange }[] {
  const space = flagSpace();
  const sets: Flags[][] = [];
  for (const a of space) {
    sets.push([a]);
    for (const b of space) sets.push([a, b]);
  }
  const out: { label: string; change: ResourceChange }[] = [];
  for (const set of sets)
    for (const marked of [false, true]) {
      out.push({
        label: `${JSON.stringify(set)} marked=${marked}`,
        change: {
          logicalId: 'R',
          changeType: 'UPDATE',
          resourceType: TYPE,
          propertyChanges: set.map((f, i) => ({
            path: `P${i}`,
            oldValue: 'o',
            newValue: 'n',
            ...f,
          })),
          ...(marked && { providerReplacement: 'its Name changed' }),
        },
      });
    }
  return out;
}

describe('a dropped provider-replacement mark never weakens the impact (#7851)', () => {
  const all = cases();

  it('covers every flag combination', () => {
    // 16 single sets + 256 pairs, each with and without the mark.
    expect(all).toHaveLength((16 + 16 * 16) * 2);
    // The space reaches each impact before the drop.
    const impacts = new Set(all.map((c) => impactOf(c.change)));
    expect([...impacts].sort()).toEqual(['MAY_REPLACE', 'WILL_REPLACE', 'none']);
  });

  it('keeps or raises every impact, and drops only under a certain replacement', () => {
    const weakened: string[] = [];
    for (const { label, change } of all) {
      const before = impactOf(change);
      const copy = structuredClone(change);
      dropSupersededProviderReplacements(new Map([['R', copy]]));
      const after = impactOf(copy);
      if (RANK[after]! < RANK[before]!) weakened.push(`${label}: ${before} -> ${after}`);
      if (change.providerReplacement !== undefined && copy.providerReplacement === undefined) {
        expect(after, label).toBe('WILL_REPLACE');
      }
    }
    expect(weakened).toEqual([]);
  });

  it('still drops the mark under a certain replacement', () => {
    const dropped = all.filter(({ change }) => {
      if (change.providerReplacement === undefined) return false;
      const copy = structuredClone(change);
      dropSupersededProviderReplacements(new Map([['R', copy]]));
      return copy.providerReplacement === undefined;
    });
    expect(dropped.length).toBeGreaterThan(0);
  });
});
