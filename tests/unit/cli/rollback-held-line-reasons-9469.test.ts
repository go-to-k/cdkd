/**
 * The HELD line names why each op is held: the hits for the ops a newer record reads, then one
 * sentence for each op the closure added, the same in the plan and the run.
 */
import { describe, expect, it } from 'vite-plus/test';
import { heldLine, widenedHolds } from '../../../src/cli/commands/rollback/segment-finish.js';
import type { HeldWhy, SegmentHolds } from '../../../src/deployment/rollback-executor/segment-holds.js';

const HITS = 'because Sub, which a newer deploy wrote and its rollback left in state, reads Queue';
const line = (why: HeldWhy): string =>
  heldLine({
    hits: [{ reader: 'Sub', target: 'Queue' }],
    held: new Set(['Queue', 'Y']),
    why: new Map([['Y', why]]),
  });

describe('heldLine reasons (#9469)', () => {
  it('names only the hits when the closure added nothing', () => {
    const holds: SegmentHolds = { hits: [{ reader: 'Sub', target: 'Queue' }], held: new Set(['Queue']) };
    expect(heldLine(holds)).toBe(`HELD Queue: left as the newer deploy left them, ${HITS}`);
  });

  it.each([
    [{ kind: 'reads', from: 'Queue' }, 'Queue reads Y'],
    [{ kind: 'after', from: 'Queue' }, "Y comes after Queue in this rollback's order"],
    [{ kind: 'failed', from: '' }, 'Y is a failed operation replayed after the held completed ones'],
    [{ kind: 'slot', from: 'Queue' }, 'Y and Queue write one object in place'],
    [{ kind: 'twin', from: 'Queue' }, 'Y is the same resource as Queue'],
    [{ kind: 'parent', from: 'Queue' }, "Y's delete may take Queue, a child of its type"],
    [{ kind: 'child', from: 'Queue' }, "Y may be a child that Queue's delete takes"],
    [{ kind: 'function', from: 'Queue' }, 'Queue names the function Y writes'],
    [{ kind: 'names-function', from: 'Queue' }, 'Y names the function Queue writes'],
    [{ kind: 'may-name', from: 'Queue' }, "Queue's record holds a value cdkd cannot read, which may name Y"],
    [{ kind: 'unreadable', from: 'Queue' }, "Y's record holds a value cdkd cannot read, which may name Queue"],
    [{ kind: 'named', from: 'Queue' }, "Queue's record names Y"],
    [{ kind: 'names', from: 'Queue' }, "Y's record names Queue"],
  ] as const)('names %j as "%s"', (why, text) => {
    expect(line(why)).toBe(`HELD Queue, Y: left as the newer deploy left them, ${HITS}. ${text}`);
  });

  it('keeps each reason clear of the "; " that separates the hits', () => {
    for (const kind of ['reads', 'after', 'slot', 'parent', 'may-name', 'names'] as const)
      expect(line({ kind, from: 'Queue' }).split(HITS)[1]).not.toContain('; ');
  });

  it("warns of the run's own widening with the rule that added each op", () => {
    const warn: string[] = [];
    const holds: SegmentHolds = { hits: [{ reader: 'Sub', target: 'Queue' }], held: new Set(['Queue']) };
    const widened = widenedHolds(holds, new Set(['Queue', 'W', 'Z']), { warn: (m) => warn.push(m) }, new Map([
      ['W', { kind: 'reads', from: 'Queue' }],
      ['Z', { kind: 'after', from: 'W' }],
    ]));
    expect(warn).toEqual(["  Also HELD W, Z: Queue reads W. Z comes after W in this rollback's order"]);
    expect([...(widened?.held ?? [])].sort()).toEqual(['Queue', 'W', 'Z']);
    // With no rule recorded it keeps the order's reason.
    const bare: string[] = [];
    widenedHolds(holds, new Set(['Queue', 'W']), { warn: (m) => bare.push(m) });
    expect(bare).toEqual(["  Also HELD W: the rollback's order puts them after an operation it holds"]);
  });
});
