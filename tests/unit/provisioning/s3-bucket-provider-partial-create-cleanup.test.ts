import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';

const { mockSend, warnSpy } = vi.hoisted(() => ({
  mockSend: vi.fn(),
  warnSpy: vi.fn(),
}));

// eu-west-1: us-east-1 answers a re-create of an owned bucket with 200, not
// BucketAlreadyOwnedByYou.
vi.mock('@aws-sdk/client-s3', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@aws-sdk/client-s3')>()),
  ...(await import('./s3-create-client-forward.js')).forwardedS3Client(),
}));

vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({
    s3: { send: mockSend, config: { region: () => Promise.resolve('eu-west-1') } },
  }),
}));

vi.mock('../../../src/utils/logger.js', () => {
  const childLogger = {
    debug: vi.fn(),
    info: vi.fn(),
    warn: warnSpy,
    error: vi.fn(),
    child: vi.fn(function (this: unknown) { return this; }),
  };
  return {
    getLogger: () => ({
      child: () => childLogger,
      debug: vi.fn(),
      info: vi.fn(),
      warn: warnSpy,
      error: vi.fn(),
    }),
  };
});

import { S3BucketProvider } from '../../../src/provisioning/providers/s3-bucket-provider.js';
import { createdBeforeFailure } from '../../../src/provisioning/auxiliary-failure.js';
import {
  CreatedResourceSink,
  collectCreatedResources,
} from '../../../src/provisioning/created-resource-sink.js';
import { provenNothingCreated } from '../../../src/deployment/generated-name-guard.js';

const RESOURCE_TYPE = 'AWS::S3::Bucket';

class BucketAlreadyOwnedByYou extends Error {
  override name = 'BucketAlreadyOwnedByYou';
}

describe('S3BucketProvider partial-create cleanup (Issue #376)', () => {
  let provider: S3BucketProvider;

  beforeEach(() => {
    vi.clearAllMocks();
    provider = new S3BucketProvider();
  });

  it('issues DeleteBucketCommand when applyConfiguration fails after CreateBucket succeeded', async () => {
    mockSend.mockResolvedValueOnce({});
    mockSend.mockRejectedValueOnce(new Error('applyConfiguration boom'));
    mockSend.mockResolvedValueOnce({});

    await expect(
      provider.create('MyBucket', RESOURCE_TYPE, {
        BucketName: 'my-test-bucket-xxx',
        VersioningConfiguration: { Status: 'Enabled' },
      })
    ).rejects.toThrow('Failed to create S3 bucket');

    const names = mockSend.mock.calls.map((c) => c[0].constructor.name);
    expect(names[0]).toBe('CreateBucketCommand');
    expect(names).toContain('DeleteBucketCommand');
    const deleteCall = mockSend.mock.calls.find(
      (c) => c[0].constructor.name === 'DeleteBucketCommand'
    );
    expect(deleteCall?.[0].input).toEqual({ Bucket: 'my-test-bucket-xxx' });
  });

  it('does NOT issue DeleteBucketCommand when CreateBucket hit BucketAlreadyOwnedByYou (pre-existing bucket)', async () => {
    // GetBucketLocation must report the client region, or the no-delete check passes vacuously.
    // Only a generated name is adopted.
    mockSend.mockRejectedValueOnce(new BucketAlreadyOwnedByYou('you already own it'));
    mockSend.mockResolvedValueOnce({ LocationConstraint: 'eu-west-1' });
    mockSend.mockResolvedValueOnce({});
    mockSend.mockRejectedValueOnce(new Error('applyConfiguration boom'));

    await expect(
      provider.create('MyBucket', RESOURCE_TYPE, {
        VersioningConfiguration: { Status: 'Enabled' },
      })
    ).rejects.toThrow('Failed to create S3 bucket');

    const names = mockSend.mock.calls.map((c) => c[0].constructor.name);
    expect(names).not.toContain('DeleteBucketCommand');
    expect(names).toContain('PutBucketVersioningCommand');
  });

  it('does NOT issue DeleteBucketCommand when CreateBucket itself fails with a non-AlreadyOwned error', async () => {
    mockSend.mockRejectedValueOnce(new Error('CreateBucket boom'));

    await expect(
      provider.create('MyBucket', RESOURCE_TYPE, {
        BucketName: 'my-test-bucket-xxx',
        VersioningConfiguration: { Status: 'Enabled' },
      })
    ).rejects.toThrow('Failed to create S3 bucket');

    expect(mockSend).toHaveBeenCalledTimes(1);
    expect(mockSend.mock.calls[0][0].constructor.name).toBe('CreateBucketCommand');
  });

  it('re-throws the original error even when DeleteBucketCommand cleanup itself fails', async () => {
    mockSend.mockResolvedValueOnce({});
    mockSend.mockRejectedValueOnce(new Error('applyConfiguration boom (original)'));
    mockSend.mockRejectedValueOnce(new Error('DeleteBucket also failed'));

    await expect(
      provider.create('MyBucket', RESOURCE_TYPE, {
        BucketName: 'my-test-bucket-xxx',
        VersioningConfiguration: { Status: 'Enabled' },
      })
    ).rejects.toThrow('applyConfiguration boom (original)');

    expect(warnSpy).toHaveBeenCalled();
    const warnMsg = String(warnSpy.mock.calls[0][0]);
    expect(warnMsg).toContain('aws s3api delete-bucket --bucket');
    expect(warnMsg).toContain('my-test-bucket-xxx');
  });

  describe('createdBeforeFailure mark (go-to-k/cdkd#4583)', () => {
    const props = { BucketName: 'my-test-bucket-xxx', VersioningConfiguration: { Status: 'Enabled' } };
    async function failure(): Promise<unknown> {
      return provider.create('MyBucket', RESOURCE_TYPE, props).then(
        () => expect.fail('create resolved'),
        (e: unknown) => e
      );
    }

    it('marks the bucket name when the wiring fails and the cleanup delete fails', async () => {
      mockSend.mockResolvedValueOnce({});
      mockSend.mockRejectedValueOnce(new Error('wiring boom'));
      mockSend.mockRejectedValueOnce(new Error('DeleteBucket boom'));
      expect(createdBeforeFailure(await failure(), 'MyBucket', RESOURCE_TYPE)).toBe('my-test-bucket-xxx');
    });

    it('go-to-k/cdkd#4705 E-3: a 4xx on the wiring with the bucket left behind keeps the intent', async () => {
      mockSend.mockResolvedValueOnce({});
      mockSend.mockRejectedValueOnce(Object.assign(new Error('ValidationException: bad input'), { name: 'ValidationException', $metadata: { httpStatusCode: 400 } }));
      mockSend.mockRejectedValueOnce(new Error('DeleteBucket boom'));
      expect(provenNothingCreated(await failure(), 'MyBucket', RESOURCE_TYPE)).toBe(false);
    });

    it('does not mark when the cleanup delete succeeded', async () => {
      mockSend.mockResolvedValueOnce({});
      mockSend.mockRejectedValueOnce(new Error('wiring boom'));
      mockSend.mockResolvedValueOnce({});
      const error = await failure();
      expect(mockSend.mock.calls.map((c) => c[0].constructor.name)).toContain('DeleteBucketCommand');
      expect(createdBeforeFailure(error, 'MyBucket', RESOURCE_TYPE)).toBeUndefined();
    });

    it('does not mark an adopted pre-existing bucket (cleanup skipped)', async () => {
      mockSend.mockRejectedValueOnce(new BucketAlreadyOwnedByYou('you already own it'));
      mockSend.mockResolvedValueOnce({ LocationConstraint: 'eu-west-1' });
      mockSend.mockResolvedValueOnce({});
      mockSend.mockRejectedValueOnce(new Error('wiring boom'));
      const error = await provider
        .create('MyBucket', RESOURCE_TYPE, { VersioningConfiguration: { Status: 'Enabled' } })
        .then(
          () => expect.fail('create resolved'),
          (e: unknown) => e
        );
      expect(mockSend.mock.calls.map((c) => c[0].constructor.name)).toContain(
        'PutBucketVersioningCommand'
      );
      expect(createdBeforeFailure(error, 'MyBucket', RESOURCE_TYPE)).toBeUndefined();
    });

    it('reports the bucket name to the sink before the wiring calls (#5511)', async () => {
      const sink = new CreatedResourceSink('MyBucket', RESOURCE_TYPE);
      let reportAtWiring: unknown = 'not-called';
      mockSend.mockResolvedValueOnce({});
      mockSend.mockImplementationOnce(async () => {
        reportAtWiring = sink.report;
        throw new Error('wiring boom');
      });
      mockSend.mockRejectedValueOnce(new Error('DeleteBucket boom'));
      await collectCreatedResources(sink, () => provider.create('MyBucket', RESOURCE_TYPE, props)).catch(
        () => undefined
      );
      expect(reportAtWiring).toEqual({ physicalId: 'my-test-bucket-xxx' });
      expect(sink.report).toEqual({ physicalId: 'my-test-bucket-xxx' });
    });

    it('retracts the report when the cleanup delete succeeded (#5511)', async () => {
      const sink = new CreatedResourceSink('MyBucket', RESOURCE_TYPE);
      mockSend.mockResolvedValueOnce({});
      mockSend.mockRejectedValueOnce(new Error('wiring boom'));
      mockSend.mockResolvedValueOnce({});
      await collectCreatedResources(sink, () => provider.create('MyBucket', RESOURCE_TYPE, props)).catch(
        () => undefined
      );
      expect(mockSend.mock.calls.map((c) => c[0].constructor.name)).toContain('DeleteBucketCommand');
      expect(sink.report).toBeUndefined();
    });

    it('reports nothing for an adopted pre-existing bucket (#5511)', async () => {
      const sink = new CreatedResourceSink('MyBucket', RESOURCE_TYPE);
      mockSend.mockRejectedValueOnce(new BucketAlreadyOwnedByYou('you already own it'));
      mockSend.mockResolvedValueOnce({ LocationConstraint: 'eu-west-1' });
      mockSend.mockRejectedValueOnce(new Error('wiring boom'));
      await collectCreatedResources(sink, () =>
        provider.create('MyBucket', RESOURCE_TYPE, { VersioningConfiguration: { Status: 'Enabled' } })
      ).catch(() => undefined);
      expect(sink.report).toBeUndefined();
    });

    it('reports nothing when CreateBucket itself fails (#5511)', async () => {
      const sink = new CreatedResourceSink('MyBucket', RESOURCE_TYPE);
      mockSend.mockRejectedValueOnce(new Error('CreateBucket boom'));
      await collectCreatedResources(sink, () => provider.create('MyBucket', RESOURCE_TYPE, props)).catch(
        () => undefined
      );
      expect(sink.report).toBeUndefined();
    });

    it('does not mark when CreateBucket itself fails', async () => {
      mockSend.mockRejectedValueOnce(new Error('CreateBucket boom'));
      expect(createdBeforeFailure(await failure(), 'MyBucket', RESOURCE_TYPE)).toBeUndefined();
    });
  });
});
