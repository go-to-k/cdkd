/**
 * go-to-k/cdkd#8610 review: a resource whose unapplied-mark refusal leaves
 * other changes, and which another plan-time arm then refuses (#8506 masked
 * member, sibling or cross-stack writer, ...), is counted ONCE (by that arm),
 * and its refusal line never claims the other properties are reverted.
 */
import { describe, it, expect } from 'vite-plus/test';
import {
  blockedOutcomes,
  noteUnappliedRefusal,
} from '../../../src/cli/commands/drift/revert-unapplied-mark.js';
import type { DriftedOutcome } from '../../../src/cli/commands/drift/outcome.js';

const outcome = (paths: string[]): DriftedOutcome =>
  ({
    kind: 'drifted',
    logicalId: 'Svc',
    resourceType: 'AWS::ServiceDiscovery::Service',
    changes: paths.map((path) => ({ path, stateValue: 1, awsValue: 2 })),
  }) as unknown as DriftedOutcome;

const refusal = { stack: 'Stack', keys: ['DnsConfig'] };
const SUFFIX = 'cdkd still tries to revert its other drifted properties.';

function run(o: DriftedOutcome, blocked: ReadonlySet<DriftedOutcome>) {
  const tally: { totalUnappliedRefused?: number } = {};
  const lines: string[] = [];
  const proceeds = noteUnappliedRefusal({
    outcome: o,
    refusal,
    blocked,
    tally,
    logError: (line) => lines.push(line),
  });
  return { proceeds, count: tally.totalUnappliedRefused ?? 0, lines };
}

const blockedBy = (o: DriftedOutcome, arm: string): Set<DriftedOutcome> =>
  blockedOutcomes({
    masked: new Map(arm === 'masked' ? [[o, 'masked member']] : []),
    sibling: new Map(arm === 'sibling' ? [[o, 'sibling writer']] : []),
    writeOnlyUnknown: new Set(arm === 'writeOnlyUnknown' ? [o] : []),
    createOnly: new Map(arm === 'createOnly' ? [[o, ['Name']]] : arm === 'createOnlyEmpty' ? [[o, []]] : []),
    unsetRefused: new Set(arm === 'unset' ? [o] : []),
  });

describe('unapplied-mark refusal: counted once, worded truthfully (go-to-k/cdkd#8610)', () => {
  it('other changes, no other refusal: counted, proceeds, says the rest is still tried', () => {
    const o = outcome(['Description']);
    const r = run(o, blockedBy(o, 'none'));
    expect(r).toMatchObject({ proceeds: true, count: 1 });
    expect(r.lines).toHaveLength(1);
    expect(r.lines[0]).toContain('refused to revert DnsConfig');
    expect(r.lines[0]).toContain(SUFFIX);
  });

  it.each(['masked', 'sibling', 'writeOnlyUnknown', 'createOnly', 'unset'])(
    'other changes but the %s arm refuses the resource: not counted here, no suffix, proceeds to that arm',
    (arm) => {
      const o = outcome(['Description']);
      const r = run(o, blockedBy(o, arm));
      expect(r).toMatchObject({ proceeds: true, count: 0 });
      expect(r.lines[0]).toContain('refused to revert DnsConfig');
      expect(r.lines[0]).not.toContain(SUFFIX);
    }
  );

  it('an empty create-only list blocks nothing', () => {
    const o = outcome(['Description']);
    expect(run(o, blockedBy(o, 'createOnlyEmpty'))).toMatchObject({ count: 1 });
  });

  it('nothing left to revert: counted once, stops, no suffix (no other arm sees it)', () => {
    for (const arm of ['none', 'masked', 'sibling']) {
      const o = outcome([]);
      const r = run(o, blockedBy(o, arm));
      expect(r).toMatchObject({ proceeds: false, count: 1 });
      expect(r.lines[0]).not.toContain(SUFFIX);
    }
  });

  it('no refusal: nothing printed or counted', () => {
    const o = outcome(['Description']);
    const tally: { totalUnappliedRefused?: number } = {};
    const lines: string[] = [];
    expect(
      noteUnappliedRefusal({ outcome: o, refusal: undefined, blocked: new Set(), tally, logError: (l) => lines.push(l) })
    ).toBe(true);
    expect(tally.totalUnappliedRefused).toBeUndefined();
    expect(lines).toEqual([]);
  });
});
