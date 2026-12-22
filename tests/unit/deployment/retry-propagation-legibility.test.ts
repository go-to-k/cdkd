import { describe, it, expect, vi } from 'vite-plus/test';
import { withRetry, IAM_PROPAGATION_MAX_RETRIES } from '../../../src/deployment/retry.js';
import { ProvisioningError } from '../../../src/utils/error-handler.js';

const propagationError = (): ProvisioningError =>
  new ProvisioningError(
    'Failed to create Lambda function MyFn: The role defined for the function cannot be assumed by Lambda.',
    'AWS::Lambda::Function',
    'MyFn',
    'my-fn'
  );

// Keep `vi.fn` typed: an untyped mock is not assignable to `RetryLogger`, and only
// `typecheck:test` catches it.
const makeLogger = () => ({
  debug: vi.fn<(message: string) => void>(),
  warn: vi.fn<(message: string) => void>(),
  info: vi.fn<(message: string) => void>(),
  error: vi.fn<(message: string) => void>(),
});

type CapturedLogger = ReturnType<typeof makeLogger>;

const warnText = (logger: CapturedLogger): string =>
  logger.warn.mock.calls.map((c) => String(c[0])).join('\n');

describe('withRetry — IAM-propagation legibility (issue #2018)', () => {
  it('reports the attempt count and the spent budget when the propagation retry is exhausted', async () => {
    const logger = makeLogger();
    const op = vi.fn().mockImplementation(async () => {
      throw propagationError();
    });

    await expect(
      withRetry(op, 'MyFn', { logger, sleep: () => Promise.resolve() })
    ).rejects.toThrow('cannot be assumed');

    // Stay anchored: a bare `toContain('MyFn')` is satisfied by the appended AWS message.
    expect(warnText(logger)).toMatch(
      new RegExp(
        `^MyFn: gave up after ${IAM_PROPAGATION_MAX_RETRIES} IAM-propagation retries ` +
          `over 47\\.75s of propagation backoff \\(the full propagation budget\\)` +
          ` - Failed to create Lambda function MyFn: ` +
          `The role defined for the function cannot be assumed by Lambda\\.$`
      )
    );
  });

  it('still calls the budget exhausted when an interleaved throttle broke the propagation run', async () => {
    const logger = makeLogger();
    let calls = 0;
    const op = vi.fn().mockImplementation(async () => {
      calls++;
      if (calls === 4) throw new Error('Rate exceeded');
      throw propagationError();
    });

    await expect(
      withRetry(op, 'MyFn', { logger, sleep: () => Promise.resolve() })
    ).rejects.toThrow('cannot be assumed');

    const summary = warnText(logger);
    expect(summary).toContain(`${IAM_PROPAGATION_MAX_RETRIES - 1} IAM-propagation retries`);
    expect(summary).toContain('the full propagation budget');
  });

  it('counts only propagation backoff, not a throttle wait that shared the sequence', async () => {
    const logger = makeLogger();
    let calls = 0;
    const op = vi.fn().mockImplementation(async () => {
      calls++;
      if (calls === 2) throw new Error('Rate exceeded');
      if (calls >= 4) throw new Error('AccessDeniedException: explicit deny');
      throw propagationError();
    });

    await expect(
      withRetry(op, 'MyFn', { logger, sleep: () => Promise.resolve() })
    ).rejects.toThrow('explicit deny');

    expect(warnText(logger)).toContain('2 IAM-propagation retries over 1.25s of propagation backoff');
  });

  it('emits the give-up summary at warn level, so it survives a run without --verbose', async () => {
    const logger = makeLogger();
    const op = vi.fn().mockImplementation(async () => {
      throw propagationError();
    });

    await expect(
      withRetry(op, 'MyFn', { logger, sleep: () => Promise.resolve() })
    ).rejects.toThrow();

    expect(logger.warn).toHaveBeenCalledTimes(1);
    expect(logger.debug.mock.calls.length).toBeGreaterThan(0);
  });

  it('says nothing when a propagation retry eventually succeeds', async () => {
    const logger = makeLogger();
    let calls = 0;
    const op = vi.fn().mockImplementation(async () => {
      calls++;
      if (calls < 4) throw propagationError();
      return 'ok';
    });

    await expect(withRetry(op, 'MyFn', { logger, sleep: () => Promise.resolve() })).resolves.toBe(
      'ok'
    );
    expect(logger.warn).not.toHaveBeenCalled();
  });

  it('says nothing for a non-retryable error that never entered the propagation class', async () => {
    const logger = makeLogger();
    const op = vi.fn().mockRejectedValue(new Error('InvalidParameterValue: bad runtime'));

    await expect(
      withRetry(op, 'MyFn', { logger, sleep: () => Promise.resolve() })
    ).rejects.toThrow('bad runtime');

    expect(op).toHaveBeenCalledTimes(1);
    expect(logger.warn).not.toHaveBeenCalled();
  });

  it('still reports the budget already spent when a propagation sequence ends on a different, non-retryable error', async () => {
    const logger = makeLogger();
    let calls = 0;
    const op = vi.fn().mockImplementation(async () => {
      calls++;
      if (calls < 3) throw propagationError();
      throw new Error('AccessDeniedException: explicit deny on iam:PassRole');
    });

    await expect(
      withRetry(op, 'MyFn', { logger, sleep: () => Promise.resolve() })
    ).rejects.toThrow('explicit deny');

    const summary = warnText(logger);
    expect(summary).toContain('2 IAM-propagation retries over 0.75s of propagation backoff');
    expect(summary).not.toContain('the full propagation budget');
  });

  it('pluralises a single retry', async () => {
    const logger = makeLogger();
    let calls = 0;
    const op = vi.fn().mockImplementation(async () => {
      calls++;
      if (calls === 1) throw propagationError();
      throw new Error('AccessDeniedException: explicit deny');
    });

    await expect(withRetry(op, 'MyFn', { logger, sleep: () => Promise.resolve() })).rejects.toThrow(
      'explicit deny'
    );
    expect(warnText(logger)).toContain('1 IAM-propagation retry over 0.25s of propagation backoff');
  });

  it('carries the cumulative slept budget on each per-attempt debug line', async () => {
    const logger = makeLogger();
    const op = vi.fn().mockImplementation(async () => {
      throw propagationError();
    });

    await expect(
      withRetry(op, 'MyFn', { logger, sleep: () => Promise.resolve() })
    ).rejects.toThrow();

    const lines = logger.debug.mock.calls.map((c) => String(c[0]));
    expect(lines[0]).toContain('0.25s backoff through this attempt');
    expect(lines[1]).toContain('0.75s backoff through this attempt');
    expect(lines[2]).toContain('1.75s backoff through this attempt');
    expect(lines[3]).toContain('3.75s backoff through this attempt');
    expect(lines[lines.length - 1]).toContain('47.75s backoff through this attempt');
  });

  it('does not annotate a generic transient retry with a propagation budget', async () => {
    const logger = makeLogger();
    let calls = 0;
    const op = vi.fn().mockImplementation(async () => {
      calls++;
      if (calls < 3) throw new Error('Rate exceeded');
      return 'ok';
    });

    await expect(withRetry(op, 'MyFn', { logger, sleep: () => Promise.resolve() })).resolves.toBe(
      'ok'
    );
    const lines = logger.debug.mock.calls.map((c) => String(c[0])).join('\n');
    expect(lines).not.toContain('backoff through this attempt');
  });
});
