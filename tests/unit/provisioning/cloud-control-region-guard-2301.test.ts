import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';

const mockCloudControlSend = vi.fn();
const mockS3Send = vi.fn();
const mockEc2Send = vi.fn();

let clientRegion: string | undefined = 'us-east-1';
let clientRegionRejects = false;
let regionResolveCalls = 0;

const resolveClientRegion = (): Promise<string | undefined> => {
  regionResolveCalls++;
  return clientRegionRejects
    ? Promise.reject(new Error('Region is missing'))
    : Promise.resolve(clientRegion);
};

vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({
    cloudControl: { send: mockCloudControlSend, config: { region: resolveClientRegion } },
    s3: { send: mockS3Send, config: { region: resolveClientRegion } },
    ec2: { send: mockEc2Send, config: { region: resolveClientRegion } },
  }),
}));

const mockWriteOnlyLookup = vi.fn(() => Promise.resolve(new Set<string>()));
vi.mock('../../../src/provisioning/write-only-properties.js', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  getTopLevelWriteOnlyProperties: () => mockWriteOnlyLookup(),
}));

vi.mock('../../../src/deployment/intrinsic-function-resolver.js', () => ({
  getAccountInfo: () =>
    Promise.resolve({ partition: 'aws', region: 'us-east-1', accountId: '123456789012' }),
}));

const mockWarn = vi.fn();
const mockDebug = vi.fn();
vi.mock('../../../src/utils/logger.js', () => ({
  getLogger: () => {
    const child = {
      debug: mockDebug,
      info: vi.fn(),
      warn: mockWarn,
      error: vi.fn(),
      child: vi.fn(() => child),
    };
    return { child: () => child, debug: mockDebug, info: vi.fn(), warn: mockWarn, error: vi.fn() };
  },
}));

import { CloudControlProvider } from '../../../src/provisioning/cloud-control-provider.js';
import { isMarkedNonRetryable } from '../../../src/deployment/retryable-errors.js';

const QUEUE = 'AWS::SQS::Queue';
const QUEUE_ID = 'https://sqs.us-east-1.amazonaws.com/123456789012/shared-name';

function wireCloudControl(): void {
  mockCloudControlSend.mockImplementation((cmd: { constructor: { name: string } }) => {
    const name = cmd.constructor.name;
    if (name === 'DeleteResourceCommand') {
      return Promise.resolve({ ProgressEvent: { RequestToken: 'tok-delete' } });
    }
    if (name === 'UpdateResourceCommand') {
      return Promise.resolve({ ProgressEvent: { RequestToken: 'tok-update' } });
    }
    if (name === 'GetResourceRequestStatusCommand') {
      return Promise.resolve({ ProgressEvent: { OperationStatus: 'SUCCESS' } });
    }
    return Promise.resolve({});
  });
}

const ccCallNames = (): string[] =>
  mockCloudControlSend.mock.calls.map((c) => c[0]?.constructor?.name as string);

beforeEach(() => {
  vi.clearAllMocks();
  clientRegion = 'us-east-1';
  clientRegionRejects = false;
  regionResolveCalls = 0;
  wireCloudControl();
});

describe('CloudControlProvider.delete -- unconditional state-region pre-flight (issue #2301 item 2)', () => {
  it('REFUSES a delete whose state region disagrees with the client, on a type with no identity probe', async () => {
    const provider = new CloudControlProvider();

    await expect(
      provider.delete('Queue', QUEUE_ID, QUEUE, undefined, { expectedRegion: 'us-west-2' })
    ).rejects.toThrow(
      /Refusing to delete Queue \(AWS::SQS::Queue\): AWS client region us-east-1 does not match stack state region us-west-2/
    );

    expect(ccCallNames()).toEqual([]);
  });

  it('...and still issues the ordinary same-region delete', async () => {
    const provider = new CloudControlProvider();

    await provider.delete('Queue', QUEUE_ID, QUEUE, undefined, { expectedRegion: 'us-east-1' });

    expect(ccCallNames()).toContain('DeleteResourceCommand');
    expect(mockWarn).not.toHaveBeenCalled();
  });

  it('marks the refusal non-retryable so the destroy and deploy retry loops do not re-run it', async () => {
    const provider = new CloudControlProvider();

    const error = await provider
      .delete('Queue', QUEUE_ID, QUEUE, undefined, { expectedRegion: 'eu-west-1' })
      .catch((e: unknown) => e);

    expect(isMarkedNonRetryable(error as Error)).toBe(true);
  });

  it('refuses BEFORE the --remove-protection EC2 termination flip, not merely before the delete', async () => {
    const provider = new CloudControlProvider();

    await expect(
      provider.delete('Instance', 'i-01234567890abcdef', 'AWS::EC2::Instance', undefined, {
        expectedRegion: 'ap-northeast-1',
        removeProtection: true,
      })
    ).rejects.toThrow(/does not match stack state region ap-northeast-1/);

    expect(mockEc2Send).not.toHaveBeenCalled();
    expect(ccCallNames()).toEqual([]);
  });

  it('refuses BEFORE the S3 bucket identity probe of issue #2283', async () => {
    const provider = new CloudControlProvider();

    await expect(
      provider.delete('Bucket', 'shared-name', 'AWS::S3::Bucket', undefined, {
        expectedRegion: 'us-west-2',
      })
    ).rejects.toThrow(/does not match stack state region us-west-2/);

    expect(mockS3Send).not.toHaveBeenCalled();
    expect(ccCallNames()).toEqual([]);
  });

  describe('unknown-region table', () => {
    it('recorded region ABSENT (pre-v2 state record): PROCEEDS, and does not even ask the client', async () => {
      const provider = new CloudControlProvider();

      await provider.delete('Queue', QUEUE_ID, QUEUE);

      expect(ccCallNames()).toContain('DeleteResourceCommand');
      expect(regionResolveCalls).toBe(0);
    });

    it('recorded region EMPTY: PROCEEDS -- `deploy-engine.ts` types its stackRegion as `string`', async () => {
      const provider = new CloudControlProvider();

      await provider.delete('Queue', QUEUE_ID, QUEUE, undefined, { expectedRegion: '' });

      expect(ccCallNames()).toContain('DeleteResourceCommand');
      expect(regionResolveCalls).toBe(0);
    });

    it('recorded region WHITESPACE-ONLY: PROCEEDS, treated as absent rather than as a mismatch', async () => {
      const provider = new CloudControlProvider();

      await provider.delete('Queue', QUEUE_ID, QUEUE, undefined, { expectedRegion: '   ' });

      expect(ccCallNames()).toContain('DeleteResourceCommand');
      expect(regionResolveCalls).toBe(0);
    });

    it('recorded region present, CLIENT region unresolvable: REFUSES', async () => {
      clientRegion = undefined;
      const provider = new CloudControlProvider();

      await expect(
        provider.delete('Queue', QUEUE_ID, QUEUE, undefined, { expectedRegion: 'us-east-1' })
      ).rejects.toThrow(/AWS client region is unknown but stack state records the resource in us-east-1/);
      expect(ccCallNames()).toEqual([]);
    });

    it('recorded region present, client region chain THROWS: REFUSES with the guard message, not the SDK error', async () => {
      clientRegionRejects = true;
      const provider = new CloudControlProvider();

      await expect(
        provider.delete('Queue', QUEUE_ID, QUEUE, undefined, { expectedRegion: 'us-east-1' })
      ).rejects.toThrow(/AWS client region is unknown but stack state records the resource in us-east-1/);
      expect(ccCallNames()).toEqual([]);
    });
  });

  it('accepts a case-different recorded region (--region US-EAST-1)', async () => {
    const provider = new CloudControlProvider();

    await provider.delete('Queue', QUEUE_ID, QUEUE, undefined, { expectedRegion: 'US-EAST-1' });

    expect(ccCallNames()).toContain('DeleteResourceCommand');
  });

  it('accepts a PADDED recorded region, and a padded client region', async () => {
    clientRegion = '  us-east-1  ';
    const provider = new CloudControlProvider();

    await provider.delete('Queue', QUEUE_ID, QUEUE, undefined, {
      expectedRegion: '  us-east-1  ',
    });

    expect(ccCallNames()).toContain('DeleteResourceCommand');
  });

  it('a case-different client region on the NotFound arm is still idempotent success (issue #2301 review)', async () => {
    clientRegion = 'US-EAST-1';
    mockCloudControlSend.mockImplementation((cmd: { constructor: { name: string } }) => {
      if (cmd.constructor.name === 'DeleteResourceCommand') {
        const error = new Error('Resource of type AWS::SQS::Queue was not found');
        error.name = 'ResourceNotFoundException';
        return Promise.reject(error);
      }
      return Promise.resolve({});
    });
    const provider = new CloudControlProvider();

    await expect(
      provider.delete('Queue', QUEUE_ID, QUEUE, undefined, { expectedRegion: 'us-east-1' })
    ).resolves.toBeUndefined();
    expect(ccCallNames()).toContain('DeleteResourceCommand');
  });

  it('leaves the NotFound arm on its own wording, so the existing idempotent path is unchanged', async () => {
    mockCloudControlSend.mockImplementation((cmd: { constructor: { name: string } }) => {
      if (cmd.constructor.name === 'DeleteResourceCommand') {
        const error = new Error('Resource of type AWS::SQS::Queue was not found');
        error.name = 'ResourceNotFoundException';
        return Promise.reject(error);
      }
      return Promise.resolve({});
    });
    const provider = new CloudControlProvider();

    await expect(
      provider.delete('Queue', QUEUE_ID, QUEUE, undefined, { expectedRegion: 'us-east-1' })
    ).resolves.toBeUndefined();
    expect(ccCallNames()).toContain('DeleteResourceCommand');
  });
});

describe('CloudControlProvider.update -- state-region pre-flight (issue #2301 item 1)', () => {
  const DESIRED = { VisibilityTimeout: 60 };
  const PREVIOUS = { VisibilityTimeout: 30 };

  it('REFUSES an update whose state region disagrees with the client region', async () => {
    const provider = new CloudControlProvider();

    await expect(
      provider.update('Queue', QUEUE_ID, QUEUE, DESIRED, PREVIOUS, {
        expectedRegion: 'us-west-2',
      })
    ).rejects.toThrow(
      /Refusing to update Queue \(AWS::SQS::Queue\): AWS client region us-east-1 does not match stack state region us-west-2/
    );

    // The write-only lookup uses the CloudFormation client, which `ccCallNames()` cannot see, so
    // it needs its own assertion.
    expect(ccCallNames()).toEqual([]);
    expect(mockWriteOnlyLookup).not.toHaveBeenCalled();
  });

  it('...and still performs the ordinary same-region update', async () => {
    const provider = new CloudControlProvider();

    const result = await provider.update('Queue', QUEUE_ID, QUEUE, DESIRED, PREVIOUS, {
      expectedRegion: 'us-east-1',
    });

    expect(ccCallNames()).toContain('UpdateResourceCommand');
    expect(result.physicalId).toBe(QUEUE_ID);
  });

  it('marks the refusal non-retryable so the deploy engine does not re-run the update', async () => {
    const provider = new CloudControlProvider();

    const error = await provider
      .update('Queue', QUEUE_ID, QUEUE, DESIRED, PREVIOUS, { expectedRegion: 'eu-west-1' })
      .catch((e: unknown) => e);

    expect(isMarkedNonRetryable(error as Error)).toBe(true);
  });

  it('PROCEEDS when the caller threads no context at all -- the pre-#2301 five-argument shape', async () => {
    const provider = new CloudControlProvider();

    await provider.update('Queue', QUEUE_ID, QUEUE, DESIRED, PREVIOUS);

    expect(ccCallNames()).toContain('UpdateResourceCommand');
    expect(regionResolveCalls).toBe(0);
  });

  it('PROCEEDS on an empty recorded region, and on a case-different one', async () => {
    const provider = new CloudControlProvider();

    await provider.update('Queue', QUEUE_ID, QUEUE, DESIRED, PREVIOUS, { expectedRegion: '' });
    expect(ccCallNames()).toContain('UpdateResourceCommand');
    expect(regionResolveCalls).toBe(0);

    mockCloudControlSend.mockClear();
    await provider.update('Queue', QUEUE_ID, QUEUE, DESIRED, PREVIOUS, {
      expectedRegion: 'US-EAST-1',
    });
    expect(ccCallNames()).toContain('UpdateResourceCommand');
  });

  it('REFUSES when the client region cannot be resolved but state recorded one', async () => {
    clientRegion = undefined;
    const provider = new CloudControlProvider();

    await expect(
      provider.update('Queue', QUEUE_ID, QUEUE, DESIRED, PREVIOUS, {
        expectedRegion: 'us-east-1',
      })
    ).rejects.toThrow(/Refusing to update Queue/);
    expect(ccCallNames()).toEqual([]);
  });

  it('keeps the guard ahead of the no-op short-circuit, so an identical bag is refused too', async () => {
    const provider = new CloudControlProvider();

    await expect(
      provider.update('Queue', QUEUE_ID, QUEUE, DESIRED, DESIRED, { expectedRegion: 'us-west-2' })
    ).rejects.toThrow(/Refusing to update Queue/);
  });
});
