import { describe, it, expectTypeOf } from 'vite-plus/test';
import type { ResourceUpdateResult } from '../../../src/types/resource.js';

const BASE = { physicalId: 'pid', wasReplaced: false } as const;

describe('ResourceUpdateResult (issue #1819)', () => {
  it("requires `reason` on 'partial'", () => {
    // @ts-expect-error — a partial MUST say what survived; without this the
    const missingReason: ResourceUpdateResult = { ...BASE, outcome: 'partial' };
    void missingReason;

    expectTypeOf<{
      physicalId: string;
      wasReplaced: boolean;
      outcome: 'partial';
      reason: string;
    }>().toExtend<ResourceUpdateResult>();
  });

  it('rejects a `reason` handed in WITHOUT an outcome', () => {
    // @ts-expect-error — this is what `reason?: never` on the clean arm buys:
    const strayReason: ResourceUpdateResult = { ...BASE, reason: 'orphaned x' };
    void strayReason;
  });

  it('accepts a bare result — the ~80 providers returning one must stay valid', () => {
    const clean: ResourceUpdateResult = { ...BASE };
    void clean;

    expectTypeOf<{ physicalId: string; wasReplaced: boolean }>().toExtend<ResourceUpdateResult>();
  });

  it("accepts an explicit 'updated'", () => {
    const updated: ResourceUpdateResult = { ...BASE, outcome: 'updated' };
    void updated;
  });

  it('rejects an outcome outside the union', () => {
    // @ts-expect-error — `'skipped'` was deliberately NOT included: an update
    const bogus: ResourceUpdateResult = { ...BASE, outcome: 'skipped', reason: 'x' };
    void bogus;
  });
});
