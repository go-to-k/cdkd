import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';
import {
  NoSuchBucket,
  PutBucketAccelerateConfigurationCommand,
  PutBucketVersioningCommand,
} from '@aws-sdk/client-s3';

const mockSend = vi.fn();

// CreateBucket goes through its own S3Client (issue #4639); forward it to the
// shared double below.
vi.mock('@aws-sdk/client-s3', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@aws-sdk/client-s3')>()),
  ...(await import('./s3-create-client-forward.js')).forwardedS3Client(),
}));

vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({
    s3: { send: mockSend, config: { region: () => Promise.resolve('us-east-1') } },
  }),
}));

const warn = vi.fn();
vi.mock('../../../src/utils/logger.js', () => {
  const childLogger = {
    debug: vi.fn(),
    info: vi.fn(),
    warn: (...args: unknown[]) => warn(...args),
    error: vi.fn(),
    child: vi.fn(function (this: unknown) {
      return this;
    }),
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

/**
 * go-to-k/cdkd#7506: a template that removes AccelerateConfiguration keeps the
 * live status, as CloudFormation does (measured A/B: Enabled stayed Enabled),
 * while a rollback revert puts back the status the restored record's deploy
 * observed.
 */
const BUCKET = 'accel-bucket';
const ENABLED = { AccelerationStatus: 'Enabled' };

function sendAnsweringNoBucket(cmd: unknown): Promise<unknown> {
  if ((cmd as { constructor: { name: string } }).constructor.name === 'GetBucketLocationCommand') {
    return Promise.reject(
      new NoSuchBucket({
        message: 'The specified bucket does not exist',
        $metadata: { httpStatusCode: 404 },
      })
    );
  }
  return Promise.resolve({});
}

function acceleratePuts(): string[] {
  return mockSend.mock.calls
    .filter((c) => c[0] instanceof PutBucketAccelerateConfigurationCommand)
    .map(
      (c) =>
        (c[0] as { input: { AccelerateConfiguration: { Status: string } } }).input
          .AccelerateConfiguration.Status
    );
}

describe('AWS::S3::Bucket AccelerateConfiguration removal (#7506)', () => {
  let provider: S3BucketProvider;

  beforeEach(() => {
    vi.clearAllMocks();
    warn.mockReset();
    provider = new S3BucketProvider();
    mockSend.mockImplementation(sendAnsweringNoBucket);
  });

  it('a template removal sends nothing while the same update still applies its other change', async () => {
    await provider.update(
      'L',
      BUCKET,
      'AWS::S3::Bucket',
      { BucketName: BUCKET, VersioningConfiguration: { Status: 'Enabled' } },
      { BucketName: BUCKET, AccelerateConfiguration: ENABLED }
    );
    expect(acceleratePuts()).toEqual([]);
    // Kept silently: the rollback-only restore (and its warning) is not reached.
    expect(warn).not.toHaveBeenCalledWith(expect.stringContaining('AccelerateConfiguration'));
    // The companion change ran, so the update path was taken.
    expect(mockSend.mock.calls.some((c) => c[0] instanceof PutBucketVersioningCommand)).toBe(true);
  });

  it('cdkd drift --revert with no accelerate reading sends nothing either', async () => {
    await provider.update(
      'L',
      BUCKET,
      'AWS::S3::Bucket',
      { BucketName: BUCKET },
      { BucketName: BUCKET, AccelerateConfiguration: ENABLED },
      { desiredFromAwsReadback: true }
    );
    expect(acceleratePuts()).toEqual([]);
    expect(warn).not.toHaveBeenCalledWith(expect.stringContaining('AccelerateConfiguration'));
  });

  it('a template that changes the status still sends it', async () => {
    await provider.update(
      'L',
      BUCKET,
      'AWS::S3::Bucket',
      { BucketName: BUCKET, AccelerateConfiguration: { AccelerationStatus: 'Suspended' } },
      { BucketName: BUCKET, AccelerateConfiguration: ENABLED }
    );
    expect(acceleratePuts()).toEqual(['Suspended']);
  });

  it.each([
    ['Suspended', 'the failed deploy turned acceleration on'],
    ['Enabled', 'acceleration was on before the failed deploy (kept by an earlier removal)'],
  ])(
    'a rollback revert puts back the observed %s status (%s)',
    async (observed) => {
      await provider.update(
        'L',
        BUCKET,
        'AWS::S3::Bucket',
        { BucketName: BUCKET },
        { BucketName: BUCKET, AccelerateConfiguration: ENABLED },
        {
          replayingState: true,
          restoredObservedProperties: {
            BucketName: BUCKET,
            AccelerateConfiguration: { AccelerationStatus: observed },
          },
        }
      );
      expect(acceleratePuts()).toEqual([observed]);
      expect(warn).not.toHaveBeenCalledWith(expect.stringContaining('AccelerateConfiguration'));
    }
  );

  it.each([
    ['no snapshot', undefined],
    ['a snapshot without the status', { BucketName: BUCKET }],
    ['a redacted status', { AccelerateConfiguration: { AccelerationStatus: '***' } }],
  ])('a rollback revert with %s keeps the live status and says so', async (_label, snapshot) => {
    await provider.update(
      'L',
      BUCKET,
      'AWS::S3::Bucket',
      { BucketName: BUCKET },
      { BucketName: BUCKET, AccelerateConfiguration: ENABLED },
      { replayingState: true, restoredObservedProperties: snapshot }
    );
    expect(acceleratePuts()).toEqual([]);
    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining('declares no AccelerateConfiguration')
    );
  });
});
