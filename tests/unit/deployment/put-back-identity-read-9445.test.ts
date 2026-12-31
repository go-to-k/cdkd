/**
 * go-to-k/cdkd#9445: the update that puts back a setting the revert left is a second send to the
 * same id, so a copy only an earlier run re-created gets the same identity read before it.
 */
import { describe, expect, it, vi } from 'vite-plus/test';
import { putBackAfter } from '../../../src/deployment/rollback-executor/replay-put-back.js';
import type { ResourceProvider } from '../../../src/types/resource.js';
import type { ResourceState } from '../../../src/types/state.js';

const record: ResourceState = {
  physicalId: 'role-d',
  resourceType: 'AWS::IAM::Role',
  properties: { MaxSessionDuration: 3600 },
  provisionedBy: 'sdk',
};

const resendWith = (beforeSend: (() => Promise<void>) | undefined) => {
  const update = vi.fn(async () => ({ physicalId: 'role-d', wasReplaced: false }));
  const provider = { update, disableOuterRetry: true } as unknown as ResourceProvider;
  const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
  const back = putBackAfter(
    { physicalId: 'role-d', wasReplaced: false },
    {
      provider,
      op: { logicalId: 'T', resourceType: 'AWS::IAM::Role' } as never,
      physicalId: 'role-d',
      forwardProps: { MaxSessionDuration: 7200 },
      applied: true,
      restored: record,
      current: record,
      maskStackSecretNames: undefined,
      shared: {},
      ctx: { region: 'us-east-1', logger } as never,
      isInterrupted: undefined,
      secrets: new Map() as never,
      mask: (text) => text,
      inScope: (fn) => fn(),
      beforeSend,
    }
  );
  return { update, resend: () => back.resend!({ MaxSessionDuration: 3600 }, { MaxSessionDuration: 7200 }, () => {}) };
};

describe('the put-back after a revert (#9445)', () => {
  it('reads before its send, and sends nothing once the read refuses', async () => {
    const { update, resend } = resendWith(async () => {
      throw new Error('skipped: ids are reused');
    });
    await expect(resend()).rejects.toThrow('ids are reused');
    expect(update).not.toHaveBeenCalled();
  });

  it('sends when the read passes', async () => {
    const read = vi.fn(async () => undefined);
    const { update, resend } = resendWith(read);
    await resend();
    expect(read).toHaveBeenCalledTimes(1);
    expect(update).toHaveBeenCalledTimes(1);
  });
});
