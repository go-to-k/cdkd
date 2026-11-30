import { describe, it, expect, vi, beforeEach, afterEach } from 'vite-plus/test';

vi.mock('../../../src/utils/logger.js', () => {
  const childLogger = {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    child: vi.fn(function (this: unknown) { return this; }),
  };
  return {
    getLogger: () => ({
      child: () => childLogger,
      debug: vi.fn(),
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
    }),
  };
});

import { EFSProvider } from '../../../src/provisioning/providers/efs-provider.js';
import { createMaskedLogSinks } from '../../../src/provisioning/masked-retry-logger.js';

// go-to-k/cdkd#7428: PutFileSystemPolicy refuses a principal IAM has not
// propagated yet. The EFS control-plane retry treats that refusal as transient.
const log = createMaskedLogSinks({ debug: () => {}, warn: () => {} }, undefined);

function refusal(message: string, name: string): Error {
  return Object.assign(new Error(message), { name });
}

describe('EFS control-plane retry on a fresh policy principal (#7428)', () => {
  let provider: EFSProvider;

  beforeEach(() => {
    vi.useFakeTimers();
    provider = new EFSProvider();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('retries "Policy contains invalid Principal block" until it is accepted', async () => {
    const op = vi
      .fn()
      .mockRejectedValueOnce(
        refusal('Policy contains invalid Principal block.', 'InvalidPolicyException')
      )
      .mockResolvedValueOnce('ok');

    const pending = provider.retryOnTransientControlPlane(op, 'set FileSystemPolicy', log);
    await vi.advanceTimersByTimeAsync(2_000);

    await expect(pending).resolves.toBe('ok');
    expect(op).toHaveBeenCalledTimes(2);
  });

  it('does not retry another policy refusal', async () => {
    const op = vi
      .fn()
      .mockRejectedValue(refusal('Policy contains invalid action.', 'InvalidPolicyException'));

    await expect(
      provider.retryOnTransientControlPlane(op, 'set FileSystemPolicy', log)
    ).rejects.toThrow('Policy contains invalid action.');
    expect(op).toHaveBeenCalledTimes(1);
  });
});
