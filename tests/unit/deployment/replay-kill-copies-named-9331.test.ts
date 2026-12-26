/**
 * go-to-k/cdkd#9331 class: every reverse-replacement arm that deletes a copy and moves the record.
 * A kill at any save, or on either side of any delete, followed by the next deploy's first step,
 * leaves every live copy named by a record or a superseded entry; a re-run of the rollback from
 * there deletes no copy but the replacement's new one.
 */
import { describe, it, expect, vi } from 'vite-plus/test';
import type { CompletedOperation } from '../../../src/deployment/rollback-executor.js';
import { supersededResourcesOf } from '../../../src/deployment/superseded-resources.js';
import {
  driver,
  namedIds,
  nextDeploy,
  readoptOp,
  rec,
  NEW,
  OLD,
  TYPE,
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

const reversal = (extra: Partial<CompletedOperation>): CompletedOperation => ({
  logicalId: 'Topic',
  changeType: 'UPDATE',
  resourceType: TYPE,
  provisionedBy: 'sdk',
  physicalId: NEW,
  previousState: rec(OLD),
  ...extra,
});

const ARMS: Array<{ name: string; live: string[]; op: () => CompletedOperation }> = [
  { name: 're-adopt, UpdateReplacePolicy Retain', live: [OLD, NEW], op: () => readoptOp('retained') },
  { name: 're-adopt, a survivor read alive', live: [OLD, NEW], op: () => readoptOp('kept') },
  { name: 're-adopt, a deferred delete', live: [OLD, NEW], op: () => readoptOp('deferred') },
  { name: 're-create first, then delete the new copy', live: [NEW], op: () => reversal({}) },
  {
    name: 'delete the new copy first, then re-create',
    live: [NEW],
    op: () => reversal({ oldDeletedBeforeCreate: true }),
  },
];

describe('a killed reverse replacement leaves no live copy unnamed (#9331 class)', () => {
  for (const arm of ARMS) {
    it(arm.name, async () => {
      const d = driver(new Set(arm.live), { Topic: rec(NEW) });
      const result = await d.run([arm.op()]);
      expect(result.failures).toBe(0);
      expect(d.deleted).toContain(NEW);
      const points = d.kills.slice(1);
      expect(points.some((p) => p.at.startsWith('after deleting'))).toBe(true);
      for (const point of points) {
        const next = await nextDeploy(point);
        const named = namedIds(next);
        for (const id of point.live) expect(named.has(id), `${point.at}: ${id}`).toBe(true);
        const rerunLive = new Set(point.live);
        const rerun = driver(rerunLive, structuredClone(point.saved.resources), {
          base: structuredClone(supersededResourcesOf(point.saved)),
        });
        await rerun.run([arm.op()]);
        // Only the replacement's new copy is ever the re-run's to delete.
        expect(rerun.deleted.filter((id) => id !== NEW), `${point.at}: re-run`).toEqual([]);
      }
    });
  }
});
