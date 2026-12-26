import { describe, it, expect, vi, beforeEach, afterEach } from 'vite-plus/test';

vi.mock('../../../src/utils/logger.js', () => {
  const logger = {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    child: vi.fn((): unknown => logger),
  };
  return { getLogger: () => logger };
});

vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({}),
  setAwsClients: vi.fn(),
  AwsClients: vi.fn(),
}));

import { KinesisClient } from '@aws-sdk/client-kinesis';

import { withRetry } from '../../../src/deployment/retry.js';
import { createdBeforeFailure } from '../../../src/provisioning/auxiliary-failure.js';
import { KinesisStreamProvider } from '../../../src/provisioning/providers/kinesis-provider.js';
import { awsSdkError } from '../_aws-sdk-error.js';

const LOGICAL_ID = 'Stream790BDEE4';
const TYPE = 'AWS::Kinesis::Stream';
const PROPERTIES = {
  Name: 'CdkdDestroyForceQuitInflight-stream',
  ShardCount: 1,
  StreamEncryption: { EncryptionType: 'KMS', KeyId: 'alias/aws/kinesis' },
};
// AWS's text for the per-stream daily cap on KMS key applications (CloudTrail).
const LIMIT = 'Rate exceeded for stream CdkdDestroyForceQuitInflight-stream under account 123456789012.';

type Sendable = { send: (command: unknown) => Promise<unknown> };

function stubKinesis(encryptionError: (() => Error) | undefined): string[] {
  const sent: string[] = [];
  let creates = 0;
  vi.spyOn(KinesisClient.prototype as unknown as Sendable, 'send').mockImplementation(
    async (command: unknown) => {
      const name = (command as { constructor: { name: string } }).constructor.name;
      sent.push(name);
      if (name === 'CreateStreamCommand' && creates++ > 0) {
        throw awsSdkError('Stream already exists.', 'ResourceInUseException');
      }
      if (name === 'StartStreamEncryptionCommand' && encryptionError) throw encryptionError();
      if (name === 'DescribeStreamSummaryCommand') {
        return {
          StreamDescriptionSummary: {
            StreamStatus: 'ACTIVE',
            StreamARN: 'arn:aws:kinesis:us-east-1:123456789012:stream/s',
          },
        };
      }
      return {};
    }
  );
  return sent;
}

function createThroughRetry(): Promise<unknown> {
  return withRetry(
    () => new KinesisStreamProvider().create(LOGICAL_ID, TYPE, structuredClone(PROPERTIES)),
    LOGICAL_ID,
    { sleep: () => Promise.resolve() }
  ).then(
    () => undefined,
    (e: unknown) => e
  );
}

beforeEach(() => {
  vi.stubEnv('AWS_REGION', 'us-east-1');
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

describe('an encrypted stream whose StartStreamEncryption is refused over its limit (go-to-k/cdkd#9344)', () => {
  it('sends CreateStream once and names the encryption refusal and the limit', async () => {
    const sent = stubKinesis(() => awsSdkError(LIMIT, 'LimitExceededException'));

    const error = await createThroughRetry();

    expect(sent.filter((c) => c === 'CreateStreamCommand')).toHaveLength(1);
    expect(error).toBeInstanceOf(Error);
    const message = (error as Error).message;
    expect(message).toContain('LimitExceededException');
    expect(message).toContain('StartStreamEncryption');
    expect(message).toContain('at most 25 successful KMS key applications in a rolling 24 hours');
    expect(message).not.toContain('..');
    expect(message).toContain('another Name');
    expect(message).not.toContain('already exists');
    expect(createdBeforeFailure(error, LOGICAL_ID, TYPE)).toBe(PROPERTIES.Name);
  });

  it('adds no limit note to another refusal of the encryption call', async () => {
    const sent = stubKinesis(() => awsSdkError('Key is disabled.', 'KMSDisabledException'));

    const error = await createThroughRetry();

    expect(sent.filter((c) => c === 'CreateStreamCommand')).toHaveLength(1);
    expect((error as Error).message).toContain('KMSDisabledException');
    expect((error as Error).message).not.toContain('KMS key applications');
  });

  it('adds no limit note to a throttle of another call, and still sends CreateStream once', async () => {
    const sent = stubKinesis(undefined);
    const send = vi.mocked((KinesisClient.prototype as unknown as Sendable).send);
    const inner = send.getMockImplementation()!;
    send.mockImplementation(async (command: unknown) => {
      const name = (command as { constructor: { name: string } }).constructor.name;
      if (name === 'IncreaseStreamRetentionPeriodCommand') {
        sent.push(name);
        throw awsSdkError(LIMIT, 'LimitExceededException');
      }
      return inner(command);
    });

    const error = await withRetry(
      () =>
        new KinesisStreamProvider().create(LOGICAL_ID, TYPE, {
          ...structuredClone(PROPERTIES),
          RetentionPeriodHours: 48,
        }),
      LOGICAL_ID,
      { sleep: () => Promise.resolve() }
    ).then(
      () => undefined,
      (e: unknown) => e
    );

    expect(sent.filter((c) => c === 'CreateStreamCommand')).toHaveLength(1);
    expect(sent).not.toContain('StartStreamEncryptionCommand');
    expect((error as Error).message).toContain('LimitExceededException');
    expect((error as Error).message).not.toContain('KMS key applications');
    expect(createdBeforeFailure(error, LOGICAL_ID, TYPE)).toBe(PROPERTIES.Name);
  });
});
