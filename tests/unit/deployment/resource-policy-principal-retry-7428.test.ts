import { describe, it, expect, vi } from 'vite-plus/test';
import {
  IAM_PROPAGATION_MAX_RETRIES,
  withResourcePolicyPrincipalRetry,
  withRetry,
} from '../../../src/deployment/retry.js';
import { isMarkedNonRetryable } from '../../../src/deployment/retryable-errors.js';

// go-to-k/cdkd#7428: the in-provider retry of a resource-policy write made
// after the main create call.
function principalRefusal(): Error {
  return Object.assign(
    new Error("Invalid parameter at 'PolicyText' failed to satisfy constraint: 'Principal not found'"),
    { name: 'InvalidParameterException' }
  );
}

describe('withResourcePolicyPrincipalRetry (#7428)', () => {
  it('retries the principal refusal until the write is accepted', async () => {
    const op = vi.fn().mockRejectedValueOnce(principalRefusal()).mockResolvedValueOnce('ok');
    const sleep = vi.fn(async () => {});

    await expect(withResourcePolicyPrincipalRetry(op, 'Repo', { sleep })).resolves.toBe('ok');
    expect(op).toHaveBeenCalledTimes(2);
  });

  it('throws any other refusal on the first attempt', async () => {
    const denied = Object.assign(
      new Error('User: arn:aws:iam::1:user/x is not authorized to perform: ecr:SetRepositoryPolicy'),
      { name: 'AccessDeniedException' }
    );
    const op = vi.fn().mockRejectedValue(denied);
    const sleep = vi.fn(async () => {});

    await expect(withResourcePolicyPrincipalRetry(op, 'Repo', { sleep })).rejects.toBe(denied);
    expect(op).toHaveBeenCalledTimes(1);
    expect(isMarkedNonRetryable(denied)).toBe(false);
  });

  it('on running out, warns and marks the refusal non-retryable so the engine does not replay create()', async () => {
    const refusal = principalRefusal();
    const op = vi.fn().mockRejectedValue(refusal);
    const sleep = vi.fn(async () => {});
    const warn = vi.fn();

    const err = await withResourcePolicyPrincipalRetry(op, 'Repo', {
      sleep,
      logger: { debug: () => {}, warn },
    }).catch((e: unknown) => e);

    expect(err).toBe(refusal);
    expect(op).toHaveBeenCalledTimes(IAM_PROPAGATION_MAX_RETRIES + 1);
    expect(isMarkedNonRetryable(err)).toBe(true);
    expect(warn).toHaveBeenCalledWith(expect.stringMatching(/Repo: AWS still refused a principal/));

    // The engine's outer retry (default schedule) now stops at once instead of
    // re-running the create that owns this write.
    const outer = vi.fn().mockRejectedValue(err);
    await expect(withRetry(outer, 'Repo', { sleep })).rejects.toBe(refusal);
    expect(outer).toHaveBeenCalledTimes(1);
  });
});
