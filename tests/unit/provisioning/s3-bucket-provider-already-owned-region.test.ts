import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';

const { mockSend, clientRegion } = vi.hoisted(() => ({
  mockSend: vi.fn(),
  // Not us-east-1: it answers BucketAlreadyOwnedByYou only for buckets in other regions.
  clientRegion: { value: 'eu-west-1' },
}));

// CreateBucket uses its own S3Client; forward it to the shared double.
vi.mock('@aws-sdk/client-s3', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@aws-sdk/client-s3')>()),
  ...(await import('./s3-create-client-forward.js')).forwardedS3Client(),
}));

vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({
    s3: { send: mockSend, config: { region: () => Promise.resolve(clientRegion.value) } },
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

import { S3BucketProvider } from '../../../src/provisioning/providers/s3-bucket-provider.js';
import { isMarkedNonRetryable } from '../../../src/deployment/retryable-errors.js';

const RESOURCE_TYPE = 'AWS::S3::Bucket';
const BUCKET = 'my-globally-unique-bucket';

class BucketAlreadyOwnedByYou extends Error {
  override name = 'BucketAlreadyOwnedByYou';
}

/** Real 409s carry x-amz-bucket-region on $response.headers, not $metadata.httpHeaders. */
function ownedElsewhere(region: string): Error {
  const e = new BucketAlreadyOwnedByYou('you already own it');
  Object.assign(e, {
    $response: { headers: { 'x-amz-bucket-region': region } },
    $metadata: { httpStatusCode: 409 },
  });
  return e;
}

function ownedNoHeader(): Error {
  const e = new BucketAlreadyOwnedByYou('you already own it');
  Object.assign(e, { $metadata: { httpStatusCode: 409 } });
  return e;
}

const sentCommands = (): string[] => mockSend.mock.calls.map((c) => c[0].constructor.name);

describe('S3BucketProvider BucketAlreadyOwnedByYou region guard (issue #2227)', () => {
  let provider: S3BucketProvider;

  beforeEach(() => {
    vi.clearAllMocks();
    clientRegion.value = 'eu-west-1';
    provider = new S3BucketProvider();
  });

  describe('the region comes from the 409 itself, with no extra call', () => {
    it('REFUSES a bucket the error reports in another region, before any config write', async () => {
      mockSend.mockRejectedValueOnce(ownedElsewhere('us-west-2'));

      await expect(
        provider.create('MyBucket', RESOURCE_TYPE, {
          BucketName: BUCKET,
          VersioningConfiguration: { Status: 'Enabled' },
        })
      ).rejects.toThrow(/Refusing to adopt existing S3 bucket/);

      expect(sentCommands()).toEqual(['CreateBucketCommand']);
    });

    it('threads the 409 itself as the refusal\'s cause', async () => {
      const createError = ownedElsewhere('us-west-2');
      mockSend.mockRejectedValueOnce(createError);

      const err = await provider
        .create('MyBucket', RESOURCE_TYPE, { BucketName: BUCKET })
        .then(
          () => undefined,
          (e: unknown) => e
        );
      expect(err).toBeInstanceOf(Error);
      expect((err as Error).message).toMatch(/Refusing to adopt existing S3 bucket/);
      const refusal = (err as Error).cause as Error;
      expect(refusal.message).toMatch(/^Refusing to adopt existing S3 bucket/);
      expect(refusal.cause).toBe(createError);
    });

    it('names BOTH regions, so the refusal is actionable', async () => {
      clientRegion.value = 'eu-west-1';
      mockSend.mockRejectedValueOnce(ownedElsewhere('us-west-2'));

      await expect(
        provider.create('MyBucket', RESOURCE_TYPE, { BucketName: BUCKET })
      ).rejects.toThrow(/lives in us-west-2, while this stack deploys to eu-west-1/);
    });

    it('ADOPTS and configures when the error reports THIS region', async () => {
      // Keep the name generated: an explicit BucketName is refused even when the region matches.
      mockSend.mockRejectedValueOnce(ownedElsewhere('eu-west-1'));
      mockSend.mockResolvedValue({});

      const result = await provider.create('MyBucket', RESOURCE_TYPE, {
        VersioningConfiguration: { Status: 'Enabled' },
      });

      expect(result.physicalId).toBe(mockSend.mock.calls[0]![0].input.Bucket);
      const names = sentCommands();
      expect(names[0]).toBe('CreateBucketCommand');
      expect(names).not.toContain('GetBucketLocationCommand');
      expect(names).toContain('PutBucketVersioningCommand');
    });

    it('REFUSES an explicit BucketName even when the error reports THIS region (go-to-k/cdkd#4684)', async () => {
      mockSend.mockRejectedValueOnce(ownedElsewhere('eu-west-1'));
      mockSend.mockResolvedValue({});

      await expect(
        provider.create('MyBucket', RESOURCE_TYPE, {
          BucketName: BUCKET,
          VersioningConfiguration: { Status: 'Enabled' },
        })
      ).rejects.toThrow(/Refusing to adopt S3 bucket my-globally-unique-bucket/);
      expect(sentCommands()).toEqual(['CreateBucketCommand']);
    });

    it('never DELETES the bucket it refused to adopt', async () => {
      mockSend.mockRejectedValueOnce(ownedElsewhere('us-west-2'));

      await expect(
        provider.create('MyBucket', RESOURCE_TYPE, { BucketName: BUCKET })
      ).rejects.toThrow(/Refusing to adopt/);

      expect(sentCommands()).not.toContain('DeleteBucketCommand');
    });
  });

  it('finds the header in $metadata.httpHeaders when $response.headers is empty', async () => {
    const e = new BucketAlreadyOwnedByYou('you already own it');
    Object.assign(e, {
      $response: { headers: {} },
      $metadata: { httpStatusCode: 409, httpHeaders: { 'x-amz-bucket-region': 'us-west-2' } },
    });
    mockSend.mockRejectedValueOnce(e);

    await expect(
      provider.create('MyBucket', RESOURCE_TYPE, { BucketName: BUCKET })
    ).rejects.toThrow(/lives in us-west-2/);

    expect(sentCommands()).toEqual(['CreateBucketCommand']);
  });

  it('ignores a blank header rather than treating it as a region', async () => {
    const e = new BucketAlreadyOwnedByYou('you already own it');
    Object.assign(e, { $response: { headers: { 'x-amz-bucket-region': '   ' } } });
    mockSend.mockRejectedValueOnce(e);
    mockSend.mockResolvedValueOnce({ LocationConstraint: 'us-west-2' });

    await expect(
      provider.create('MyBucket', RESOURCE_TYPE, { BucketName: BUCKET })
    ).rejects.toThrow(/lives in us-west-2/);

    expect(sentCommands()).toEqual(['CreateBucketCommand', 'GetBucketLocationCommand']);
  });

  describe('GetBucketLocation fallback when the 409 carries no region header', () => {
    it('refuses on a cross-region LocationConstraint', async () => {
      mockSend.mockRejectedValueOnce(ownedNoHeader());
      mockSend.mockResolvedValueOnce({ LocationConstraint: 'us-west-2' });

      await expect(
        provider.create('MyBucket', RESOURCE_TYPE, {
          BucketName: BUCKET,
          VersioningConfiguration: { Status: 'Enabled' },
        })
      ).rejects.toThrow(/lives in us-west-2/);

      expect(sentCommands()).toEqual(['CreateBucketCommand', 'GetBucketLocationCommand']);
    });

    for (const [label, response] of [
      ['an absent field', {}],
      ['an empty string', { LocationConstraint: '' }],
      ['an explicit null', { LocationConstraint: null }],
    ] as const) {
      it(`treats ${label} as us-east-1 and REFUSES, naming us-east-1, when deploying elsewhere`, async () => {
        clientRegion.value = 'eu-west-1';
        mockSend.mockRejectedValueOnce(ownedNoHeader());
        mockSend.mockResolvedValueOnce(response);

        await expect(
          provider.create('MyBucket', RESOURCE_TYPE, { BucketName: BUCKET })
        ).rejects.toThrow(/lives in us-east-1, while this stack deploys to eu-west-1/);
      });
    }

    it("folds the legacy 'EU' alias to eu-west-1 rather than refusing on it", async () => {
      clientRegion.value = 'eu-west-1';
      mockSend.mockRejectedValueOnce(ownedNoHeader());
      mockSend.mockResolvedValueOnce({ LocationConstraint: 'EU' });
      mockSend.mockResolvedValue({});

      await expect(provider.create('MyBucket', RESOURCE_TYPE, {})).resolves.toMatchObject({
        physicalId: expect.any(String),
      });
      expect(sentCommands()).toContain('GetBucketLocationCommand');
    });

    it('does NOT adopt when the readback itself fails', async () => {
      mockSend.mockRejectedValueOnce(ownedNoHeader());
      mockSend.mockRejectedValueOnce(new Error('ThrottlingException: slow down'));

      await expect(
        provider.create('MyBucket', RESOURCE_TYPE, {
          BucketName: BUCKET,
          VersioningConfiguration: { Status: 'Enabled' },
        })
      ).rejects.toThrow(/ThrottlingException/);

      expect(sentCommands()).toEqual(['CreateBucketCommand', 'GetBucketLocationCommand']);
    });
  });

  describe('classification and the untouched happy path', () => {
    it('marks the refusal NON-RETRYABLE, and its wording avoids the transient patterns', async () => {
      mockSend.mockRejectedValueOnce(ownedElsewhere('us-west-2'));

      const error = await provider
        .create('MyBucket', RESOURCE_TYPE, { BucketName: BUCKET })
        .then(
          () => undefined,
          (e: unknown) => e as Error
        );

      expect(error).toBeDefined();
      expect(isMarkedNonRetryable(error as Error)).toBe(true);
      expect((error as Error).message).not.toContain('does not exist');
    });

    it('compares case-insensitively on the DEPLOY side, where a raw spelling can actually arrive', async () => {
      clientRegion.value = 'EU-WEST-1';
      mockSend.mockRejectedValueOnce(ownedElsewhere('eu-west-1'));
      mockSend.mockResolvedValue({});

      await expect(provider.create('MyBucket', RESOURCE_TYPE, {})).resolves.toMatchObject({
        physicalId: expect.any(String),
      });
      expect(sentCommands()).toEqual(['CreateBucketCommand', 'GetBucketAbacCommand']);
    });

    it('adds NO readback call when CreateBucket simply succeeds', async () => {
      mockSend.mockResolvedValue({});

      await provider.create('MyBucket', RESOURCE_TYPE, {
        BucketName: BUCKET,
        VersioningConfiguration: { Status: 'Enabled' },
      });

      const names = sentCommands();
      expect(names[0]).toBe('CreateBucketCommand');
      expect(names).not.toContain('GetBucketLocationCommand');
      expect(names).not.toContain('HeadBucketCommand');
    });
  });
});
