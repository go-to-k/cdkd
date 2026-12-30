/**
 * go-to-k/cdkd#8841 (Codex M91): an orphaned CREATE keeps each id under its own type: the record
 * of the logical id may hold another type than the op created.
 */
import { newMovedIdCleanupQueue } from '../../../src/deployment/rollback-executor/replay-moved-id-cleanup.js';
import { describe, it, expect, vi } from 'vite-plus/test';
import {
  replayOrphanFlag,
  replayOrphanRetain,
} from '../../../src/deployment/rollback-executor/replay-orphan-delete.js';
import { withStackAccessKeys } from '../../../src/deployment/stack-access-keys.js';

const KEY = 'AWS::IAM::AccessKey';

function scope(record: { resourceType: string; physicalId: string } | undefined) {
  return {
    op: { logicalId: 'X', changeType: 'CREATE', resourceType: KEY, physicalId: 'AKIAOPEXAMPLE' },
    stateResources: record === undefined ? {} : { X: { ...record, properties: {} } },
    stackName: 'S',
    ctx: { recordEvent: vi.fn() },
    result: { orphaned: [], rolledBackCreates: [] },
    onOrphan: undefined,
    onRolledBackCreate: undefined,
    afterOp: undefined,
    logger: { info: vi.fn(), warn: vi.fn(), debug: vi.fn() },
    mask: (t: string) => t,
    movedIdCleanups: newMovedIdCleanupQueue({}),
  };
}

describe('an orphaned create keeps each id under its own type', () => {
  for (const [name, replay] of [
    ['Retain', replayOrphanRetain],
    ['--orphan', replayOrphanFlag],
  ] as const) {
    it(`${name}: a queue record's id is never kept as a key; the op's key is`, async () => {
      const keep = vi.fn(async (_e: { logicalId: string; resourceType: string; physicalId: string }) => undefined);
      await withStackAccessKeys(
        false,
        () => replay(scope({ resourceType: 'AWS::SQS::Queue', physicalId: 'q-url' }) as never),
        undefined,
        keep
      );
      expect(keep.mock.calls).toEqual([
        [{ logicalId: 'X', resourceType: KEY, physicalId: 'AKIAOPEXAMPLE' }],
      ]);
    });

    it(`${name}: a key record keeps both its id and the op's`, async () => {
      const keep = vi.fn(async (_e: { logicalId: string; resourceType: string; physicalId: string }) => undefined);
      await withStackAccessKeys(
        false,
        () => replay(scope({ resourceType: KEY, physicalId: 'AKIARECORDEXAMPLE' }) as never),
        undefined,
        keep
      );
      expect(keep.mock.calls.map(([e]) => e.physicalId)).toEqual([
        'AKIARECORDEXAMPLE',
        'AKIAOPEXAMPLE',
      ]);
    });
  }
});
