/**
 * go-to-k/cdkd#9331: a re-adopt of a kept old resource points the record at the old copy and lists
 * the new copy superseded in one save before the new copy's delete, so a kill at any point leaves
 * each live copy named by a saved record, and neither the next deploy nor a re-run of the rollback
 * re-creates the resource or deletes the old copy.
 */
import { describe, it, expect, vi } from 'vite-plus/test';
import type { CompletedOperation } from '../../../src/deployment/rollback-executor.js';
import {
  supersededAfterRollback,
  supersededResourcesOf,
} from '../../../src/deployment/superseded-resources.js';
import { ProvisioningError } from '../../../src/utils/error-handler.js';
import { markNonRetryable } from '../../../src/deployment/retryable-errors.js';
import { markDeleteChangedNothing } from '../../../src/provisioning/delete-started.js';
import type { SupersededResourceRecord } from '../../../src/types/state.js';
import {
  driver,
  namedIds,
  nextDeploy,
  readoptOp,
  rec,
  NEW,
  OLD,
  TYPE,
  type ReadoptEntry,
} from './_replay-kill-driver.js';

vi.mock('../../../src/deployment/retry.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../src/deployment/retry.js')>();
  return { ...actual, withRetry: vi.fn((fn: () => Promise<unknown>) => fn()) };
});

vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({}),
  setAwsClients: vi.fn(),
  AwsClients: vi.fn(),
}));

const ENTRIES: ReadoptEntry[] = ['retained', 'kept', 'deferred'];

describe('a killed re-adopt leaves every live copy named (#9331)', () => {
  for (const entry of ENTRIES) {
    it(`${entry}: the record names the old copy and the new one is listed before its delete`, async () => {
      const state = { Topic: rec(NEW) };
      const base: SupersededResourceRecord[] | undefined =
        entry === 'deferred' ? [{ logicalId: 'Topic', supersededAt: 1, state: rec(OLD) }] : undefined;
      const d = driver(new Set([OLD, NEW]), state, { ...(base !== undefined && { base }) });
      const result = await d.run([readoptOp(entry)]);
      expect(result.failures).toBe(0);
      expect(d.deleted).toEqual([NEW]);
      const before = d.kills.find((k) => k.at === `before deleting ${NEW}`)!;
      expect(before.saved.resources['Topic']?.physicalId).toBe(OLD);
      expect(supersededResourcesOf(before.saved).map((e) => e.state.physicalId)).toEqual([NEW]);
      expect(d.store.saved.resources['Topic']?.physicalId).toBe(OLD);
      expect(supersededResourcesOf(d.store.saved)).toEqual([]);
    });

    it(`${entry}: at every kill point from the first save on, each live copy is named`, async () => {
      const d = driver(new Set([OLD, NEW]), { Topic: rec(NEW) });
      await d.run([readoptOp(entry)]);
      const points = d.kills.slice(1);
      expect(points.length).toBeGreaterThanOrEqual(4);
      for (const point of points) {
        const named = namedIds(point.saved);
        for (const id of point.live) expect(named.has(id), `${point.at}: ${id}`).toBe(true);
      }
    });

    it(`${entry}: after a kill past the delete, the next deploy keeps the old copy's record`, async () => {
      const d = driver(new Set([OLD, NEW]), { Topic: rec(NEW) });
      await d.run([readoptOp(entry)]);
      const afterDelete = d.kills.find((k) => k.at === `after deleting ${NEW}`)!;
      expect(afterDelete.live).toEqual(new Set([OLD]));
      const next = await nextDeploy(afterDelete);
      expect(next.resources['Topic']?.physicalId).toBe(OLD);
    });

    it(`${entry}: a re-run of the rollback after a kill never deletes the old copy`, async () => {
      const d = driver(new Set([OLD, NEW]), { Topic: rec(NEW) });
      await d.run([readoptOp(entry)]);
      for (const point of d.kills.slice(1)) {
        const rerunLive = new Set(point.live);
        const rerun = driver(rerunLive, structuredClone(point.saved.resources), {
          base: structuredClone(supersededResourcesOf(point.saved)),
        });
        const result = await rerun.run([readoptOp(entry)]);
        expect(rerun.deleted, point.at).not.toContain(OLD);
        expect(rerunLive.has(OLD), point.at).toBe(true);
        expect(result.failures, point.at).toBe(0);
      }
    });
  }

  const failing = (): Error =>
    markNonRetryable(new ProvisioningError('InternalFailure: the delete failed', TYPE, 'Topic', NEW));

  for (const automatic of [false, true]) {
    it(`a failed delete saves the record back on the new copy, marked, with the old copy's entry (${automatic ? 'automatic' : 'cdkd rollback'})`, async () => {
      const state = { Topic: rec(NEW) };
      const d = driver(new Set([OLD, NEW]), state, {
        automatic,
        base: [{ logicalId: 'Topic', supersededAt: 1, state: rec(OLD) }],
        deleteError: failing(),
      });
      const result = await d.run([readoptOp('deferred')]);
      expect(result.failures).toBe(1);
      expect(state.Topic.physicalId).toBe(NEW);
      // What S3 holds if nothing saves again.
      expect(d.store.saved.resources['Topic']?.physicalId).toBe(NEW);
      expect(supersededResourcesOf(d.store.saved).map((e) => e.state.physicalId)).toEqual([OLD]);
      expect(d.store.saved.destroyUnsettled).toBeDefined();
      // A re-run from there re-adopts again.
      const rerunLive = new Set([OLD, NEW]);
      const rerun = driver(rerunLive, structuredClone(d.store.saved.resources), {
        base: structuredClone(supersededResourcesOf(d.store.saved)),
      });
      expect((await rerun.run([readoptOp('deferred')])).failures).toBe(0);
      expect(rerun.deleted).toEqual([NEW]);
      expect(rerun.store.saved.resources['Topic']?.physicalId).toBe(OLD);
    });
  }

  it('an undo save that does not land keeps both copies named in every later save', async () => {
    const state = { Topic: rec(NEW) };
    const d = driver(new Set([OLD, NEW]), state, { failSaves: [2, 3], deleteError: failing() });
    const result = await d.run([readoptOp('kept')]);
    expect(result.failures).toBe(1);
    d.saveAgain();
    expect(d.store.saved.resources['Topic']?.physicalId).toBe(OLD);
    expect(supersededResourcesOf(d.store.saved).map((e) => e.state.physicalId)).toEqual([NEW]);
  });

  it('a delete that changed nothing saves the record back unmarked', async () => {
    const d = driver(new Set([OLD, NEW]), { Topic: rec(NEW) }, {
      deleteError: markDeleteChangedNothing(failing()),
    });
    await d.run([readoptOp('kept')]);
    expect(d.store.saved.resources['Topic']?.physicalId).toBe(NEW);
    expect(d.store.saved.destroyUnsettled).toBeUndefined();
  });

  it('a new copy whose delete failed keeps what it reads, in this run and the re-run', async () => {
    const FN = 'fn-1';
    const ops = (): CompletedOperation[] => [
      { logicalId: 'Fn', changeType: 'CREATE', resourceType: TYPE, physicalId: FN },
      readoptOp('kept'),
    ];
    const live = new Set([OLD, NEW, FN]);
    const state = { Topic: rec(NEW, { dependencies: ['Fn'] }), Fn: rec(FN) };
    const d = driver(live, state, { deleteErrorFor: NEW, deleteError: failing() });
    await d.run(ops());
    expect(d.deleted).not.toContain(FN);
    const rerun = driver(live, structuredClone(d.store.saved.resources), {
      base: structuredClone(supersededResourcesOf(d.store.saved)),
    });
    await rerun.run(ops());
    // The re-run deletes the new copy before what it reads.
    expect(rerun.deleted).toEqual([NEW, FN]);
  });

  it('a re-point save that does not land sends no delete and keeps the record', async () => {
    const state = { Topic: rec(NEW) };
    const d = driver(new Set([OLD, NEW]), state, { failSave: true });
    const result = await d.run([readoptOp('kept')]);
    expect(result.failures).toBe(1);
    expect(d.provider.delete).not.toHaveBeenCalled();
    expect(state.Topic.physicalId).toBe(NEW);
    expect(supersededResourcesOf(d.pending)).toEqual([]);
  });

  it('the re-point save names no record suspect: the next deploy reads nothing', async () => {
    const d = driver(new Set([OLD, NEW]), { Topic: rec(NEW) });
    await d.run([readoptOp('kept')]);
    const before = d.kills.find((k) => k.at === `before deleting ${NEW}`)!;
    expect(before.saved.destroyUnsettled).toBeUndefined();
  });

  it('the re-point is saved before the delete with no marker save to carry it', async () => {
    const d = driver(new Set([OLD, NEW]), { Topic: rec(NEW) }, { unmarked: true });
    await d.run([readoptOp('retained')]);
    const before = d.kills.find((k) => k.at === `before deleting ${NEW}`)!;
    expect(before.saved.resources['Topic']?.physicalId).toBe(OLD);
    expect(supersededResourcesOf(before.saved).map((e) => e.state.physicalId)).toEqual([NEW]);
  });

  it('a driver that cannot list superseded copies re-points after the delete', async () => {
    const state = { Topic: rec(NEW) };
    const d = driver(new Set([OLD, NEW]), state, { unlisted: true });
    await d.run([readoptOp('retained')]);
    const before = d.kills.find((k) => k.at === `before deleting ${NEW}`)!;
    expect(before.saved.resources['Topic']?.physicalId).toBe(NEW);
    expect(state.Topic.physicalId).toBe(OLD);
  });
});
