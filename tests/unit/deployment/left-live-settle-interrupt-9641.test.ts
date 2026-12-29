/** #9641: a waiting new copy the end pass settles after a Ctrl-C stays listed when it can be. */
import { describe, it, expect, vi } from 'vite-plus/test';
import { leftLiveNewCopies } from '../../../src/deployment/rollback-executor/left-live-new-copies.js';
import { newMovedIdCleanupQueue } from '../../../src/deployment/rollback-executor/replay-moved-id-cleanup.js';
import type { CompletedOperation } from '../../../src/deployment/rollback-executor.js';

const op = {
  logicalId: 'X',
  changeType: 'UPDATE',
  resourceType: 'AWS::SNS::Topic',
  physicalId: 'x-new-2',
  properties: { Tag: 'new' },
} as unknown as CompletedOperation;

function setup() {
  const run = leftLiveNewCopies({
    queue: newMovedIdCleanupQueue({}),
    newCopies: new Map(),
    settledReadersOf: () => [],
    failedReadersOf: () => [],
    listedReadersOf: () => [],
  });
  const pending = {
    finish: vi.fn(async () => true),
    keep: vi.fn(async () => {}),
    keepUnlisted: vi.fn(async () => {}),
  };
  run.wait(op, pending);
  return { run, pending };
}

describe('settling waiting new copies (#9641)', () => {
  it('deletes a copy nothing reads when the run was not interrupted', async () => {
    const { run, pending } = setup();
    await run.settle(false);
    expect(pending.finish).toHaveBeenCalledTimes(1);
    expect(pending.keep).not.toHaveBeenCalled();
  });

  it('keeps a listable copy listed after a Ctrl-C', async () => {
    const { run, pending } = setup();
    await run.settle(true);
    expect(pending.finish).not.toHaveBeenCalled();
    expect(pending.keep).toHaveBeenCalledWith('the rollback was interrupted');
  });
});
