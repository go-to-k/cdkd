import { describe, it, expect, vi, beforeEach, afterEach } from 'vite-plus/test';

const mockLambdaSend = vi.fn();
const mockSnsSend = vi.fn();
const mockS3Send = vi.fn();
const mockStsSend = vi.fn();

let configuredRegion: string | undefined;

vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({
    lambda: { send: mockLambdaSend },
    sns: { send: mockSnsSend },
    s3: { send: mockS3Send },
    sts: { send: mockStsSend },
    get configuredRegion(): string | undefined {
      return configuredRegion;
    },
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

vi.mock('@aws-sdk/s3-request-presigner', () => ({
  getSignedUrl: () => Promise.resolve('https://s3.example.com/presigned-url'),
}));

import {
  CustomResourceProvider,
  customResourceRetryDelays,
} from '../../../src/provisioning/providers/custom-resource-provider.js';
import { resetAccountInfoCache } from '../../../src/deployment/intrinsic-function-resolver.js';
import {
  disarmInterruptWatchForTests,
  interruptWatchListenerCount,
  interruptWatchTestSeam,
} from '../../../src/provisioning/interrupt-watch.js';

const SERVICE_TOKEN = 'arn:aws:lambda:us-east-1:123456789012:function:Stack-CrHandler';

const FABRICATED_STACK_ID_PREFIX = 'arn:aws:cloudformation:us-east-1:000000000000:stack/cdkd-';

function wire(): void {
  mockS3Send.mockImplementation(() => Promise.resolve({}));
  mockLambdaSend.mockImplementation((cmd: { constructor: { name: string } }) => {
    if (cmd.constructor.name === 'InvokeCommand') {
      return Promise.resolve({
        Payload: Buffer.from(
          JSON.stringify({ Status: 'SUCCESS', PhysicalResourceId: 'phys-123', Data: {} })
        ),
      });
    }
    return Promise.resolve({ Configuration: { State: 'Active', LastUpdateStatus: 'Successful' } });
  });
}

function sentRequests(): Record<string, unknown>[] {
  return mockLambdaSend.mock.calls
    .map((call) => call[0] as { constructor: { name: string }; input?: { Payload?: string } })
    .filter((cmd) => cmd.constructor.name === 'InvokeCommand')
    .map((cmd) => JSON.parse(String(cmd.input?.Payload)) as Record<string, unknown>);
}

function makeProvider(): CustomResourceProvider {
  return new CustomResourceProvider({ responseBucket: 'test-bucket' });
}

describe('CustomResourceProvider synthetic StackId (issue #1866)', () => {
  const originalRegion = process.env['AWS_REGION'];
  const originalAccountEnv = process.env['AWS_ACCOUNT_ID'];

  beforeEach(() => {
    mockLambdaSend.mockReset();
    mockSnsSend.mockReset();
    mockS3Send.mockReset();
    mockStsSend.mockReset();
    warnSpy.mockReset();
    resetAccountInfoCache();
    configuredRegion = undefined;
    delete process.env['AWS_ACCOUNT_ID'];
    process.env['AWS_REGION'] = 'us-east-1';
    mockStsSend.mockImplementation(() => Promise.resolve({ Account: '111122223333' }));
    wire();
  });

  afterEach(() => {
    disarmInterruptWatchForTests();
    delete interruptWatchTestSeam.commandOwnsInterrupts;
    if (originalRegion === undefined) delete process.env['AWS_REGION'];
    else process.env['AWS_REGION'] = originalRegion;
    if (originalAccountEnv === undefined) delete process.env['AWS_ACCOUNT_ID'];
    else process.env['AWS_ACCOUNT_ID'] = originalAccountEnv;
  });

  it('carries the REAL account and the stack region, not the fabricated pair', async () => {
    configuredRegion = 'ap-northeast-1';
    const provider = makeProvider();

    await provider.create('CrResource', 'Custom::CrResource', { ServiceToken: SERVICE_TOKEN });

    expect(sentRequests()[0]?.['StackId']).toBe(
      'arn:aws:cloudformation:ap-northeast-1:111122223333:stack/cdkd-CrResource/cdkd'
    );
  });

  it('prefers the stack region the client bag was pinned to over the ambient one', async () => {
    configuredRegion = 'eu-west-2';
    process.env['AWS_REGION'] = 'us-west-1';
    const provider = makeProvider();

    await provider.create('CrResource', 'Custom::CrResource', { ServiceToken: SERVICE_TOKEN });

    expect(String(sentRequests()[0]?.['StackId'])).toContain(':eu-west-2:');
    expect(String(sentRequests()[0]?.['StackId'])).not.toContain('us-west-1');
  });

  it('folds a mis-cased PINNED region in the synthetic StackId (issue #1882)', async () => {
    configuredRegion = 'EU-WEST-2';
    process.env['AWS_REGION'] = 'us-west-1';
    const provider = makeProvider();

    await provider.create('CrResource', 'Custom::CrResource', { ServiceToken: SERVICE_TOKEN });

    expect(String(sentRequests()[0]?.['StackId'])).toContain(':eu-west-2:');
    expect(String(sentRequests()[0]?.['StackId'])).not.toContain('EU-WEST-2');
  });

  it('folds a mis-cased AMBIENT region in the synthetic StackId (issue #1882)', async () => {
    process.env['AWS_REGION'] = 'SA-EAST-1';
    const provider = makeProvider();

    await provider.create('CrResource', 'Custom::CrResource', { ServiceToken: SERVICE_TOKEN });

    expect(String(sentRequests()[0]?.['StackId'])).toContain(':sa-east-1:');
    expect(String(sentRequests()[0]?.['StackId'])).not.toContain('SA-EAST-1');
  });

  it('falls back to the ambient region when nothing pinned one', async () => {
    process.env['AWS_REGION'] = 'sa-east-1';
    const provider = makeProvider();

    await provider.create('CrResource', 'Custom::CrResource', { ServiceToken: SERVICE_TOKEN });

    expect(String(sentRequests()[0]?.['StackId'])).toContain(':sa-east-1:');
  });

  it('derives the PARTITION from the same region, never a mixed ARN', async () => {
    configuredRegion = 'cn-north-1';
    const provider = makeProvider();

    await provider.create('CrResource', 'Custom::CrResource', { ServiceToken: SERVICE_TOKEN });

    expect(sentRequests()[0]?.['StackId']).toBe(
      'arn:aws-cn:cloudformation:cn-north-1:111122223333:stack/cdkd-CrResource/cdkd'
    );
  });

  it('hands the same real StackId to the update and delete requests', async () => {
    configuredRegion = 'ap-northeast-1';
    const provider = makeProvider();

    await provider.update(
      'CrResource',
      'phys-123',
      'Custom::CrResource',
      { ServiceToken: SERVICE_TOKEN },
      { ServiceToken: SERVICE_TOKEN }
    );
    await provider.delete('CrResource', 'phys-123', 'Custom::CrResource', {
      ServiceToken: SERVICE_TOKEN,
    });

    const expected = 'arn:aws:cloudformation:ap-northeast-1:111122223333:stack/cdkd-CrResource/cdkd';
    const requests = sentRequests();
    expect(requests.map((r) => r['RequestType'])).toEqual(['Update', 'Delete']);
    expect(requests.map((r) => r['StackId'])).toEqual([expected, expected]);
  });

  it('never emits the old fabricated account/region pair', async () => {
    configuredRegion = 'ap-northeast-1';
    const provider = makeProvider();

    await provider.create('CrResource', 'Custom::CrResource', { ServiceToken: SERVICE_TOKEN });

    const stackId = String(sentRequests()[0]?.['StackId']);
    expect(stackId.startsWith(FABRICATED_STACK_ID_PREFIX)).toBe(false);
    expect(stackId).not.toContain('000000000000');
  });

  it('REFUSES before invoking the handler when STS cannot answer (issue #1730)', async () => {
    mockStsSend.mockImplementation(() => Promise.reject(new Error('STS is unreachable')));
    configuredRegion = 'ap-northeast-1';
    const provider = makeProvider();

    await expect(
      provider.create('CrResource', 'Custom::CrResource', { ServiceToken: SERVICE_TOKEN })
    ).rejects.toThrow(/Cannot determine the AWS account id/);
    expect(sentRequests()).toEqual([]);
  });

  it('an UPDATE that cannot resolve the account fails before invoking the handler', async () => {
    mockStsSend.mockImplementation(() => Promise.reject(new Error('STS is unreachable')));
    const provider = makeProvider();

    await expect(
      provider.update(
        'CrResource',
        'phys-123',
        'Custom::CrResource',
        { ServiceToken: SERVICE_TOKEN, Value: 'new' },
        { ServiceToken: SERVICE_TOKEN, Value: 'old' }
      )
    ).rejects.toThrow(/Cannot determine the AWS account id/);
    expect(sentRequests()).toEqual([]);
  });

  it('uses an operator AWS_ACCOUNT_ID when STS cannot answer', async () => {
    mockStsSend.mockImplementation(() => Promise.reject(new Error('STS is unreachable')));
    process.env['AWS_ACCOUNT_ID'] = '444455556666';
    configuredRegion = 'ap-northeast-1';
    const provider = makeProvider();

    await provider.create('CrResource', 'Custom::CrResource', { ServiceToken: SERVICE_TOKEN });

    expect(String(sentRequests()[0]?.['StackId'])).toBe(
      'arn:aws:cloudformation:ap-northeast-1:444455556666:stack/cdkd-CrResource/cdkd'
    );
  });

  describe('a DELETE re-asks for the account before giving up (issue #1730)', () => {
    const realSleep = customResourceRetryDelays.sleep;
    const slept: number[] = [];

    beforeEach(() => {
      slept.length = 0;
      customResourceRetryDelays.sleep = (ms: number) => {
        slept.push(ms);
        return Promise.resolve();
      };
    });

    afterEach(() => {
      customResourceRetryDelays.sleep = realSleep;
    });

    it('recovers when STS answers on a later attempt, and SENDS the Delete', async () => {
      mockStsSend
        .mockImplementationOnce(() => Promise.reject(new Error('STS is unreachable')))
        .mockImplementationOnce(() => Promise.reject(new Error('STS is unreachable')))
        .mockImplementation(() => Promise.resolve({ Account: '111122223333' }));
      const provider = makeProvider();

      const outcome = await provider.delete('CrResource', 'phys-123', 'Custom::CrResource', {
        ServiceToken: SERVICE_TOKEN,
      });

      expect(outcome).not.toMatchObject({ outcome: 'skipped' });
      const requests = sentRequests();
      expect(requests).toHaveLength(1);
      expect(requests[0]?.['RequestType']).toBe('Delete');
      expect(String(requests[0]?.['StackId'])).toContain(':111122223333:stack/cdkd-CrResource/');
      expect(mockStsSend).toHaveBeenCalledTimes(3);
      expect(slept.reduce((a, b) => a + b, 0)).toBe(2_000 + 5_000);
      expect(warnSpy.mock.calls.map((c) => String(c[0])).join('\n')).toContain(
        'the Delete request cannot be sent until the account is known'
      );
    });

    it('still failing after the bounded retries: reported skipped, never deleted', async () => {
      mockStsSend.mockImplementation(() => Promise.reject(new Error('STS is unreachable')));
      const provider = makeProvider();

      const outcome = await provider.delete('CrResource', 'phys-123', 'Custom::CrResource', {
        ServiceToken: SERVICE_TOKEN,
      });

      expect(outcome).toMatchObject({ outcome: 'skipped' });
      expect(sentRequests()).toEqual([]);
      expect(mockStsSend).toHaveBeenCalledTimes(4);
      expect(slept.reduce((a, b) => a + b, 0)).toBe(2_000 + 5_000 + 10_000);
    });

    it('does NOT re-ask on a failure other than the unknown account', async () => {
      const resolverModule = await import(
        '../../../src/deployment/intrinsic-function-resolver.js'
      );
      const spy = vi
        .spyOn(resolverModule, 'getAccountInfo')
        .mockRejectedValue(new Error('unexpected failure'));
      try {
        const provider = makeProvider();
        const outcome = await provider.delete('CrResource', 'phys-123', 'Custom::CrResource', {
          ServiceToken: SERVICE_TOKEN,
        });
        expect(outcome).toMatchObject({ outcome: 'skipped' });
        expect(spy).toHaveBeenCalledTimes(1);
        expect(slept).toEqual([]);
      } finally {
        spy.mockRestore();
      }
    });

    it('a CREATE does not re-ask: its refusal fails before anything exists', async () => {
      mockStsSend.mockImplementation(() => Promise.reject(new Error('STS is unreachable')));
      const provider = makeProvider();

      await expect(
        provider.create('CrResource', 'Custom::CrResource', { ServiceToken: SERVICE_TOKEN })
      ).rejects.toThrow(/Cannot determine the AWS account id/);
      expect(mockStsSend).toHaveBeenCalledTimes(1);
      expect(slept).toEqual([]);
    });

    it('an UPDATE does not re-ask either: only a Delete has a record to lose', async () => {
      mockStsSend.mockImplementation(() => Promise.reject(new Error('STS is unreachable')));
      const provider = makeProvider();

      await expect(
        provider.update(
          'CrResource',
          'phys-123',
          'Custom::CrResource',
          { ServiceToken: SERVICE_TOKEN, Value: 'new' },
          { ServiceToken: SERVICE_TOKEN, Value: 'old' }
        )
      ).rejects.toThrow(/Cannot determine the AWS account id/);
      expect(mockStsSend).toHaveBeenCalledTimes(1);
      expect(slept).toEqual([]);
      expect(sentRequests()).toEqual([]);
    });
  });

  it('pins the region at CONSTRUCTION, so a mid-flight bag swap cannot leak in', async () => {
    configuredRegion = 'eu-west-2';
    const provider = makeProvider();

    configuredRegion = 'us-west-1';

    await provider.create('CrResource', 'Custom::CrResource', { ServiceToken: SERVICE_TOKEN });

    const stackId = String(sentRequests()[0]?.['StackId']);
    expect(stackId).toContain(':eu-west-2:');
    expect(stackId).not.toContain('us-west-1');
  });

  it('installs the SIGINT watch BEFORE the StackId resolution awaits', async () => {
    // The watch arms only inside a command that owns interrupt handling; without this seam the
    // test measures the unarmed path.
    disarmInterruptWatchForTests();
    interruptWatchTestSeam.commandOwnsInterrupts = () => true;
    const baseline = process.listeners('SIGINT');
    expect(interruptWatchListenerCount()).toBe(0);
    configuredRegion = 'ap-northeast-1';
    const provider = makeProvider();

    const pending = provider.create('CrResource', 'Custom::CrResource', {
      ServiceToken: SERVICE_TOKEN,
    });
    // Must read synchronously: the watch has to be installed before create()'s first await.
    const added = process.listeners('SIGINT').filter((l) => !baseline.includes(l));
    await pending;

    expect(added).toHaveLength(1);
    expect(interruptWatchListenerCount()).toBe(1);

    await provider.create('CrResource2', 'Custom::CrResource', {
      ServiceToken: SERVICE_TOKEN,
    });
    expect(process.listeners('SIGINT').filter((l) => !baseline.includes(l))).toHaveLength(1);

    disarmInterruptWatchForTests();
    expect(process.listeners('SIGINT')).toEqual(baseline);
  });
});
