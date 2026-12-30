/** #9641: a Ctrl-C during the last waiting new-copy delete is reported as an interrupted run. */
import { describe, it, expect, vi } from 'vite-plus/test';
import { replay, splitWorld } from './_queued-reader-hold-harness.js';

// The split copy waits for the end cleanup only while the reader's id stays queued past its step.
vi.mock('../../../src/deployment/rollback-executor/ready-moved-id-cleanups.js', async (original) => ({
  ...(await original<typeof import('../../../src/deployment/rollback-executor/ready-moved-id-cleanups.js')>()),
  readyMovedIdCleanups: () => ({ beforeStep: () => Promise.resolve(), stepDone: () => undefined }),
}));

describe('the waiting new-copy pass under a Ctrl-C (#9641)', () => {
  it('reports the interrupt that lands during its last delete', async () => {
    const world = splitWorld();
    world.interruptOnDelete = 'X:x-new-2';
    const result = await replay(world);
    expect(world.deleted).toEqual(['Reader:reader-old', 'X:x-new-2']);
    expect(result.interrupted).toBe(true);
  });
});
