import { describe, it, expect, vi } from 'vite-plus/test';
import { withRetry } from '../../../src/deployment/retry.js';
import {
  describeRetryClassificationSignals,
  formatRetryClassificationSignals,
} from '../../../src/deployment/retryable-errors.js';
import { ProvisioningError } from '../../../src/utils/error-handler.js';

const wrappedAwsError = (
  awsName: string,
  awsMessage: string,
  metadata?: { httpStatusCode?: number; requestId?: string }
): ProvisioningError => {
  const aws = new Error(awsMessage);
  aws.name = awsName;
  if (metadata !== undefined) {
    (aws as unknown as { $metadata: unknown }).$metadata = metadata;
  }
  return new ProvisioningError(
    `Failed to create SQS queue policy StressQueuePolicy: ${awsMessage}`,
    'AWS::SQS::QueuePolicy',
    'StressQueuePolicy',
    'https://sqs.us-east-1.amazonaws.com/1/StressQueue',
    aws
  );
};

const makeLogger = () => ({
  debug: vi.fn<(message: string) => void>(),
  warn: vi.fn<(message: string) => void>(),
});

const warnText = (logger: ReturnType<typeof makeLogger>): string =>
  logger.warn.mock.calls.map((c) => String(c[0])).join('\n');

describe('describeRetryClassificationSignals (issue #2026)', () => {
  it('reads the AWS error name and status through the provider wrapper, not the wrapper own name', () => {
    const signals = describeRetryClassificationSignals(
      wrappedAwsError('InvalidAttributeValue', 'UnknownError', {
        httpStatusCode: 400,
        requestId: 'req-abc',
      })
    );

    expect(signals).toEqual({
      name: 'InvalidAttributeValue',
      httpStatusCode: 400,
      requestId: 'req-abc',
      noMetadata: false,
    });
  });

  it('reports noMetadata with the deepest name when nothing in the chain carries $metadata', () => {
    const signals = describeRetryClassificationSignals(
      wrappedAwsError('TimeoutError', 'socket hang up')
    );

    expect(signals).toEqual({ name: 'TimeoutError', noMetadata: true });
  });

  it('stops at the same depth 5 the classifier walks, rather than following an unbounded chain', () => {
    const deep = new Error('deepest');
    deep.name = 'DeepestError';
    (deep as unknown as { $metadata: unknown }).$metadata = { httpStatusCode: 503 };
    let current: Error = deep;
    for (let i = 0; i < 6; i++) {
      const outer = new Error(`link ${i}`);
      outer.name = `Link${i}`;
      (outer as unknown as { cause: unknown }).cause = current;
      current = outer;
    }

    const signals = describeRetryClassificationSignals(current);
    expect(signals.noMetadata).toBe(true);
    expect(signals.httpStatusCode).toBeUndefined();
  });

  it('reports nothing for a provider wrapper carrying no cause, rather than naming the wrapper', () => {
    const bare = new ProvisioningError(
      'Failed to create Lambda function MyFn: The role defined for the function cannot be assumed by Lambda.',
      'AWS::Lambda::Function',
      'MyFn',
      'my-fn'
    );

    expect(describeRetryClassificationSignals(bare)).toEqual({ noMetadata: true });
    expect(formatRetryClassificationSignals(bare)).toBe('');
  });

  it('renders the no-$metadata token, not just records the flag', () => {
    expect(formatRetryClassificationSignals(wrappedAwsError('TimeoutError', 'socket hang up'))).toBe(
      ' [name=TimeoutError no-$metadata]'
    );
  });

  it('keeps walking past a $metadata that carries no status, and reports the status below it', () => {
    const inner = new Error('UnknownError');
    inner.name = 'InternalFailure';
    (inner as unknown as { $metadata: unknown }).$metadata = {
      httpStatusCode: 500,
      requestId: 'deep-req',
    };
    const outer = new Error('socket hang up');
    outer.name = 'NetworkError';
    (outer as unknown as { $metadata: unknown }).$metadata = { attempts: 3, totalRetryDelay: 120 };
    (outer as unknown as { cause: unknown }).cause = inner;

    expect(describeRetryClassificationSignals(outer)).toEqual({
      name: 'InternalFailure',
      httpStatusCode: 500,
      requestId: 'deep-req',
      noMetadata: false,
    });
  });

  it('reports noMetadata FALSE when a $metadata was seen but carried no status', () => {
    const e = new Error('socket hang up');
    e.name = 'NetworkError';
    (e as unknown as { $metadata: unknown }).$metadata = { requestId: 'only-id' };
    const wrapped = new ProvisioningError(
      'Failed to create SQS queue policy P: socket hang up',
      'AWS::SQS::QueuePolicy',
      'P',
      'url',
      e
    );

    expect(describeRetryClassificationSignals(wrapped)).toEqual({
      name: 'NetworkError',
      requestId: 'only-id',
      noMetadata: false,
    });
    expect(formatRetryClassificationSignals(wrapped)).toBe(' [name=NetworkError requestId=only-id]');
  });

  it('ignores an array $metadata rather than treating it as a metadata object', () => {
    const e = new Error('weird');
    e.name = 'WeirdError';
    (e as unknown as { $metadata: unknown }).$metadata = [];
    expect(describeRetryClassificationSignals(e).noMetadata).toBe(true);
  });

  it('keeps the FIRST metadata link request id when a deeper link carries the status', () => {
    const inner = new Error('UnknownError');
    inner.name = 'InternalFailure';
    (inner as unknown as { $metadata: unknown }).$metadata = { httpStatusCode: 500 };
    const mid = new Error('retry wrapper');
    mid.name = 'MidError';
    (mid as unknown as { $metadata: unknown }).$metadata = { requestId: 'outer-req' };
    (mid as unknown as { cause: unknown }).cause = inner;

    expect(describeRetryClassificationSignals(mid)).toEqual({
      name: 'InternalFailure',
      httpStatusCode: 500,
      requestId: 'outer-req',
      noMetadata: false,
    });
  });

  it('names an UNWRAPPED AWS error, whose metadata sits at depth 0', () => {
    const bare = new Error('UnknownError');
    bare.name = 'InternalFailure';
    (bare as unknown as { $metadata: unknown }).$metadata = { httpStatusCode: 500 };

    expect(formatRetryClassificationSignals(bare)).toBe(' [name=InternalFailure http=500]');
  });

  it('prefers the metadata link name over a deeper one when no status is found', () => {
    const inner = new Error('deep');
    inner.name = 'DeepError';
    const mid = new Error('mid');
    mid.name = 'MetadataError';
    (mid as unknown as { $metadata: unknown }).$metadata = { requestId: 'r1' };
    (mid as unknown as { cause: unknown }).cause = inner;

    expect(describeRetryClassificationSignals(mid).name).toBe('MetadataError');
  });

  it('renders a lone request id, which is the one field AWS support needs', () => {
    // Keep the carrier nameless: `new Error()` supplies `name: 'Error'` and renders regardless of
    // `requestId`.
    expect(formatRetryClassificationSignals({ $metadata: { requestId: 'only-id' } })).toBe(
      ' [requestId=only-id]'
    );
    const named = new Error('boom');
    named.name = 'SomeError';
    (named as unknown as { $metadata: unknown }).$metadata = { requestId: 'id2' };
    expect(formatRetryClassificationSignals(named)).toBe(' [name=SomeError requestId=id2]');
  });

  it('renders an empty suffix when there is nothing to report, so callers can append unconditionally', () => {
    expect(formatRetryClassificationSignals({})).toBe('');
  });
});

describe('withRetry give-up line carries the classification signals (issue #2026)', () => {
  it('names the status and error code when the message has degenerated to UnknownError', async () => {
    const logger = makeLogger();
    let attempt = 0;
    const op = vi.fn().mockImplementation(async () => {
      attempt++;
      if (attempt <= 5) {
        throw wrappedAwsError('InvalidAttributeValue', 'Invalid value for the parameter Policy.', {
          httpStatusCode: 400,
        });
      }
      // 400, not 500: a 500 is retried, so it would produce no give-up line to inspect.
      throw wrappedAwsError('SomeClientError', 'UnknownError', {
        httpStatusCode: 400,
        requestId: 'req-xyz',
      });
    });

    await expect(
      withRetry(op, 'StressQueuePolicy', { logger, sleep: () => Promise.resolve() })
    ).rejects.toThrow('UnknownError');

    const text = warnText(logger);
    expect(text).toContain('[name=SomeClientError http=400 requestId=req-xyz]');
    expect(text).toContain('gave up after 5 IAM-propagation retries');
    expect(text).not.toContain('the full propagation budget');
  });

  it('a 500 no longer produces a give-up at all (issue #2026)', async () => {
    const logger = makeLogger();
    let attempt = 0;
    const op = vi.fn().mockImplementation(async () => {
      attempt++;
      if (attempt <= 5) {
        throw wrappedAwsError('InvalidAttributeValue', 'Invalid value for the parameter Policy.', {
          httpStatusCode: 400,
        });
      }
      if (attempt === 6) {
        throw wrappedAwsError('InternalFailure', 'UnknownError', { httpStatusCode: 500 });
      }
      return 'created';
    });

    await expect(
      withRetry(op, 'StressQueuePolicy', { logger, sleep: () => Promise.resolve() })
    ).resolves.toBe('created');
    expect(logger.warn).not.toHaveBeenCalled();
  });
});
