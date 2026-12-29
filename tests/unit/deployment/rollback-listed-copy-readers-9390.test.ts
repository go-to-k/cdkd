/**
 * A rollback that cannot delete a reversed replacement's new copy keeps it listed in
 * `supersededResources`; what that copy's record depends on (a custom resource's handler the failed
 * deploy created) is kept until the next deploy deletes the copy.
 */
import { describe, it, expect, vi } from 'vite-plus/test';
import { listedCopyReaders } from '../../../src/deployment/rollback-executor/listed-copy-readers.js';
import { settledReadersWhy } from '../../../src/deployment/rollback-executor/replay-scope.js';
import { segmentCleanupOptions } from '../../../src/deployment/rollback-executor/replay-moved-id-cleanup.js';
import type { StackState, SupersededResourceRecord } from '../../../src/types/state.js';
import { rec, runScenario, T_NEW } from './_listed-copy-readers-driver.js';

vi.mock('../../../src/deployment/retry.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../src/deployment/retry.js')>();
  return { ...actual, withRetry: vi.fn((fn: () => Promise<unknown>) => fn()) };
});

vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({}),
  setAwsClients: vi.fn(),
  AwsClients: vi.fn(),
}));

const row = (logicalId: string, physicalId: string, deps: unknown): SupersededResourceRecord => ({
  logicalId,
  supersededAt: 1,
  state: { ...rec(physicalId), dependencies: deps as string[] },
});

describe('a kept new copy keeps the resource it depends on (#9390)', () => {
  it('the handler the failed deploy created survives the new copy a failed delete keeps', async () => {
    const run = await runScenario({
      arm: 'create',
      source: 'recorded',
      shape: 'unheld',
      automatic: false,
    });
    expect(run.deleted).toEqual([]);
    expect(run.state['T']?.physicalId).toBe(T_NEW);
    expect(run.warnings).toContainEqual(
      expect.stringContaining(
        'keeping created T (t-new): L, whose other copy state keeps for the next deploy to delete, still uses it.'
      )
    );
  });

  it('a reversed replacement keeps its new copy listed, saying which copy reads it', async () => {
    const run = await runScenario({
      arm: 'renamed',
      source: 'loaded',
      shape: 'unheld',
      automatic: true,
    });
    expect(run.warnings).toContainEqual(
      expect.stringContaining(
        'the new resource (t-new) was not deleted: L, whose other copy state keeps for the next deploy to delete, still uses it.'
      )
    );
  });
});

describe('a kept created resource keeps what it reads (#9390)', () => {
  it('keeps a created resource the kept one depends on', async () => {
    const run = await runScenario({
      arm: 'create',
      source: 'loaded',
      shape: 'unheld',
      automatic: false,
      targetReadsCreated: true,
    });
    expect(run.deleted).toEqual([]);
    expect(run.state['A']?.physicalId).toBe('a-1');
    expect(run.warnings).toContainEqual(
      expect.stringContaining(
        'keeping created A (a-1): T, which this rollback keeps in state, still uses it.'
      )
    );
  });

  it('deletes it when nothing keeps the resource reading it', async () => {
    const run = await runScenario({
      arm: 'create',
      source: 'loaded',
      shape: 'settled',
      automatic: false,
      targetReadsCreated: true,
    });
    expect(run.deleted).toEqual([T_NEW, 'a-1']);
  });
});

describe('a reversal whose new copy cannot be listed (#9390)', () => {
  for (const arm of ['renamed', 'inline'] as const) {
    it(`${arm}: refuses rather than deleting the new copy a listed copy reads`, async () => {
      const run = await runScenario({
        arm,
        source: 'loaded',
        shape: 'unheld',
        automatic: false,
        unlistableTarget: true,
      });
      expect(run.deleted).not.toContain(T_NEW);
      expect(run.state['T']?.physicalId).toBe(T_NEW);
      // The listed copy stays on every re-run (#9393): the reversal is settled, not retried.
      expect(run.result.failures).toBe(0);
      // R's old configuration names T's old copy, which is not back, so R stays too (#9401).
      expect(run.result.skipped).toBe(arm === 'renamed' ? 2 : 1);
      expect(run.warnings).toContainEqual(
        expect.stringContaining(
          "not reversing the replacement of T: L, whose other copy state keeps for the next deploy to delete, still uses its new resource (t-new), which this reversal cannot keep, so it is left as the deploy made it. Run 'cdkd deploy S' to re-converge it."
        )
      );
      if (arm === 'renamed') {
        expect(run.state['R']?.properties).toEqual({ DisplayName: 'r-1' });
        expect(run.warnings).toContainEqual(
          expect.stringContaining('Rollback: leaving R as the deploy left it')
        );
      }
    });
  }
});

describe('a delete-first reversal (#9390)', () => {
  it('refuses rather than deleting the new copy a listed copy reads', async () => {
    const run = await runScenario({
      arm: 'inline',
      source: 'loaded',
      shape: 'unheld',
      automatic: false,
      deleteFirst: true,
    });
    expect(run.deleted).not.toContain(T_NEW);
    expect(run.state['T']?.physicalId).toBe(T_NEW);
    expect(run.result.failures).toBe(0);
    expect(run.warnings).toContainEqual(
      expect.stringContaining('not reversing the replacement of T: L, whose other copy')
    );
  });
});

describe('an old copy the rollback fails to take back (#9390)', () => {
  it('keeps what it reads through its failed op, not its listing', async () => {
    const run = await runScenario({
      arm: 'create',
      source: 'deferred',
      shape: 'restored',
      automatic: false,
      readoptFails: true,
    });
    expect(run.deleted).not.toContain(T_NEW);
    expect(run.state['T']?.physicalId).toBe(T_NEW);
    expect(run.warnings).toContainEqual(
      expect.stringContaining('Not deleting created T yet: L did not revert')
    );
  });
});

describe('a re-adopt whose new copy cannot be listed (#9390)', () => {
  it('refuses while a listed copy uses it, keeping the new copy', async () => {
    const run = await runScenario({
      arm: 'readopt',
      source: 'loaded',
      shape: 'unheld',
      automatic: false,
      unlistableTarget: true,
    });
    expect(run.deleted).toEqual([]);
    expect(run.state['T']?.physicalId).toBe(T_NEW);
    expect(run.warnings).toContainEqual(
      expect.stringContaining('T yet: L did not revert and still uses its new resource (t-new)')
    );
  });
});

describe('listedCopyReaders', () => {
  const state = { L: rec('l-old'), T: rec('t-new') };

  it('names a listed copy whose record depends on the target', () => {
    expect(listedCopyReaders('T', [row('L', 'l-new', ['T'])], state, new Map())).toEqual(['L']);
  });

  it('skips a held copy, the target, a reader of something else, a kept key and an old copy taken back', () => {
    expect(
      listedCopyReaders(
        'T',
        [
          row('L', 'l-old', ['T']),
          row('T', 't-old', ['T']),
          row('M', 'm-new', ['Other']),
          { ...row('K', 'k-old', ['T']), heldForCredentialReaders: { holders: [] } },
          row('R', 'r-old', ['T']),
        ],
        state,
        new Map([['R', rec('r-old', ['T'])]])
      )
    ).toEqual([]);
  });

  it.each([
    ['waits for a record of another type', {}, ['L']],
    ['is given up under a retained record of another type', { deletionPolicy: 'Retain' as const }, []],
  ])('counts a listed copy that %s: %j', (_what, extra, expected) => {
    const policy = { ...rec('l-new'), resourceType: 'AWS::Test::Policy' };
    const held = { ...state, P: policy, Q: { ...policy, ...extra } };
    expect(listedCopyReaders('T', [row('L', 'l-new', ['T'])], held, new Map())).toEqual(expected);
  });

  it('reads no dependency from a malformed list', () => {
    expect(
      listedCopyReaders('T', [row('L', 'l-new', 'T'), row('M', 'm-new', null)], state, new Map())
    ).toEqual([]);
  });
});

describe('which old copies a rollback takes back (#9390)', () => {
  it("skips a replaced op's deferred old copy whose saved properties were rewritten", async () => {
    const run = await runScenario({
      arm: 'create',
      source: 'deferred',
      shape: 'restored',
      automatic: false,
      normalizedRow: true,
    });
    expect(run.deleted).toContain(T_NEW);
  });

  it("counts the id an in-place update kept, which the rollback moves off: it carries the forward record", async () => {
    const run = await runScenario({
      arm: 'create',
      source: 'loaded',
      shape: 'unheld',
      automatic: false,
      movedInPlace: true,
    });
    expect(run.state['L']?.physicalId).toBe('l-moved');
    expect(run.deleted).not.toContain(T_NEW);
    expect(run.state['T']?.physicalId).toBe(T_NEW);
  });

  it('skips the old copy of a type change that kept its id', async () => {
    // T's re-adopt runs before L's, while L's old copy is still listed.
    const run = await runScenario({
      arm: 'readopt',
      source: 'deferred',
      shape: 'restored',
      automatic: false,
      typeChange: true,
    });
    expect(run.deleted).toContain(T_NEW);
  });

  it("counts a delete-first replacement's reused id: its listed row is the forward copy", async () => {
    const run = await runScenario({
      arm: 'create',
      source: 'loaded',
      shape: 'unheld',
      automatic: false,
      sameIdListed: true,
    });
    expect(run.deleted).not.toContain(T_NEW);
    expect(run.state['T']?.physicalId).toBe(T_NEW);
  });
});

describe("segmentCleanupOptions' listedCopies", () => {
  it('reads both lists live, so an entry the run drops stops counting', () => {
    const host: Pick<StackState, 'supersededResources'> = {};
    const base: Pick<StackState, 'supersededResources'> = {
      supersededResources: [row('L', 'l-new', ['T'])],
    };
    const cleanup = segmentCleanupOptions(true, host, base);
    cleanup.onSuperseded(row('M', 'm-new', ['T']));
    expect(cleanup.listedCopies().map((r) => r.logicalId)).toEqual(['M', 'L']);
    cleanup.onSupersededSettled(row('L', 'l-new', ['T']));
    expect(cleanup.listedCopies().map((r) => r.logicalId)).toEqual(['M']);
  });
});

describe('settledReadersWhy', () => {
  it('names a listed copy on its own and among other kinds', () => {
    expect(settledReadersWhy({ blocking: [], settled: ['L'], settledListed: ['L'] })).toBe(
      'whose other copy state keeps for the next deploy to delete'
    );
    expect(
      settledReadersWhy({
        blocking: [],
        settled: ['L', 'O'],
        settledListed: ['L'],
        settledOrphaned: ['O'],
      })
    ).toBe('left in place by --orphan or with a copy the next deploy deletes');
  });
});
