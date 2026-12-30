/**
 * go-to-k/cdkd#9741: a `cdkd rollback` re-run acts on a copy an earlier run's reversal re-created
 * only when one live read of the id answers the identity that re-create's create returned. A
 * reused id, a link an older cdkd left, a gone copy or a broken chain skips with a warning that
 * names the id; a genuine re-create still deletes or reverses, as on main. Each "leaves it" case
 * below deletes or reverses the copy on main.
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
    getProvider: () => holder.provider,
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
  idOf,
  legacyLinked,
  linked,
  olderWorld,
  harness as worldHarness,
  rec,
  segment,
  skipsOf,
  type Options,
  type World,
} from './_live-identity-harness.js';
import type { CompletedOperation } from '../../../src/deployment/rollback-executor.js';

const harness = (opts: Options = {}) => worldHarness({ holder, setupMock }, opts);
const KINDS = Object.keys(OLDER) as Array<keyof typeof OLDER>;

beforeEach(() => {
  setupMock.mockReset();
});

/** As an earlier run left it: the older op's segment with `extra`, and T on R. */
function linkedWorld(kind: keyof typeof OLDER, extra: Parameters<typeof segment>[2], identity: string): World {
  const w = olderWorld(kind);
  return {
    ...w,
    segments: [segment(1, w.segments[0]!.operations, extra)],
    resources: { T: rec(R, 'v1', identity) },
    live: [...w.live.filter(([id]) => id !== E), [R, { DisplayName: 'v1' }]],
  };
}

describe('a genuine re-create still acts (positive control, #9741)', () => {
  for (const kind of KINDS) {
    it(`one run: the older ${kind} acts on the copy the reversal re-created, with no identity read`, async () => {
      const h = harness({ world: olderWorld(kind) });
      const run = await h.run();
      expect(run.failed).toBe(false);
      expect(h.deletes).toContain(R);
      expect(h.identityReads.filter((id) => id === R)).toEqual([]);
      expect(h.journal.segments).toHaveLength(0);
    }, 60_000);

    it(`killed after the reversal pop: the re-run's older ${kind} acts after one identity read`, async () => {
      const h = harness({ world: olderWorld(kind), killAfterPop: 1 });
      await h.run();
      expect(h.live.get(R)).toEqual({ DisplayName: 'v1' });
      const rerun = await h.run();
      expect(rerun.failed).toBe(false);
      expect(h.identityReads.filter((id) => id === R)).toEqual([R]);
      expect(h.deletes).toEqual([R]);
      expect(h.journal.segments).toHaveLength(0);
    }, 60_000);

    it(`two earlier runs' links whose hops agree: the older ${kind} acts`, async () => {
      const h = harness({
        world: linkedWorld(
          kind,
          linked({ T: [[D, 'role-mid', 'AROA-mid', idOf(D)], ['role-mid', R, 'AROA-r', 'AROA-mid']] }),
          'AROA-r'
        ),
      });
      h.identities.set(R, 'AROA-r');
      const run = await h.run();
      expect(run.failed).toBe(false);
      expect(h.deletes).toContain(R);
    }, 60_000);
  }
});

describe('a link AWS does not confirm never acts: the older op leaves the copy (#9741)', () => {
  for (const kind of KINDS) {
    it(`a fixed name freed and created again between runs: the older ${kind} leaves it`, async () => {
      const h = harness({ world: olderWorld(kind), killAfterPop: 1 });
      await h.run();
      h.reuse(R, { DisplayName: 'v1', owner: 'another' });
      const rerun = await h.run();
      expect(h.deletes, 'the reused resource deleted').toEqual([]);
      expect(h.updates.filter((u) => u.physicalId === R)).toEqual([]);
      expect(h.live.get(R)).toEqual({ DisplayName: 'v1', owner: 'another' });
      const skips = skipsOf(rerun.warnings, 'T', R);
      expect(skips).toHaveLength(1);
      expect(skips[0]).toContain('AWS did not confirm the id still names that copy');
      expect(skips[0]).toContain('cdkd state show');
    }, 60_000);

    it(`the copy the link names is gone: the older ${kind} sends nothing`, async () => {
      const h = harness({ world: olderWorld(kind), killAfterPop: 1 });
      await h.run();
      h.live.delete(R);
      h.identities.delete(R);
      const rerun = await h.run();
      expect(h.deletes).toEqual([]);
      expect(skipsOf(rerun.warnings, 'T', R)).toHaveLength(1);
    }, 60_000);

    it(`a link an older cdkd saved, with no identity: the older ${kind} leaves it, reading nothing`, async () => {
      const h = harness({ world: linkedWorld(kind, legacyLinked({ T: { [D]: R } }), idOf(R)) });
      const run = await h.run();
      expect(h.deletes).toEqual([]);
      expect(h.identityReads.filter((id) => id === R)).toEqual([]);
      const skips = skipsOf(run.warnings, 'T', R);
      expect(skips).toHaveLength(1);
      // No read was sent: the warning does not say AWS answered.
      expect(skips[0]).toContain('cdkd cannot confirm across runs that the id still names that copy');
    }, 60_000);

    it(`a chain whose second hop re-created another copy than the first made: the older ${kind} leaves it`, async () => {
      const h = harness({
        world: linkedWorld(
          kind,
          linked({ T: [[D, 'role-mid', 'AROA-mid', idOf(D)], ['role-mid', R, 'AROA-r', 'AROA-other']] }),
          'AROA-r'
        ),
      });
      h.identities.set(R, 'AROA-r');
      const run = await h.run();
      expect(h.deletes).toEqual([]);
      expect(skipsOf(run.warnings, 'T', R)).toHaveLength(1);
    }, 60_000);

    it(`another row of the type records the id: the older ${kind} leaves it`, async () => {
      const w = linkedWorld(kind, linked({ T: [[D, R, idOf(R)]] }), idOf(R));
      const h = harness({ world: { ...w, resources: { ...w.resources, U: rec(R, 'v1') } } });
      h.identities.set(R, idOf(R));
      const run = await h.run();
      expect(h.deletes.filter((id) => id === R)).toEqual([]);
      expect(run.warnings.some((l) => l.includes('another resource of the stack records the same id'))).toBe(
        true
      );
    }, 60_000);
  }
});

describe('a copy an in-place revert moved to (#9741)', () => {
  // The revert's update answered another id; nothing journals an identity for that copy, so a
  // re-run cannot tell it from a reused id and leaves it, where main deleted it.
  it('the re-run of the older CREATE leaves it, with a warning', async () => {
    const inPlace = {
      ...createOf(D),
      changeType: 'UPDATE',
      properties: { DisplayName: 'v1' },
      previousState: rec(D, 'v0'),
    } as CompletedOperation;
    const h = harness({
      world: {
        segments: [segment(1, [createOf(D)]), segment(2, [inPlace])],
        resources: { T: rec(D, 'v1') },
        live: [[D, { DisplayName: 'v1' }]],
      },
      answers: { T: 'role-moved' },
      killAfterPop: 1,
    });
    await h.run();
    expect(h.saved().resources['T']?.physicalId).toBe('role-moved');
    const rerun = await h.run();
    expect(h.deletes).toEqual([]);
    expect(skipsOf(rerun.warnings, 'T', 'role-moved')).toHaveLength(1);
  }, 60_000);
});

describe('interrupts around the evidence write (#9741)', () => {
  for (const kind of KINDS) {
    it(`killed right after the evidence write: the re-run's older ${kind} deletes only copies the rollback made`, async () => {
      const h = harness({ world: olderWorld(kind), killAfterFirstEvidence: true });
      await h.run();
      await h.run();
      for (const id of h.deletes) expect(id.startsWith('role-re-')).toBe(true);
    }, 60_000);

    it(`the evidence write fails: the re-run's older ${kind} leaves the copy`, async () => {
      const h = harness({ world: olderWorld(kind), failEvidence: true, killAfterPop: 1 });
      const first = await h.run();
      expect(first.warnings.some((l) => l.includes('Could not save to the rollback journal'))).toBe(true);
      const rerun = await h.run();
      expect(h.deletes).toEqual([]);
      expect(rerun.warnings.some((l) => l.includes('Skipping T'))).toBe(true);
    }, 60_000);
  }
});

describe('what a re-create journals (#9741)', () => {
  it('the identity its create returned and the identity of the copy it re-created', async () => {
    const h = harness({ world: defaultWorld(), killAfterPop: 1 });
    await h.run();
    expect(h.journal.segments.at(-1)?.recreatedLinks?.['T']).toContainEqual({
      from: D,
      to: R,
      identity: h.identities.get(R),
      replacedIdentity: idOf(D),
    });
  }, 60_000);
});
