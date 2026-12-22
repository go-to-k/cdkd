import { describe, it, expect, vi } from 'vite-plus/test';
import { withRetry } from '../../../src/deployment/retry.js';
import {
  isRetryableTransientError,
  markNonRetryable,
  isThrottlingError,
  isTransientServerError,
  TRANSIENT_SERVER_ERROR_STATUS_CODES,
} from '../../../src/deployment/retryable-errors.js';
import { ProvisioningError } from '../../../src/utils/error-handler.js';

const awsInternalFailure = (): Error => {
  const e = new Error('UnknownError');
  e.name = 'InternalFailure';
  (e as unknown as { $metadata: unknown }).$metadata = {
    httpStatusCode: 500,
    requestId: 'ebf581cc-6072-5ffc-943a-e33312488615',
  };
  return e;
};

const wrapped = (aws: Error): ProvisioningError =>
  new ProvisioningError(
    `Failed to create SQS queue policy StressQueuePolicyDC3E35C3: ${aws.message}`,
    'AWS::SQS::QueuePolicy',
    'StressQueuePolicyDC3E35C3',
    'https://sqs.us-east-1.amazonaws.com/1/StressQueue',
    aws
  );

const propagationError = (): ProvisioningError => {
  const e = new Error('Invalid value for the parameter Policy.');
  e.name = 'InvalidAttributeValue';
  (e as unknown as { $metadata: unknown }).$metadata = { httpStatusCode: 400 };
  return wrapped(e);
};

const makeLogger = () => ({
  debug: vi.fn<(message: string) => void>(),
  warn: vi.fn<(message: string) => void>(),
});

describe('isTransientServerError (issue #2026)', () => {
  it('finds the status through the provider wrapper, where the message is useless', () => {
    const err = wrapped(awsInternalFailure());
    expect(err.message).toContain('UnknownError');
    expect(isTransientServerError(err)).toBe(true);
    expect(isRetryableTransientError(err, err.message)).toBe(true);
  });

  it('covers the whole SDK transient set and nothing outside it', () => {
    // Must match TRANSIENT_ERROR_STATUS_CODES in @smithy/service-error-classification.
    expect([...TRANSIENT_SERVER_ERROR_STATUS_CODES].sort((a, b) => a - b)).toEqual([
      500, 502, 503, 504,
    ]);
    for (const status of [500, 502, 503, 504]) {
      const e = new Error('UnknownError');
      (e as unknown as { $metadata: unknown }).$metadata = { httpStatusCode: status };
      expect(isTransientServerError(wrapped(e))).toBe(true);
    }
    for (const status of [400, 403, 404, 409, 501]) {
      const e = new Error('nope');
      (e as unknown as { $metadata: unknown }).$metadata = { httpStatusCode: status };
      expect(isTransientServerError(wrapped(e))).toBe(false);
    }
  });

  it('leaves isThrottlingError narrow, so the seven throttle-only call sites are unchanged', () => {
    // Throttle-only callers need `isThrottlingError` narrow: do not merge the two status sets.
    const err = wrapped(awsInternalFailure());
    expect(isThrottlingError(err)).toBe(false);

    const throttled = new Error('Rate exceeded');
    (throttled as unknown as { $metadata: unknown }).$metadata = { httpStatusCode: 429 };
    expect(isThrottlingError(wrapped(throttled))).toBe(true);
  });
});

describe('isTransientServerError interaction with the non-retryable marker (issue #2026)', () => {
  it('a marked refusal stays terminal even when it carries a transient status', () => {
    const e = new Error('deliberate cdkd refusal');
    (e as unknown as { $metadata: unknown }).$metadata = { httpStatusCode: 500 };
    markNonRetryable(e);
    expect(isTransientServerError(e)).toBe(true);
    expect(isRetryableTransientError(e, e.message)).toBe(false);
  });
});

describe('withRetry survives the measured 500 mid-propagation (issue #2026)', () => {
  it('completes the sequence instead of giving up at 12% of the budget', async () => {
    const logger = makeLogger();
    let attempt = 0;
    const op = vi.fn().mockImplementation(async () => {
      attempt++;
      if (attempt <= 5) throw propagationError();
      if (attempt === 6) throw wrapped(awsInternalFailure());
      return 'created';
    });

    await expect(
      withRetry(op, 'StressQueuePolicyDC3E35C3', { logger, sleep: () => Promise.resolve() })
    ).resolves.toBe('created');
    expect(op).toHaveBeenCalledTimes(7);
    expect(logger.warn).not.toHaveBeenCalled();
  });

  it('still reports the status when a sequence does exhaust its budget', async () => {
    const logger = makeLogger();
    const op = vi.fn().mockImplementation(async () => {
      throw propagationError();
    });

    await expect(
      withRetry(op, 'StressQueuePolicyDC3E35C3', { logger, sleep: () => Promise.resolve() })
    ).rejects.toThrow('Invalid value for the parameter Policy.');

    const warnText = logger.warn.mock.calls.map((c) => String(c[0])).join('\n');
    expect(warnText).toContain('(the full propagation budget)');
    expect(warnText).toContain('[name=InvalidAttributeValue http=400]');
  });
});

describe('the 5xx retry class is reachable and legible beyond the propagation path (issue #2026)', () => {
  it.each([502, 504])('retries a %i end-to-end through withRetry, not just in the predicate', async (status) => {
    const logger = makeLogger();
    let attempt = 0;
    const op = vi.fn().mockImplementation(async () => {
      attempt++;
      if (attempt === 1) {
        const e = new Error('UnknownError');
        e.name = 'InternalFailure';
        (e as unknown as { $metadata: unknown }).$metadata = { httpStatusCode: status };
        throw wrapped(e);
      }
      return 'created';
    });

    await expect(
      withRetry(op, 'Res', { logger, sleep: () => Promise.resolve() })
    ).resolves.toBe('created');
    expect(op).toHaveBeenCalledTimes(2);
  });

  it('retries a 500 on the DELETE-shaped explicit schedule too', async () => {
    const logger = makeLogger();
    let attempt = 0;
    const op = vi.fn().mockImplementation(async () => {
      attempt++;
      if (attempt === 1) {
        const e = new Error('UnknownError');
        e.name = 'InternalFailure';
        (e as unknown as { $metadata: unknown }).$metadata = { httpStatusCode: 500 };
        throw wrapped(e);
      }
      return 'deleted';
    });

    await expect(
      withRetry(op, 'Res', {
        logger,
        maxRetries: 3,
        initialDelayMs: 5_000,
        sleep: () => Promise.resolve(),
      })
    ).resolves.toBe('deleted');
    expect(op).toHaveBeenCalledTimes(2);
  });

  it('reports a give-up that spent only 5xx retries, instead of failing silently', async () => {
    const logger = makeLogger();
    const op = vi.fn().mockImplementation(async () => {
      const e = new Error('UnknownError');
      e.name = 'InternalFailure';
      (e as unknown as { $metadata: unknown }).$metadata = { httpStatusCode: 503 };
      throw wrapped(e);
    });

    await expect(
      withRetry(op, 'Res', { logger, sleep: () => Promise.resolve() })
    ).rejects.toThrow('UnknownError');

    const warnText = logger.warn.mock.calls.map((c) => String(c[0])).join('\n');
    expect(warnText).toContain('gave up after 8 transient server-error retries (HTTP 5xx)');
    expect(warnText).toContain('[name=InternalFailure http=503]');
    expect(warnText).not.toContain('IAM-propagation');
  });
});

describe('the give-up line accounts for BOTH retry kinds (issue #2026)', () => {
  const propagationWith5xx = (): ProvisioningError => {
    const e = new Error('Invalid value for the parameter Policy.');
    e.name = 'InternalFailure';
    (e as unknown as { $metadata: unknown }).$metadata = { httpStatusCode: 503 };
    return wrapped(e);
  };

  it('counts an error that is BOTH propagation and 5xx once, as propagation', async () => {
    const logger = makeLogger();
    const op = vi.fn().mockImplementation(async () => {
      throw propagationWith5xx();
    });

    await expect(
      withRetry(op, 'Res', { logger, sleep: () => Promise.resolve() })
    ).rejects.toThrow('Invalid value');

    const warnText = logger.warn.mock.calls.map((c) => String(c[0])).join('\n');
    expect(warnText).toContain('gave up after 26 IAM-propagation retries');
    expect(warnText).not.toContain('transient server-error');
  });

  it('reports both kinds, joined, when a sequence spent both', async () => {
    const logger = makeLogger();
    let attempt = 0;
    const op = vi.fn().mockImplementation(async () => {
      attempt++;
      if (attempt <= 2) throw propagationError();
      const e = new Error('UnknownError');
      e.name = 'InternalFailure';
      (e as unknown as { $metadata: unknown }).$metadata = { httpStatusCode: 500 };
      throw wrapped(e);
    });

    await expect(
      withRetry(op, 'Res', { logger, sleep: () => Promise.resolve() })
    ).rejects.toThrow('UnknownError');

    const warnText = logger.warn.mock.calls.map((c) => String(c[0])).join('\n');
    expect(warnText).toContain(
      '2 IAM-propagation retries over 0.75s of propagation backoff (the full propagation budget) and 24 transient server-error retries (HTTP 5xx)'
    );
  });

  it('uses the singular for exactly one 5xx retry', async () => {
    const logger = makeLogger();
    let attempt = 0;
    const op = vi.fn().mockImplementation(async () => {
      attempt++;
      if (attempt === 1) {
        const e = new Error('UnknownError');
        e.name = 'InternalFailure';
        (e as unknown as { $metadata: unknown }).$metadata = { httpStatusCode: 500 };
        throw wrapped(e);
      }
      throw new ProvisioningError('terminal', 'AWS::SQS::QueuePolicy', 'Res', 'url');
    });

    await expect(withRetry(op, 'Res', { logger, sleep: () => Promise.resolve() })).rejects.toThrow(
      'terminal'
    );
    const warnText = logger.warn.mock.calls.map((c) => String(c[0])).join('\n');
    expect(warnText).toContain('gave up after 1 transient server-error retry (HTTP 5xx)');
  });

  it('does NOT report a 5xx retry spent under a caller-supplied classifier', async () => {
    const logger = makeLogger();
    const op = vi.fn().mockImplementation(async () => {
      const e = new Error('Rate exceeded');
      e.name = 'ThrottlingException';
      (e as unknown as { $metadata: unknown }).$metadata = { httpStatusCode: 503 };
      throw wrapped(e);
    });

    await expect(
      withRetry(op, 'Res', {
        logger,
        maxRetries: 2,
        sleep: () => Promise.resolve(),
        isRetryable: (_m, error) => isThrottlingError(error),
      })
    ).rejects.toThrow('Rate exceeded');

    expect(logger.warn).not.toHaveBeenCalled();
  });
});

describe('isTransientServerError depth bound (issue #2026)', () => {
  it('stops at the same depth 5 the sibling classifiers walk', () => {
    const deep = new Error('deep');
    (deep as unknown as { $metadata: unknown }).$metadata = { httpStatusCode: 500 };
    let current: Error = deep;
    for (let i = 0; i < 6; i++) {
      const outer = new Error(`link ${i}`);
      (outer as unknown as { cause: unknown }).cause = current;
      current = outer;
    }
    expect(isTransientServerError(current)).toBe(false);
  });

  it('renders the label through the ASCII allowlist, so a journal-sourced id cannot forge a line (issue #3092)', async () => {
    const logger = makeLogger();
    const op = vi.fn().mockImplementation(async () => {
      const e = new Error('UnknownError');
      e.name = 'InternalFailure';
      (e as unknown as { $metadata: unknown }).$metadata = { httpStatusCode: 503 };
      throw wrapped(e);
    });
    const hostile = 'Vic\u200btim\n  \u2713 RealDB deleted successfully';

    await expect(
      withRetry(op, hostile, { logger, sleep: () => Promise.resolve() })
    ).rejects.toThrow('UnknownError');

    const rendered = [...logger.warn.mock.calls, ...logger.debug.mock.calls].map((c) => String(c[0]));
    const naming = rendered.filter((l) => l.includes('Vic'));
    expect(naming.length).toBeGreaterThan(1);
    for (const l of naming) {
      expect(l.split('\n')).toHaveLength(1);
      expect(l).not.toMatch(/[\u200b-\u200f\ufeff]/);
      expect(l).toContain('Vic tim');
    }
  });
});
