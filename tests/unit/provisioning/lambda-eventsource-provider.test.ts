import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';
import {
  CreateEventSourceMappingCommand,
  DeleteEventSourceMappingCommand,
  GetEventSourceMappingCommand,
  ResourceNotFoundException,
  UpdateEventSourceMappingCommand,
} from '@aws-sdk/client-lambda';
import { isRetryableTransientError } from '../../../src/deployment/retryable-errors.js';
import { CLOSED_OBJECT_MEMBERS } from '../../../src/provisioning/closed-object-members.generated.js';
import {
  ProvisioningError,
  ResourceUpdateNotSupportedError,
} from '../../../src/utils/error-handler.js';

// Mock AWS clients before importing the provider
const mockSend = vi.fn();

vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({
    lambda: { send: mockSend, config: { region: () => Promise.resolve('us-east-1') } },
  }),
}));

// Issue #2080: the create call goes through a dedicated `LambdaClient` (one
// whose SDK retry refuses a 5xx); route it to the same mock.
vi.mock('@aws-sdk/client-lambda', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@aws-sdk/client-lambda')>()),
  LambdaClient: vi.fn(() => ({
    send: (command: unknown) => mockSend(command),
    config: {},
  })),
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

import { LambdaEventSourceMappingProvider } from '../../../src/provisioning/providers/lambda-eventsource-provider.js';

describe('LambdaEventSourceMappingProvider', () => {
  let provider: LambdaEventSourceMappingProvider;

  beforeEach(() => {
    vi.clearAllMocks();
    provider = new LambdaEventSourceMappingProvider();
  });

  describe('import (explicit-override only)', () => {
    function makeInput(overrides: Partial<{ knownPhysicalId: string }> = {}) {
      return {
        logicalId: 'MyMapping',
        resourceType: 'AWS::Lambda::EventSourceMapping',
        stackName: 'MyStack',
        region: 'us-east-1',
        properties: {
          FunctionName: 'my-function',
          EventSourceArn: 'arn:aws:sqs:us-east-1:123456789012:my-queue',
        },
        ...overrides,
      };
    }

    // Issue #3627: `EventSourceMappingArn` cannot be built from the UUID, so
    // import reads it back, as `create()` records it.
    it('records EventSourceMappingArn read back from GetEventSourceMapping', async () => {
      const uuid = 'abcdef12-3456-7890-abcd-ef1234567890';
      const esmArn = `arn:aws:lambda:us-east-1:123456789012:event-source-mapping:${uuid}`;
      mockSend.mockResolvedValueOnce({ UUID: uuid, EventSourceMappingArn: esmArn });
      const result = await provider.import(makeInput({ knownPhysicalId: uuid }));

      expect(result).toStrictEqual({
        physicalId: uuid,
        attributes: { Id: uuid, EventSourceMappingArn: esmArn },
      });
      expect(mockSend).toHaveBeenCalledTimes(1);
      expect(mockSend.mock.calls[0]![0].input).toEqual({ UUID: uuid });
    });

    it('returns null when no mapping exists behind knownPhysicalId', async () => {
      mockSend.mockRejectedValueOnce(
        new ResourceNotFoundException({ message: 'not found', $metadata: {} })
      );
      const result = await provider.import(makeInput({ knownPhysicalId: 'gone' }));

      expect(result).toBeNull();
    });

    it('returns null when knownPhysicalId is not supplied (no auto lookup)', async () => {
      const result = await provider.import(makeInput());

      expect(result).toBeNull();
      expect(mockSend).not.toHaveBeenCalled();
    });
  });

  describe('delete — transient in-use teardown lock', () => {
    const UUID = 'abcdef12-3456-7890-abcd-ef1234567890';

    it('wraps the ResourceInUseException "in use" error as a retryable ProvisioningError', async () => {
      // On destroy, DeleteEventSourceMapping can throw while the ESM is
      // briefly locked by its own state transition. The provider does not
      // retry itself — the destroy paths (deploy-engine / destroy-runner)
      // wrap the call in a retry loop and classify the error. Here we
      // assert the wrapped message preserves the "because it is in use"
      // substring so the shared classifier marks it retryable.
      mockSend.mockImplementation((cmd: unknown) => {
        if (cmd instanceof GetEventSourceMappingCommand) {
          return Promise.resolve({ UUID, State: 'Enabled' });
        }
        if (cmd instanceof DeleteEventSourceMappingCommand) {
          return Promise.reject(
            new Error('Cannot delete the event source mapping because it is in use.')
          );
        }
        return Promise.resolve({});
      });

      let thrown: unknown;
      try {
        await provider.delete('L', UUID, 'AWS::Lambda::EventSourceMapping', undefined, {
          expectedRegion: 'us-east-1',
        });
      } catch (err) {
        thrown = err;
      }

      expect(thrown).toBeInstanceOf(Error);
      const msg = (thrown as Error).message;
      expect(msg).toContain('because it is in use');
      // The wrapped error must classify as retryable so the destroy retry
      // loop backs off and re-attempts within the same run.
      expect(isRetryableTransientError(thrown, msg)).toBe(true);
    });
  });

  describe('create — #609 backfill: 7 new props', () => {
    const UUID = 'abcdef12-3456-7890-abcd-ef1234567890';

    beforeEach(() => {
      // CreateEventSourceMapping returns the new mapping's UUID
      mockSend.mockResolvedValue({ UUID, State: 'Enabled' });
    });

    function getCreateInput(): Record<string, unknown> {
      const call = mockSend.mock.calls.find(
        (c) => c[0] instanceof CreateEventSourceMappingCommand
      );
      return (call?.[0] as { input: Record<string, unknown> }).input;
    }

    it('CFn KmsKeyArn → SDK KMSKeyArn (casing flip)', async () => {
      // CFn schema says `KmsKeyArn` (lower-case `ms`); the SDK input
      // shape is `KMSKeyArn` (upper-case `MS`). A missed casing flip
      // would silently drop the property — exactly what #609 closes.
      const arn = 'arn:aws:kms:us-east-1:123456789012:key/abc-123';
      await provider.create('L', 'AWS::Lambda::EventSourceMapping', {
        FunctionName: 'fn',
        EventSourceArn: 'arn:aws:sqs:us-east-1:123:q',
        KmsKeyArn: arn,
      });

      const input = getCreateInput();
      expect(input['KMSKeyArn']).toBe(arn);
      // CFn-cased key MUST NOT leak through to the SDK call.
      expect(input['KmsKeyArn']).toBeUndefined();
    });

    it('forwards LoggingConfig / MetricsConfig / ProvisionedPollerConfig as-is', async () => {
      const loggingConfig = { Level: 'INFO', LogGroup: 'lg', Destination: { Schema: 'JSON' } };
      const metricsConfig = { Metrics: ['EventCount'] };
      const provisionedPollerConfig = { MinimumPollers: 1, MaximumPollers: 5 };

      await provider.create('L', 'AWS::Lambda::EventSourceMapping', {
        FunctionName: 'fn',
        EventSourceArn: 'arn:aws:sqs:us-east-1:123:q',
        LoggingConfig: loggingConfig,
        MetricsConfig: metricsConfig,
        ProvisionedPollerConfig: provisionedPollerConfig,
      });

      const input = getCreateInput();
      expect(input['LoggingConfig']).toBe(loggingConfig);
      expect(input['MetricsConfig']).toBe(metricsConfig);
      expect(input['ProvisionedPollerConfig']).toBe(provisionedPollerConfig);
    });

    it('forwards Queues (self-managed source target list)', async () => {
      await provider.create('L', 'AWS::Lambda::EventSourceMapping', {
        FunctionName: 'fn',
        SelfManagedEventSource: { Endpoints: { KafkaBootstrapServers: ['b.example:9092'] } },
        Queues: ['queue-a', 'queue-b'],
      });

      const input = getCreateInput();
      expect(input['Queues']).toEqual(['queue-a', 'queue-b']);
    });

    it('forwards Topics (self-managed Kafka topic list)', async () => {
      await provider.create('L', 'AWS::Lambda::EventSourceMapping', {
        FunctionName: 'fn',
        SelfManagedEventSource: { Endpoints: { KafkaBootstrapServers: ['b.example:9092'] } },
        Topics: ['topic-a'],
      });

      const input = getCreateInput();
      expect(input['Topics']).toEqual(['topic-a']);
    });

    it('translates SelfManagedEventSource.Endpoints.KafkaBootstrapServers to the SDK enum key (issue #1384)', async () => {
      // CFn / CDK's `CfnEventSourceMapping` spell the map key
      // `KafkaBootstrapServers`; the SDK models `Endpoints` as
      // `Partial<Record<EndPointType, string[]>>` keyed `KAFKA_BOOTSTRAP_SERVERS`.
      // `Endpoints` is a MAP, so the serializer forwards an unknown key verbatim
      // and CreateEventSourceMapping fails outright.
      await provider.create('L', 'AWS::Lambda::EventSourceMapping', {
        FunctionName: 'fn',
        SelfManagedEventSource: {
          Endpoints: { KafkaBootstrapServers: ['b1.example:9092', 'b2.example:9092'] },
        },
        Topics: ['topic-a'],
      });

      const input = getCreateInput();
      expect(input['SelfManagedEventSource']).toEqual({
        Endpoints: { KAFKA_BOOTSTRAP_SERVERS: ['b1.example:9092', 'b2.example:9092'] },
      });
    });

    it('leaves a SelfManagedEventSource without an Endpoints map untouched', async () => {
      await provider.create('L', 'AWS::Lambda::EventSourceMapping', {
        FunctionName: 'fn',
        SelfManagedEventSource: {},
        Topics: ['topic-a'],
      });

      expect(getCreateInput()['SelfManagedEventSource']).toEqual({});
    });

    it('preserves sibling members beside Endpoints and beside the renamed key', async () => {
      // The rename must not rebuild the blob from a known-key allow-list — a
      // future SDK member would then be silently dropped by the very layer
      // that exists to stop silent drops.
      await provider.create('L', 'AWS::Lambda::EventSourceMapping', {
        FunctionName: 'fn',
        SelfManagedEventSource: {
          Endpoints: { KafkaBootstrapServers: ['b:9092'], FutureEndpointType: ['x:1'] },
          FutureSibling: 'keep-me',
        },
        Topics: ['topic-a'],
      });

      expect(getCreateInput()['SelfManagedEventSource']).toEqual({
        Endpoints: { KAFKA_BOOTSTRAP_SERVERS: ['b:9092'], FutureEndpointType: ['x:1'] },
        FutureSibling: 'keep-me',
      });
    });

    it('does not mutate the caller-supplied properties object', async () => {
      // Load-bearing: the deploy engine saves cdkd state FROM this same object,
      // so an in-place rename would persist the SDK spelling into state and
      // fire permanent phantom drift against the CFn-spelled template.
      const properties = {
        FunctionName: 'fn',
        SelfManagedEventSource: { Endpoints: { KafkaBootstrapServers: ['b:9092'] } },
        Topics: ['topic-a'],
      };

      await provider.create('L', 'AWS::Lambda::EventSourceMapping', properties);

      expect(properties.SelfManagedEventSource).toEqual({
        Endpoints: { KafkaBootstrapServers: ['b:9092'] },
      });
    });

    it('forwards a malformed SelfManagedEventSource verbatim rather than dropping it', async () => {
      // Regression guard against turning the fix into a NEW silent drop: the
      // raw pass-through this replaced sent whatever the template held, and AWS
      // is the layer that must reject a malformed blob. An array `Endpoints` is
      // likewise re-shapeable-looking but not a map, so it also passes through.
      await provider.create('L', 'AWS::Lambda::EventSourceMapping', {
        FunctionName: 'fn',
        SelfManagedEventSource: 'not-an-object',
        Topics: ['topic-a'],
      });
      expect(getCreateInput()['SelfManagedEventSource']).toBe('not-an-object');

      mockSend.mockClear();
      await provider.create('L', 'AWS::Lambda::EventSourceMapping', {
        FunctionName: 'fn',
        SelfManagedEventSource: { Endpoints: ['b:9092'] },
        Topics: ['topic-a'],
      });
      expect(getCreateInput()['SelfManagedEventSource']).toEqual({ Endpoints: ['b:9092'] });
    });

    it('coerces StartingPositionTimestamp number (epoch seconds) → Date', async () => {
      // CFn schema says `Number` for the field; the AWS::Lambda::EventSourceMapping
      // CFn docs phrase it as a Unix epoch in seconds. SDK expects a `Date`.
      const epochSeconds = 1717000000; // 2024-05-29T18:13:20Z
      await provider.create('L', 'AWS::Lambda::EventSourceMapping', {
        FunctionName: 'fn',
        EventSourceArn: 'arn:aws:kinesis:us-east-1:123:stream/s',
        StartingPosition: 'AT_TIMESTAMP',
        StartingPositionTimestamp: epochSeconds,
      });

      const input = getCreateInput() as { StartingPositionTimestamp: Date };
      expect(input.StartingPositionTimestamp).toBeInstanceOf(Date);
      expect(input.StartingPositionTimestamp.getTime()).toBe(epochSeconds * 1000);
    });

    it('coerces StartingPositionTimestamp ISO string → Date (defensive)', async () => {
      await provider.create('L', 'AWS::Lambda::EventSourceMapping', {
        FunctionName: 'fn',
        EventSourceArn: 'arn:aws:kinesis:us-east-1:123:stream/s',
        StartingPosition: 'AT_TIMESTAMP',
        StartingPositionTimestamp: '2024-05-29T18:13:20.000Z',
      });

      const input = getCreateInput() as { StartingPositionTimestamp: Date };
      expect(input.StartingPositionTimestamp).toBeInstanceOf(Date);
      expect(input.StartingPositionTimestamp.toISOString()).toBe('2024-05-29T18:13:20.000Z');
    });

    it('reads an offset-less StartingPositionTimestamp string as UTC under a non-UTC TZ (#5311)', async () => {
      const original = process.env.TZ;
      try {
        process.env.TZ = 'Asia/Tokyo';
        await provider.create('L', 'AWS::Lambda::EventSourceMapping', {
          FunctionName: 'fn',
          EventSourceArn: 'arn:aws:kinesis:us-east-1:123:stream/s',
          StartingPosition: 'AT_TIMESTAMP',
          StartingPositionTimestamp: '2024-05-29T18:13:20',
        });
        const input = getCreateInput() as { StartingPositionTimestamp: Date };
        expect(input.StartingPositionTimestamp.toISOString()).toBe('2024-05-29T18:13:20.000Z');
      } finally {
        if (original === undefined) delete process.env.TZ;
        else process.env.TZ = original;
      }
    });

    it('passes a Date through StartingPositionTimestamp unchanged', async () => {
      const d = new Date('2024-05-29T18:13:20.000Z');
      await provider.create('L', 'AWS::Lambda::EventSourceMapping', {
        FunctionName: 'fn',
        EventSourceArn: 'arn:aws:kinesis:us-east-1:123:stream/s',
        StartingPosition: 'AT_TIMESTAMP',
        StartingPositionTimestamp: d,
      });

      const input = getCreateInput() as { StartingPositionTimestamp: Date };
      expect(input.StartingPositionTimestamp).toBe(d);
    });

    it('omits all 7 props from the SDK input when absent (no defaults leaked)', async () => {
      await provider.create('L', 'AWS::Lambda::EventSourceMapping', {
        FunctionName: 'fn',
        EventSourceArn: 'arn:aws:sqs:us-east-1:123:q',
      });

      const input = getCreateInput();
      // Guards against any "always emit default" regression.
      expect(input['KMSKeyArn']).toBeUndefined();
      expect(input['LoggingConfig']).toBeUndefined();
      expect(input['MetricsConfig']).toBeUndefined();
      expect(input['ProvisionedPollerConfig']).toBeUndefined();
      expect(input['Queues']).toBeUndefined();
      expect(input['Topics']).toBeUndefined();
      expect(input['StartingPositionTimestamp']).toBeUndefined();
    });
  });

  describe('update — removal-on-UPDATE clear sentinels (issue #976)', () => {
    const UUID = 'abcdef12-3456-7890-abcd-ef1234567890';
    const ARN = 'arn:aws:lambda:us-east-1:123456789012:event-source-mapping:' + UUID;
    const SQS_ARN = 'arn:aws:sqs:us-east-1:123456789012:my-queue';
    const KAFKA_ARN = 'arn:aws:kafka:us-east-1:123456789012:cluster/c/uuid';

    beforeEach(() => {
      // UpdateEventSourceMapping returns the ESM ARN (used for the tag diff);
      // ListTags returns an empty tag set so applyTagDiff is a no-op.
      mockSend.mockImplementation((cmd: unknown) => {
        if (cmd instanceof UpdateEventSourceMappingCommand) {
          return Promise.resolve({ UUID, EventSourceMappingArn: ARN });
        }
        if (cmd instanceof GetEventSourceMappingCommand) {
          return Promise.resolve({ State: 'Enabled', Tags: {} });
        }
        return Promise.resolve({ Tags: {} });
      });
    });

    function getUpdateInput(): Record<string, unknown> {
      const call = mockSend.mock.calls.find(
        (c) => c[0] instanceof UpdateEventSourceMappingCommand
      );
      return (call?.[0] as { input: Record<string, unknown> }).input;
    }

    it('sends FilterCriteria: {} when FilterCriteria is removed from the template', async () => {
      await provider.update(
        'L',
        UUID,
        'AWS::Lambda::EventSourceMapping',
        { FunctionName: 'fn', EventSourceArn: SQS_ARN, BatchSize: 10 },
        {
          FunctionName: 'fn',
          EventSourceArn: SQS_ARN,
          BatchSize: 5,
          FilterCriteria: { Filters: [{ Pattern: '{"body":["hunt"]}' }] },
        }
      );

      const input = getUpdateInput();
      expect(input['FilterCriteria']).toEqual({});
      expect(input['BatchSize']).toBe(10);
    });

    it('sends ScalingConfig: {} when ScalingConfig is removed from the template', async () => {
      await provider.update(
        'L',
        UUID,
        'AWS::Lambda::EventSourceMapping',
        { FunctionName: 'fn', EventSourceArn: SQS_ARN },
        {
          FunctionName: 'fn',
          EventSourceArn: SQS_ARN,
          ScalingConfig: { MaximumConcurrency: 2 },
        }
      );

      expect(getUpdateInput()['ScalingConfig']).toEqual({});
    });

    it('sends both FilterCriteria: {} and ScalingConfig: {} when both are removed', async () => {
      await provider.update(
        'L',
        UUID,
        'AWS::Lambda::EventSourceMapping',
        { FunctionName: 'fn', EventSourceArn: SQS_ARN, BatchSize: 10 },
        {
          FunctionName: 'fn',
          EventSourceArn: SQS_ARN,
          BatchSize: 5,
          FilterCriteria: { Filters: [{ Pattern: '{"body":["hunt"]}' }] },
          ScalingConfig: { MaximumConcurrency: 2 },
        }
      );

      const input = getUpdateInput();
      expect(input['FilterCriteria']).toEqual({});
      expect(input['ScalingConfig']).toEqual({});
    });

    // Issue #6777 (measured on a DynamoDB stream mapping): Lambda ignores
    // `DestinationConfig: {}` and keeps the destination, refuses
    // `{ OnFailure: {} }`, and clears it on an empty `Destination`.
    const DDB_STREAM_ARN =
      'arn:aws:dynamodb:us-east-1:123456789012:table/T/stream/2026-11-21T00:00:00.000';
    const DLQ_ARN = 'arn:aws:sqs:us-east-1:123456789012:dlq';

    it('clears a removed on-failure destination with an empty Destination (#6777)', async () => {
      await provider.update(
        'L',
        UUID,
        'AWS::Lambda::EventSourceMapping',
        { FunctionName: 'fn', EventSourceArn: DDB_STREAM_ARN },
        {
          FunctionName: 'fn',
          EventSourceArn: DDB_STREAM_ARN,
          DestinationConfig: { OnFailure: { Destination: DLQ_ARN } },
        }
      );

      expect(getUpdateInput()['DestinationConfig']).toEqual({
        OnFailure: { Destination: '' },
      });
    });

    it('clears a live destination when a drift revert restores the read-back empty OnFailure (#6777)', async () => {
      const bag = {
        FunctionName: 'fn',
        EventSourceArn: DDB_STREAM_ARN,
        BatchSize: 10,
        DestinationConfig: { OnFailure: {} },
      };
      await provider.update(
        'L',
        UUID,
        'AWS::Lambda::EventSourceMapping',
        bag,
        { ...bag, BatchSize: 50, DestinationConfig: { OnFailure: { Destination: DLQ_ARN } } },
        { desiredFromAwsReadback: true }
      );

      const input = getUpdateInput();
      expect(input['BatchSize']).toBe(10);
      expect(input['DestinationConfig']).toEqual({ OnFailure: { Destination: '' } });
    });

    it('sends no DestinationConfig when a drift revert restores an empty OnFailure over none (#6777)', async () => {
      // Lambda refuses `{ OnFailure: {} }`, and nothing needs clearing.
      const bag = {
        FunctionName: 'fn',
        EventSourceArn: DDB_STREAM_ARN,
        BatchSize: 10,
        DestinationConfig: { OnFailure: {} },
      };
      await provider.update(
        'L',
        UUID,
        'AWS::Lambda::EventSourceMapping',
        bag,
        { ...bag, BatchSize: 50 },
        { desiredFromAwsReadback: true }
      );

      const input = getUpdateInput();
      expect(input['BatchSize']).toBe(10);
      expect(input['DestinationConfig']).toBeUndefined();
    });

    it('sends no DestinationConfig to an SQS mapping whose read-back bag carries an empty OnFailure (#6777)', async () => {
      const bag = {
        FunctionName: 'fn',
        EventSourceArn: SQS_ARN,
        BatchSize: 10,
        DestinationConfig: { OnFailure: {} },
      };
      await provider.update(
        'L',
        UUID,
        'AWS::Lambda::EventSourceMapping',
        bag,
        { ...bag, BatchSize: 5, DestinationConfig: {} },
        { desiredFromAwsReadback: true }
      );

      const input = getUpdateInput();
      expect(input['BatchSize']).toBe(10);
      expect(input['DestinationConfig']).toBeUndefined();
    });

    it('clears a destination when the template declares DestinationConfig: {} (#6777)', async () => {
      await provider.update(
        'L',
        UUID,
        'AWS::Lambda::EventSourceMapping',
        { FunctionName: 'fn', EventSourceArn: DDB_STREAM_ARN, DestinationConfig: {} },
        {
          FunctionName: 'fn',
          EventSourceArn: DDB_STREAM_ARN,
          DestinationConfig: { OnFailure: { Destination: DLQ_ARN } },
        }
      );

      expect(getUpdateInput()['DestinationConfig']).toEqual({
        OnFailure: { Destination: '' },
      });
    });

    it('sends nothing for a removed DestinationConfig that named no destination (#6777)', async () => {
      await provider.update(
        'L',
        UUID,
        'AWS::Lambda::EventSourceMapping',
        { FunctionName: 'fn', EventSourceArn: DDB_STREAM_ARN },
        { FunctionName: 'fn', EventSourceArn: DDB_STREAM_ARN, DestinationConfig: { OnFailure: {} } }
      );

      expect(getUpdateInput()['DestinationConfig']).toBeUndefined();
    });

    it('sends a declared on-failure destination as it is (#6777)', async () => {
      const declared = { OnFailure: { Destination: DLQ_ARN } };
      await provider.update(
        'L',
        UUID,
        'AWS::Lambda::EventSourceMapping',
        { FunctionName: 'fn', EventSourceArn: DDB_STREAM_ARN, DestinationConfig: declared },
        { FunctionName: 'fn', EventSourceArn: DDB_STREAM_ARN }
      );

      expect(getUpdateInput()['DestinationConfig']).toEqual(declared);
    });

    it('sends no DestinationConfig when neither side declares one (#6777)', async () => {
      await provider.update(
        'L',
        UUID,
        'AWS::Lambda::EventSourceMapping',
        { FunctionName: 'fn', EventSourceArn: DDB_STREAM_ARN, BatchSize: 10 },
        { FunctionName: 'fn', EventSourceArn: DDB_STREAM_ARN, BatchSize: 50 }
      );

      expect(getUpdateInput()['DestinationConfig']).toBeUndefined();
    });

    it('sends MetricsConfig: { Metrics: [] } when MetricsConfig is removed', async () => {
      await provider.update(
        'L',
        UUID,
        'AWS::Lambda::EventSourceMapping',
        { FunctionName: 'fn', EventSourceArn: SQS_ARN },
        {
          FunctionName: 'fn',
          EventSourceArn: SQS_ARN,
          MetricsConfig: { Metrics: ['EventCount'] },
        }
      );

      expect(getUpdateInput()['MetricsConfig']).toEqual({ Metrics: [] });
    });

    it('sends no KMSKeyArn when KmsKeyArn is removed: CloudFormation keeps the key (#7538)', async () => {
      await provider.update(
        'L',
        UUID,
        'AWS::Lambda::EventSourceMapping',
        { FunctionName: 'fn', EventSourceArn: SQS_ARN },
        {
          FunctionName: 'fn',
          EventSourceArn: SQS_ARN,
          KmsKeyArn: 'arn:aws:kms:us-east-1:123:key/abc',
        }
      );

      expect('KMSKeyArn' in getUpdateInput()).toBe(false);
    });

    it('restores numeric defaults on removal (retry -1, recordAge -1, parallelization 1, tumbling 0)', async () => {
      await provider.update(
        'L',
        UUID,
        'AWS::Lambda::EventSourceMapping',
        { FunctionName: 'fn', EventSourceArn: 'arn:aws:kinesis:us-east-1:123:stream/s' },
        {
          FunctionName: 'fn',
          EventSourceArn: 'arn:aws:kinesis:us-east-1:123:stream/s',
          MaximumRetryAttempts: 5,
          MaximumRecordAgeInSeconds: 3600,
          ParallelizationFactor: 4,
          TumblingWindowInSeconds: 30,
        }
      );

      const input = getUpdateInput();
      expect(input['MaximumRetryAttempts']).toBe(-1);
      expect(input['MaximumRecordAgeInSeconds']).toBe(-1);
      expect(input['ParallelizationFactor']).toBe(1);
      expect(input['TumblingWindowInSeconds']).toBe(0);
    });

    it('does NOT restore stream-only numeric defaults for an SQS source (AWS rejects them off-stream)', async () => {
      // The numeric restores are Kinesis/DynamoDB-only. If a hand-authored /
      // imported previous template carried one on an SQS mapping and it is
      // removed, cdkd must NOT send the reset value (AWS would reject it).
      await provider.update(
        'L',
        UUID,
        'AWS::Lambda::EventSourceMapping',
        { FunctionName: 'fn', EventSourceArn: SQS_ARN },
        {
          FunctionName: 'fn',
          EventSourceArn: SQS_ARN,
          MaximumRetryAttempts: 5,
          MaximumRecordAgeInSeconds: 3600,
          ParallelizationFactor: 4,
          TumblingWindowInSeconds: 30,
        }
      );

      const input = getUpdateInput();
      expect(input['MaximumRetryAttempts']).toBeUndefined();
      expect(input['MaximumRecordAgeInSeconds']).toBeUndefined();
      expect(input['ParallelizationFactor']).toBeUndefined();
      expect(input['TumblingWindowInSeconds']).toBeUndefined();
    });

    it('clears FunctionResponseTypes to [] on removal for an SQS source (kind allows it)', async () => {
      await provider.update(
        'L',
        UUID,
        'AWS::Lambda::EventSourceMapping',
        { FunctionName: 'fn', EventSourceArn: SQS_ARN },
        {
          FunctionName: 'fn',
          EventSourceArn: SQS_ARN,
          FunctionResponseTypes: ['ReportBatchItemFailures'],
        }
      );

      expect(getUpdateInput()['FunctionResponseTypes']).toEqual([]);
    });

    // Issue #1815: the UPDATE path reaches the classifier through
    // `classifyEventSourceFromProperties`, a DIFFERENT entry point from
    // `readCurrentState`'s. Pre-fix, a non-commercial ARN classified as
    // `unknown` here, so `KINDS_WITH_FUNCTION_RESPONSE_TYPES` did not match and
    // the removal-clear silently did NOT fire — the same defect as the readback
    // half, one entry point over.
    //
    // This drives the real `update()` rather than calling the classifier: an
    // earlier version of this coverage called `classifyEventSource` directly,
    // which duplicated the service-table rows and would have stayed green with
    // the adapter's key mapping broken. Asserting the EMITTED input is what
    // makes the adapter path load-bearing.
    it.each([
      ['aws-us-gov', 'arn:aws-us-gov:sqs:us-gov-west-1:123456789012:my-queue'],
      ['aws-cn', 'arn:aws-cn:sqs:cn-north-1:123456789012:my-queue'],
      ['aws-iso', 'arn:aws-iso:sqs:us-iso-east-1:123456789012:my-queue'],
    ])('clears FunctionResponseTypes for a %s SQS source (issue #1815)', async (_p, arn) => {
      await provider.update(
        'L',
        UUID,
        'AWS::Lambda::EventSourceMapping',
        { FunctionName: 'fn', EventSourceArn: arn },
        {
          FunctionName: 'fn',
          EventSourceArn: arn,
          FunctionResponseTypes: ['ReportBatchItemFailures'],
        }
      );

      expect(getUpdateInput()['FunctionResponseTypes']).toEqual([]);
    });

    it('does NOT clear FunctionResponseTypes for a Kafka source (kind rejects [])', async () => {
      await provider.update(
        'L',
        UUID,
        'AWS::Lambda::EventSourceMapping',
        { FunctionName: 'fn', EventSourceArn: KAFKA_ARN },
        {
          FunctionName: 'fn',
          EventSourceArn: KAFKA_ARN,
          FunctionResponseTypes: ['ReportBatchItemFailures'],
        }
      );

      expect(getUpdateInput()['FunctionResponseTypes']).toBeUndefined();
    });

    it('keeps SourceAccessConfigurations on removal for a Kafka source, as CloudFormation does (#7538)', async () => {
      await provider.update(
        'L',
        UUID,
        'AWS::Lambda::EventSourceMapping',
        { FunctionName: 'fn', EventSourceArn: KAFKA_ARN },
        {
          FunctionName: 'fn',
          EventSourceArn: KAFKA_ARN,
          SourceAccessConfigurations: [{ Type: 'BASIC_AUTH', URI: 'arn:aws:secretsmanager:...' }],
        }
      );

      expect(getUpdateInput()['SourceAccessConfigurations']).toBeUndefined();
    });

    it('does NOT clear SourceAccessConfigurations for an SQS source (kind rejects [])', async () => {
      await provider.update(
        'L',
        UUID,
        'AWS::Lambda::EventSourceMapping',
        { FunctionName: 'fn', EventSourceArn: SQS_ARN },
        {
          FunctionName: 'fn',
          EventSourceArn: SQS_ARN,
          SourceAccessConfigurations: [{ Type: 'BASIC_AUTH', URI: 'arn:aws:secretsmanager:...' }],
        }
      );

      expect(getUpdateInput()['SourceAccessConfigurations']).toBeUndefined();
    });

    it('restores MaximumBatchingWindowInSeconds to 0 on removal for an SQS source', async () => {
      await provider.update(
        'L',
        UUID,
        'AWS::Lambda::EventSourceMapping',
        { FunctionName: 'fn', EventSourceArn: SQS_ARN },
        {
          FunctionName: 'fn',
          EventSourceArn: SQS_ARN,
          MaximumBatchingWindowInSeconds: 20,
        }
      );

      expect(getUpdateInput()['MaximumBatchingWindowInSeconds']).toBe(0);
    });

    it('does NOT restore MaximumBatchingWindowInSeconds for a Kafka source (500ms default unrepresentable)', async () => {
      await provider.update(
        'L',
        UUID,
        'AWS::Lambda::EventSourceMapping',
        { FunctionName: 'fn', EventSourceArn: KAFKA_ARN },
        {
          FunctionName: 'fn',
          EventSourceArn: KAFKA_ARN,
          MaximumBatchingWindowInSeconds: 20,
        }
      );

      expect(getUpdateInput()['MaximumBatchingWindowInSeconds']).toBeUndefined();
    });

    // Issue #1160: the values below are what CloudFormation sent on the same
    // removal (CFn A/B, CloudTrail read of its UpdateEventSourceMapping).
    it('restores BatchSize 10 on an SQS removal and leaves ProvisionedPollerConfig, as CloudFormation does', async () => {
      await provider.update(
        'L',
        UUID,
        'AWS::Lambda::EventSourceMapping',
        { FunctionName: 'fn', EventSourceArn: SQS_ARN },
        {
          FunctionName: 'fn',
          EventSourceArn: SQS_ARN,
          BatchSize: 5,
          LoggingConfig: { SystemLogLevel: 'DEBUG' },
          ProvisionedPollerConfig: { MinimumPollers: 2, MaximumPollers: 5 },
        }
      );

      const input = getUpdateInput();
      expect(input['BatchSize']).toBe(10);
      expect(input['ProvisionedPollerConfig']).toBeUndefined();
      expect(input['LoggingConfig']).toBeUndefined();
    });

    it('restores BatchSize 100 and clears LoggingConfig / ProvisionedPollerConfig with {} on a Kafka removal', async () => {
      const kafka = {
        FunctionName: 'fn',
        SelfManagedEventSource: { Endpoints: { KafkaBootstrapServers: ['b:9092'] } },
      };
      await provider.update('L', UUID, 'AWS::Lambda::EventSourceMapping', kafka, {
        ...kafka,
        BatchSize: 50,
        MaximumBatchingWindowInSeconds: 3,
        LoggingConfig: { SystemLogLevel: 'DEBUG' },
        ProvisionedPollerConfig: { MinimumPollers: 1, MaximumPollers: 3 },
      });

      const input = getUpdateInput();
      expect(input['BatchSize']).toBe(100);
      expect(input['LoggingConfig']).toEqual({});
      expect(input['ProvisionedPollerConfig']).toEqual({});
      // CloudFormation keeps a Kafka mapping's batching window (500 ms default
      // is unrepresentable), and so does cdkd.
      expect(input['MaximumBatchingWindowInSeconds']).toBeUndefined();
    });

    it.each([
      ['DynamoDB', 'arn:aws:dynamodb:us-east-1:123:table/t/stream/2026-01-01T00:00:00.000'],
      ['Kinesis', 'arn:aws:kinesis:us-east-1:123:stream/s'],
      ['MSK', KAFKA_ARN],
      ['MQ', 'arn:aws:mq:us-east-1:123:broker:b:b-1234'],
    ])('restores BatchSize 100 on a %s removal', async (_kind, arn) => {
      await provider.update(
        'L',
        UUID,
        'AWS::Lambda::EventSourceMapping',
        { FunctionName: 'fn', EventSourceArn: arn },
        { FunctionName: 'fn', EventSourceArn: arn, BatchSize: 7 }
      );

      expect(getUpdateInput()['BatchSize']).toBe(100);
    });

    it('restores BatchSize 100 on a DocumentDB removal', async () => {
      const docdb = {
        FunctionName: 'fn',
        EventSourceArn: 'arn:aws:rds:us-east-1:123:cluster:c',
        DocumentDBEventSourceConfig: { DatabaseName: 'db' },
      };
      await provider.update('L', UUID, 'AWS::Lambda::EventSourceMapping', docdb, {
        ...docdb,
        BatchSize: 7,
      });

      expect(getUpdateInput()['BatchSize']).toBe(100);
    });

    it('sends no BatchSize for a removal on a source it cannot classify', async () => {
      const arn = 'arn:aws:example:us-east-1:123:thing/t';
      await provider.update(
        'L',
        UUID,
        'AWS::Lambda::EventSourceMapping',
        { FunctionName: 'fn', EventSourceArn: arn },
        { FunctionName: 'fn', EventSourceArn: arn, BatchSize: 7 }
      );

      expect(getUpdateInput()['BatchSize']).toBeUndefined();
    });

    it('sends no LoggingConfig / ProvisionedPollerConfig / BatchSize reset when a Kafka mapping never set them', async () => {
      const kafka = { FunctionName: 'fn', EventSourceArn: KAFKA_ARN, Enabled: true };
      await provider.update('L', UUID, 'AWS::Lambda::EventSourceMapping', kafka, {
        ...kafka,
        Enabled: false,
      });

      const input = getUpdateInput();
      expect(input['BatchSize']).toBeUndefined();
      expect(input['LoggingConfig']).toBeUndefined();
      expect(input['ProvisionedPollerConfig']).toBeUndefined();
    });

    it('forwards a still-declared Kafka LoggingConfig / ProvisionedPollerConfig / BatchSize verbatim', async () => {
      const kafka = {
        FunctionName: 'fn',
        EventSourceArn: KAFKA_ARN,
        BatchSize: 20,
        LoggingConfig: { SystemLogLevel: 'WARN' },
        ProvisionedPollerConfig: { MinimumPollers: 1, MaximumPollers: 2 },
      };
      await provider.update('L', UUID, 'AWS::Lambda::EventSourceMapping', kafka, {
        ...kafka,
        BatchSize: 50,
        LoggingConfig: { SystemLogLevel: 'DEBUG' },
      });

      const input = getUpdateInput();
      expect(input['BatchSize']).toBe(20);
      expect(input['LoggingConfig']).toEqual({ SystemLogLevel: 'WARN' });
      expect(input['ProvisionedPollerConfig']).toEqual({ MinimumPollers: 1, MaximumPollers: 2 });
    });

    it('does NOT send any clear sentinel when the property is unchanged (still present)', async () => {
      await provider.update(
        'L',
        UUID,
        'AWS::Lambda::EventSourceMapping',
        {
          FunctionName: 'fn',
          EventSourceArn: SQS_ARN,
          FilterCriteria: { Filters: [{ Pattern: '{"body":["hunt"]}' }] },
          ScalingConfig: { MaximumConcurrency: 2 },
        },
        {
          FunctionName: 'fn',
          EventSourceArn: SQS_ARN,
          FilterCriteria: { Filters: [{ Pattern: '{"body":["hunt"]}' }] },
          ScalingConfig: { MaximumConcurrency: 2 },
        }
      );

      const input = getUpdateInput();
      // Present-in-both: the existing set-when-present guards forward the new
      // value verbatim; the removal path must NOT overwrite it with a sentinel.
      expect(input['FilterCriteria']).toEqual({ Filters: [{ Pattern: '{"body":["hunt"]}' }] });
      expect(input['ScalingConfig']).toEqual({ MaximumConcurrency: 2 });
    });

    it('does NOT send a clear sentinel when the property was never set (absent in both)', async () => {
      await provider.update(
        'L',
        UUID,
        'AWS::Lambda::EventSourceMapping',
        { FunctionName: 'fn', EventSourceArn: SQS_ARN, BatchSize: 10 },
        { FunctionName: 'fn', EventSourceArn: SQS_ARN, BatchSize: 5 }
      );

      const input = getUpdateInput();
      expect(input['FilterCriteria']).toBeUndefined();
      expect(input['ScalingConfig']).toBeUndefined();
      expect(input['DestinationConfig']).toBeUndefined();
      expect(input['MetricsConfig']).toBeUndefined();
      expect(input['KMSKeyArn']).toBeUndefined();
      expect(input['MaximumRetryAttempts']).toBeUndefined();
      expect(input['Enabled']).toBeUndefined();
      expect(input['BisectBatchOnFunctionError']).toBeUndefined();
    });

    // Issue #1160, CloudFormation A/B (us-east-1, 2026-10-27): CloudFormation
    // sent `enabled: true` when `Enabled: false` left an SQS mapping's
    // template, and a DynamoDB-stream mapping read back
    // `BisectBatchOnFunctionError: false` after that key left the template.
    it.each([
      ['SQS', SQS_ARN],
      ['DynamoDB', 'arn:aws:dynamodb:us-east-1:123:table/t/stream/2026-01-01T00:00:00.000'],
      ['Kafka', KAFKA_ARN],
    ])('re-enables a %s mapping when Enabled: false is removed', async (_kind, arn) => {
      await provider.update(
        'L',
        UUID,
        'AWS::Lambda::EventSourceMapping',
        { FunctionName: 'fn', EventSourceArn: arn },
        { FunctionName: 'fn', EventSourceArn: arn, Enabled: false }
      );

      expect(getUpdateInput()['Enabled']).toBe(true);
    });

    it('forwards a still-declared Enabled: false instead of the reset', async () => {
      // The mapping settles Disabled once the update turned it off.
      mockSend.mockImplementation((cmd: unknown) => {
        if (cmd instanceof UpdateEventSourceMappingCommand) {
          return Promise.resolve({ UUID, EventSourceMappingArn: ARN });
        }
        if (cmd instanceof GetEventSourceMappingCommand) {
          return Promise.resolve({ State: 'Disabled', Tags: {} });
        }
        return Promise.resolve({ Tags: {} });
      });
      await provider.update(
        'L',
        UUID,
        'AWS::Lambda::EventSourceMapping',
        { FunctionName: 'fn', EventSourceArn: SQS_ARN, Enabled: false },
        { FunctionName: 'fn', EventSourceArn: SQS_ARN, Enabled: false, BatchSize: 5 }
      );

      expect(getUpdateInput()['Enabled']).toBe(false);
    });

    it.each([
      ['DynamoDB', 'arn:aws:dynamodb:us-east-1:123:table/t/stream/2026-01-01T00:00:00.000'],
      ['Kinesis', 'arn:aws:kinesis:us-east-1:123:stream/s'],
    ])('sends BisectBatchOnFunctionError: false on a %s removal', async (_kind, arn) => {
      await provider.update(
        'L',
        UUID,
        'AWS::Lambda::EventSourceMapping',
        { FunctionName: 'fn', EventSourceArn: arn },
        { FunctionName: 'fn', EventSourceArn: arn, BisectBatchOnFunctionError: true }
      );

      expect(getUpdateInput()['BisectBatchOnFunctionError']).toBe(false);
    });

    // Kafka / MSK take Bisect in provisioned mode only; `false` is accepted
    // in every mode (go-to-k/cdkd#7727, measured).
    it.each([
      ['self-managed Kafka', { SelfManagedEventSource: { Endpoints: { KafkaBootstrapServers: ['b:9092'] } } }],
      ['MSK', { EventSourceArn: KAFKA_ARN }],
    ])(
      'sends BisectBatchOnFunctionError: false on a %s removal while provisioned mode stays declared',
      async (_kind, source) => {
        const kafka = {
          FunctionName: 'fn',
          ...source,
          ProvisionedPollerConfig: { MinimumPollers: 1, MaximumPollers: 2 },
        };
        await provider.update('L', UUID, 'AWS::Lambda::EventSourceMapping', kafka, {
          ...kafka,
          BisectBatchOnFunctionError: true,
        });

        const input = getUpdateInput();
        expect(input['BisectBatchOnFunctionError']).toBe(false);
        expect(input['ProvisionedPollerConfig']).toEqual({ MinimumPollers: 1, MaximumPollers: 2 });
      }
    );

    // go-to-k/cdkd#8006 (measured): removing Bisect true, a finite retry count
    // and record age together with ProvisionedPollerConfig fails in
    // CloudFormation, but one UpdateEventSourceMapping carrying their defaults
    // beside `ProvisionedPollerConfig: {}` leaves provisioned mode. Each
    // removed member resets to its default in that one call.
    it.each([
      ['self-managed Kafka', { SelfManagedEventSource: { Endpoints: { KafkaBootstrapServers: ['b:9092'] } } }, true],
      ['MSK', { EventSourceArn: KAFKA_ARN }, true],
      ['MSK, the recorded value a CFn string', { EventSourceArn: KAFKA_ARN }, 'true'],
    ])(
      'resets every removed provisioned-only member beside the poller clear in one call (%s)',
      async (_case, source, recorded) => {
        const kafka = { FunctionName: 'fn', ...source };
        const result = await provider.update('L', UUID, 'AWS::Lambda::EventSourceMapping', kafka, {
          ...kafka,
          ProvisionedPollerConfig: { MinimumPollers: 1, MaximumPollers: 2 },
          BisectBatchOnFunctionError: recorded,
          MaximumRetryAttempts: 3,
          MaximumRecordAgeInSeconds: 3600,
        });

        const updates = mockSend.mock.calls.filter(
          (c) => c[0] instanceof UpdateEventSourceMappingCommand
        );
        expect(updates).toHaveLength(1);
        const input = getUpdateInput();
        expect(input['ProvisionedPollerConfig']).toEqual({});
        expect(input['BisectBatchOnFunctionError']).toBe(false);
        expect(input['MaximumRetryAttempts']).toBe(-1);
        expect(input['MaximumRecordAgeInSeconds']).toBe(-1);
        // The recorded bag is the template's: the next diff sees no change.
        expect(result.effectiveProperties ?? kafka).toEqual(kafka);
      }
    );

    // A DECLARED provisioned-only value is the user's: never overridden.
    // Lambda cannot hold it outside provisioned mode, so the template path
    // refuses before any call, naming every declared member to change.
    it.each([
      [
        'Bisect true declared, retry removed',
        { BisectBatchOnFunctionError: true },
        'declares BisectBatchOnFunctionError: true, which Lambda accepts in provisioned mode only. Declare BisectBatchOnFunctionError: false (or remove it)',
      ],
      [
        'a finite retry declared, Bisect removed',
        { MaximumRetryAttempts: 5 },
        'declares a finite MaximumRetryAttempts, which Lambda accepts in provisioned mode only. Declare MaximumRetryAttempts: -1 (or remove it)',
      ],
      [
        'all three declared (CFn string spellings)',
        { BisectBatchOnFunctionError: 'true', MaximumRetryAttempts: '3', MaximumRecordAgeInSeconds: 600 },
        'declares BisectBatchOnFunctionError: true, a finite MaximumRetryAttempts, a finite MaximumRecordAgeInSeconds, which Lambda accepts in provisioned mode only. Declare BisectBatchOnFunctionError: false, MaximumRetryAttempts: -1, MaximumRecordAgeInSeconds: -1 (or remove them)',
      ],
    ])('refuses before any call leaving provisioned mode with %s', async (_case, desiredExtra, message) => {
      const kafka = { FunctionName: 'fn', EventSourceArn: KAFKA_ARN };
      const error = await provider
        .update('L', UUID, 'AWS::Lambda::EventSourceMapping', { ...kafka, ...desiredExtra }, {
          ...kafka,
          ProvisionedPollerConfig: { MinimumPollers: 1 },
          BisectBatchOnFunctionError: true,
          MaximumRetryAttempts: 3,
        })
        .then(
          () => undefined,
          (e: unknown) => e
        );
      expect(String((error as Error | undefined)?.message)).toContain(message);
      // Not the typed "unsupported" error: that would let --replace recreate
      // the mapping with the same values, which Lambda refuses on create too.
      expect(error).toBeInstanceOf(ProvisioningError);
      expect(error).not.toBeInstanceOf(ResourceUpdateNotSupportedError);
      expect(
        mockSend.mock.calls.filter((c) => c[0] instanceof UpdateEventSourceMappingCommand)
      ).toHaveLength(0);
    });

    // `ProvisionedPollerConfig: {}` declared is the same leave as a removal.
    // Any ProvisionedPollerConfig member keeps provisioned mode on; only `{}`
    // or no block is "off". Generated over every member the schema lists, so a
    // member added later cannot be read as a leave (go-to-k/cdkd#8006).
    const pollerMembers: string[] = (
      JSON.parse(CLOSED_OBJECT_MEMBERS.get('AWS::Lambda::EventSourceMapping') ?? '{}') as Record<
        string,
        string[]
      >
    )['ProvisionedPollerConfig'] ?? [];
    it('lists the ProvisionedPollerConfig members the generated cases cover', () => {
      expect(pollerMembers).toEqual(
        expect.arrayContaining(['MaximumPollers', 'MinimumPollers', 'PollerGroupName'])
      );
    });
    const pollerOnly = (member: string): Record<string, unknown> => ({
      [member]: member.endsWith('Name') ? 'group-1' : 2,
    });
    it.each(pollerMembers)(
      'stays provisioned when the declared poller config holds only %s (no refusal, no reset)',
      async (member) => {
        const kafka = { FunctionName: 'fn', EventSourceArn: KAFKA_ARN };
        await provider.update(
          'L',
          UUID,
          'AWS::Lambda::EventSourceMapping',
          { ...kafka, ProvisionedPollerConfig: pollerOnly(member), BisectBatchOnFunctionError: true, MaximumRetryAttempts: 3 },
          { ...kafka, ProvisionedPollerConfig: { MinimumPollers: 1, MaximumPollers: 3 }, BisectBatchOnFunctionError: true, MaximumRetryAttempts: 3, MaximumRecordAgeInSeconds: 600 }
        );

        const input = getUpdateInput();
        expect(input['ProvisionedPollerConfig']).toEqual(pollerOnly(member));
        expect(input['BisectBatchOnFunctionError']).toBe(true);
        expect(input['MaximumRetryAttempts']).toBe(3);
        // Kept as CloudFormation keeps it while provisioned mode stays.
        expect(input['MaximumRecordAgeInSeconds']).toBeUndefined();
      }
    );
    it.each(pollerMembers)(
      'leaves provisioned mode when a poller config holding only %s is removed',
      async (member) => {
        const kafka = { FunctionName: 'fn', EventSourceArn: KAFKA_ARN };
        await provider.update('L', UUID, 'AWS::Lambda::EventSourceMapping', kafka, {
          ...kafka,
          ProvisionedPollerConfig: pollerOnly(member),
          BisectBatchOnFunctionError: true,
          MaximumRetryAttempts: 3,
        });

        const input = getUpdateInput();
        expect(input['ProvisionedPollerConfig']).toEqual({});
        expect(input['BisectBatchOnFunctionError']).toBe(false);
        expect(input['MaximumRetryAttempts']).toBe(-1);
        expect(input['MaximumRecordAgeInSeconds']).toBe(-1);
      }
    );

    it('treats a declared empty ProvisionedPollerConfig as leaving provisioned mode', async () => {
      const kafka = { FunctionName: 'fn', EventSourceArn: KAFKA_ARN };
      await provider.update(
        'L',
        UUID,
        'AWS::Lambda::EventSourceMapping',
        { ...kafka, ProvisionedPollerConfig: {} },
        { ...kafka, ProvisionedPollerConfig: { MinimumPollers: 1 }, BisectBatchOnFunctionError: true, MaximumRetryAttempts: 3 }
      );

      const input = getUpdateInput();
      expect(input['ProvisionedPollerConfig']).toEqual({});
      expect(input['BisectBatchOnFunctionError']).toBe(false);
      expect(input['MaximumRetryAttempts']).toBe(-1);
      expect(input['MaximumRecordAgeInSeconds']).toBe(-1);
    });

    // A retry count removed while the poller stayed is kept live and dropped
    // from the record; leaving provisioned mode later must still send -1, or
    // Lambda refuses the call (measured, go-to-k/cdkd#8006).
    it('sends the defaults of undeclared provisioned-only members the record no longer holds', async () => {
      const kafka = { FunctionName: 'fn', EventSourceArn: KAFKA_ARN };
      await provider.update('L', UUID, 'AWS::Lambda::EventSourceMapping', kafka, {
        ...kafka,
        ProvisionedPollerConfig: { MinimumPollers: 1 },
      });

      const input = getUpdateInput();
      expect(input['ProvisionedPollerConfig']).toEqual({});
      expect(input['BisectBatchOnFunctionError']).toBe(false);
      expect(input['MaximumRetryAttempts']).toBe(-1);
      expect(input['MaximumRecordAgeInSeconds']).toBe(-1);
    });

    it('accepts declared -1 values and Bisect false while leaving provisioned mode', async () => {
      const kafka = { FunctionName: 'fn', EventSourceArn: KAFKA_ARN };
      await provider.update(
        'L',
        UUID,
        'AWS::Lambda::EventSourceMapping',
        { ...kafka, BisectBatchOnFunctionError: false, MaximumRetryAttempts: -1, MaximumRecordAgeInSeconds: -1 },
        {
          ...kafka,
          ProvisionedPollerConfig: { MinimumPollers: 1 },
          BisectBatchOnFunctionError: true,
          MaximumRetryAttempts: 3,
          MaximumRecordAgeInSeconds: 600,
        }
      );

      const input = getUpdateInput();
      expect(input['ProvisionedPollerConfig']).toEqual({});
      expect(input['MaximumRetryAttempts']).toBe(-1);
      expect(input['MaximumRecordAgeInSeconds']).toBe(-1);
    });

    it('resets a removed Bisect on a Kafka mapping with no recorded poller config', async () => {
      const kafka = { FunctionName: 'fn', EventSourceArn: KAFKA_ARN };
      await provider.update('L', UUID, 'AWS::Lambda::EventSourceMapping', kafka, {
        ...kafka,
        BisectBatchOnFunctionError: true,
      });

      const input = getUpdateInput();
      expect(input['BisectBatchOnFunctionError']).toBe(false);
      expect(input['ProvisionedPollerConfig']).toBeUndefined();
    });

    it('resets a removed retry count and record age beside a declared Bisect false while leaving provisioned mode', async () => {
      const kafka = { FunctionName: 'fn', EventSourceArn: KAFKA_ARN };
      await provider.update(
        'L',
        UUID,
        'AWS::Lambda::EventSourceMapping',
        { ...kafka, BisectBatchOnFunctionError: false },
        {
          ...kafka,
          ProvisionedPollerConfig: { MinimumPollers: 1 },
          BisectBatchOnFunctionError: true,
          MaximumRetryAttempts: 3,
          MaximumRecordAgeInSeconds: 3600,
        }
      );

      const input = getUpdateInput();
      expect(input['BisectBatchOnFunctionError']).toBe(false);
      expect(input['MaximumRetryAttempts']).toBe(-1);
      expect(input['MaximumRecordAgeInSeconds']).toBe(-1);
      expect(input['ProvisionedPollerConfig']).toEqual({});
    });

    it('sends the declared Bisect false beside the poller clear in one call (the #7727 remedy)', async () => {
      const kafka = { FunctionName: 'fn', EventSourceArn: KAFKA_ARN };
      await provider.update(
        'L',
        UUID,
        'AWS::Lambda::EventSourceMapping',
        { ...kafka, BisectBatchOnFunctionError: false },
        {
          ...kafka,
          ProvisionedPollerConfig: { MinimumPollers: 1, MaximumPollers: 2 },
          BisectBatchOnFunctionError: true,
        }
      );

      const input = getUpdateInput();
      expect(input['BisectBatchOnFunctionError']).toBe(false);
      expect(input['ProvisionedPollerConfig']).toEqual({});
    });

    it('resets a removed Bisect false beside the poller clear, with no warning', async () => {
      const { getLogger } = await import('../../../src/utils/logger.js');
      const warn = vi.mocked(getLogger().child('x').warn);
      const kafka = { FunctionName: 'fn', EventSourceArn: KAFKA_ARN };
      await provider.update('L', UUID, 'AWS::Lambda::EventSourceMapping', kafka, {
        ...kafka,
        ProvisionedPollerConfig: { MinimumPollers: 1, MaximumPollers: 2 },
        BisectBatchOnFunctionError: false,
      });

      const input = getUpdateInput();
      expect(input['BisectBatchOnFunctionError']).toBe(false);
      expect(input['ProvisionedPollerConfig']).toEqual({});
      expect(warn.mock.calls.filter((c) => String(c[0]).includes('Bisect'))).toHaveLength(0);
    });

    it('warns and sends no BisectBatchOnFunctionError reset on a source it cannot classify', async () => {
      const { getLogger } = await import('../../../src/utils/logger.js');
      const warn = vi.mocked(getLogger().child('x').warn);
      const arn = 'arn:aws:example:us-east-1:123:thing/t';
      await provider.update(
        'L',
        UUID,
        'AWS::Lambda::EventSourceMapping',
        { FunctionName: 'fn', EventSourceArn: arn },
        { FunctionName: 'fn', EventSourceArn: arn, BisectBatchOnFunctionError: true }
      );

      expect(getUpdateInput()['BisectBatchOnFunctionError']).toBeUndefined();
      expect(
        warn.mock.calls.filter((c) =>
          String(c[0]).includes(
            'L (AWS::Lambda::EventSourceMapping): BisectBatchOnFunctionError was removed from the template, but cdkd cannot tell'
          )
        )
      ).toHaveLength(1);
    });

    it('sends no BisectBatchOnFunctionError reset on a source that does not take it', async () => {
      await provider.update(
        'L',
        UUID,
        'AWS::Lambda::EventSourceMapping',
        { FunctionName: 'fn', EventSourceArn: SQS_ARN },
        { FunctionName: 'fn', EventSourceArn: SQS_ARN, BisectBatchOnFunctionError: true }
      );

      expect(getUpdateInput()['BisectBatchOnFunctionError']).toBeUndefined();
      const { getLogger } = await import('../../../src/utils/logger.js');
      expect(
        vi
          .mocked(getLogger().child('x').warn)
          .mock.calls.filter((c) => String(c[0]).includes('BisectBatchOnFunctionError'))
      ).toHaveLength(0);
    });

    it('warns and sends nothing when DocumentDBEventSourceConfig is removed', async () => {
      const { getLogger } = await import('../../../src/utils/logger.js');
      const warn = vi.mocked(getLogger().child('x').warn);
      const docdb = { FunctionName: 'fn', EventSourceArn: 'arn:aws:rds:us-east-1:123:cluster:c' };
      await provider.update('L', UUID, 'AWS::Lambda::EventSourceMapping', docdb, {
        ...docdb,
        DocumentDBEventSourceConfig: { DatabaseName: 'db', CollectionName: 'c' },
      });

      expect(getUpdateInput()['DocumentDBEventSourceConfig']).toBeUndefined();
      const lines = warn.mock.calls.map((c) => String(c[0]));
      expect(
        lines.filter((l) =>
          l.includes(
            'L (AWS::Lambda::EventSourceMapping): DocumentDBEventSourceConfig was removed from the template; the mapping keeps its current DocumentDB settings, as CloudFormation keeps them.'
          )
        )
      ).toHaveLength(1);
    });

    it('does not warn about DocumentDBEventSourceConfig while it is still declared', async () => {
      const { getLogger } = await import('../../../src/utils/logger.js');
      const warn = vi.mocked(getLogger().child('x').warn);
      const docdb = {
        FunctionName: 'fn',
        EventSourceArn: 'arn:aws:rds:us-east-1:123:cluster:c',
        DocumentDBEventSourceConfig: { DatabaseName: 'db' },
      };
      await provider.update('L', UUID, 'AWS::Lambda::EventSourceMapping', docdb, {
        ...docdb,
        BatchSize: 7,
      });

      expect(
        warn.mock.calls.filter((c) => String(c[0]).includes('DocumentDBEventSourceConfig'))
      ).toHaveLength(0);
    });
  });

  describe('EventSourceMappingArn attribute caching (issue #1190)', () => {
    const UUID = 'abcdef12-3456-7890-abcd-ef1234567890';
    const ARN = 'arn:aws:lambda:us-east-1:123456789012:event-source-mapping:' + UUID;

    it('create() caches EventSourceMappingArn under its CFn name so Fn::GetAtt resolves', async () => {
      mockSend.mockResolvedValue({ UUID, EventSourceMappingArn: ARN, State: 'Enabled' });

      const result = await provider.create('L', 'AWS::Lambda::EventSourceMapping', {
        FunctionName: 'fn',
        EventSourceArn: 'arn:aws:sqs:us-east-1:123:q',
      });

      // The physical id is the UUID (not ARN-shaped), so the ARN MUST be cached
      // under `EventSourceMappingArn` or the resolver's shape guard hard-fails.
      expect(result.physicalId).toBe(UUID);
      expect(result.attributes).toEqual({
        Id: UUID,
        EventSourceMappingArn: ARN,
      });
    });

    it('update() re-caches EventSourceMappingArn under its CFn name', async () => {
      mockSend.mockImplementation((cmd) => {
        if (cmd instanceof UpdateEventSourceMappingCommand) {
          return Promise.resolve({ UUID, EventSourceMappingArn: ARN });
        }
        return Promise.resolve({ UUID, State: 'Enabled' });
      });

      const result = await provider.update(
        'L',
        UUID,
        'AWS::Lambda::EventSourceMapping',
        { FunctionName: 'fn', EventSourceArn: 'arn:aws:sqs:us-east-1:123:q', BatchSize: 20 },
        { FunctionName: 'fn', EventSourceArn: 'arn:aws:sqs:us-east-1:123:q', BatchSize: 10 }
      );

      expect(result.physicalId).toBe(UUID);
      expect(result.attributes).toEqual({
        Id: UUID,
        EventSourceMappingArn: ARN,
      });
    });
  });
});
