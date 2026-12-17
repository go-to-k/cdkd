/**
 * go-to-k/cdkd#8448: a pipe's `SourceParameters` / `TargetParameters` read
 * back in the CFn shape. `DescribePipe` returns both in the `CreatePipe`
 * shape (measured us-east-1 2026-12-17); the only divergences are Kinesis
 * `StartingPositionTimestamp` (a `Date`) and `EcsTaskParameters`' camelCase
 * members, so the read must invert exactly what the create sends.
 */
import { describe, expect, it, vi } from 'vite-plus/test';

const mockSend = vi.hoisted(() => vi.fn());
vi.mock('@aws-sdk/client-pipes', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@aws-sdk/client-pipes')>()),
  PipesClient: function PipesClient() {
    return { send: mockSend, config: { region: async () => 'us-east-1' } };
  },
}));

import { PipesPipeProvider } from '../../../src/provisioning/providers/pipes-provider.js';
import {
  canonicalPipeTimestamps,
  createOnlySourceChanges,
  sourceParametersFromSdk,
  targetParametersFromSdk,
} from '../../../src/provisioning/providers/pipes/readback-params.js';
import {
  toSdkSourceParameters,
  toSdkTargetParameters,
} from '../../../src/provisioning/providers/pipes/shared.js';

const TYPE = 'AWS::Pipes::Pipe';

/** A CFn `EcsTaskParameters` holding every member the SDK spells differently. */
const CFN_ECS = {
  TaskDefinitionArn: 'arn:aws:ecs:us-east-1:000000000000:task-definition/t:1',
  LaunchType: 'FARGATE',
  NetworkConfiguration: {
    AwsvpcConfiguration: { Subnets: ['subnet-1'], SecurityGroups: ['sg-1'], AssignPublicIp: 'DISABLED' },
  },
  CapacityProviderStrategy: [{ CapacityProvider: 'FARGATE', Weight: 1, Base: 0 }],
  PlacementConstraints: [{ Type: 'memberOf', Expression: 'attribute:x == y' }],
  PlacementStrategy: [{ Type: 'spread', Field: 'attribute:ecs.availability-zone' }],
  Overrides: {
    Cpu: '256',
    ContainerOverrides: [
      {
        Name: 'c',
        Environment: [{ Name: 'K', Value: 'V' }],
        EnvironmentFiles: [{ Type: 's3', Value: 'arn:aws:s3:::b/f.env' }],
        ResourceRequirements: [{ Type: 'GPU', Value: '1' }],
      },
    ],
    EphemeralStorage: { SizeInGiB: 21 },
    InferenceAcceleratorOverrides: [{ DeviceName: 'd', DeviceType: 'eia2.medium' }],
  },
  Tags: [{ Key: 'k', Value: 'v' }],
};

describe('the read inverts what the create sends (go-to-k/cdkd#8448)', () => {
  it('EcsTaskParameters: every renamed member comes back in the CFn spelling', () => {
    const cfn = { InputTemplate: 't', EcsTaskParameters: CFN_ECS };
    const sdk = toSdkTargetParameters(structuredClone(cfn));
    // The SDK shape really differs, so the round trip is not vacuous.
    expect(JSON.stringify(sdk)).toContain('awsvpcConfiguration');
    expect(JSON.stringify(sdk)).toContain('sizeInGiB');
    expect(targetParametersFromSdk(sdk)).toEqual(cfn);
  });

  it('a target block without EcsTaskParameters, and an empty one, read as AWS returns them', () => {
    const sqs = { SqsQueueParameters: { MessageGroupId: 'g' }, InputTemplate: 'x' };
    expect(targetParametersFromSdk(toSdkTargetParameters(sqs))).toEqual(sqs);
    expect(targetParametersFromSdk({})).toEqual({});
    expect(targetParametersFromSdk(undefined)).toBeUndefined();
  });

  it('SourceParameters: a Kinesis starting timestamp reads as its ISO string, the rest verbatim', () => {
    const cfn = {
      FilterCriteria: { Filters: [{ Pattern: '{ "body" : [ "a" ] }' }] },
      KinesisStreamParameters: {
        BatchSize: 10,
        StartingPosition: 'AT_TIMESTAMP',
        StartingPositionTimestamp: '2026-12-01T00:00:00.000Z',
      },
    };
    expect(sourceParametersFromSdk(toSdkSourceParameters(structuredClone(cfn)))).toEqual(cfn);
    expect(sourceParametersFromSdk(undefined)).toBeUndefined();
  });
});

describe('canonicalPipeTimestamps (go-to-k/cdkd#8448)', () => {
  const bag = (value: unknown) => ({
    SourceParameters: { KinesisStreamParameters: { StartingPosition: 'AT_TIMESTAMP', StartingPositionTimestamp: value } },
  });
  const read = (b: Record<string, unknown>) =>
    ((b['SourceParameters'] as Record<string, unknown>)['KinesisStreamParameters'] as Record<string, unknown>)[
      'StartingPositionTimestamp'
    ];

  it.each([
    ['2026-12-01T00:00:00Z', '2026-12-01T00:00:00.000Z'],
    ['2026-12-01T09:00:00+09:00', '2026-12-01T00:00:00.000Z'],
    // An offset-less value is UTC, as the create sends it (#5311).
    ['2026-12-01T00:00:00', '2026-12-01T00:00:00.000Z'],
  ])('%s compares as %s', (input, iso) => {
    expect(read(canonicalPipeTimestamps(bag(input)))).toBe(iso);
  });

  it('returns the bag by identity when nothing applies, and never mutates it', () => {
    const iso = bag('2026-12-01T00:00:00.000Z');
    expect(canonicalPipeTimestamps(iso)).toBe(iso);
    const garbage = bag('not a time');
    expect(canonicalPipeTimestamps(garbage)).toBe(garbage);
    const none = { SourceParameters: { SqsQueueParameters: { BatchSize: 1 } } };
    expect(canonicalPipeTimestamps(none)).toBe(none);
    const input = bag('2026-12-01T00:00:00Z');
    const copy = structuredClone(input);
    canonicalPipeTimestamps(input);
    expect(input).toEqual(copy);
  });

  it('is the provider drift and unsettled canonicalizer', () => {
    const provider = new PipesPipeProvider();
    expect(read(provider.canonicalizeDriftProperties(TYPE, bag('2026-12-01T00:00:00Z')))).toBe(
      '2026-12-01T00:00:00.000Z'
    );
    expect(read(provider.canonicalizeUnsettledProperties(TYPE, bag('2026-12-01T00:00:00Z')))).toBe(
      '2026-12-01T00:00:00.000Z'
    );
  });
});

describe('readCurrentState (go-to-k/cdkd#8448)', () => {
  const describe_ = (extra: Record<string, unknown>) => ({
    Name: 'p',
    Arn: 'arn:aws:pipes:us-east-1:000000000000:pipe/p',
    Source: 's',
    Target: 't',
    RoleArn: 'r',
    ...extra,
  });

  it('reports both blocks as DescribePipe returned them (measured: SQS source defaults, SQS target {})', async () => {
    mockSend.mockReset().mockResolvedValue(
      describe_({
        SourceParameters: { SqsQueueParameters: { BatchSize: 10 } },
        TargetParameters: {},
      })
    );
    const read = (await new PipesPipeProvider().readCurrentState('p', 'P', TYPE)) as Record<string, unknown>;
    expect(read['SourceParameters']).toEqual({ SqsQueueParameters: { BatchSize: 10 } });
    expect(read['TargetParameters']).toEqual({});
  });

  it('declares no unknown path, so a declared member is compared', () => {
    expect('getDriftUnknownPaths' in new PipesPipeProvider()).toBe(false);
  });

  it('leaves a block out when DescribePipe returns none', async () => {
    mockSend.mockReset().mockResolvedValue(describe_({}));
    const read = (await new PipesPipeProvider().readCurrentState('p', 'P', TYPE)) as Record<string, unknown>;
    expect(Object.hasOwn(read, 'SourceParameters')).toBe(false);
    expect(Object.hasOwn(read, 'TargetParameters')).toBe(false);
  });
});

describe('createOnlySourceChanges (go-to-k/cdkd#8448 review)', () => {
  it('names each create-only member whose value moved, and no updatable one', () => {
    expect(
      createOnlySourceChanges(
        { KinesisStreamParameters: { StartingPosition: 'LATEST', BatchSize: 1 } },
        { KinesisStreamParameters: { StartingPosition: 'TRIM_HORIZON', BatchSize: 9 } }
      )
    ).toEqual(['SourceParameters.KinesisStreamParameters.StartingPosition']);
    expect(
      createOnlySourceChanges(
        { RabbitMQBrokerParameters: { QueueName: 'q', VirtualHost: 'v', BatchSize: 1 } },
        { RabbitMQBrokerParameters: { QueueName: 'r', VirtualHost: 'w', BatchSize: 1 } }
      )
    ).toEqual([
      'SourceParameters.RabbitMQBrokerParameters.QueueName',
      'SourceParameters.RabbitMQBrokerParameters.VirtualHost',
    ]);
  });

  it('reads one instant, a reordered string list and an undeclared member as no change', () => {
    expect(
      createOnlySourceChanges(
        { KinesisStreamParameters: { StartingPosition: 'AT_TIMESTAMP', StartingPositionTimestamp: '2026-12-01T00:00:00Z' } },
        { KinesisStreamParameters: { StartingPosition: 'AT_TIMESTAMP', StartingPositionTimestamp: '2026-12-01T00:00:00.000Z' } }
      )
    ).toEqual([]);
    expect(
      createOnlySourceChanges(
        { SelfManagedKafkaParameters: { AdditionalBootstrapServers: ['b', 'a'] } },
        { SelfManagedKafkaParameters: { AdditionalBootstrapServers: ['a', 'b'], ConsumerGroupID: 'g' } }
      )
    ).toEqual([]);
    expect(createOnlySourceChanges(undefined, { SqsQueueParameters: { BatchSize: 1 } })).toEqual([]);
  });
});

describe('the create-only refusal is a drift revert only (go-to-k/cdkd#8448 review)', () => {
  const previous = {
    Name: 'p',
    Source: 'arn:aws:kinesis:us-east-1:000000000000:stream/s',
    Target: 't',
    RoleArn: 'r',
    SourceParameters: { KinesisStreamParameters: { StartingPosition: 'TRIM_HORIZON', BatchSize: 1 } },
  };
  const desired = {
    ...previous,
    SourceParameters: { KinesisStreamParameters: { StartingPosition: 'LATEST', BatchSize: 2 } },
  };
  const serve = () =>
    mockSend.mockReset().mockImplementation(async (cmd: { constructor: { name: string } }) =>
      cmd.constructor.name === 'UpdatePipeCommand'
        ? { LastModifiedTime: new Date(2_000) }
        : {
            Name: 'p',
            Arn: 'arn:aws:pipes:us-east-1:000000000000:pipe/p',
            CurrentState: 'RUNNING',
            LastModifiedTime: new Date(3_000),
          }
    );
  const updates = () =>
    mockSend.mock.calls.filter(([cmd]) => cmd.constructor.name === 'UpdatePipeCommand');
  const provider = () => new PipesPipeProvider({ sleep: async () => undefined });

  it('a drift revert refuses before any write', async () => {
    serve();
    await expect(
      provider().update('P', 'p', TYPE, desired, previous, { desiredFromAwsReadback: true })
    ).rejects.toThrow(/SourceParameters\.KinesisStreamParameters\.StartingPosition is create-only/);
    expect(updates()).toEqual([]);
  });

  it.each([
    ['a deploy', {}],
    ['a rollback replay', { replayingState: true }],
  ])('%s sends the update as before', async (_label, context) => {
    serve();
    await provider().update('P', 'p', TYPE, desired, previous, context);
    expect(updates()).toHaveLength(1);
  });
});
