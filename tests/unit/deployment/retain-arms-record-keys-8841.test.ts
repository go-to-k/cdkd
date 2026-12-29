/**
 * go-to-k/cdkd#8841: every Retain arm that leaves an access key in AWS records it before its record
 * is let go, so a later user delete, in this operation or another, refuses the key.
 */
import { newMovedIdCleanupQueue } from '../../../src/deployment/rollback-executor/replay-moved-id-cleanup.js';
import { describe, it, expect, vi } from 'vite-plus/test';
import {
  accessKeyDeleteRefusal,
  withStackAccessKeys,
} from '../../../src/deployment/stack-access-keys.js';
import { deleteOldIdAfterDeploy } from '../../../src/deployment/deploy-engine/replacement/cleanup-old-id.js';
import { queueMovedIdCleanup } from '../../../src/deployment/rollback-executor/replay-moved-id-cleanup.js';
import { deleteMarkedRecreate } from '../../../src/deployment/rollback-executor/replay-reverse-replacement/failures.js';
import { markCreatedBeforeFailure } from '../../../src/provisioning/auxiliary-failure.js';
import type { ResourceState } from '../../../src/types/state.js';

const KEY = 'AWS::IAM::AccessKey';
const keyRecord = (physicalId: string, extra: Partial<ResourceState> = {}): ResourceState => ({
  physicalId,
  resourceType: KEY,
  properties: { UserName: 'u' },
  ...extra,
});
const quiet = () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() });

async function recorded(arm: () => Promise<unknown>): Promise<{ written: string[]; refused: boolean }> {
  const written: string[] = [];
  let refused = false;
  await withStackAccessKeys(
    false,
    async () => {
      await arm();
      refused = accessKeyDeleteRefusal('AKIAKEPTEXAMPLE', 'u', 'User') !== undefined;
    },
    undefined,
    async (e) => void written.push(e.physicalId)
  );
  return { written, refused };
}

describe('Retain arms record the access key they keep', () => {
  it("the deploy's old-id cleanup under UpdateReplacePolicy: Retain", async () => {
    const provider = { delete: vi.fn() };
    const out = await recorded(() =>
      deleteOldIdAfterDeploy({} as never, { logger: quiet(), options: {} } as never, {
        logicalId: 'Key',
        oldResource: keyRecord('AKIAKEPTEXAMPLE'),
        deleteProvider: provider as never,
        deleteProvisionedBy: 'sdk',
        updateReplacePolicy: 'Retain',
        secrets: new Map(),
        noEchoDeleteValues: async () => undefined,
      })
    );
    expect(out).toEqual({ written: ['AKIAKEPTEXAMPLE'], refused: true });
    expect(provider.delete).not.toHaveBeenCalled();
  });

  it("a rollback's moved-off id under UpdateReplacePolicy: Retain", async () => {
    const queue = { onSuperseded: vi.fn(), cleanups: [], leftLiveReaders: [] } as never;
    const out = await recorded(() =>
      queueMovedIdCleanup(
        queue,
        {
          ctx: { logger: quiet() } as never,
          result: { warnings: 0 },
          mask: (t: string) => t,
          stateResources: { Key: keyRecord('AKIANEWEXAMPLE') },
        },
        { logicalId: 'Key' },
        keyRecord('AKIAKEPTEXAMPLE', { updateReplacePolicy: 'Retain' }),
        { oldPhysicalIdLeftForCleanup: true },
        { provider: { delete: vi.fn() } as never, provisionedBy: 'sdk', secrets: new Map() }
      )
    );
    expect(out).toEqual({ written: ['AKIAKEPTEXAMPLE'], refused: true });
  });

  it('a failed re-create that made a key under DeletionPolicy: Retain', async () => {
    const provider = { delete: vi.fn() };
    const error = markCreatedBeforeFailure(new Error('boom'), 'Key', KEY, 'AKIAKEPTEXAMPLE');
    const scope = {
      op: { logicalId: 'Key' },
      oldType: KEY,
      provider,
      properties: {},
      deletionPolicy: 'Retain',
      stateResources: {},
      region: 'us-east-1',
      logger: quiet(),
      mask: (t: string) => t,
      movedIdCleanups: newMovedIdCleanupQueue({}),
    } as never;
    const out = await recorded(() => deleteMarkedRecreate(error, scope));
    expect(out).toEqual({ written: ['AKIAKEPTEXAMPLE'], refused: true });
    expect(provider.delete).not.toHaveBeenCalled();
    // A failed write fails the op, naming the key it leaves, and still deletes nothing.
    await withStackAccessKeys(
      false,
      () =>
        expect(deleteMarkedRecreate(error, scope)).rejects.toMatchObject({
          code: 'KEPT_ACCESS_KEY_UNRECORDED',
          message: expect.stringMatching(/AKIAKEPTEXAMPLE before failing \(boom\)[\s\S]*SlowDown/),
        }),
      undefined,
      async () => {
        throw new Error('SlowDown');
      }
    );
    expect(provider.delete).not.toHaveBeenCalled();
  });
});
