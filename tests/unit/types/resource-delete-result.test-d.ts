import { describe, it, expectTypeOf } from 'vite-plus/test';
import type { ResourceDeleteResult } from '../../../src/types/resource.js';

describe('ResourceDeleteResult (issue #1752)', () => {
  it("requires `reason` on 'skipped'", () => {
    // @ts-expect-error — a skip MUST say why; without this the union collapses
    const missingReason: ResourceDeleteResult = { outcome: 'skipped' };
    void missingReason;

    expectTypeOf<{ outcome: 'skipped'; reason: string }>().toExtend<ResourceDeleteResult>();
  });

  it("accepts a bare 'deleted' — the ~80 void-returning providers must stay valid", () => {
    const deleted: ResourceDeleteResult = { outcome: 'deleted' };
    void deleted;

    expectTypeOf<{ outcome: 'deleted' }>().toExtend<ResourceDeleteResult>();
  });

  it('rejects an outcome outside the union', () => {
    // @ts-expect-error — `'already-absent'` was deliberately NOT included (no
    const bogus: ResourceDeleteResult = { outcome: 'already-absent' };
    void bogus;
  });
});
