import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';
import { clearReplicationProbeCache } from '../../../src/state/s3-replication-purge-gap.js';

const mockLambdaSend = vi.fn();
const mockSnsSend = vi.fn();
const mockS3Send = vi.fn();
const mockStsSend = vi.fn(() => Promise.resolve({ Account: '123456789012' }));

vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({
    lambda: { send: mockLambdaSend },
    sns: { send: mockSnsSend },
    s3: { send: mockS3Send },
    sts: { send: mockStsSend },
  }),
}));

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

const mockGetSignedUrl = vi.hoisted(() => vi.fn());
vi.mock('@aws-sdk/s3-request-presigner', () => ({
  getSignedUrl: mockGetSignedUrl,
}));

const mockRebuildClientForBucketRegion = vi.hoisted(() => vi.fn());
vi.mock('../../../src/utils/bucket-region-client.js', () => ({
  rebuildClientForBucketRegion: mockRebuildClientForBucketRegion,
}));

// Stubbed so the per-client S3 call counts below stay exact.
const mockEnsureExpiration = vi.hoisted(() => vi.fn(() => Promise.resolve()));
vi.mock('../../../src/state/state-bucket-lifecycle.js', () => ({
  ensureCustomResourceResponseExpirationOnce: mockEnsureExpiration,
}));

import { CustomResourceProvider } from '../../../src/provisioning/providers/custom-resource-provider.js';

describe('CustomResourceProvider response-bucket region correction (issue #1195)', () => {
  let provider: CustomResourceProvider;
  const correctedSend = vi.fn();
  const correctedClient = { send: correctedSend };

  beforeEach(() => {
    // The replication probe is cached per bucket for the process lifetime; clear it so call counts
    // match.
    clearReplicationProbeCache();
    mockLambdaSend.mockReset();
    mockSnsSend.mockReset();
    mockS3Send.mockReset();
    mockGetSignedUrl.mockReset();
    mockGetSignedUrl.mockResolvedValue('https://s3.example.com/presigned-url');
    mockRebuildClientForBucketRegion.mockReset();
    correctedSend.mockReset();
    mockEnsureExpiration.mockClear();
    provider = new CustomResourceProvider();
  });

  const queueSuccessfulCreate = (s3Mock: ReturnType<typeof vi.fn>): void => {
    s3Mock.mockResolvedValueOnce({});
    mockLambdaSend
      .mockResolvedValueOnce({ Configuration: { State: 'Active' } })
      .mockResolvedValueOnce({ Configuration: { LastUpdateStatus: 'Successful' } })
      .mockResolvedValueOnce({
        Payload: Buffer.from(
          JSON.stringify({ PhysicalResourceId: 'phys-1195', Data: {} })
        ),
      });
    s3Mock.mockResolvedValueOnce({});
    s3Mock.mockResolvedValueOnce({ Versions: [], DeleteMarkers: [], IsTruncated: false });
  };

  /**
   * No `GetBucketReplication` here: that probe runs only when the purge removed a noncurrent
   * version.
   */
  const S3_OPS_PER_CREATE = 3;

  const createOnce = () =>
    provider.create('MyCustom', 'Custom::MyResource', {
      ServiceToken: 'arn:aws:lambda:us-west-2:123456789012:function:my-handler',
    });

  it('region-corrects the response S3 client before the placeholder PutObject and presign', async () => {
    provider.setResponseBucket('cdkd-state-123456789012');
    mockRebuildClientForBucketRegion.mockResolvedValueOnce(correctedClient);
    queueSuccessfulCreate(correctedSend);

    const result = await createOnce();

    expect(result.physicalId).toBe('phys-1195');
    expect(mockRebuildClientForBucketRegion).toHaveBeenCalledTimes(1);
    expect(mockRebuildClientForBucketRegion).toHaveBeenCalledWith(
      expect.anything(),
      'cdkd-state-123456789012',
      expect.objectContaining({
        reuseClientCredentials: true,
        tolerateNonStandardClient: true,
      })
    );
    expect(correctedSend).toHaveBeenCalledTimes(S3_OPS_PER_CREATE);
    expect(mockS3Send).not.toHaveBeenCalled();
    expect(mockEnsureExpiration).toHaveBeenCalledWith(
      correctedClient,
      'cdkd-state-123456789012',
      expect.anything()
    );
    expect(mockGetSignedUrl).toHaveBeenCalledWith(
      correctedClient,
      expect.anything(),
      expect.anything()
    );
  });

  it('keeps the original client when no rebuild is needed (helper returns null)', async () => {
    provider.setResponseBucket('cdkd-state-123456789012');
    mockRebuildClientForBucketRegion.mockResolvedValueOnce(null);
    queueSuccessfulCreate(mockS3Send);

    const result = await createOnce();

    expect(result.physicalId).toBe('phys-1195');
    expect(mockRebuildClientForBucketRegion).toHaveBeenCalledTimes(1);
    expect(mockS3Send).toHaveBeenCalledTimes(S3_OPS_PER_CREATE);
    expect(correctedSend).not.toHaveBeenCalled();
  });

  it('memoizes the probe: a second operation does not re-resolve the bucket region', async () => {
    provider.setResponseBucket('cdkd-state-123456789012');
    mockRebuildClientForBucketRegion.mockResolvedValueOnce(correctedClient);

    queueSuccessfulCreate(correctedSend);
    await createOnce();
    queueSuccessfulCreate(correctedSend);
    await createOnce();

    expect(mockRebuildClientForBucketRegion).toHaveBeenCalledTimes(1);
  });

  it('re-resolves after setResponseBucket is called again', async () => {
    provider.setResponseBucket('cdkd-state-123456789012');
    mockRebuildClientForBucketRegion.mockResolvedValue(correctedClient);

    queueSuccessfulCreate(correctedSend);
    await createOnce();

    provider.setResponseBucket('cdkd-state-123456789012');
    queueSuccessfulCreate(correctedSend);
    await createOnce();

    expect(mockRebuildClientForBucketRegion).toHaveBeenCalledTimes(2);
  });

  it('discards a stale in-flight probe superseded by a setResponseBucket re-arm', async () => {
    provider.setResponseBucket('bucket-a');
    let releaseProbe: (value: unknown) => void = () => {};
    mockRebuildClientForBucketRegion.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          releaseProbe = resolve;
        })
    );

    queueSuccessfulCreate(mockS3Send);
    const first = createOnce();
    await new Promise((resolve) => setImmediate(resolve));

    provider.setResponseBucket('bucket-b');
    const staleClient = { send: vi.fn(), destroy: vi.fn() };
    releaseProbe(staleClient);
    await first;

    expect(staleClient.destroy).toHaveBeenCalledTimes(1);
    expect(staleClient.send).not.toHaveBeenCalled();
    expect(mockS3Send).toHaveBeenCalledTimes(S3_OPS_PER_CREATE);

    mockRebuildClientForBucketRegion.mockResolvedValueOnce(correctedClient);
    queueSuccessfulCreate(correctedSend);
    await createOnce();
    expect(mockRebuildClientForBucketRegion).toHaveBeenCalledTimes(2);
    expect(mockRebuildClientForBucketRegion).toHaveBeenLastCalledWith(
      expect.anything(),
      'bucket-b',
      expect.anything()
    );
    expect(correctedSend).toHaveBeenCalledTimes(S3_OPS_PER_CREATE);
  });

  it('a stale probe settling while a successor probe is in flight does not clobber the successor (issue #1202)', async () => {
    // Use implementation-based mocks: queued `Once` mocks interleave non-deterministically across
    // concurrent creates.
    mockLambdaSend.mockImplementation((cmd: { input?: { Payload?: Uint8Array } }) =>
      cmd?.input?.Payload
        ? Promise.resolve({
            Payload: Buffer.from(JSON.stringify({ PhysicalResourceId: 'phys-1202', Data: {} })),
          })
        : Promise.resolve({ Configuration: { State: 'Active', LastUpdateStatus: 'Successful' } })
    );
    mockS3Send.mockResolvedValue({});
    correctedSend.mockResolvedValue({});

    provider.setResponseBucket('bucket-a');
    let releaseA: (value: unknown) => void = () => {};
    mockRebuildClientForBucketRegion.mockImplementationOnce(
      () => new Promise((resolve) => (releaseA = resolve))
    );
    const first = createOnce();
    await new Promise((resolve) => setImmediate(resolve));

    provider.setResponseBucket('bucket-b');
    let releaseB: (value: unknown) => void = () => {};
    mockRebuildClientForBucketRegion.mockImplementationOnce(
      () => new Promise((resolve) => (releaseB = resolve))
    );
    const second = createOnce();
    await new Promise((resolve) => setImmediate(resolve));

    const staleClient = { send: vi.fn(), destroy: vi.fn() };
    releaseA(staleClient);
    await first;

    const third = createOnce();
    await new Promise((resolve) => setImmediate(resolve));
    expect(mockRebuildClientForBucketRegion).toHaveBeenCalledTimes(2);

    releaseB(correctedClient);
    await Promise.all([second, third]);

    expect(staleClient.destroy).toHaveBeenCalledTimes(1);
    expect(staleClient.send).not.toHaveBeenCalled();
    expect(mockS3Send).toHaveBeenCalledTimes(S3_OPS_PER_CREATE);
    expect(correctedSend).toHaveBeenCalledTimes(2 * S3_OPS_PER_CREATE);
  });

  it('shares one in-flight probe across concurrent operations', async () => {
    provider.setResponseBucket('cdkd-state-123456789012');
    let releaseProbe: (value: typeof correctedClient) => void = () => {};
    mockRebuildClientForBucketRegion.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          releaseProbe = resolve;
        })
    );

    // Implementation-based mocks: concurrent creates would interleave a shared
    // `mockResolvedValueOnce` queue.
    mockLambdaSend.mockImplementation((cmd: { input?: { Payload?: Uint8Array } }) =>
      cmd?.input?.Payload
        ? Promise.resolve({
            Payload: Buffer.from(JSON.stringify({ PhysicalResourceId: 'phys-1195', Data: {} })),
          })
        : Promise.resolve({ Configuration: { State: 'Active', LastUpdateStatus: 'Successful' } })
    );
    correctedSend.mockResolvedValue({});
    const first = createOnce();
    const second = createOnce();
    await new Promise((resolve) => setImmediate(resolve));
    releaseProbe(correctedClient);

    await Promise.all([first, second]);

    expect(mockRebuildClientForBucketRegion).toHaveBeenCalledTimes(1);
    expect(correctedSend).toHaveBeenCalledTimes(2 * S3_OPS_PER_CREATE);
  });
});
