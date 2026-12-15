import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';
import {
  CreateTableCommand,
  DeleteTableCommand,
  DescribeTableCommand,
  ResourceInUseException,
  ResourceNotFoundException,
  UpdateTableCommand,
  UpdateTimeToLiveCommand,
} from '@aws-sdk/client-dynamodb';

const { mockSend, regionalSend, mockAutoScalingSend, warnSpy } = vi.hoisted(() => ({
  mockSend: vi.fn(),
  regionalSend: vi.fn(),
  mockAutoScalingSend: vi.fn(),
  warnSpy: vi.fn(),
}));

vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({
    dynamoDB: { send: mockSend, config: { region: () => Promise.resolve('us-east-1') } },
  }),
}));

// Issue #4639: `CreateTable` goes through a dedicated client built in the
// shared client's region. Route that one to the shared double, so `mockSend`
// still sees every call. Any other region is a dropped replica's own table
// (go-to-k/cdkd#5581 reads it there): `regionalSend`, which reads it gone, so
// no case reaches real AWS.
vi.mock('@aws-sdk/client-dynamodb', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@aws-sdk/client-dynamodb')>();
  const { getAwsClients } = await import('../../../src/utils/aws-clients.js');
  return {
    ...actual,
    DynamoDBClient: vi.fn((cfg: { region?: string } | undefined) =>
      cfg?.region === 'us-east-1'
        ? getAwsClients().dynamoDB
        : { send: regionalSend, config: { region: () => Promise.resolve(cfg?.region ?? '') } }
    ),
  };
});
vi.mock('@aws-sdk/client-application-auto-scaling', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@aws-sdk/client-application-auto-scaling')>();
  return {
    ...actual,
    ApplicationAutoScalingClient: vi.fn(() => ({ send: mockAutoScalingSend })),
  };
});

vi.mock('../../../src/utils/logger.js', () => {
  const childLogger = {
    debug: vi.fn(),
    info: vi.fn(),
    warn: warnSpy,
    error: vi.fn(),
    child: vi.fn(function (this: unknown) { return this; }),
  };
  return {
    getLogger: () => ({
      child: () => childLogger,
      debug: vi.fn(),
      info: vi.fn(),
      warn: warnSpy,
      error: vi.fn(),
    }),
  };
});

import { DynamoDBGlobalTableProvider } from '../../../src/provisioning/providers/dynamodb-globaltable-provider.js';
import { createdBeforeFailure } from '../../../src/provisioning/auxiliary-failure.js';
import {
  CreatedResourceSink,
  collectCreatedResources,
} from '../../../src/provisioning/created-resource-sink.js';
import { withResourceDeadline } from '../../../src/deployment/resource-deadline.js';
import { setPasteableAwsProfile } from '../../../src/utils/pasteable-aws-profile.js';

const RESOURCE_TYPE = 'AWS::DynamoDB::GlobalTable';

describe('DynamoDBGlobalTableProvider partial-create cleanup (Issue #376-class)', () => {
  let provider: DynamoDBGlobalTableProvider;

  beforeEach(() => {
    mockSend.mockReset();
    warnSpy.mockReset();
    regionalSend.mockReset();
    regionalSend.mockRejectedValue(
      new ResourceNotFoundException({ message: 'Requested resource not found', $metadata: {} })
    );
    mockAutoScalingSend.mockReset();
    mockAutoScalingSend.mockResolvedValue({ ScalableTargets: [] });
    provider = new DynamoDBGlobalTableProvider();
  });

  const baseProps = {
    TableName: 'my-test-table-xxx',
    KeySchema: [{ AttributeName: 'pk', KeyType: 'HASH' }],
    AttributeDefinitions: [{ AttributeName: 'pk', AttributeType: 'S' }],
    BillingMode: 'PAY_PER_REQUEST',
    Replicas: [{ Region: 'us-east-1' }],
  };

  describe.each([
    { layout: 'without vector indexes', vectorIndexes: undefined },
    {
      layout: 'with a vector index',
      vectorIndexes: [
        {
          IndexName: 'embedding-index',
          VectorAttribute: { AttributeName: 'embedding' },
          Dimensions: 3,
          DistanceFunction: 'COSINE',
          Projection: { ProjectionType: 'KEYS_ONLY' },
        },
      ],
    },
  ])('cleanup $layout', ({ vectorIndexes }) => {
    it.each([
      { scenario: 'retries cleanup for the same table', outcome: 'retry' },
      { scenario: 'leaves the record when there is no cleanup budget', outcome: 'no budget' },
      {
        scenario: 'leaves the record when a replacement table has the same name',
        outcome: 'replaced',
      },
    ])('$scenario after a cleanup DeleteTable tag conflict', async ({ outcome }) => {
      const logicalId = 'MyTable';
      let deletes = 0;
      let describesAfterRefusal = 0;
      let refusedAt = Infinity;
      let ttlAttempted = false;
      mockSend.mockImplementation(async (command: unknown) => {
        if (command instanceof CreateTableCommand) {
          return { TableDescription: { TableId: 'tid-original' } };
        }
        if (command instanceof DescribeTableCommand) {
          if (deletes === 1) describesAfterRefusal += 1;
          return {
            Table: {
              TableName: baseProps.TableName,
              TableArn: 'arn:aws:dynamodb:us-east-1:123:table/my-test-table-xxx',
              TableStatus: 'ACTIVE',
              TableId:
                outcome === 'replaced' && Date.now() > refusedAt ? 'tid-replacement' : 'tid-original',
              VectorIndexes: vectorIndexes?.map(({ IndexName }) => ({
                IndexName,
                IndexStatus: 'ACTIVE',
              })),
            },
          };
        }
        if (command instanceof UpdateTimeToLiveCommand) {
          ttlAttempted = true;
          throw Object.assign(new Error('TTL setup failed'), { name: 'AccessDeniedException' });
        }
        if (command instanceof DeleteTableCommand && ++deletes === 1) {
          refusedAt = Date.now();
          throw new ResourceInUseException({
            message:
              'Attempt to change a resource which is still in use: Table tags are being updated: example',
            $metadata: {},
          });
        }
        return {};
      });

      vi.useFakeTimers();
      try {
        const sink = new CreatedResourceSink(logicalId, RESOURCE_TYPE);
        const creation = collectCreatedResources(sink, () =>
          withResourceDeadline(async () => {
            try {
              await provider.create(logicalId, RESOURCE_TYPE, {
                ...baseProps,
                ...(vectorIndexes && { VectorIndexes: vectorIndexes }),
                TimeToLiveSpecification: { Enabled: true, AttributeName: 'ttl' },
              });
            } catch (error) {
              return error;
            }
            throw new Error('create() did not throw');
          }, {
            warnAfterMs: 30_000,
            timeoutMs: outcome === 'no budget' ? 60_000 : 360_000,
            onTimeout: () => new Error('deadline'),
          })
        );
        await vi.runAllTimersAsync();
        const error = await creation;

        expect(ttlAttempted).toBe(true);
        expect(deletes).toBe(outcome === 'retry' ? 2 : 1);
        if (outcome !== 'no budget') expect(describesAfterRefusal).toBeGreaterThan(0);
        if (outcome === 'retry') {
          expect(sink.report).toBeUndefined();
          expect(createdBeforeFailure(error, logicalId, RESOURCE_TYPE)).toBeUndefined();
        } else {
          expect(sink.report).toEqual({
            physicalId: baseProps.TableName,
            createdResourceIdentity: 'tid-original',
          });
          expect(createdBeforeFailure(error, logicalId, RESOURCE_TYPE)).toBe(baseProps.TableName);
        }
      } finally {
        vi.useRealTimers();
      }
    });
  });

  it('issues DeleteTableCommand when waitForTableActive fails after CreateTable succeeded', async () => {
    // CreateTable succeeds → DescribeTable returns a non-ACTIVE / non-CREATING
    // status that throws inside waitForTableActive → cleanup must DeleteTable.
    mockSend.mockResolvedValueOnce({}); // CreateTable
    mockSend.mockResolvedValueOnce({
      Table: { TableName: 'my-test-table-xxx', TableStatus: 'CREATE_FAILED' },
    }); // waitForTableActive -> unexpected status
    mockSend.mockResolvedValueOnce({}); // DeleteTable cleanup

    await expect(provider.create('MyTable', RESOURCE_TYPE, baseProps)).rejects.toThrow(
      'Failed to create DynamoDB GlobalTable'
    );

    const names = mockSend.mock.calls.map((c) => c[0].constructor.name);
    expect(names[0]).toBe('CreateTableCommand');
    expect(names).toContain('DeleteTableCommand');
    const deleteCall = mockSend.mock.calls.find(
      (c) => c[0] instanceof DeleteTableCommand
    );
    expect(deleteCall?.[0].input).toEqual({ TableName: 'my-test-table-xxx' });
  });

  it('does NOT issue DeleteTableCommand when CreateTable itself fails', async () => {
    // CreateTable rejects on the first call → AWS never committed the
    // table, so the cleanup path must be skipped (an unconditional Delete
    // would just produce a misleading NotFoundException).
    mockSend.mockRejectedValueOnce(new Error('CreateTable boom'));

    await expect(provider.create('MyTable', RESOURCE_TYPE, baseProps)).rejects.toThrow(
      'Failed to create DynamoDB GlobalTable'
    );

    const names = mockSend.mock.calls.map((c) => c[0].constructor.name);
    expect(names).toEqual(['CreateTableCommand']);
    expect(names).not.toContain('DeleteTableCommand');
  });

  it('original error propagates with a recovery-command WARN when cleanup itself fails', async () => {
    // CreateTable succeeds → waitForTableActive fails → DeleteTable cleanup
    // ALSO fails. Original wiring error must still propagate, with a WARN
    // line carrying the `aws dynamodb delete-table` recovery hint so the
    // user can clean up the orphaned AWS-side table by hand.
    mockSend.mockResolvedValueOnce({}); // CreateTable
    mockSend.mockResolvedValueOnce({
      Table: { TableName: 'my-test-table-xxx', TableStatus: 'CREATE_FAILED' },
    });
    mockSend.mockRejectedValueOnce(new Error('cleanup boom')); // DeleteTable cleanup fails

    await expect(provider.create('MyTable', RESOURCE_TYPE, baseProps)).rejects.toThrow(
      /Failed to create DynamoDB GlobalTable/
    );

    // Ensure the recovery-hint WARN fired (one of the warn calls' first
    // arg must contain the recovery-command substring).
    const warned = warnSpy.mock.calls.map((c) => String(c[0])).join('\n');
    expect(warned).toContain('aws dynamodb delete-table');
    expect(warned).toContain('my-test-table-xxx');
  });

  it('cleanup also fires when replica add (UpdateTable) fails post-create', async () => {
    // CreateTable succeeds → waitForTableActive succeeds → UpdateTable
    // for the second replica throws → cleanup runs DeleteTable.
    mockSend.mockResolvedValueOnce({}); // CreateTable
    mockSend.mockResolvedValueOnce({
      Table: { TableName: 'my-test-table-xxx', TableStatus: 'ACTIVE', TableArn: 'a' },
    }); // waitForTableActive
    mockSend.mockRejectedValueOnce(new Error('UpdateTable replica boom'));
    mockSend.mockResolvedValueOnce({}); // DeleteTable cleanup

    await expect(
      provider.create('MyTable', RESOURCE_TYPE, {
        ...baseProps,
        StreamSpecification: { StreamViewType: 'NEW_AND_OLD_IMAGES' },
        Replicas: [{ Region: 'us-east-1' }, { Region: 'eu-west-1' }],
      })
    ).rejects.toThrow('Failed to create DynamoDB GlobalTable');

    const names = mockSend.mock.calls.map((c) => c[0].constructor.name);
    expect(names).toContain('DeleteTableCommand');
  });

  it('drops non-local replicas before DeleteTable when cleanup runs on a multi-replica table (PR #388 review blocker fix)', async () => {
    // Pre-fix: cleanup issued a bare DeleteTable, which AWS rejects
    // on a multi-replica table — orphaning the just-added replica
    // with no cdkd state record. Post-fix: cleanup mirrors delete():
    // DescribeTable → per-region Delete ReplicaUpdates → DeleteTable.
    mockSend.mockResolvedValueOnce({}); // CreateTable
    mockSend.mockResolvedValueOnce({
      Table: { TableName: 'my-test-table-xxx', TableStatus: 'ACTIVE', TableArn: 'a' },
    }); // waitForTableActive
    // addReplica eu-west-1 -> UpdateTable Create -> wait Active happens
    // serially. Simulate the FIRST addReplica succeeds, then the
    // SECOND throws. The test queues:
    //   3. UpdateTable Create eu-west-1 -> ok
    //   4. DescribeTable for waitForReplicaActive eu-west-1 -> ACTIVE
    //   5. UpdateTable Create ap-south-1 -> throw (wiring failure)
    mockSend.mockResolvedValueOnce({}); // UpdateTable Create eu-west-1
    mockSend.mockResolvedValueOnce({
      Table: { Replicas: [{ RegionName: 'eu-west-1', ReplicaStatus: 'ACTIVE' }] },
    });
    mockSend.mockRejectedValueOnce(new Error('UpdateTable replica ap-south-1 boom'));
    // Cleanup path:
    //   6. DescribeTable -> Replicas[eu-west-1] (the one that partially
    //      succeeded; ap-south-1 didn't because its Create threw)
    //   7. UpdateTable Delete eu-west-1 -> ok
    //   8. waitForReplicaGone DescribeTable -> RNF (replica gone)
    //   9. DeleteTable -> ok
    mockSend.mockResolvedValueOnce({
      Table: { Replicas: [{ RegionName: 'eu-west-1' }] },
    });
    mockSend.mockResolvedValueOnce({}); // UpdateTable Delete eu-west-1
    const rnf = new (ResourceNotFoundException as new (args: {
      message: string;
      $metadata: Record<string, unknown>;
    }) => ResourceNotFoundException)({
      message: 'gone',
      $metadata: {},
    });
    mockSend.mockRejectedValueOnce(rnf); // waitForReplicaGone -> RNF returns
    mockSend.mockResolvedValueOnce({}); // DeleteTable

    await expect(
      provider.create('MyTable', RESOURCE_TYPE, {
        ...baseProps,
        StreamSpecification: { StreamViewType: 'NEW_AND_OLD_IMAGES' },
        Replicas: [
          { Region: 'us-east-1' },
          { Region: 'eu-west-1' },
          { Region: 'ap-south-1' },
        ],
      })
    ).rejects.toThrow('Failed to create DynamoDB GlobalTable');

    const names = mockSend.mock.calls.map((c) => c[0].constructor.name);
    // Cleanup must issue a Delete ReplicaUpdates for eu-west-1 BEFORE
    // the final DeleteTable.
    const cleanupDelete = mockSend.mock.calls.find(
      (c) =>
        c[0] instanceof UpdateTableCommand &&
        (c[0].input.ReplicaUpdates?.[0] as { Delete?: { RegionName: string } })?.Delete
          ?.RegionName === 'eu-west-1'
    );
    expect(cleanupDelete).toBeDefined();
    expect(names).toContain('DeleteTableCommand');
    // Order: every UpdateTable(Delete) happens BEFORE the final
    // DeleteTable. Find the last UpdateTable(Delete) and assert it
    // precedes the DeleteTable index.
    const lastReplicaDelete = mockSend.mock.calls.findLastIndex(
      (c) =>
        c[0] instanceof UpdateTableCommand &&
        ((c[0].input.ReplicaUpdates?.[0] as { Delete?: { RegionName: string } })?.Delete
          ?.RegionName ?? '') !== ''
    );
    const finalDelete = mockSend.mock.calls.findIndex((c) => c[0] instanceof DeleteTableCommand);
    expect(lastReplicaDelete).toBeGreaterThan(-1);
    expect(finalDelete).toBeGreaterThan(lastReplicaDelete);
  });

  it("deregisters the dropped replica's leftover scalable targets in its region after the drop (go-to-k/cdkd#5581)", async () => {
    // Same shape as the case above: eu-west-1 was added, ap-south-1's add
    // failed, and the cleanup drops eu-west-1. DynamoDB registered targets for
    // the eu-west-1 replica table when it was added; they outlive the drop.
    mockSend.mockResolvedValueOnce({}); // CreateTable
    mockSend.mockResolvedValueOnce({
      Table: { TableName: 'my-test-table-xxx', TableStatus: 'ACTIVE', TableArn: 'a' },
    });
    mockSend.mockResolvedValueOnce({}); // UpdateTable Create eu-west-1
    mockSend.mockResolvedValueOnce({
      Table: { Replicas: [{ RegionName: 'eu-west-1', ReplicaStatus: 'ACTIVE' }] },
    });
    mockSend.mockRejectedValueOnce(new Error('UpdateTable replica ap-south-1 boom'));
    mockSend.mockResolvedValueOnce({ Table: { Replicas: [{ RegionName: 'eu-west-1' }] } });
    mockSend.mockResolvedValueOnce({}); // UpdateTable Delete eu-west-1
    mockSend.mockRejectedValueOnce(
      new ResourceNotFoundException({ message: 'gone', $metadata: {} })
    ); // waitForReplicaGone
    mockSend.mockResolvedValueOnce({}); // DeleteTable
    mockAutoScalingSend.mockImplementation(async (command: { constructor: { name: string } }) =>
      command.constructor.name === 'DescribeScalableTargetsCommand'
        ? {
            ScalableTargets: [
              {
                ResourceId: 'table/my-test-table-xxx',
                ScalableDimension: 'dynamodb:table:WriteCapacityUnits',
              },
            ],
          }
        : {}
    );

    await expect(
      provider.create('MyTable', RESOURCE_TYPE, {
        ...baseProps,
        StreamSpecification: { StreamViewType: 'NEW_AND_OLD_IMAGES' },
        Replicas: [{ Region: 'us-east-1' }, { Region: 'eu-west-1' }, { Region: 'ap-south-1' }],
      })
    ).rejects.toThrow('Failed to create DynamoDB GlobalTable');

    const deregisterIdx = mockAutoScalingSend.mock.calls.findIndex(
      (c) => c[0].constructor.name === 'DeregisterScalableTargetCommand'
    );
    expect(deregisterIdx).toBeGreaterThan(-1);
    expect(mockAutoScalingSend.mock.calls[deregisterIdx]![0].input).toEqual({
      ServiceNamespace: 'dynamodb',
      ResourceId: 'table/my-test-table-xxx',
      ScalableDimension: 'dynamodb:table:WriteCapacityUnits',
    });
    const dropIdx = mockSend.mock.calls.findIndex(
      (c) =>
        c[0] instanceof UpdateTableCommand &&
        (c[0].input.ReplicaUpdates?.[0] as { Delete?: unknown } | undefined)?.Delete !== undefined
    );
    expect(mockAutoScalingSend.mock.invocationCallOrder[deregisterIdx]).toBeGreaterThan(
      mockSend.mock.invocationCallOrder[dropIdx]!
    );
    // The replica's own table was read in ITS region before anything went.
    expect(regionalSend).toHaveBeenCalledTimes(1);
  });

  it('replica-drop cleanup-itself-fails: original wiring error propagates AND recovery WARN fires (Issue #389 item #4)', async () => {
    // CreateTable succeeds → waitForTableActive succeeds → the
    // SECOND addReplica fails (so the FIRST replica was actually
    // added). The cleanup path then runs DescribeTable + per-region
    // `UpdateTable(Delete)` + DeleteTable. The replica-drop
    // `UpdateTable(Delete)` itself ALSO throws — cdkd must log a
    // per-region recovery-command WARN but the ORIGINAL wiring
    // error (the failed addReplica) must still propagate to the
    // caller. The deploy engine then surfaces the partial-create
    // failure to the user, while the user sees the WARN explaining
    // how to clean up the orphaned cross-region replica by hand.
    mockSend.mockResolvedValueOnce({}); // CreateTable
    mockSend.mockResolvedValueOnce({
      Table: { TableName: 'my-test-table-xxx', TableStatus: 'ACTIVE', TableArn: 'a' },
    }); // waitForTableActive
    // First replica add eu-west-1 succeeds.
    mockSend.mockResolvedValueOnce({}); // UpdateTable Create eu-west-1
    mockSend.mockResolvedValueOnce({
      Table: { Replicas: [{ RegionName: 'eu-west-1', ReplicaStatus: 'ACTIVE' }] },
    }); // waitForReplicaActive eu-west-1
    // Second replica add ap-south-1 throws — the WIRING failure cdkd
    // must surface to the caller.
    const wiringError = new Error('UpdateTable replica ap-south-1 boom');
    mockSend.mockRejectedValueOnce(wiringError);
    // Cleanup path: DescribeTable reports the surviving eu-west-1
    // replica; the cleanup's per-region `UpdateTable(Delete)` THROWS.
    mockSend.mockResolvedValueOnce({
      Table: { Replicas: [{ RegionName: 'eu-west-1' }] },
    });
    mockSend.mockRejectedValueOnce(new Error('cleanup delete-replica boom'));
    // The cleanup falls through to DeleteTable regardless (best-effort
    // — AWS may have already dropped the replica even though the
    // SDK call surface failed). DeleteTable also throws.
    mockSend.mockRejectedValueOnce(new Error('cleanup delete-table boom'));

    await expect(
      provider.create('MyTable', RESOURCE_TYPE, {
        ...baseProps,
        StreamSpecification: { StreamViewType: 'NEW_AND_OLD_IMAGES' },
        Replicas: [
          { Region: 'us-east-1' },
          { Region: 'eu-west-1' },
          { Region: 'ap-south-1' },
        ],
      })
    ).rejects.toThrow(/UpdateTable replica ap-south-1 boom/);

    // Per-region recovery WARN names the offending replica region
    // AND includes the exact `aws dynamodb update-table --replica-updates`
    // command for manual cleanup.
    const warns = warnSpy.mock.calls.map((c) => String(c[0])).join('\n');
    expect(warns).toContain('eu-west-1');
    expect(warns).toContain('update-table');
    expect(warns).toContain('--replica-updates');
    // And the outer DeleteTable cleanup-failed WARN fires too with
    // the `aws dynamodb delete-table` recovery hint.
    expect(warns).toContain('aws dynamodb delete-table');
  });

  it.each([
    [undefined, 'aws dynamodb'],
    ['prod', 'aws --profile prod dynamodb'],
  ])(
    'the cleanup warnings print pasteable commands (profile %s, go-to-k/cdkd#3959)',
    async (profile, head) => {
      setPasteableAwsProfile(profile);
      try {
        mockSend.mockResolvedValueOnce({}); // CreateTable
        mockSend.mockResolvedValueOnce({
          Table: { TableName: 'my-test-table-xxx', TableStatus: 'ACTIVE', TableArn: 'a' },
        });
        mockSend.mockResolvedValueOnce({}); // UpdateTable Create eu-west-1
        mockSend.mockResolvedValueOnce({
          Table: { Replicas: [{ RegionName: 'eu-west-1', ReplicaStatus: 'ACTIVE' }] },
        });
        mockSend.mockRejectedValueOnce(new Error('replica boom'));
        mockSend.mockResolvedValueOnce({ Table: { Replicas: [{ RegionName: 'eu-west-1' }] } });
        mockSend.mockRejectedValueOnce(new Error('cleanup delete-replica boom'));
        mockSend.mockRejectedValueOnce(new Error('cleanup delete-table boom'));

        await expect(
          provider.create('MyTable', RESOURCE_TYPE, {
            ...baseProps,
            StreamSpecification: { StreamViewType: 'NEW_AND_OLD_IMAGES' },
            Replicas: [{ Region: 'us-east-1' }, { Region: 'eu-west-1' }, { Region: 'ap-south-1' }],
          })
        ).rejects.toThrow(/replica boom/);

        const warns = warnSpy.mock.calls.map((c) => String(c[0])).join('\n');
        expect(warns).toContain(
          `Run: ${head} update-table --table-name my-test-table-xxx ` +
            `--replica-updates 'Delete={RegionName='eu-west-1'}' --region us-east-1`
        );
        expect(warns).toContain(
          `To remove the orphaned AWS-side table, run: ${head} delete-table --table-name my-test-table-xxx`
        );
      } finally {
        setPasteableAwsProfile(undefined);
      }
    }
  );

  describe('go-to-k/cdkd#5615: the write targets a replica needs', () => {
    const SCALING = {
      MinCapacity: 1,
      MaxCapacity: 5,
      TargetTrackingScalingPolicyConfiguration: { TargetValue: 70 },
    };
    const provisioned = {
      ...baseProps,
      BillingMode: 'PROVISIONED',
      StreamSpecification: { StreamViewType: 'NEW_AND_OLD_IMAGES' },
      AttributeDefinitions: [
        { AttributeName: 'pk', AttributeType: 'S' },
        { AttributeName: 'g', AttributeType: 'S' },
      ],
      WriteProvisionedThroughputSettings: { WriteCapacityAutoScalingSettings: SCALING },
      GlobalSecondaryIndexes: [
        {
          IndexName: 'gsi1',
          KeySchema: [{ AttributeName: 'g', KeyType: 'HASH' }],
          Projection: { ProjectionType: 'KEYS_ONLY' },
          WriteProvisionedThroughputSettings: { WriteCapacityAutoScalingSettings: SCALING },
        },
      ],
    };
    const replicas = [
      { Region: 'us-east-1', ReadProvisionedThroughputSettings: { ReadCapacityUnits: 3 } },
      {
        Region: 'eu-west-1',
        ReadProvisionedThroughputSettings: { ReadCapacityAutoScalingSettings: SCALING },
      },
    ];
    let order: string[];
    let failReplicaCreate: boolean;
    let replicaLive: boolean;

    const scalingLabel = (input: Record<string, unknown>): string =>
      `${String(input['ResourceId']).includes('/index/') ? 'index' : 'table'}:${String(input['ScalableDimension']).split(':')[2]}`;

    beforeEach(() => {
      order = [];
      failReplicaCreate = false;
      replicaLive = false;
      mockSend.mockImplementation((command: { constructor: { name: string }; input: Record<string, unknown> }) => {
        const name = command.constructor.name;
        if (name === 'UpdateTableCommand') {
          const entry = (command.input['ReplicaUpdates'] as Array<Record<string, unknown>>)[0]!;
          if (entry['Create']) {
            order.push('ReplicaCreate');
            if (failReplicaCreate) return Promise.reject(new Error('replica boom'));
            replicaLive = true;
          }
          return Promise.resolve({});
        }
        if (name === 'DeleteTableCommand') order.push('DeleteTable');
        if (name === 'DescribeTableCommand') {
          return Promise.resolve({
            Table: {
              TableName: 'my-test-table-xxx',
              TableStatus: 'ACTIVE',
              TableArn: 'a',
              Replicas: replicaLive ? [{ RegionName: 'eu-west-1', ReplicaStatus: 'ACTIVE' }] : [],
            },
          });
        }
        return Promise.resolve({});
      });
      mockAutoScalingSend.mockImplementation(
        (command: { constructor: { name: string }; input: Record<string, unknown> }) => {
          const name = command.constructor.name;
          if (name.startsWith('Register')) order.push(`Register ${scalingLabel(command.input)}`);
          if (name.startsWith('Put')) order.push(`Policy ${scalingLabel(command.input)}`);
          if (name.startsWith('Deregister')) order.push(`Deregister ${scalingLabel(command.input)}`);
          return Promise.resolve({ ScalableTargets: [] });
        }
      );
    });

    const atFirst = (label: string): number => order.indexOf(label);

    it('registers the table and index write targets, policies included, before a replica', async () => {
      await provider.create('MyTable', RESOURCE_TYPE, { ...provisioned, Replicas: replicas });
      const replica = atFirst('ReplicaCreate');
      for (const label of [
        'Register table:WriteCapacityUnits',
        'Policy table:WriteCapacityUnits',
        'Register index:WriteCapacityUnits',
        'Policy index:WriteCapacityUnits',
      ]) {
        expect(atFirst(label)).toBeGreaterThanOrEqual(0);
        expect(atFirst(label)).toBeLessThan(replica);
      }
    });

    it('registers each write target once, and a replica read target after the replica', async () => {
      await provider.create('MyTable', RESOURCE_TYPE, { ...provisioned, Replicas: replicas });
      expect(order.filter((o) => o === 'Register table:WriteCapacityUnits')).toHaveLength(1);
      expect(order.filter((o) => o === 'Register index:WriteCapacityUnits')).toHaveLength(1);
      expect(atFirst('Register table:ReadCapacityUnits')).toBeGreaterThan(atFirst('ReplicaCreate'));
    });

    it('leaves a single-region table registering after the rest of its wiring', async () => {
      await provider.create('MyTable', RESOURCE_TYPE, {
        ...provisioned,
        Replicas: replicas.slice(0, 1),
      });
      expect(order.filter((o) => o === 'Register table:WriteCapacityUnits')).toHaveLength(1);
      expect(atFirst('ReplicaCreate')).toBe(-1);
    });

    it('registers nothing on a single-region table whose wiring fails', async () => {
      const send = mockSend.getMockImplementation() as (c: unknown) => unknown;
      mockSend.mockImplementation((command: { constructor: { name: string } }) =>
        command.constructor.name === 'UpdateTimeToLiveCommand'
          ? Promise.reject(new Error('ttl boom'))
          : send(command)
      );
      await expect(
        provider.create('MyTable', RESOURCE_TYPE, {
          ...provisioned,
          TimeToLiveSpecification: { AttributeName: 'ttl', Enabled: true },
          Replicas: replicas.slice(0, 1),
        })
      ).rejects.toThrow('Failed to create DynamoDB GlobalTable');
      expect(order.filter((o) => o.startsWith('Register'))).toEqual([]);
    });

    it('still warns and keeps a single-region table when registration fails', async () => {
      mockAutoScalingSend.mockRejectedValue(new Error('denied'));
      await expect(
        provider.create('MyTable', RESOURCE_TYPE, {
          ...provisioned,
          Replicas: replicas.slice(0, 1),
        })
      ).resolves.toBeDefined();
      expect(atFirst('DeleteTable')).toBe(-1);
    });

    it('takes the targets down when a replica fails, before deleting the table', async () => {
      failReplicaCreate = true;
      await expect(
        provider.create('MyTable', RESOURCE_TYPE, { ...provisioned, Replicas: replicas })
      ).rejects.toThrow('Failed to create DynamoDB GlobalTable');
      const deleted = atFirst('DeleteTable');
      expect(deleted).toBeGreaterThanOrEqual(0);
      expect(atFirst('Deregister table:WriteCapacityUnits')).toBeGreaterThanOrEqual(0);
      expect(atFirst('Deregister table:WriteCapacityUnits')).toBeLessThan(deleted);
      expect(atFirst('Deregister index:WriteCapacityUnits')).toBeGreaterThanOrEqual(0);
      expect(atFirst('Deregister index:WriteCapacityUnits')).toBeLessThan(deleted);
    });

    it('points a cleanup that stopped early at rollback, which takes the targets too', async () => {
      failReplicaCreate = true;
      const send = mockSend.getMockImplementation() as (c: unknown) => unknown;
      let failing = false;
      mockSend.mockImplementation(
        (command: { constructor: { name: string }; input: Record<string, unknown> }) => {
          if (command.input['ReplicaUpdates']) failing = true;
          return failing && command.constructor.name === 'DescribeTableCommand'
            ? Promise.reject(new Error('describe boom'))
            : send(command);
        }
      );
      await expect(
        provider.create('MyTable', RESOURCE_TYPE, { ...provisioned, Replicas: replicas })
      ).rejects.toThrow('Failed to create DynamoDB GlobalTable');
      const warned = warnSpy.mock.calls.map((c) => String(c[0])).join('\n');
      expect(atFirst('Deregister table:WriteCapacityUnits')).toBe(-1);
      expect(warned).toContain('write scalable targets and scaling policies');
      expect(warned).toContain('cdkd rollback --revert-failed');
      expect(warned).not.toContain('aws dynamodb delete-table');
    });

    it('takes down a target whose registration is what failed, and deletes the table', async () => {
      failReplicaCreate = true;
      const send = mockAutoScalingSend.getMockImplementation() as (c: unknown) => unknown;
      mockAutoScalingSend.mockImplementation((command: { constructor: { name: string }; input: Record<string, unknown> }) =>
        command.constructor.name.startsWith('Register') && scalingLabel(command.input).startsWith('index')
          ? Promise.reject(new Error('denied'))
          : send(command)
      );
      await expect(
        provider.create('MyTable', RESOURCE_TYPE, { ...provisioned, Replicas: replicas })
      ).rejects.toThrow('Failed to create DynamoDB GlobalTable');
      expect(atFirst('Deregister table:WriteCapacityUnits')).toBeGreaterThanOrEqual(0);
      expect(atFirst('DeleteTable')).toBeGreaterThanOrEqual(0);
    });
  });

  it('uses CreateTableCommand as the first call (sanity)', async () => {
    // Defensive guard against future refactors accidentally swapping the
    // CreateTable wire order.
    mockSend.mockResolvedValueOnce({}); // CreateTable
    mockSend.mockResolvedValueOnce({
      Table: { TableName: 'my-test-table-xxx', TableStatus: 'ACTIVE', TableArn: 'a' },
    });

    await provider.create('MyTable', RESOURCE_TYPE, baseProps);

    expect(mockSend.mock.calls[0]?.[0]).toBeInstanceOf(CreateTableCommand);
  });
});
