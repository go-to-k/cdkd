/**
 * go-to-k/cdkd#7538, real CloudFormation A/B on an MSK and a self-managed
 * Kafka event source mapping:
 *
 * - Removing `SourceAccessConfigurations` KEEPS the live list (CloudFormation's
 *   `UpdateEventSourceMapping` named no such member). cdkd used to send `[]`,
 *   which Lambda refuses on a self-managed Kafka mapping ("At least one of the
 *   following fields is required: VPC, Secret Key"). A template removal now
 *   sends nothing; a rollback revert puts back what the restored record
 *   observed.
 * - Removing a Kafka config block that names a `ConsumerGroupId` FAILS:
 *   CloudFormation re-creates the mapping and the create is refused (409). cdkd
 *   used to send nothing and report success; it now refuses before any call.
 */
import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';
import {
  GetEventSourceMappingCommand,
  UpdateEventSourceMappingCommand,
} from '@aws-sdk/client-lambda';

const mockSend = vi.fn();
const warn = vi.fn();

vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({
    lambda: { send: mockSend, config: { region: () => Promise.resolve('us-east-1') } },
  }),
}));

vi.mock('@aws-sdk/client-lambda', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@aws-sdk/client-lambda')>()),
  LambdaClient: vi.fn(() => ({ send: (command: unknown) => mockSend(command), config: {} })),
}));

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

import { LambdaEventSourceMappingProvider } from '../../../src/provisioning/providers/lambda-eventsource-provider.js';
import { ResourceUpdateNotSupportedError } from '../../../src/utils/error-handler.js';

const TYPE = 'AWS::Lambda::EventSourceMapping';
const UUID = 'abcdef12-3456-7890-abcd-ef1234567890';
const MSK_ARN = 'arn:aws:kafka:us-east-1:123456789012:cluster/c/uuid';
const MQ_ARN = 'arn:aws:mq:us-east-1:123456789012:broker:b:b-1';
const SELF = {
  FunctionName: 'fn',
  SelfManagedEventSource: { Endpoints: { KafkaBootstrapServers: ['b-1.example.com:9092'] } },
  Topics: ['t'],
  StartingPosition: 'LATEST',
};
const VPC_ACCESS = [
  { Type: 'VPC_SUBNET', URI: 'subnet:subnet-1' },
  { Type: 'VPC_SECURITY_GROUP', URI: 'security_group:sg-1' },
];
const NEW_ACCESS = [...VPC_ACCESS, { Type: 'SASL_SCRAM_512_AUTH', URI: 'arn:aws:secretsmanager:us-east-1:123456789012:secret:s' }];

const sentUpdate = (): Record<string, unknown> | undefined =>
  (
    mockSend.mock.calls
      .map(([c]) => c)
      .find((c) => c instanceof UpdateEventSourceMappingCommand) as
      | { input: Record<string, unknown> }
      | undefined
  )?.input;

const lines = (): string[] => warn.mock.calls.map((c) => String(c[0]));

beforeEach(() => {
  vi.clearAllMocks();
  mockSend.mockImplementation((command: unknown) => {
    if (command instanceof UpdateEventSourceMappingCommand) {
      return Promise.resolve({ UUID, EventSourceMappingArn: `arn:esm:${UUID}` });
    }
    if (command instanceof GetEventSourceMappingCommand) {
      return Promise.resolve({ State: 'Enabled', Tags: {} });
    }
    return Promise.resolve({ Tags: {} });
  });
});

const update = (
  desired: Record<string, unknown>,
  previous: Record<string, unknown>,
  context?: Record<string, unknown>
): Promise<unknown> =>
  new LambdaEventSourceMappingProvider().update('L', UUID, TYPE, desired, previous, context);

describe('EventSourceMapping: a removed SourceAccessConfigurations keeps the live list (#7538)', () => {
  it.each([
    ['self-managed Kafka', SELF],
    ['MSK', { FunctionName: 'fn', EventSourceArn: MSK_ARN, Topics: ['t'], StartingPosition: 'LATEST' }],
    ['Amazon MQ', { FunctionName: 'fn', EventSourceArn: MQ_ARN, Queues: ['q'] }],
  ])('sends no SourceAccessConfigurations on a template removal (%s), and says so', async (_l, base) => {
    await update({ ...base, BatchSize: 7 }, { ...base, SourceAccessConfigurations: VPC_ACCESS });
    expect(sentUpdate()).toBeDefined();
    expect('SourceAccessConfigurations' in sentUpdate()!).toBe(false);
    expect(lines().filter((l) => l.includes('SourceAccessConfigurations was removed from the template'))).toHaveLength(1);
    expect(lines().join('\n')).toMatch(/keeps its current access configuration, as CloudFormation keeps it/);
  });

  it('puts back the observed list on a rollback revert of an added entry', async () => {
    await update(
      { ...SELF, SourceAccessConfigurations: undefined },
      { ...SELF, SourceAccessConfigurations: NEW_ACCESS },
      { replayingState: true, restoredObservedProperties: { ...SELF, SourceAccessConfigurations: VPC_ACCESS } }
    );
    expect(sentUpdate()!['SourceAccessConfigurations']).toEqual(VPC_ACCESS);
    expect(lines().join('\n')).not.toMatch(/keeps its current access configuration/);
  });

  it('sends nothing on a rollback revert of a kind that takes no list when the snapshot held none', async () => {
    const sqs = { FunctionName: 'fn', EventSourceArn: 'arn:aws:sqs:us-east-1:123456789012:q' };
    await update(sqs, { ...sqs, SourceAccessConfigurations: VPC_ACCESS }, {
      replayingState: true,
      restoredObservedProperties: sqs,
    });
    expect('SourceAccessConfigurations' in sentUpdate()!).toBe(false);
  });

  it('names no template removal on a drift revert', async () => {
    await update(SELF, { ...SELF, SourceAccessConfigurations: NEW_ACCESS }, { desiredFromAwsReadback: true });
    expect('SourceAccessConfigurations' in sentUpdate()!).toBe(false);
    expect(lines().join('\n')).not.toMatch(/keeps its current access configuration/);
  });

  it('clears to [] on a rollback revert when the snapshot held none on a kind that takes a list', async () => {
    const msk = { FunctionName: 'fn', EventSourceArn: MSK_ARN, Topics: ['t'], StartingPosition: 'LATEST' };
    await update(msk, { ...msk, SourceAccessConfigurations: VPC_ACCESS }, {
      replayingState: true,
      restoredObservedProperties: msk,
    });
    expect(sentUpdate()!['SourceAccessConfigurations']).toEqual([]);
  });

  it('keeps the live list and warns with no snapshot, or a redacted entry', async () => {
    for (const context of [
      { replayingState: true },
      ...[
        [{ Type: 'BASIC_AUTH', URI: '{{resolve:ssm:/s}}' }],
        [{ Type: 'BASIC_AUTH', URI: '***' }],
        [{ Type: 'VPC_SUBNET' }],
        ['s'],
        'x',
      ].map((snapshot) => ({
        replayingState: true,
        restoredObservedProperties: { ...SELF, SourceAccessConfigurations: snapshot },
      })),
    ]) {
      vi.clearAllMocks();
      await update(SELF, { ...SELF, SourceAccessConfigurations: NEW_ACCESS }, context);
      expect('SourceAccessConfigurations' in sentUpdate()!).toBe(false);
      expect(lines().join('\n')).toMatch(/declares no SourceAccessConfigurations and cdkd recorded no usable/);
    }
  });
});

describe('EventSourceMapping: removing a Kafka config block with a ConsumerGroupId is refused (#7538)', () => {
  const MSK = { FunctionName: 'fn', EventSourceArn: MSK_ARN, Topics: ['t'], StartingPosition: 'LATEST' };
  it.each([
    ['SelfManagedKafkaEventSourceConfig', SELF],
    ['AmazonManagedKafkaEventSourceConfig', MSK],
  ])('refuses removing %s before any call', async (key, base) => {
    const result = update(base, { ...base, [key]: { ConsumerGroupId: 'g' } });
    await expect(result).rejects.toBeInstanceOf(ResourceUpdateNotSupportedError);
    await expect(result).rejects.toThrow(new RegExp(`${key} \\(with its ConsumerGroupId\\) cannot be removed`));
    expect(mockSend).not.toHaveBeenCalled();
  });

  it.each([{ replayingState: true }, { desiredFromAwsReadback: true }])(
    'proceeds with a warning on a restore (%o)',
    async (context) => {
    vi.clearAllMocks();
    await update(MSK, { ...MSK, AmazonManagedKafkaEventSourceConfig: { ConsumerGroupId: 'g' } }, context);
    expect(sentUpdate()).toBeDefined();
    expect(lines().join('\n')).toMatch(/AmazonManagedKafkaEventSourceConfig \(with its ConsumerGroupId\)/);
    }
  );

  it('does not refuse a block that named no ConsumerGroupId, nor a kept block', async () => {
    await update(MSK, { ...MSK, AmazonManagedKafkaEventSourceConfig: {} });
    await update(
      { ...MSK, AmazonManagedKafkaEventSourceConfig: { ConsumerGroupId: 'g' }, BatchSize: 5 },
      { ...MSK, AmazonManagedKafkaEventSourceConfig: { ConsumerGroupId: 'g' } }
    );
    expect(mockSend).toHaveBeenCalled();
  });
});
