import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';
import {
  UpdateTrailCommand,
  PutEventSelectorsCommand,
} from '@aws-sdk/client-cloudtrail';

const mockSend = vi.fn();

vi.mock('@aws-sdk/client-cloudtrail', async () => {
  const actual = await vi.importActual<typeof import('@aws-sdk/client-cloudtrail')>(
    '@aws-sdk/client-cloudtrail'
  );
  return {
    ...actual,
    CloudTrailClient: vi.fn(() => ({
      send: mockSend,
      config: { region: () => Promise.resolve('us-east-1') },
    })),
  };
});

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

import { CloudTrailProvider } from '../../../src/provisioning/providers/cloudtrail-provider.js';

const TRAIL_ARN = 'arn:aws:cloudtrail:us-east-1:1:trail/mytrail';
const RESOURCE_TYPE = 'AWS::CloudTrail::Trail';

describe('CloudTrailProvider read-update round-trip', () => {
  let provider: CloudTrailProvider;

  beforeEach(() => {
    vi.clearAllMocks();
    provider = new CloudTrailProvider();
  });

  it('Class 1 — CW-logs-disabled trail does not push empty CW log ARNs to AWS on round-trip', async () => {
    const observed = {
      TrailName: 'mytrail',
      S3BucketName: 'mybucket',
      S3KeyPrefix: '',
      IsMultiRegionTrail: false,
      IncludeGlobalServiceEvents: true,
      EnableLogFileValidation: false,
      KMSKeyId: '',
      SnsTopicName: '',
      IsOrganizationTrail: false,
      IsLogging: true,
      EventSelectors: [],
      Tags: [] as Array<{ Key: string; Value: string }>,
    };

    mockSend.mockResolvedValueOnce({});

    await provider.update('L', TRAIL_ARN, RESOURCE_TYPE, observed, observed);

    const updateCall = mockSend.mock.calls.find((c) => c[0] instanceof UpdateTrailCommand);
    expect(updateCall).toBeDefined();
    const input = updateCall![0].input as {
      CloudWatchLogsLogGroupArn?: string;
      CloudWatchLogsRoleArn?: string;
      KmsKeyId?: string;
      SnsTopicName?: string;
    };
    expect(input.CloudWatchLogsLogGroupArn).toBeUndefined();
    expect(input.CloudWatchLogsRoleArn).toBeUndefined();
    expect(input.KmsKeyId).toBeUndefined();
    expect(input.SnsTopicName).toBeUndefined();
  });

  it('Class 2 — empty-string KMS / SNS placeholders are sanitized to undefined at the wire layer', async () => {
    const observed = {
      TrailName: 'mytrail',
      S3BucketName: 'mybucket',
      KMSKeyId: '',
      SnsTopicName: '',
      Tags: [] as Array<{ Key: string; Value: string }>,
    };

    mockSend.mockResolvedValueOnce({});

    await provider.update('L', TRAIL_ARN, RESOURCE_TYPE, observed, observed);

    const updateCall = mockSend.mock.calls.find((c) => c[0] instanceof UpdateTrailCommand);
    const input = updateCall![0].input as Record<string, unknown>;
    expect(input['KmsKeyId']).toBeUndefined();
    expect(input['SnsTopicName']).toBeUndefined();
    for (const key of ['KmsKeyId', 'SnsTopicName']) {
      expect(input[key]).not.toBe('');
    }
  });

  it('a no-drift snapshot round-trip does not call PutEventSelectors with an empty list', async () => {
    // AWS rejects `PutEventSelectors` with zero selectors (`InvalidEventSelectorsException`).
    const observed = {
      TrailName: 'mytrail',
      S3BucketName: 'mybucket',
      EventSelectors: [] as Array<Record<string, unknown>>,
      Tags: [] as Array<{ Key: string; Value: string }>,
    };

    mockSend.mockResolvedValueOnce({});

    await provider.update('L', TRAIL_ARN, RESOURCE_TYPE, observed, observed);

    const putCall = mockSend.mock.calls.find((c) => c[0] instanceof PutEventSelectorsCommand);
    expect(putCall).toBeUndefined();
  });

  it("the CloudWatch Logs pair's '' placeholders are FORWARDED, not sanitized (issue #1565)", async () => {
    const observed = {
      TrailName: 'mytrail',
      S3BucketName: 'mybucket',
      CloudWatchLogsLogGroupArn: '',
      CloudWatchLogsRoleArn: '',
      Tags: [] as Array<{ Key: string; Value: string }>,
    };

    mockSend.mockResolvedValueOnce({});

    await provider.update('L', TRAIL_ARN, RESOURCE_TYPE, observed, observed);

    const updateCall = mockSend.mock.calls.find((c) => c[0] instanceof UpdateTrailCommand);
    const input = updateCall![0].input as Record<string, unknown>;
    expect(input['CloudWatchLogsLogGroupArn']).toBe('');
    expect(input['CloudWatchLogsRoleArn']).toBe('');
  });

  it('FIFO-equivalent — populated ARN fields round-trip without sanitization to undefined', async () => {
    const observed = {
      TrailName: 'mytrail',
      S3BucketName: 'mybucket',
      KMSKeyId: 'arn:aws:kms:us-east-1:1:key/abc',
      SnsTopicName: 'arn:aws:sns:us-east-1:1:my-topic',
      CloudWatchLogsLogGroupArn: 'arn:aws:logs:us-east-1:1:log-group:/aws/cloudtrail/mytrail:*',
      CloudWatchLogsRoleArn: 'arn:aws:iam::1:role/CloudTrailLogsRole',
      Tags: [] as Array<{ Key: string; Value: string }>,
    };

    mockSend.mockResolvedValueOnce({});

    await provider.update('L', TRAIL_ARN, RESOURCE_TYPE, observed, observed);

    const updateCall = mockSend.mock.calls.find((c) => c[0] instanceof UpdateTrailCommand);
    const input = updateCall![0].input as Record<string, unknown>;
    expect(input['KmsKeyId']).toBe('arn:aws:kms:us-east-1:1:key/abc');
    expect(input['SnsTopicName']).toBe('arn:aws:sns:us-east-1:1:my-topic');
    expect(input['CloudWatchLogsLogGroupArn']).toBe(
      'arn:aws:logs:us-east-1:1:log-group:/aws/cloudtrail/mytrail:*'
    );
    expect(input['CloudWatchLogsRoleArn']).toBe('arn:aws:iam::1:role/CloudTrailLogsRole');
  });
});
