import { describe, it, expect } from 'vite-plus/test';
import {
  orphansCarriedFrom,
  orphansAfterRollback,
  type StackOrphanRecord,
  type ResourceState,
} from '../../../src/types/state.js';

function record(logicalId: string): StackOrphanRecord {
  const state: ResourceState = {
    physicalId: `phys-${logicalId}`,
    resourceType: 'AWS::IAM::Role',
    properties: {},
  };
  return { logicalId, orphanedAt: 1, state };
}

describe('orphans is invisible to a stack that never orphaned (#2934)', () => {
  it('carrying from a record without the field adds NO key', () => {
    const carried = orphansCarriedFrom({});
    // Assert the key set: toEqual({}) also passes for { orphans: undefined }.
    expect(Object.keys(carried)).toEqual([]);
    expect('orphans' in carried).toBe(false);
  });

  it('a rollback that orphaned nothing adds NO key', () => {
    const merged = orphansAfterRollback({}, []);
    expect(Object.keys(merged)).toEqual([]);
    expect('orphans' in merged).toBe(false);
  });

  it('serializes byte-identically to a pre-feature record', () => {
    const before = { version: 9, stackName: 'S', resources: {}, lastModified: 1 };
    const after = {
      version: 9,
      stackName: 'S',
      resources: {},
      ...orphansCarriedFrom({}),
      ...orphansAfterRollback({}, []),
      lastModified: 1,
    };
    expect(JSON.stringify(after)).toBe(JSON.stringify(before));
  });

  it('a record that HAS orphans keeps them — the guard above is not just "always empty"', () => {
    const kept = orphansCarriedFrom({ orphans: [record('A')] });
    expect(kept.orphans?.map((o) => o.logicalId)).toEqual(['A']);
    const merged = orphansAfterRollback({}, [record('B')]);
    expect(merged.orphans?.map((o) => o.logicalId)).toEqual(['B']);
  });

  it('an EMPTY carried array stays empty rather than vanishing', () => {
    const carried = orphansCarriedFrom({ orphans: [] });
    expect(carried.orphans).toEqual([]);
    expect('orphans' in carried).toBe(true);
  });
});
