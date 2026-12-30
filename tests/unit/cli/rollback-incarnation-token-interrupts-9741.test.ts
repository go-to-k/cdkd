/**
 * go-to-k/cdkd#9741, the interruption paths review found: a journal write whose outcome is unseen,
 * a segment sharing a run id, a CREATE moved at plan time whose record changes before it acts, a
 * handler answering another row's copy id, and an in-place update between two runs. A genuine copy
 * is still deleted or reversed; one another row now holds is left with a warning.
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
  base,
  createD,
  harness as worldHarness,
  linked,
  olderWorld,
  rec,
  replace,
  replaceDE,
  segment,
  type Options,
} from './_incarnation-token-harness.js';
import type { CompletedOperation } from '../../../src/deployment/rollback-executor.js';

const harness = (opts: Options = {}) => worldHarness({ holder, setupMock }, opts);

beforeEach(() => {
  setupMock.mockReset();
});

/** U's in-place update on u1, whose revert a handler answers with `R`. */
const updateU = {
  ...base,
  logicalId: 'U',
  changeType: 'UPDATE',
  physicalId: 'u1',
  properties: { DisplayName: 'uv1' },
  previousState: rec('u1', 'uv0'),
  wasReplaced: false,
} as CompletedOperation;
const otherX = replace('x0', 'x1', 'xv0', 'xv1', 'X');

describe('a journal write whose outcome is unseen leaves a genuine copy acted on (WIP tombstone paths, #9741)', () => {
  // S1 holds T's older op on D and U's saved link A -> R (U has no row now). S2 replaced D with E;
  // its reversal re-creates D's copy under R: T's own copy, whatever U's old link names.
  const paths: Record<string, Options & { links: Parameters<typeof linked>[0]; ops: CompletedOperation[] }> = {
    'a PUT that lands but throws': { lostFirstAck: true, killAfterPop: 1, links: { U: [['topic-a', R, 'token-of-u']] }, ops: [replaceDE] },
    'a later save resending the link': { killBeforePop: 1, links: { U: [['topic-a', R, 'token-of-u']] }, ops: [otherX, replaceDE] },
    'two saved links to the copy id': {
      killBeforePop: 1,
      links: { U: [['topic-a', R, 'token-of-u']], V: [['topic-b', R, 'token-of-v']] },
      ops: [replaceDE],
    },
  };
  for (const [path, { links, ops, ...kill }] of Object.entries(paths)) {
    for (const kind of Object.keys(OLDER) as Array<keyof typeof OLDER>) {
      it(`${path}, then a re-run: the older ${kind} acts on T's copy`, async () => {
        const w = olderWorld(kind);
        const h = harness({
          ...kill,
          world: {
            ...w,
            segments: [segment(1, w.segments[0]!.operations, linked(links)), segment(2, ops)],
            resources: { ...w.resources, X: rec('x1', 'xv1') },
            live: [...w.live, ['x1', { DisplayName: 'xv1' }]],
          },
        });
        await h.run();
        expect(h.live.get(R), "the first run's re-create of D's copy").toEqual({ DisplayName: 'v1' });
        const rerun = await h.run();
        expect(rerun.failed).toBe(false);
        expect(h.deletes).toContain(R);
        expect(h.live.has(R)).toBe(false);
      }, 60_000);

      it(`${path}, U's row holding the copy id: the older ${kind} leaves it`, async () => {
        const w = olderWorld(kind);
        const h = harness({
          ...kill,
          world: {
            ...w,
            segments: [segment(1, w.segments[0]!.operations, linked(links)), segment(2, ops)],
            resources: { ...w.resources, X: rec('x1', 'xv1') },
            live: [...w.live, ['x1', { DisplayName: 'xv1' }]],
          },
        });
        await h.run();
        h.edit((s) => {
          s.resources['U'] = rec(R, 'v1');
        });
        await h.run();
        expect(h.deletes).not.toContain(R);
        expect(h.updates.filter((u) => u.physicalId === R)).toEqual([]);
        expect(h.live.get(R)).toEqual({ DisplayName: 'v1' });
      }, 60_000);
    }
  }

  it("an unrelated re-create's evidence write failing does not void T's own proven link", async () => {
    const h = harness({
      failEvidence: true,
      world: {
        segments: [segment(1, [createD, otherX], linked({ T: [[D, 'topic-r', 'token-1']] }))],
        resources: { T: rec('topic-r', 'v1', 'token-1'), X: rec('x1', 'xv1') },
        live: [
          ['topic-r', { DisplayName: 'v1' }],
          ['x1', { DisplayName: 'xv1' }],
        ],
      },
    });
    await h.run();
    expect(h.deletes).toContain('topic-r');
  }, 60_000);
});

describe('segments sharing a run id (r2 #1)', () => {
  const shared = (extra: Record<string, ReturnType<typeof rec>> = {}) => ({
    lostFirstAck: true,
    world: {
      segments: [
        segment(1, [createD], { runId: 'run-x', ...linked({ U: [['topic-a', R, 'token-of-u']] }) }),
        segment(2, [replaceDE], { runId: 'run-x' }),
      ],
      resources: { T: rec(E, 'v2'), ...extra },
      live: [[E, { DisplayName: 'v2' }]] as Array<[string, Record<string, unknown>]>,
    },
  });

  it("the older CREATE deletes T's own copy after a lost acknowledgement", async () => {
    const h = harness(shared());
    await h.run();
    if (h.journal.segments.length > 0) await h.run();
    expect(h.deletes).toContain(R);
    expect(h.live.has(R)).toBe(false);
  }, 60_000);

  it('with another row on the copy id, nothing deletes it', async () => {
    const h = harness({ ...shared(), killAfterPop: 1 });
    await h.run();
    h.edit((s) => {
      s.resources['U'] = rec(R, 'v1');
    });
    await h.run();
    expect(h.deletes).not.toContain(R);
    expect(h.live.has(R)).toBe(true);
  }, 60_000);
});

describe('a handler answering the copy id for another row (r3 #1, r3 #2)', () => {
  it('a CREATE moved onto the copy at plan time is decided again when it acts (r3 #1)', async () => {
    const h = harness({
      answers: { U: R },
      world: {
        // U's revert runs first and answers R: when T's CREATE acts, U's row holds R.
        segments: [segment(1, [createD, updateU], linked({ T: [[D, R, 'token-1']] }))],
        resources: { T: rec(R, 'v1', 'token-1'), U: rec('u1', 'uv1') },
        live: [
          [R, { DisplayName: 'v1' }],
          ['u1', { DisplayName: 'uv1' }],
        ],
      },
    });
    await h.run();
    expect(h.saved().resources['U']?.physicalId, "U's revert answered R").toBe(R);
    expect(h.deletes, "T's CREATE deleted the id U's row holds").not.toContain(R);
    expect(h.live.has(R)).toBe(true);
  }, 60_000);

  it('the same in one run: the reversal re-creates R, U answers R, the older CREATE leaves it', async () => {
    const h = harness({
      answers: { U: R },
      world: {
        segments: [segment(1, [createD]), segment(2, [updateU, replaceDE])],
        resources: { T: rec(E, 'v2'), U: rec('u1', 'uv1') },
        live: [
          [E, { DisplayName: 'v2' }],
          ['u1', { DisplayName: 'uv1' }],
        ],
      },
    });
    await h.run();
    expect(h.saved().resources['U']?.physicalId).toBe(R);
    expect(h.deletes).not.toContain(R);
    expect(h.live.has(R)).toBe(true);
  }, 60_000);

  it('killed after the state save and before the pop, the re-run acts on R for neither row (r3 #2)', async () => {
    const h = harness({
      answers: { U: R },
      killBeforePop: 1,
      world: {
        segments: [segment(1, [createD]), segment(2, [updateU, replaceDE])],
        resources: { T: rec(E, 'v2'), U: rec('u1', 'uv1') },
        live: [
          [E, { DisplayName: 'v2' }],
          ['u1', { DisplayName: 'uv1' }],
        ],
      },
    });
    await h.run();
    expect(h.saved().resources['U']?.physicalId).toBe(R);
    const rerun = await h.run();
    expect(h.deletes).not.toContain(R);
    expect(h.updates.filter((u) => u.physicalId === R)).toEqual([]);
    expect(h.live.has(R)).toBe(true);
    expect(rerun.warnings.some((l) => l.includes('Skipping T'))).toBe(true);
  }, 60_000);
});

describe('an in-place update between two runs keeps a legitimate link (r2 #3, r3 #6)', () => {
  async function updatedBetween(update: Partial<CompletedOperation>, record: (onR: ReturnType<typeof rec>) => ReturnType<typeof rec>) {
    const h = harness({ killAfterPop: 1 });
    await h.run();
    const onR = h.saved().resources['T']!;
    h.edit((s, journal) => {
      s.resources['T'] = record(onR);
      journal.segments.push(
        segment(3, [
          {
            ...base,
            changeType: 'UPDATE',
            physicalId: R,
            properties: { DisplayName: 'v1' },
            previousState: onR,
            oldResourceRetained: false,
            oldDeletedBeforeCreate: false,
            ...update,
          } as CompletedOperation,
        ])
      );
    });
    return h;
  }

  it('a nothingSent same-id UPDATE: the older CREATE still deletes the copy', async () => {
    const h = await updatedBetween({ nothingSent: true }, (onR) => onR);
    const rerun = await h.run();
    expect(rerun.failed).toBe(false);
    expect(h.deletes).toEqual([R]);
  }, 60_000);

  it("a sent in-place UPDATE the forward deploy recorded without the token: the revert restores it and the older CREATE deletes the copy", async () => {
    const h = await updatedBetween({ properties: { DisplayName: 'v5' } }, () => rec(R, 'v5'));
    h.live.set(R, { DisplayName: 'v5' });
    const rerun = await h.run();
    expect(rerun.failed).toBe(false);
    expect(h.updates.map((u) => u.physicalId)).toEqual([R]);
    expect(h.deletes).toEqual([R]);
  }, 60_000);
});
