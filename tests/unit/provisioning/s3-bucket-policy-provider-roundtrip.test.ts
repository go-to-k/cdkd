import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';
import { PutBucketPolicyCommand } from '@aws-sdk/client-s3';

const mockSend = vi.fn();

vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({
    s3: { send: mockSend, config: { region: () => Promise.resolve('us-east-1') } },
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

import { S3BucketPolicyProvider } from '../../../src/provisioning/providers/s3-bucket-policy-provider.js';

const RESOURCE_TYPE = 'AWS::S3::BucketPolicy';
const BUCKET_NAME = 'my-bucket';

describe('S3BucketPolicyProvider read-update round-trip', () => {
  let provider: S3BucketPolicyProvider;

  beforeEach(() => {
    vi.clearAllMocks();
    provider = new S3BucketPolicyProvider();
  });

  it('round-trip: readCurrentState placeholders survive update() without AWS-invalid inputs', async () => {
    const policy = {
      Version: '2012-10-17',
      Statement: [
        {
          Effect: 'Allow',
          Principal: '*',
          Action: 's3:GetObject',
          Resource: `arn:aws:s3:::${BUCKET_NAME}/*`,
        },
      ],
    };
    mockSend.mockResolvedValueOnce({ Policy: JSON.stringify(policy) });

    const observed = (await provider.readCurrentState(BUCKET_NAME, 'L', RESOURCE_TYPE)) as Record<string, unknown> | undefined;
    expect(observed).toEqual({
      Bucket: BUCKET_NAME,
      PolicyDocument: policy,
    });

    vi.clearAllMocks();
    mockSend.mockResolvedValueOnce({});

    await provider.update('L', BUCKET_NAME, RESOURCE_TYPE, observed!, observed!);

    const putCalls = mockSend.mock.calls.filter(
      (c) => c[0] instanceof PutBucketPolicyCommand
    );
    expect(putCalls).toHaveLength(1);
    const input = putCalls[0]![0].input as { Bucket?: string; Policy?: string };
    expect(input.Bucket).toBe(BUCKET_NAME);
    expect(typeof input.Policy).toBe('string');
    expect(input.Policy).not.toBe('');
    expect(input.Policy).not.toBe('{}');
    expect(() => JSON.parse(input.Policy ?? '')).not.toThrow();
    expect(JSON.parse(input.Policy ?? '')).toEqual(policy);
  });

  it('truthy-gate audit: PolicyDocument is required on update(), so empty values still hard-fail (not silently dropped)', async () => {
    await expect(
      provider.update('L', BUCKET_NAME, RESOURCE_TYPE, { Bucket: BUCKET_NAME }, {})
    ).rejects.toThrow(/PolicyDocument is required/);

    expect(
      mockSend.mock.calls.filter((c) => c[0] instanceof PutBucketPolicyCommand)
    ).toHaveLength(0);
  });

  it('round-trip preserves a string-form PolicyDocument as well as object form', async () => {
    const stringPolicy = JSON.stringify({
      Version: '2012-10-17',
      Statement: [{ Effect: 'Deny', Principal: '*', Action: '*', Resource: '*' }],
    });

    mockSend.mockResolvedValueOnce({});
    await provider.update(
      'L',
      BUCKET_NAME,
      RESOURCE_TYPE,
      { Bucket: BUCKET_NAME, PolicyDocument: stringPolicy },
      { Bucket: BUCKET_NAME, PolicyDocument: stringPolicy }
    );

    const putCalls = mockSend.mock.calls.filter(
      (c) => c[0] instanceof PutBucketPolicyCommand
    );
    expect(putCalls).toHaveLength(1);
    const input = putCalls[0]![0].input as { Policy?: string };
    expect(input.Policy).toBe(stringPolicy);
  });
});
