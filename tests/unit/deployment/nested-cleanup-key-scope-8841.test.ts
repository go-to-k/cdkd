/**
 * go-to-k/cdkd#8841 (Codex M39): a queued nested cleanup runs in the parent's async context, so it
 * binds its own access-key scope from the child state it re-reads under its lock.
 */
import { describe, it, expect, vi } from 'vite-plus/test';

vi.mock('../../../src/utils/logger.js', async () => {
  const fns = { setLevel: vi.fn(), debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), child: () => fns };
  return { getLogger: () => fns };
});

import { queueNestedCleanup } from '../../../src/deployment/deploy-engine/nested-cleanup.js';
import { NestedCleanupQueue, withNestedCleanupQueue } from '../../../src/deployment/nested-cleanup-scope.js';
import { ReplacementRunState } from '../../../src/deployment/deploy-engine/replacement/run-state.js';
import {
  recordStackAccessKeys,
  stackRecordsAccessKey,
  withStackAccessKeys,
} from '../../../src/deployment/stack-access-keys.js';
import type { StackState } from '../../../src/types/state.js';

const key = (id: string) => ({ physicalId: id, resourceType: 'AWS::IAM::AccessKey', properties: { UserName: 'u' } });
const row = { logicalId: 'Old', supersededAt: 1, state: { physicalId: 'q', resourceType: 'AWS::SQS::Queue', properties: {} } };

describe('a queued nested cleanup', () => {
  it("owns the child's keys, re-read under its lock, and none of the parent's", async () => {
    const child = { resources: { ChildKey: key('AKIACHILDEXAMPLE') }, supersededResources: [row] } as unknown as StackState;
    const parent = { resources: { ParentKey: key('AKIAPARENTEXAMPLE') } } as unknown as StackState;
    const log = { debug: vi.fn(), info: vi.fn(), warn: vi.fn() };
    const engine = {
      options: { parentStackInfo: { parentStack: 'P' } },
      stackRegion: 'us-east-1',
      replacementRun: new ReplacementRunState(),
      lockManager: { acquireLockWithRetry: vi.fn(async () => undefined), releaseLock: vi.fn(async () => undefined) },
      stateBackend: { getState: vi.fn(async () => ({ state: child, etag: 'e' })) },
      logger: log,
      interrupted: false,
    };
    const seen: boolean[][] = [];
    const queue = new NestedCleanupQueue();
    await withStackAccessKeys(false, async () => {
      recordStackAccessKeys(parent);
      const queued = withNestedCleanupQueue(queue, () =>
        queueNestedCleanup(engine as never, 'P~Child', { supersededResources: [row] } as never, async () => {
          seen.push([stackRecordsAccessKey('AKIAPARENTEXAMPLE'), stackRecordsAccessKey('AKIACHILDEXAMPLE')]);
        })
      );
      expect(queued).toBe(true);
      await queue.runAll({ interrupted: () => false }, log);
    });
    expect(engine.stateBackend.getState).toHaveBeenCalled();
    expect(seen).toEqual([[false, true]]);
  });
});
