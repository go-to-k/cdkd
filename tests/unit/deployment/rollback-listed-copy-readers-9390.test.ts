/**
 * A rollback that cannot delete a reversed replacement's new copy keeps it listed in
 * `supersededResources`; what that copy's record depends on (a custom resource's handler the failed
 * deploy created) is kept until the next deploy deletes the copy.
 */
import { describe, it, expect, vi } from 'vite-plus/test';
import {
  ListedCopies,
  listedCopyReaders,
} from '../../../src/deployment/rollback-executor/listed-copy-readers.js';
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
    expect(listedCopyReaders('T', [row('L', 'l-new', ['T'])], state)).toEqual(['L']);
  });

  it('skips a copy a record holds, the target itself, and one naming something else', () => {
    expect(
      listedCopyReaders(
        'T',
        [row('L', 'l-old', ['T']), row('T', 't-old', ['T']), row('M', 'm-new', ['Other'])],
        state
      )
    ).toEqual([]);
  });

  it('reads no dependency from a malformed list', () => {
    expect(listedCopyReaders('T', [row('L', 'l-new', 'T'), row('M', 'm-new', null)], state)).toEqual(
      []
    );
  });
});

describe('ListedCopies', () => {
  it('reads the live lists when a driver passes them', () => {
    const live = [row('L', 'l-new', ['T'])];
    const listed = new ListedCopies(() => live, []);
    listed.noteRecorded(row('M', 'm-new', ['T']));
    expect(listed.rows()).toBe(live);
  });

  it('without them, adds what the run recorded and drops what it settled', () => {
    const loaded = row('L', 'l-new', ['T']);
    const listed = new ListedCopies(undefined, [loaded]);
    const recorded = row('M', 'm-new', ['T']);
    listed.noteRecorded(recorded);
    expect(listed.rows()).toEqual([loaded, recorded]);
    listed.noteSettled(row('L', 'l-new', ['T']));
    expect(listed.rows()).toEqual([recorded]);
    // Listed again after a settle (an undo puts it back): read again.
    listed.noteRecorded(row('L', 'l-new', ['T']));
    expect(listed.rows().map((r) => r.logicalId)).toEqual(['L', 'M', 'L']);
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
