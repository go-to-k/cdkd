import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';
import { PutBucketAccelerateConfigurationCommand } from '@aws-sdk/client-s3';

const mockSend = vi.fn();

vi.mock('@aws-sdk/client-s3', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@aws-sdk/client-s3')>()),
  ...(await import('../s3-create-client-forward.js')).forwardedS3Client(),
}));

vi.mock('../../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({
    s3: { send: mockSend, config: { region: () => Promise.resolve('us-east-1') } },
  }),
}));

vi.mock('../../../../src/utils/logger.js', () => {
  const childLogger = {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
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

import { S3BucketProvider } from '../../../../src/provisioning/providers/s3-bucket-provider.js';

/**
 * go-to-k/cdkd#7563: a property a template removed is kept live (CloudFormation
 * parity) and the state record then omits the key. A later deploy that declares
 * it again, even at AWS's default, must still send the write: a record without
 * the key says nothing about the live value.
 */
describe('S3 AccelerateConfiguration re-declared after a kept removal (#7563)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockSend.mockResolvedValue({});
  });

  it('sends PutBucketAccelerateConfiguration with the declared Suspended over a record without the key', async () => {
    await new S3BucketProvider().update(
      'L',
      'accel-bucket',
      'AWS::S3::Bucket',
      { BucketName: 'accel-bucket', AccelerateConfiguration: { AccelerationStatus: 'Suspended' } },
      { BucketName: 'accel-bucket' }
    );
    const puts = mockSend.mock.calls
      .map((c) => c[0])
      .filter((c) => c instanceof PutBucketAccelerateConfigurationCommand);
    expect(puts).toHaveLength(1);
    expect(puts[0].input.AccelerateConfiguration).toEqual({ Status: 'Suspended' });
  });
});
