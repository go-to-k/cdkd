import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';

/**
 * go-to-k/cdkd#8558: deleting an `AWS::SecurityLake::DataLake` leaves the
 * region's data lake bucket, Glue database, metastore manager function, SQS
 * queues and EventBridge rule, measured on Cloud Control and CloudFormation.
 */

const calls = vi.hoisted(() => [] as string[]);
const mockCloudControlSend = vi.hoisted(() => vi.fn());
const warnSpy = vi.hoisted(() => vi.fn());

vi.mock('../../../src/utils/ambient-client-defaults.js', () => ({
  ambientClientDefaults: () => ({ credentials: async () => ({ accessKeyId: 'B', secretAccessKey: 'b' }) }),
}));

vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({
    cloudControl: {
      send: mockCloudControlSend,
      config: {
        region: () => Promise.resolve('us-east-1'),
        credentials: async () => ({ accessKeyId: 'A', secretAccessKey: 'a' }),
      },
    },
  }),
}));

vi.mock('../../../src/utils/logger.js', () => {
  const child = {
    debug: vi.fn(),
    info: vi.fn(),
    warn: warnSpy,
    error: vi.fn(),
    child: vi.fn(function (this: unknown) {
      return this;
    }),
  };
  return {
    getLogger: () => ({ child: () => child, debug: vi.fn(), info: vi.fn(), warn: warnSpy, error: vi.fn() }),
  };
});

import { CloudControlProvider } from '../../../src/provisioning/cloud-control-provider.js';

const TYPE = 'AWS::SecurityLake::DataLake';
const ACCT = '123456789012';
const ARN = `arn:aws:securitylake:us-east-1:${ACCT}:data-lake/default`;
const BUCKET = 'aws-security-data-lake-us-east-1-abc123';

function cc(model: Record<string, unknown> | undefined): void {
  mockCloudControlSend.mockImplementation((cmd: { constructor: { name: string } }) => {
    const name = cmd.constructor.name;
    calls.push(name);
    if (name === 'DeleteResourceCommand') return Promise.resolve({ ProgressEvent: { RequestToken: 't' } });
    if (name === 'GetResourceRequestStatusCommand') {
      return Promise.resolve({ ProgressEvent: { OperationStatus: 'SUCCESS', Operation: 'DELETE' } });
    }
    if (name === 'GetResourceCommand' && model !== undefined) {
      return Promise.resolve({ ResourceDescription: { Properties: JSON.stringify(model) } });
    }
    return Promise.reject(Object.assign(new Error('gone'), { name: 'ResourceNotFoundException' }));
  });
}

function provider(): CloudControlProvider {
  const p = new CloudControlProvider();
  (p as unknown as { sleep: () => Promise<void> }).sleep = () => Promise.resolve();
  return p;
}

const warnings = (): string[] => warnSpy.mock.calls.map((c) => String(c[0]));

describe('Security Lake data lake delete names what Security Lake made for the region (#8558)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    calls.length = 0;
  });

  it('reads the model before the delete and names the bucket, Glue database, function, queues and rule', async () => {
    cc({ Arn: ARN, S3BucketArn: `arn:aws:s3:::${BUCKET}` });
    await provider().delete('Lake', ARN, TYPE, {});
    expect(calls.indexOf('GetResourceCommand')).toBeLessThan(calls.indexOf('DeleteResourceCommand'));
    const text = warnings().find((w) => w.includes('Security Lake created resources'))!;
    for (const line of [
      `aws s3api delete-bucket --bucket ${BUCKET} --region us-east-1`,
      'aws glue delete-database --name amazon_security_lake_glue_db_us_east_1 --region us-east-1',
      'aws lambda delete-function --function-name AmazonSecurityLakeMetastoreManager-us-east-1 --region us-east-1',
      'aws sqs get-queue-url --queue-name AmazonSecurityLakeManager-us-east-1-Queue --region us-east-1',
      'aws sqs get-queue-url --queue-name AmazonSecurityLakeManager-us-east-1-Dlq --region us-east-1',
      'aws events remove-targets --rule SecurityLake_GlueTableUpdaterRule_1_0_us-east-1 --ids TARGET_ID --region us-east-1',
      'aws events delete-rule --name SecurityLake_GlueTableUpdaterRule_1_0_us-east-1 --region us-east-1',
    ]) {
      expect(text).toContain(line);
    }
    expect(text).toContain('Security Lake refuses to create a data lake in this region again while these remain.');
    expect(text).toContain('empty every object version first');
    expect(text).toContain('in a rollup region it also holds the data other regions replicated into it');
    expect(text).toContain('Lake Formation settings in us-east-1: Security Lake made its metastore manager role');
    expect(text).not.toContain('--force');
    // The queue URL carries the account id: never printed.
    expect(text).not.toContain(ACCT);
  });

  it('a model without a bucket still names the region\'s other resources', async () => {
    cc({ Arn: ARN });
    await provider().delete('Lake', ARN, TYPE, {});
    const text = warnings().join('\n');
    expect(text).not.toContain('delete-bucket');
    expect(text).toContain('aws glue delete-database --name amazon_security_lake_glue_db_us_east_1');
  });

  it('a read that fails before the delete says how to find what Security Lake made', async () => {
    mockCloudControlSend.mockImplementation((cmd: { constructor: { name: string } }) => {
      const name = cmd.constructor.name;
      if (name === 'GetResourceCommand') return Promise.reject(Object.assign(new Error('denied'), { name: 'AccessDenied' }));
      if (name === 'DeleteResourceCommand') return Promise.resolve({ ProgressEvent: { RequestToken: 't' } });
      return Promise.resolve({ ProgressEvent: { OperationStatus: 'SUCCESS', Operation: 'DELETE' } });
    });
    await provider().delete('Lake', ARN, TYPE, {});
    const text = warnings().join('\n');
    expect(text).toContain('could not read beforehand what Security Lake created');
    expect(text).toContain('the data lake bucket aws-security-data-lake-us-east-1-*');
    expect(text).toContain('amazon_security_lake_glue_db_*');
  });

  it('a model Cloud Control answers without properties names nothing and warns nothing', async () => {
    mockCloudControlSend.mockImplementation((cmd: { constructor: { name: string } }) => {
      const name = cmd.constructor.name;
      if (name === 'GetResourceCommand') return Promise.resolve({ ResourceDescription: {} });
      if (name === 'DeleteResourceCommand') return Promise.resolve({ ProgressEvent: { RequestToken: 't' } });
      return Promise.resolve({ ProgressEvent: { OperationStatus: 'SUCCESS', Operation: 'DELETE' } });
    });
    await provider().delete('Lake', ARN, TYPE, {});
    expect(warnings().filter((w) => w.includes('Security Lake'))).toEqual([]);
  });

  it('a bucket ARN that is not a plain bucket names no bucket', async () => {
    cc({ Arn: ARN, S3BucketArn: `arn:aws:s3:::${BUCKET}/prefix` });
    await provider().delete('Lake', ARN, TYPE, {});
    const text = warnings().join('\n');
    expect(text).not.toContain('delete-bucket');
    expect(text).toContain('not identified: the data lake bucket, whose ARN Cloud Control did not answer');
    expect(text).toContain('aws-security-data-lake-us-east-1-* with aws s3api list-buckets');
  });

  it('a data lake already gone names nothing', async () => {
    cc(undefined);
    await provider().delete('Lake', ARN, TYPE, {});
    expect(warnings().filter((w) => w.includes('Security Lake'))).toEqual([]);
  });
});
