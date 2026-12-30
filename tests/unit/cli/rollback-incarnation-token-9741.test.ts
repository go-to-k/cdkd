/**
 * go-to-k/cdkd#9741: a `cdkd rollback` re-run acts on a copy an earlier reversal re-created only
 * while the record still carries that re-create's token. A reused id (a fixed name recreated, a
 * link whose record never got the token, a link an older cdkd left) skips with a warning that names
 * the id masked; a genuine re-create still deletes or reverses.
 */
import { beforeEach, describe, expect, it, vi } from 'vite-plus/test';

vi.mock('../../../src/utils/logger.js', () => {
  const l = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), setLevel: vi.fn(), child: () => l };
  return { getLogger: () => l };
});
vi.mock('../../../src/provisioning/register-providers.js', () => ({
  loadProviderClasses: vi.fn(async () => ({})),
  registerAllProviders: vi.fn(),
}));
const holder = vi.hoisted(() => ({ provider: {} as Record<string, unknown> }));
vi.mock('../../../src/provisioning/provider-registry.js', () => ({
  ProviderRegistry: vi.fn(() => ({
    getProviderFor: () => ({ provider: holder.provider, provisionedBy: 'sdk' }),
    setCustomResourceResponseBucket: vi.fn(),
  })),
  isCustomResource: () => false,
}));
vi.mock('../../../src/cli/commands/deployment-events-run.js', () => ({
  startRunRecorder: () => ({ record: vi.fn(), finalize: vi.fn().mockResolvedValue(undefined) }),
}));
vi.mock('../../../src/deployment/retry.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../src/deployment/retry.js')>();
  return { ...actual, withRetry: vi.fn((fn: () => Promise<unknown>) => fn()) };
});
const setupMock = vi.hoisted(() => vi.fn());
vi.mock('../../../src/cli/commands/state.js', async () => {
  const actual = await vi.importActual<typeof import('../../../src/cli/commands/state.js')>(
    '../../../src/cli/commands/state.js'
  );
  return { ...actual, setupStateBackend: (...args: unknown[]) => setupMock(...args) };
});

import {
  D,
  E,
  OLDER,
  R,
  createOf,
  defaultWorld,
  olderWorld,
  harness as worldHarness,
  legacyLinked,
  linked,
  rec,
  replace,
  segment,
  skipsOf,
  type Options,
  type World,
} from './_incarnation-token-harness.js';
import type { CompletedOperation } from '../../../src/deployment/rollback-executor.js';

const harness = (opts: Options = {}) => worldHarness({ holder, setupMock }, opts);

beforeEach(() => {
  setupMock.mockReset();
});

describe('a genuine re-create still acts (positive control, #9741)', () => {
  for (const kind of Object.keys(OLDER) as Array<keyof typeof OLDER>) {
    it(`one run: the older ${kind} acts on the copy the reversal re-created`, async () => {
      const h = harness({ world: olderWorld(kind) });
      const run = await h.run();
      expect(run.failed).toBe(false);
      expect(h.deletes).toContain(R);
      expect(h.live.has(R)).toBe(false);
      expect(h.journal.segments).toHaveLength(0);
    }, 60_000);

    it(`killed after the reversal pop: the re-run's older ${kind} acts through the carried link`, async () => {
      const h = harness({ world: olderWorld(kind), killAfterPop: 1 });
      await h.run();
      expect(h.live.get(R)).toEqual({ DisplayName: 'v1' });
      const rerun = await h.run();
      expect(rerun.failed).toBe(false);
      expect(h.deletes).toEqual([R]);
      expect(h.journal.segments).toHaveLength(0);
    }, 60_000);
  }
});

describe('the save after the last pop drops the tokens (#9741)', () => {
  it('a reversal that re-creates a copy and empties the journal leaves state with no token', async () => {
    const w = defaultWorld();
    const h = harness({ world: { ...w, segments: [w.segments[1]!] }, killAfterPop: 1 });
    await h.run();
    expect(h.saved().resources['T']?.physicalId).toBe(R);
    expect(JSON.stringify(h.saved())).toContain('"incarnation"');
    const done = harness({ world: { ...w, segments: [w.segments[1]!] } });
    const run = await done.run();
    expect(run.failed).toBe(false);
    expect(done.journal.segments).toHaveLength(0);
    expect(done.saved().resources['T']?.physicalId).toBe(R);
    expect(JSON.stringify(done.saved())).not.toContain('"incarnation"');
  }, 60_000);
});

describe('a reused id never vouches: the older op skips with a warning (#9741)', () => {
  for (const kind of Object.keys(OLDER) as Array<keyof typeof OLDER>) {
    it(`a fixed name recreated under the same id by a later writer: the older ${kind} leaves it`, async () => {
      const h = harness({ world: olderWorld(kind), killAfterPop: 1 });
      await h.run();
      // A later writer recreates the named resource under the same id; its record has no token.
      h.live.set(R, { DisplayName: 'v1', other: 'incarnation' });
      h.edit((s) => {
        s.resources['T'] = rec(R, 'v1');
      });
      const rerun = await h.run();
      expect(h.deletes, 'the reused resource deleted').toEqual([]);
      expect(h.updates.filter((u) => u.physicalId === R)).toEqual([]);
      expect(h.live.get(R)).toEqual({ DisplayName: 'v1', other: 'incarnation' });
      expect(rerun.warnings.filter((l) => l.includes('Skipping T'))).toHaveLength(1);
    }, 60_000);

    // The evidence PUT landed, the state save did not: the record on R never got the token.
    it(`a link in the journal whose record carries no token: the older ${kind} leaves it`, async () => {
      const w = olderWorld(kind);
      const h = harness({
        world: {
          ...w,
          segments: [segment(1, w.segments[0]!.operations, linked({ T: [[D, R, 'token-never-saved']] }))],
          resources: { T: rec(R, 'v1') },
          live: [...w.live.filter(([id]) => id !== E), [R, { DisplayName: 'v1' }]],
        },
      });
      const run = await h.run();
      expect(h.deletes, 'R deleted through a link its record never got the token of').toEqual([]);
      expect(h.live.get(R)).toEqual({ DisplayName: 'v1' });
      expect(run.warnings.filter((l) => l.includes('Skipping T'))).toHaveLength(1);
    }, 60_000);

    it(`a link with another token than the record's: the older ${kind} leaves it`, async () => {
      const w = olderWorld(kind);
      const h = harness({
        world: {
          ...w,
          segments: [segment(1, w.segments[0]!.operations, linked({ T: [[D, R, 'token-of-the-first']] }))],
          resources: { T: rec(R, 'v1', 'token-of-another') },
          live: [...w.live.filter(([id]) => id !== E), [R, { DisplayName: 'v1' }]],
        },
      });
      await h.run();
      // A tree before tokens has nothing to tell the two apart: the scenario is the same link.
      expect(h.deletes).toEqual([]);
      expect(h.live.get(R)).toEqual({ DisplayName: 'v1' });
    }, 60_000);

    it(`a recreatedCopies link an older cdkd left never vouches: the older ${kind} leaves it (r3 #3)`, async () => {
      const w = olderWorld(kind);
      const h = harness({
        world: {
          ...w,
          segments: [segment(1, w.segments[0]!.operations, legacyLinked({ T: { [D]: R } }))],
          resources: { T: rec(R, 'v1') },
          live: [...w.live.filter(([id]) => id !== E), [R, { DisplayName: 'v1' }]],
        },
      });
      const run = await h.run();
      expect(h.deletes).toEqual([]);
      expect(h.live.get(R)).toEqual({ DisplayName: 'v1' });
      expect(run.warnings.filter((l) => l.includes('Skipping T'))).toHaveLength(1);
    }, 60_000);

    // #9741 Expected: the skip names the physical id and the next step, on every arm.
    it(`the older ${kind}'s skip names the id and the next step`, async () => {
      const w = olderWorld(kind);
      const h = harness({
        world: {
          ...w,
          segments: [segment(1, w.segments[0]!.operations, linked({ T: [[D, R, 'token-never-saved']] }))],
          resources: { T: rec(R, 'v1') },
          live: [...w.live.filter(([id]) => id !== E), [R, { DisplayName: 'v1' }]],
        },
      });
      const run = await h.run();
      // A skip ends as a partial failure, as every skip does; never a refusal.
      expect((run.error as Error | undefined)?.name).toBe('PartialFailureError');
      const skip = skipsOf(run.warnings, 'T', R);
      expect(skip).toHaveLength(1);
      expect(skip[0]).toContain("'cdkd state show'");
      expect(skip[0]).toContain("'cdkd deploy'");
      expect(skip[0]).not.toMatch(/refus/i);
    }, 60_000);
  }

  it('A -> B -> A: a token the record carries for another id proves nothing once the id returns', async () => {
    const h = harness({ killAfterPop: 1 });
    await h.run();
    // The record moved off R and back onto it; the field still names the id it was minted for.
    h.edit((s) => {
      const minted = s.resources['T']!.incarnation;
      s.resources['T'] = { ...rec(R, 'v1'), ...(minted && { incarnation: { ...minted, id: 'topic-elsewhere' } }) };
    });
    const rerun = await h.run();
    expect(h.deletes).toEqual([]);
    expect(h.live.get(R)).toEqual({ DisplayName: 'v1' });
    expect(skipsOf(rerun.warnings, 'T', R)).toHaveLength(1);
  }, 60_000);

  it('a skip names a secret-derived id masked, never raw (r3 #8)', async () => {
    const W = 'AWS::CloudFormation::WaitConditionHandle';
    const secret = 'X-Amz-Signature=0123456789abcdefSECRETPART9876';
    const url = `https://cloudformation-waitcondition-us-east-1.s3.amazonaws.com/arn%3Aaws%3Acloudformation%3Aus-east-1%3A123456789012%3Astack/S/h?${secret}`;
    const h = harness({
      world: {
        segments: [segment(1, [createOf('h-old', 'T', W)], legacyLinked({ T: { 'h-old': url } }))],
        resources: { T: rec(url, 'v1', undefined, W) },
        live: [[url, { DisplayName: 'v1' }]],
      },
    });
    const run = await h.run();
    expect(h.deletes).toEqual([]);
    expect(run.lines.filter((l) => l.includes('Skipping T'))).toHaveLength(1);
    for (const line of run.lines) expect(line).not.toContain('SECRETPART');
  }, 60_000);
});

describe('a chain of re-creates across two interrupted runs (#9741)', () => {
  // Run 1 re-creates D's copy as R; a later deploy replaces R, journaling R's record (and its token)
  // as the op's previousState; run 2 re-creates R's copy, chained by prevToken. S1's CREATE deletes it.
  async function chained(opts: Options) {
    const h = harness(opts);
    await h.run();
    const onR = h.saved().resources['T']!;
    h.live.delete(R);
    h.live.set('topic-f', { DisplayName: 'v3' });
    h.edit((s, journal) => {
      s.resources['T'] = rec('topic-f', 'v3');
      journal.segments.push(segment(3, [{ ...replace(R, 'topic-f', 'v1', 'v3'), previousState: onR } as CompletedOperation]));
    });
    return h;
  }

  it('one more run: the copy at the end of the chain is deleted', async () => {
    const h = await chained({ killAfterPop: 1 });
    const rerun = await h.run();
    expect(rerun.failed).toBe(false);
    expect(h.deletes).toContain('topic-re-2');
    expect([...h.live.keys()]).toEqual([]);
    expect(h.journal.segments).toHaveLength(0);
  }, 60_000);

  it('killed again after the second reversal: the third run deletes the chained copy through both links', async () => {
    const h = await chained({ killAfterPop: [1, 2] });
    await h.run();
    expect(h.live.has('topic-re-2')).toBe(true);
    const third = await h.run();
    expect(third.failed).toBe(false);
    expect(h.deletes).toEqual(['topic-re-2']);
    expect(h.journal.segments).toHaveLength(0);
  }, 60_000);

  it('a chain whose second hop does not descend from the first token proves nothing', async () => {
    const h = harness({
      world: {
        segments: [segment(1, [createOf(D)], linked({ T: [[D, R, 'token-1'], [R, 'topic-re-9', 'token-2', 'token-of-another']] }))],
        resources: { T: rec('topic-re-9', 'v1', 'token-2') },
        live: [['topic-re-9', { DisplayName: 'v1' }]],
      },
    });
    await h.run();
    expect(h.deletes).toEqual([]);
  }, 60_000);
});
