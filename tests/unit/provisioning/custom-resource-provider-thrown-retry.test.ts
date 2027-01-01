import { describe, it, expect, vi, beforeEach, afterEach } from 'vite-plus/test';
import { IAM_PROPAGATION_ERROR_MESSAGE_PATTERNS } from '../../../src/deployment/retryable-errors.js';

// Mocks dispatch by command name and paths span several attempts: use no `*Once` primers.
const mockLambdaSend = vi.fn();
const mockSnsSend = vi.fn();
const mockS3Send = vi.fn();
/** Account must stay non-empty: an empty one is flagged `fabricated`, a different case. */
const mockStsSend = vi.fn(() => Promise.resolve({ Account: '123456789012' }));

vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({
    lambda: { send: mockLambdaSend },
    sns: {
      send: (command: { constructor: { name: string } }) =>
        command.constructor.name === 'ListSubscriptionsByTopicCommand'
          ? Promise.resolve({ Subscriptions: [] })
          : mockSnsSend(command),
    },
    s3: { send: mockS3Send },
    sts: { send: mockStsSend },
  }),
}));

const warnSpy = vi.fn();
vi.mock('../../../src/utils/logger.js', () => {
  const childLogger = {
    debug: vi.fn(),
    info: vi.fn(),
    warn: (...args: unknown[]) => warnSpy(...args),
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

const mockGetSignedUrl = vi.fn();
vi.mock('@aws-sdk/s3-request-presigner', () => ({
  getSignedUrl: (...args: unknown[]) => mockGetSignedUrl(...args),
}));

// Waiters are mocked (a real denial polls 600s); the rest passes through because the mocks
// dispatch on `cmd.constructor.name`.
const mockWaitActive = vi.fn();
const mockWaitUpdated = vi.fn();
vi.mock('@aws-sdk/client-lambda', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@aws-sdk/client-lambda')>();
  return {
    ...actual,
    waitUntilFunctionActiveV2: (...args: unknown[]) => mockWaitActive(...args),
    waitUntilFunctionUpdatedV2: (...args: unknown[]) => mockWaitUpdated(...args),
  };
});

import {
  CustomResourceProvider,
  CR_DELETE_INVOKE_FAILED_SKIP_REASON,
  CR_BACKING_LAMBDA_GONE_SKIP_REASON,
  customResourceRetryDelays,
} from '../../../src/provisioning/providers/custom-resource-provider.js';
import { IAM_PROPAGATION_MAX_RETRIES } from '../../../src/deployment/retry.js';
import { markNonRetryable } from '../../../src/deployment/retryable-errors.js';
import {
  disarmInterruptWatchForTests,
  interruptWatchTestSeam,
} from '../../../src/provisioning/interrupt-watch.js';

const SERVICE_TOKEN =
  'arn:aws:lambda:us-east-1:123456789012:function:Stack-ProviderframeworkonEvent';
const SNS_SERVICE_TOKEN = 'arn:aws:sns:us-east-1:123456789012:Stack-CrTopic';

/** Must match IAM_PROPAGATION_ERROR_MESSAGE_PATTERNS. */
const PROPAGATION_MESSAGE =
  'User: arn:aws:sts::123456789012:assumed-role/DeployRole/session is not authorized to perform: ' +
  'lambda:InvokeFunction on resource: arn:aws:lambda:us-east-1:123456789012:function:Stack-ProviderframeworkonEvent';

function awsError(message: string, name: string): Error {
  return Object.assign(new Error(message), { name });
}

/** Mirrors the real `@smithy/util-waiter` TIMEOUT message, which matches the authz classifier. */
function waiterTimeoutError(observed: string): Error {
  return Object.assign(
    new Error(
      JSON.stringify({
        state: 'TIMEOUT',
        observedResponses: { [observed]: 4 },
        reason: 'Waiter has timed out',
      })
    ),
    { name: 'TimeoutError' }
  );
}

/** Non-timeout waiter failure: `reason` is the whole GetFunction response, env vars included. */
function waiterFailedStateError(secret: string): Error {
  return new Error(
    JSON.stringify({
      state: 'FAILURE',
      reason: {
        Configuration: {
          FunctionName: 'Stack-ProviderframeworkonEvent',
          State: 'Failed',
          StateReasonCode: 'SubnetOutOfIPAddresses',
          StateReason: 'The function could not create an ENI',
          Environment: { Variables: { DB_PASSWORD: secret } },
        },
      },
    })
  );
}

interface Counts {
  invokes: () => number;
  delivered: () => number;
  publishes: () => number;
  puts: () => number;
  putKeys: () => string[];
  deleteKeys: () => string[];
  recycles: () => number;
}

/** `invoke` and `put` take the 1-based call number; returning `undefined` takes the happy path. */
function wire(opts: {
  invoke?: (n: number) => unknown;
  put?: (n: number) => unknown;
  publish?: (n: number) => unknown;
  snsResponse?: () => Record<string, unknown>;
}): Counts {
  let invokeCount = 0;
  let deliveredCount = 0;
  let publishCount = 0;
  let putCount = 0;
  let recycleCount = 0;
  const putKeys: string[] = [];
  const deleteKeys: string[] = [];

  const directSuccessPayload = {
    Payload: Buffer.from(JSON.stringify({ PhysicalResourceId: 'phys-123', Data: { Out: 'ok' } })),
  };

  mockS3Send.mockImplementation((cmd: { constructor: { name: string }; input?: unknown }) => {
    const name = cmd.constructor.name;
    const key = (cmd.input as { Key?: string } | undefined)?.Key ?? '';
    if (name === 'PutObjectCommand') {
      putCount += 1;
      putKeys.push(key);
      const override = opts.put?.(putCount);
      if (override !== undefined) return override;
      return Promise.resolve({});
    }
    if (name === 'GetObjectCommand') {
      const body = opts.snsResponse?.() ?? {
        Status: 'SUCCESS',
        PhysicalResourceId: 'phys-123',
        Data: {},
      };
      return Promise.resolve({
        Body: { transformToString: () => Promise.resolve(JSON.stringify(body)) },
      });
    }
    if (name === 'DeleteObjectCommand') deleteKeys.push(key);
    return Promise.resolve({});
  });

  mockSnsSend.mockImplementation(() => {
    publishCount += 1;
    const override = opts.publish?.(publishCount);
    if (override !== undefined) return override;
    return Promise.resolve({});
  });

  mockLambdaSend.mockImplementation((cmd: { constructor: { name: string } }) => {
    const name = cmd.constructor.name;
    if (name === 'InvokeCommand') {
      invokeCount += 1;
      const override = opts.invoke?.(invokeCount);
      if (override !== undefined) return override;
      deliveredCount += 1;
      return Promise.resolve(directSuccessPayload);
    }
    if (name === 'UpdateFunctionConfigurationCommand') {
      recycleCount += 1;
      return Promise.resolve({});
    }
    return Promise.resolve({
      Configuration: { State: 'Active', LastUpdateStatus: 'Successful' },
    });
  });

  return {
    invokes: () => invokeCount,
    delivered: () => deliveredCount,
    publishes: () => publishCount,
    puts: () => putCount,
    putKeys: () => [...putKeys],
    deleteKeys: () => [...deleteKeys],
    recycles: () => recycleCount,
  };
}

function makeProvider(): CustomResourceProvider {
  return new CustomResourceProvider({
    responseBucket: 'test-bucket',
    asyncResponseTimeoutMs: 10_000,
  });
}

function preDeliveryWarns(): string[] {
  return warnSpy.mock.calls
    .map((call) => String(call[0]))
    .filter((line) => line.includes('before the request was delivered'));
}

const realSleep = customResourceRetryDelays.sleep;

describe('CustomResourceProvider retry on a THROWN transient error (issue #2033)', () => {
  let virtualElapsedMs = 0;

  beforeEach(() => {
    mockLambdaSend.mockReset();
    mockSnsSend.mockReset();
    mockS3Send.mockReset();
    mockWaitActive.mockReset();
    mockWaitUpdated.mockReset();
    mockGetSignedUrl.mockReset();
    warnSpy.mockReset();
    mockWaitActive.mockImplementation(() => Promise.resolve({}));
    mockWaitUpdated.mockImplementation(() => Promise.resolve({}));
    mockGetSignedUrl.mockImplementation(() =>
      Promise.resolve('https://s3.example.com/presigned-url')
    );
    virtualElapsedMs = 0;
    customResourceRetryDelays.sleep = (ms: number) => {
      virtualElapsedMs += ms;
      return Promise.resolve();
    };
    process.env['CDKD_CR_AUTHZ_MAX_RETRIES'] = '2';
  });
  afterEach(() => {
    customResourceRetryDelays.sleep = realSleep;
    delete process.env['CDKD_CR_AUTHZ_MAX_RETRIES'];
  });

  it('retries a propagation-worded throw from Invoke and succeeds on the next attempt', async () => {
    const counts = wire({
      invoke: (n) =>
        n === 1
          ? Promise.reject(awsError(PROPAGATION_MESSAGE, 'AccessDeniedException'))
          : undefined,
    });
    const provider = makeProvider();

    const result = await provider.create('CrResource', 'Custom::CrResource', {
      ServiceToken: SERVICE_TOKEN,
    });

    expect(result.physicalId).toBe('phys-123');
    expect(counts.invokes()).toBe(2);
    expect(counts.puts()).toBe(2);
    expect(counts.recycles()).toBe(0);
    expect(preDeliveryWarns()).toHaveLength(1);
  });

  it('survives a propagation window of ~10s, and the handler is invoked ONCE (issue #2033)', async () => {
    const counts = wire({
      invoke: () =>
        virtualElapsedMs < 10_000
          ? Promise.reject(awsError(PROPAGATION_MESSAGE, 'AccessDeniedException'))
          : undefined,
    });
    const provider = makeProvider();

    const result = await provider.create('CrResource', 'Custom::CrResource', {
      ServiceToken: SERVICE_TOKEN,
    });

    expect(result.physicalId).toBe('phys-123');
    // Backoff of 0.25 + 0.5 + 1 + 5 x 2 = 11.75s over 8 retries clears the 10s window, so the 9th
    // attempt succeeds.
    expect(counts.invokes()).toBe(9);
    expect(virtualElapsedMs).toBeGreaterThanOrEqual(10_000);
    expect(counts.delivered()).toBe(1);
    expect(counts.recycles()).toBe(0);
  });

  it('spends the full dense propagation budget before giving up, then surfaces the error', async () => {
    const counts = wire({
      invoke: () => Promise.reject(awsError(PROPAGATION_MESSAGE, 'AccessDeniedException')),
    });
    const provider = makeProvider();

    await expect(
      provider.create('CrResource', 'Custom::CrResource', { ServiceToken: SERVICE_TOKEN })
    ).rejects.toThrow(/not authorized to perform/);

    expect(counts.invokes()).toBe(IAM_PROPAGATION_MAX_RETRIES + 1);
    expect(virtualElapsedMs).toBe(47_750);
    expect(counts.delivered()).toBe(0);
    expect(counts.recycles()).toBe(0);
  });

  it('keeps retrying the PRE-DELIVERY arm when CDKD_CR_AUTHZ_MAX_RETRIES=0', async () => {
    process.env['CDKD_CR_AUTHZ_MAX_RETRIES'] = '0';
    const counts = wire({
      invoke: (n) =>
        n <= 5
          ? Promise.reject(awsError(PROPAGATION_MESSAGE, 'AccessDeniedException'))
          : undefined,
    });
    const provider = makeProvider();

    const result = await provider.create('CrResource', 'Custom::CrResource', {
      ServiceToken: SERVICE_TOKEN,
    });

    expect(result.physicalId).toBe('phys-123');
    expect(counts.invokes()).toBe(6);
    expect(counts.delivered()).toBe(1);
  });

  it('sweeps the abandoned response placeholder before each pre-delivery retry', async () => {
    const counts = wire({
      invoke: (n) =>
        n <= 2
          ? Promise.reject(awsError(PROPAGATION_MESSAGE, 'AccessDeniedException'))
          : undefined,
    });
    const provider = makeProvider();

    await provider.create('CrResource', 'Custom::CrResource', { ServiceToken: SERVICE_TOKEN });

    expect(counts.puts()).toBe(3);
    expect(counts.deleteKeys()).toEqual(counts.putKeys());
  });

  it('routes update() and delete() through the same thrown-error arm', async () => {
    const counts = wire({
      invoke: (n) =>
        n === 1
          ? Promise.reject(awsError(PROPAGATION_MESSAGE, 'AccessDeniedException'))
          : undefined,
    });
    const provider = makeProvider();

    const updated = await provider.update(
      'CrResource',
      'phys-old',
      'Custom::CrResource',
      { ServiceToken: SERVICE_TOKEN, Foo: 'new' },
      { ServiceToken: SERVICE_TOKEN, Foo: 'old' }
    );
    expect(updated.physicalId).toBe('phys-123');
    expect(counts.invokes()).toBe(2);

    const deleteCounts = wire({
      invoke: (n) =>
        n === 1
          ? Promise.reject(awsError(PROPAGATION_MESSAGE, 'AccessDeniedException'))
          : undefined,
    });
    const deleteResult = await provider.delete('CrResource', 'phys-123', 'Custom::CrResource', {
      ServiceToken: SERVICE_TOKEN,
    });
    expect(deleteCounts.invokes()).toBe(2);
    expect(deleteResult).toBeUndefined();
  });

  it('aborts the pre-delivery backoff on Ctrl-C, and leaves no SIGINT listener behind', async () => {
    // The interrupt watch arms only inside a command that owns interrupt handling, so the seam
    // stands in; fire only listeners added here.
    disarmInterruptWatchForTests();
    interruptWatchTestSeam.commandOwnsInterrupts = () => true;
    const baseline = process.listeners('SIGINT');
    const counts = wire({
      invoke: () => Promise.reject(awsError(PROPAGATION_MESSAGE, 'AccessDeniedException')),
    });
    let ours: (() => void)[] = [];
    customResourceRetryDelays.sleep = (ms: number) => {
      virtualElapsedMs += ms;
      for (const listener of ours) listener();
      return Promise.resolve();
    };
    const provider = makeProvider();

    const pending = provider.create('CrResource', 'Custom::CrResource', {
      ServiceToken: SERVICE_TOKEN,
    });
    ours = process
      .listeners('SIGINT')
      .filter((l) => !baseline.includes(l)) as unknown as (() => void)[];
    expect(ours).toHaveLength(1);

    await expect(pending).rejects.toThrow(/interrupted by user/);

    expect(counts.invokes()).toBe(1);
    // At most one extra listener: it is deliberately not removed on dispose, so a signal between
    // two waits is recorded.
    expect(process.listeners('SIGINT').length).toBeLessThanOrEqual(baseline.length + 1);
    disarmInterruptWatchForTests();
    delete interruptWatchTestSeam.commandOwnsInterrupts;
  });

  it('retries when the propagation wording is only on the .cause (issue #2040 class)', async () => {
    const counts = wire({
      invoke: (n) =>
        n === 1
          ? Promise.reject(
              new Error('Custom resource invoke failed', {
                cause: awsError(PROPAGATION_MESSAGE, 'AccessDeniedException'),
              })
            )
          : undefined,
    });
    const provider = makeProvider();

    await provider.create('CrResource', 'Custom::CrResource', { ServiceToken: SERVICE_TOKEN });

    expect(counts.invokes()).toBe(2);
  });

  it('retries the response-placeholder PutObject on its OWN budget, not the invoke budget', async () => {
    // PUT count cannot tell the two retry paths apart; the single key and absent warning do.
    const counts = wire({
      put: (n) =>
        n <= 2
          ? Promise.reject(
              awsError(
                'User: arn:aws:sts::123456789012:assumed-role/DeployRole/session is not authorized to perform: s3:PutObject',
                'AccessDenied'
              )
            )
          : undefined,
    });
    const provider = makeProvider();

    const result = await provider.create('CrResource', 'Custom::CrResource', {
      ServiceToken: SERVICE_TOKEN,
    });

    expect(result.physicalId).toBe('phys-123');
    expect(counts.puts()).toBe(3);
    expect(new Set(counts.putKeys()).size).toBe(1);
    expect(counts.deleteKeys()).toEqual([counts.putKeys()[0]]);
    expect(preDeliveryWarns()).toHaveLength(0);
    expect(counts.invokes()).toBe(1);
  });

  it('does NOT give the placeholder PutObject a SECOND budget from the invoke loop', async () => {
    const counts = wire({
      put: () =>
        Promise.reject(
          awsError(
            'User: arn:aws:sts::123456789012:assumed-role/DeployRole/session is not authorized to perform: s3:PutObject',
            'AccessDenied'
          )
        ),
    });
    const provider = makeProvider();

    await expect(
      provider.create('CrResource', 'Custom::CrResource', { ServiceToken: SERVICE_TOKEN })
    ).rejects.toThrow(/s3:PutObject/);

    expect(counts.puts()).toBe(IAM_PROPAGATION_MAX_RETRIES + 1);
    expect(preDeliveryWarns()).toHaveLength(0);
    expect(counts.invokes()).toBe(0);
  });

  it('aborts the placeholder PutObject retry on Ctrl-C too (withRetry interrupt threading)', async () => {
    disarmInterruptWatchForTests();
    interruptWatchTestSeam.commandOwnsInterrupts = () => true;
    const baseline = process.listeners('SIGINT');
    const counts = wire({
      put: () =>
        Promise.reject(
          awsError(
            'User: arn:aws:sts::123456789012:assumed-role/DeployRole/session is not authorized to perform: s3:PutObject',
            'AccessDenied'
          )
        ),
    });
    let ours: (() => void)[] = [];
    customResourceRetryDelays.sleep = (ms: number) => {
      virtualElapsedMs += ms;
      for (const listener of ours) listener();
      return Promise.resolve();
    };
    const provider = makeProvider();

    const pending = provider.create('CrResource', 'Custom::CrResource', {
      ServiceToken: SERVICE_TOKEN,
    });
    ours = process
      .listeners('SIGINT')
      .filter((l) => !baseline.includes(l)) as unknown as (() => void)[];

    await expect(pending).rejects.toThrow(/interrupted by user/);

    expect(counts.puts()).toBe(2);
    expect(process.listeners('SIGINT').length).toBeLessThanOrEqual(baseline.length + 1);
    disarmInterruptWatchForTests();
    delete interruptWatchTestSeam.commandOwnsInterrupts;
  });

  it('retries a propagation-worded throw from getSignedUrl, which sits OUTSIDE the PutObject retry', async () => {
    // Wording must be in CR_THROWN_AUTHZ_EXTRA_SIGNALS only, so the extras list is exercised.
    let signCount = 0;
    const counts = wire({});
    mockGetSignedUrl.mockImplementation(() => {
      signCount += 1;
      return signCount === 1
        ? Promise.reject(
            awsError(
              'no identity-based policy allows the s3:PutObject action',
              'AccessDeniedException'
            )
          )
        : Promise.resolve('https://s3.example.com/presigned-url');
    });
    const provider = makeProvider();

    const result = await provider.create('CrResource', 'Custom::CrResource', {
      ServiceToken: SERVICE_TOKEN,
    });

    expect(result.physicalId).toBe('phys-123');
    expect(signCount).toBe(2);
    expect(counts.invokes()).toBe(1);
    expect(preDeliveryWarns()).toHaveLength(1);
  });

  it('retries a propagation-worded throw from the SNS Publish delivery', async () => {
    const counts = wire({
      publish: (n) =>
        n === 1
          ? Promise.reject(awsError(PROPAGATION_MESSAGE, 'AuthorizationErrorException'))
          : undefined,
    });
    const provider = makeProvider();

    const result = await provider.create('CrResource', 'Custom::CrResource', {
      ServiceToken: SNS_SERVICE_TOKEN,
    });

    expect(result.physicalId).toBe('phys-123');
    expect(counts.publishes()).toBe(2);
    expect(counts.puts()).toBe(2);
  });

  it('does NOT retry a non-transient throw from Invoke — single-shot', async () => {
    const counts = wire({
      invoke: () => Promise.reject(new TypeError('Cannot read properties of undefined')),
    });
    const provider = makeProvider();

    await expect(
      provider.create('CrResource', 'Custom::CrResource', { ServiceToken: SERVICE_TOKEN })
    ).rejects.toThrow(/Cannot read properties of undefined/);

    expect(counts.invokes()).toBe(1);
    expect(counts.puts()).toBe(1);
  });

  it('does NOT retry a THROTTLE throw from Invoke — it may have been delivered', async () => {
    const counts = wire({
      invoke: () => Promise.reject(awsError('Rate exceeded', 'TooManyRequestsException')),
    });
    const provider = makeProvider();

    await expect(
      provider.create('CrResource', 'Custom::CrResource', { ServiceToken: SERVICE_TOKEN })
    ).rejects.toThrow(/Rate exceeded/);

    expect(counts.invokes()).toBe(1);
  });

  it('does NOT retry a permanent explicit-deny that matches only the BARE "is unable to assume"', async () => {
    const counts = wire({
      invoke: () =>
        Promise.reject(
          awsError(
            'User: arn:aws:iam::123456789012:user/dev is unable to assume role DeployRole because of an explicit deny',
            'AccessDenied'
          )
        ),
    });
    const provider = makeProvider();

    await expect(
      provider.create('CrResource', 'Custom::CrResource', { ServiceToken: SERVICE_TOKEN })
    ).rejects.toThrow(/explicit deny/);

    expect(counts.invokes()).toBe(1);
  });

  it('does NOT retry a cdkd-authored refusal that happens to carry authz wording', async () => {
    const counts = wire({
      invoke: () =>
        Promise.reject(
          markNonRetryable(awsError(PROPAGATION_MESSAGE, 'CustomResourceRefusalError'))
        ),
    });
    const provider = makeProvider();

    await expect(
      provider.create('CrResource', 'Custom::CrResource', { ServiceToken: SERVICE_TOKEN })
    ).rejects.toThrow(/not authorized to perform/);

    expect(counts.invokes()).toBe(1);
  });

  it('does NOT replay a waiter TIMEOUT whose observedResponses read as a 403 denial', async () => {
    const counts = wire({});
    mockWaitActive.mockImplementation(() =>
      Promise.reject(
        waiterTimeoutError(
          `403: User: arn:aws:sts::123456789012:assumed-role/DeployRole/session is not authorized ` +
            `to perform: lambda:GetFunction on resource: ${SERVICE_TOKEN}`
        )
      )
    );
    const provider = makeProvider();

    const error = await provider
      .create('CrResource', 'Custom::CrResource', { ServiceToken: SERVICE_TOKEN })
      .then(
        () => undefined,
        (e: unknown) => e as Error
      );
    expect(error?.message).toMatch(/did not reach a ready state for Invoke/);
    // The waiter is mocked, so no rejection classifies the 403 key: it is counted as withheld,
    // never rendered.
    expect(error?.message).toContain('1 observed error message(s) withheld');
    expect(error?.message).not.toContain('not authorized');

    expect(mockWaitActive).toHaveBeenCalledTimes(1);
    expect(counts.puts()).toBe(1);
    expect(counts.invokes()).toBe(0);
    expect(preDeliveryWarns()).toHaveLength(0);
  });

  it('does not put the waiter payload — and so a backing function env var — into the thrown message', async () => {
    wire({});
    mockWaitActive.mockImplementation(() =>
      Promise.reject(waiterFailedStateError('hunter2-super-secret'))
    );
    const provider = makeProvider();

    const error = await provider
      .create('CrResource', 'Custom::CrResource', { ServiceToken: SERVICE_TOKEN })
      .then(
        () => undefined,
        (e: unknown) => e as Error
      );

    expect(error).toBeDefined();
    expect(error?.message).not.toContain('hunter2-super-secret');
    expect(error?.message).not.toContain('DB_PASSWORD');
    expect(error?.message).toContain('State=Failed');
    expect(error?.message).toContain('StateReasonCode=SubnetOutOfIPAddresses');
    expect(error?.message).toContain('StateReason withheld');
    expect(error?.message).not.toContain('The function could not create an ENI');
  });

  it('withholds the message of a waiter throw that is not waiter-shaped, keeping its name', async () => {
    wire({});
    mockWaitActive.mockImplementation(() =>
      Promise.reject(
        Object.assign(new Error('not json: DB_PASSWORD=hunter2-fallback'), { name: 'TimeoutError' })
      )
    );
    const provider = makeProvider();

    const error = await provider
      .create('CrResource', 'Custom::CrResource', { ServiceToken: SERVICE_TOKEN })
      .then(
        () => undefined,
        (e: unknown) => e as Error
      );

    expect(error?.message).toContain('TimeoutError (no function status reported)');
    expect(error?.message).not.toContain('hunter2-fallback');
    expect(error?.message).not.toContain('DB_PASSWORD');
  });

  it('does NOT retry a propagation-worded throw raised AFTER the invoke was delivered', async () => {
    const counts = wire({
      invoke: () =>
        Promise.resolve({
          FunctionError: 'Unhandled',
          Payload: Buffer.from(JSON.stringify({ errorMessage: PROPAGATION_MESSAGE })),
        }),
    });
    const provider = makeProvider();

    await expect(
      provider.create('CrResource', 'Custom::CrResource', { ServiceToken: SERVICE_TOKEN })
    ).rejects.toThrow(/Lambda function error \(Unhandled\)/);

    expect(counts.invokes()).toBe(1);
    expect(counts.puts()).toBe(1);
  });

  it('does NOT re-PUBLISH an SNS custom resource whose handler answered FAILED (SNS twin)', async () => {
    process.env['CDKD_CR_AUTHZ_MAX_RETRIES'] = '0';
    const counts = wire({
      snsResponse: () => ({ Status: 'FAILED', Reason: PROPAGATION_MESSAGE }),
    });
    const provider = makeProvider();

    await expect(
      provider.create('CrResource', 'Custom::CrResource', { ServiceToken: SNS_SERVICE_TOKEN })
    ).rejects.toThrow(/not authorized to perform/);

    expect(counts.publishes()).toBe(1);
    expect(counts.puts()).toBe(1);
  });

  it('re-publishes an SNS transient-authz FAILED on the SMALL budget, not the pre-delivery one', async () => {
    const counts = wire({
      snsResponse: () => ({ Status: 'FAILED', Reason: PROPAGATION_MESSAGE }),
    });
    const provider = makeProvider();

    await expect(
      provider.create('CrResource', 'Custom::CrResource', { ServiceToken: SNS_SERVICE_TOKEN })
    ).rejects.toThrow(/not authorized to perform/);

    // 1 + CDKD_CR_AUTHZ_MAX_RETRIES(2), not 1 + 26.
    expect(counts.publishes()).toBe(3);
  });

  it('reports delete() as SKIPPED when the Delete request never completed', async () => {
    const counts = wire({
      invoke: () => Promise.reject(awsError('User: … is not authorized', 'AccessDeniedException')),
    });
    const provider = makeProvider();

    const result = await provider.delete('CrResource', 'phys-123', 'Custom::CrResource', {
      ServiceToken: SERVICE_TOKEN,
    });

    expect(result).toEqual({
      outcome: 'skipped',
      reason: CR_DELETE_INVOKE_FAILED_SKIP_REASON,
      retryNeedsDependencies: true,
    });
    expect(counts.invokes()).toBe(1);
  });

  it('keeps the skip reason clear of every already-deleted phrase the callers match on', () => {
    for (const phrase of [
      'does not exist',
      'was not found',
      'not found',
      'No policy found',
      'NoSuchEntity',
      'NotFoundException',
      'ResourceNotFoundException',
    ]) {
      expect(CR_DELETE_INVOKE_FAILED_SKIP_REASON.toLowerCase()).not.toContain(
        phrase.toLowerCase()
      );
    }
  });

  it('reports the backing-Lambda-gone pre-check under its OWN skip reason (issue #2115)', async () => {
    wire({});
    mockLambdaSend.mockImplementation((cmd: { constructor: { name: string } }) => {
      if (cmd.constructor.name === 'GetFunctionCommand') {
        return Promise.reject(awsError('Function not found', 'ResourceNotFoundException'));
      }
      return Promise.resolve({});
    });
    const provider = makeProvider();

    const result = await provider.delete(
      'CrResource',
      'phys-123',
      'Custom::CrResource',
      { ServiceToken: SERVICE_TOKEN },
      { stackDestroy: true }
    );

    expect(result).toEqual({ outcome: 'skipped', reason: CR_BACKING_LAMBDA_GONE_SKIP_REASON });
    expect(CR_BACKING_LAMBDA_GONE_SKIP_REASON).not.toBe(CR_DELETE_INVOKE_FAILED_SKIP_REASON);
  });

  it('clamps an out-of-range CDKD_CR_AUTHZ_MAX_RETRIES instead of re-invoking to the deadline', async () => {
    process.env['CDKD_CR_AUTHZ_MAX_RETRIES'] = '1e9';
    const counts = wire({
      invoke: () =>
        Promise.resolve({
          Payload: Buffer.from(JSON.stringify({ Status: 'FAILED', Reason: PROPAGATION_MESSAGE })),
        }),
    });
    const provider = makeProvider();

    await expect(
      provider.create('CrResource', 'Custom::CrResource', { ServiceToken: SERVICE_TOKEN })
    ).rejects.toThrow(/not authorized to perform/);

    // 1 + the ceiling of 10.
    expect(counts.invokes()).toBe(11);
    expect(counts.recycles()).toBe(10);
    expect(warnSpy.mock.calls.map((c) => String(c[0])).join('\n')).toContain(
      'CDKD_CR_AUTHZ_MAX_RETRIES=1e9 is out of range'
    );
  });
});

/**
 * Add to PINNED only if AWS rejects before the handler runs (Invoke and Publish); else also
 * justify it in EXAMINED_NON_FRONT_DOOR as unreachable or front-door.
 */
describe('the shared pattern list this classifier consumes (#3174 M5)', () => {
  it('is exactly this set, so a new entry cannot arrive unexamined', () => {
    const PINNED: readonly string[] = [
      "cannot be assumed",
      "Firehose is unable to assume role",
      "Ensure that the provided IAM role associated with firehose is not deleted",
      "AWS IoT (iot.amazonaws.com) is unable to assume role",
      "DataSync service was unable to perform sts:AssumeRole",
      "DataSync location access test failed",
      "Budgets permission required to assume [ExecutionRole",
      "The selected IAM role does not have permission to perform one or more of the requested actions",
      "is unable to assume provided role",
      "is unable to assume the role",
      "security token included in the request is invalid. (Service:",
      "Received Exception while reading from provided stream. The security token included in the request is invalid",
      "role defined for the function",
      "not authorized to perform",
      "execution role",
      "trust policy",
      "Role validation failed",
      "does not have required permissions",
      "Trusted Entity",
      "Invalid principal in policy",
      "Verify in IAM that the role has adequate trust relationships",
      "Verify in IAM that the role has adequate permissions",
      "The user with name",
      "Policy Error: PrincipalNotFound",
      "Invalid value for the parameter Policy",
      "required permissions for: ENHANCED_MONITORING",
      "Caught ServiceAccessDeniedException",
      "The operator role is invalid or doesn't have sufficient permissions",
      "doesn't have permission to perform ec2:DescribeSecurityGroups",
      "One or more security group IDs are invalid",
      "due to invalid ConnectorOperatorRole permissions",
      "permissions required to assume the role",
      "does not have a trust relationship allowing",
      "does not have permission to publish with SNS",
      "authorized to assume the provided role",
      "not authorized to access the Log Destination",
      "is not authorized to create managed-rule",
      "Could not execute the lambda function. Make sure you have given CloudWatch Logs permission",
      "Cannot access stream",
      "Please ensure the role can perform",
      "KMS key is invalid for CreateGrant",
      "Policy contains a statement with one or more invalid principals",
      "This resource policy contains an unsupported principal",
      "failed to satisfy constraint: 'Principal not found'",
      "Provided principal is not valid",
      "Policy contains invalid Principal block",
      "Policy contains an invalid principal",
      "Invalid principal in policy document",
      "Invalid IAM Instance Profile",
      "Invalid IamInstanceProfile",
      "Invalid InstanceProfile",
      "Failed to authorize instance profile",
      "is not a valid role to allow SNS",
      "Could not assume the infrastructure role",
      "AWS was not able to validate the provided access credentials (Service: Ecs,",
      "Unable to publish test message to notification target",
    ];
    expect([...IAM_PROPAGATION_ERROR_MESSAGE_PATTERNS]).toEqual(PINNED);
  });

  it('holds a distinct, non-empty ledger of examined members, all still in the list', () => {
    const EXAMINED_NON_FRONT_DOOR: readonly string[] = [
      "The operator role is invalid or doesn't have sufficient permissions",
      'Caught ServiceAccessDeniedException',
      // Front-door for Invoke: a missing EC2 permission only surfaces during VPC setup, before the
      // handler runs. Unreachable for Publish.
      "doesn't have permission to perform ec2:DescribeSecurityGroups",
      // Front-door for Invoke: raised while attaching the ENI, before the handler runs
      // (documented, not observed). Unreachable for Publish.
      'One or more security group IDs are invalid',
      'Received Exception while reading from provided stream. The security token included in the request is invalid',
      'Could not assume the infrastructure role',
      'AWS was not able to validate the provided access credentials (Service: Ecs,',
      'Ensure that the provided IAM role associated with firehose is not deleted',
      'AWS IoT (iot.amazonaws.com) is unable to assume role',
      'DataSync service was unable to perform sts:AssumeRole',
      'DataSync location access test failed',
      'Budgets permission required to assume [ExecutionRole',
      'The selected IAM role does not have permission to perform one or more of the requested actions',
      'due to invalid ConnectorOperatorRole permissions',
      'Could not execute the lambda function. Make sure you have given CloudWatch Logs permission',
      'Unable to publish test message to notification target',
      'Verify in IAM that the role has adequate permissions',
    ];
    // Keep the count literal: an empty list would pass both the loop and the `<` check.
    expect(EXAMINED_NON_FRONT_DOOR).toHaveLength(17);
    expect(new Set(EXAMINED_NON_FRONT_DOOR).size).toBe(EXAMINED_NON_FRONT_DOOR.length);
    for (const pattern of EXAMINED_NON_FRONT_DOOR) {
      expect(IAM_PROPAGATION_ERROR_MESSAGE_PATTERNS).toContain(pattern);
    }
    expect(EXAMINED_NON_FRONT_DOOR.length).toBeLessThan(
      IAM_PROPAGATION_ERROR_MESSAGE_PATTERNS.length
    );
  });
});
