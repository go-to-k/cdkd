import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';

/**
 * go-to-k/cdkd#8549: `cdkd destroy --remove-protection` on a Cloud
 * Control-routed `AWS::DynamoDB::Table`, `AWS::DynamoDB::GlobalTable` or
 * `AWS::Logs::LogGroup` hands the delete to the type's SDK provider, built
 * with the Cloud Control client's region (the one the recorded-region
 * pre-flight vetted), never the shared ambient clients. The provider's own
 * protection flip and its #1978 / #2204 compensation run on that pinned
 * client.
 *
 * Every SDK client the providers build is faked per REGION, and the ambient
 * `getAwsClients()` bag answers from a region no assertion accepts, so a
 * delegate that fell back to the ambient clients shows up as an ambient send.
 */

const CC_REGION = 'eu-west-1';
const AMBIENT_REGION = 'us-east-1';

const h = vi.hoisted(() => ({
  /** Every send any faked client made: its region, the command name and input. */
  sends: [] as Array<{ region: string; name: string; input: Record<string, unknown> }>,
  respond: {
    fn: (_name: string, _input: Record<string, unknown>, _region: string): Promise<unknown> =>
      Promise.resolve({}),
  },
  ccSend: vi.fn(),
  ambientSend: vi.fn(),
}));

function fakeClientModule(path: string, clientName: string) {
  return async () => {
    const actual = await vi.importActual<Record<string, unknown>>(path);
    return {
      ...actual,
      [clientName]: vi.fn((config: { region?: string }) => {
        const region = config.region ?? 'unset';
        return {
          send: (command: { constructor: { name: string }; input: Record<string, unknown> }) => {
            h.sends.push({ region, name: command.constructor.name, input: command.input });
            return h.respond.fn(command.constructor.name, command.input, region);
          },
          destroy: vi.fn(),
          config: { region: () => Promise.resolve(region) },
        };
      }),
    };
  };
}
vi.mock('@aws-sdk/client-dynamodb', fakeClientModule('@aws-sdk/client-dynamodb', 'DynamoDBClient'));
vi.mock(
  '@aws-sdk/client-cloudwatch-logs',
  fakeClientModule('@aws-sdk/client-cloudwatch-logs', 'CloudWatchLogsClient')
);
vi.mock('@aws-sdk/client-sts', fakeClientModule('@aws-sdk/client-sts', 'STSClient'));
vi.mock(
  '@aws-sdk/client-application-auto-scaling',
  fakeClientModule('@aws-sdk/client-application-auto-scaling', 'ApplicationAutoScalingClient')
);

vi.mock('../../../src/utils/aws-clients.js', () => {
  const ambient = {
    send: h.ambientSend,
    config: { region: () => Promise.resolve('us-east-1') },
  };
  return {
    getAwsClients: () => ({
      cloudControl: { send: h.ccSend, config: { region: () => Promise.resolve('eu-west-1') } },
      dynamoDB: ambient,
      cloudWatchLogs: ambient,
      sts: ambient,
      credentialConfig: {},
    }),
  };
});

vi.mock('../../../src/utils/logger.js', () => {
  const logger: Record<string, unknown> = {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  };
  logger['child'] = () => logger;
  return { getLogger: () => logger };
});

import { ResourceNotFoundException as DdbNotFound } from '@aws-sdk/client-dynamodb';
import { ResourceNotFoundException as LogsNotFound } from '@aws-sdk/client-cloudwatch-logs';
import { CloudControlProvider } from '../../../src/provisioning/cloud-control-provider.js';
import {
  DynamoDBTableProvider,
  deleteTableRetryDelays as tableRetryDelays,
} from '../../../src/provisioning/providers/dynamodb-table-provider.js';
import {
  DynamoDBGlobalTableProvider,
  autoScalingRetryDelays,
  deleteTableRetryDelays as globalTableRetryDelays,
} from '../../../src/provisioning/providers/dynamodb-globaltable-provider.js';
import { LogsLogGroupProvider } from '../../../src/provisioning/providers/logs-loggroup-provider.js';
import {
  REMOVE_PROTECTION_SDK_DELETE_FAMILIES,
  SDK_DELETE_FAMILIES,
  SNAPSHOT_SDK_DELETE_FAMILIES,
} from '../../../src/provisioning/cloud-control/delete-guards.js';
import { DYNAMODB_DELETE_MIN_RESOURCE_TIMEOUT_MS } from '../../../src/provisioning/providers/dynamodb-delete-budget.js';
import type { DeleteContext } from '../../../src/provisioning/region-check.js';

const NAME = 'orders-8549';

interface World {
  protectionOn: boolean;
  /** A terminal refusal of the delete call, so the compensation must run. */
  failDelete: boolean;
  flipped: boolean;
  deleted: boolean;
}

function terminalRefusal(): Error {
  return Object.assign(new Error('Attempt to change a resource which is still in use: busy'), {
    name: 'ResourceInUseException',
  });
}

/** One AWS world answering both the DynamoDB and the CloudWatch Logs calls. */
function install(world: World): void {
  h.respond.fn = (name, input) => {
    switch (name) {
      case 'DescribeTableCommand':
        if (world.deleted) {
          return Promise.reject(
            new DdbNotFound({ message: 'Requested resource not found', $metadata: {} })
          );
        }
        return Promise.resolve({
          Table: {
            TableName: NAME,
            TableStatus: 'ACTIVE',
            DeletionProtectionEnabled: world.protectionOn && !world.flipped,
            GlobalSecondaryIndexes: [],
            Replicas: [{ RegionName: CC_REGION, ReplicaStatus: 'ACTIVE' }],
          },
        });
      case 'UpdateTableCommand':
        if (input['DeletionProtectionEnabled'] === false) world.flipped = true;
        return Promise.resolve({});
      case 'DeleteTableCommand':
      case 'DeleteLogGroupCommand':
        if (world.failDelete) return Promise.reject(terminalRefusal());
        world.deleted = true;
        return Promise.resolve({});
      case 'DescribeLogGroupsCommand':
        return Promise.resolve({
          logGroups: world.deleted
            ? []
            : [{ logGroupName: NAME, deletionProtectionEnabled: world.protectionOn && !world.flipped }],
        });
      case 'PutLogGroupDeletionProtectionCommand':
        if (input['deletionProtectionEnabled'] === false) world.flipped = true;
        return Promise.resolve({});
      case 'DescribeScalableTargetsCommand':
        return Promise.resolve({ ScalableTargets: [] });
      case 'DescribeScalingPoliciesCommand':
        return Promise.resolve({ ScalingPolicies: [] });
      default:
        return Promise.resolve({});
    }
  };
}

interface Case {
  readonly type: string;
  readonly make: (options?: { region?: string }) => {
    delete: CloudControlProvider['delete'];
  };
  readonly flip: string;
  readonly guardKey: string;
  readonly del: string;
  readonly notFound: () => Error;
}

// Literals, not derived from `src/`: a list built from the module under test
// goes blind when an entry is removed.
const CASES: readonly Case[] = [
  {
    type: 'AWS::DynamoDB::Table',
    make: (o) => new DynamoDBTableProvider(o),
    flip: 'UpdateTableCommand',
    guardKey: 'DeletionProtectionEnabled',
    del: 'DeleteTableCommand',
    notFound: () => new DdbNotFound({ message: 'Requested resource not found', $metadata: {} }),
  },
  {
    type: 'AWS::DynamoDB::GlobalTable',
    make: (o) => new DynamoDBGlobalTableProvider(o),
    flip: 'UpdateTableCommand',
    guardKey: 'DeletionProtectionEnabled',
    del: 'DeleteTableCommand',
    notFound: () => new DdbNotFound({ message: 'Requested resource not found', $metadata: {} }),
  },
  {
    type: 'AWS::Logs::LogGroup',
    make: (o) => new LogsLogGroupProvider(o),
    flip: 'PutLogGroupDeletionProtectionCommand',
    guardKey: 'deletionProtectionEnabled',
    del: 'DeleteLogGroupCommand',
    notFound: () => new LogsNotFound({ message: 'The specified log group does not exist.', $metadata: {} }),
  },
];

function guardWrites(c: Case, value: boolean) {
  return h.sends.filter((s) => s.name === c.flip && s.input[c.guardKey] === value);
}

beforeEach(() => {
  h.sends.length = 0;
  h.ccSend.mockReset();
  h.ambientSend.mockReset();
  h.ambientSend.mockRejectedValue(new Error('ambient client used'));
  h.ccSend.mockResolvedValue({ ProgressEvent: { RequestToken: 't', OperationStatus: 'SUCCESS' } });
  tableRetryDelays.sleep = () => Promise.resolve();
  globalTableRetryDelays.sleep = () => Promise.resolve();
  autoScalingRetryDelays.sleep = () => Promise.resolve();
});

function ccDeleteResourceSent(): boolean {
  return h.ccSend.mock.calls.some(
    (c) => (c[0] as { constructor: { name: string } }).constructor.name === 'DeleteResourceCommand'
  );
}

describe.each(CASES)('go-to-k/cdkd#8549: Cloud Control-routed $type', (c) => {
  it('--remove-protection: the SDK provider, pinned to the Cloud Control region, lifts the guard and deletes', async () => {
    install({ protectionOn: true, failDelete: false, flipped: false, deleted: false });
    await new CloudControlProvider().delete('R', NAME, c.type, {}, {
      expectedRegion: CC_REGION,
      deletionPolicy: 'Delete',
      removeProtection: true,
    });
    expect(ccDeleteResourceSent()).toBe(false);
    expect(h.ambientSend).not.toHaveBeenCalled();
    expect(guardWrites(c, false)).toHaveLength(1);
    expect(h.sends.filter((s) => s.name === c.del)).toHaveLength(1);
    expect(guardWrites(c, true)).toHaveLength(0);
    expect(new Set(h.sends.map((s) => s.region))).toEqual(new Set([CC_REGION]));
  });

  it('a terminal delete refusal puts the guard back, on the pinned client', async () => {
    install({ protectionOn: true, failDelete: true, flipped: false, deleted: false });
    await expect(
      new CloudControlProvider().delete('R', NAME, c.type, {}, {
        expectedRegion: CC_REGION,
        deletionPolicy: 'Delete',
        removeProtection: true,
      })
    ).rejects.toThrow();
    expect(ccDeleteResourceSent()).toBe(false);
    expect(h.ambientSend).not.toHaveBeenCalled();
    expect(guardWrites(c, false)).toHaveLength(1);
    const reEnable = guardWrites(c, true);
    expect(reEnable).toHaveLength(1);
    expect(reEnable[0]!.region).toBe(CC_REGION);
  });

  it('without --remove-protection it stays on DeleteResource', async () => {
    install({ protectionOn: true, failDelete: false, flipped: false, deleted: false });
    await new CloudControlProvider().delete('R', NAME, c.type, {}, {
      expectedRegion: CC_REGION,
      deletionPolicy: 'Delete',
    });
    expect(ccDeleteResourceSent()).toBe(true);
    expect(h.sends).toHaveLength(0);
  });

  it("the pinned delegate's not-found is checked against the recorded region", async () => {
    h.respond.fn = () => Promise.reject(c.notFound());
    await expect(
      c.make({ region: CC_REGION }).delete('R', NAME, c.type, {}, { expectedRegion: 'us-west-2' })
    ).rejects.toThrow(/us-west-2/);
    expect(new Set(h.sends.map((s) => s.region))).toEqual(new Set([CC_REGION]));
  });

  it('the default (SDK-route) construction keeps the ambient client', async () => {
    h.ambientSend.mockReset();
    h.ambientSend.mockRejectedValue(c.notFound());
    await c.make().delete('R', NAME, c.type, {}, { expectedRegion: AMBIENT_REGION });
    expect(h.ambientSend).toHaveBeenCalled();
    expect(h.sends.filter((s) => s.name === c.del)).toHaveLength(0);
  });
});

describe('go-to-k/cdkd#8549: a Cloud Control-routed global table with a replica in another region', () => {
  const REPLICA_REGION = 'ap-northeast-1';

  it('flips and drops the replica through its own region, and the local table through the Cloud Control region', async () => {
    const protection = new Map<string, boolean>([
      [CC_REGION, true],
      [REPLICA_REGION, true],
    ]);
    let deleted = false;
    h.respond.fn = (name, input, region) => {
      switch (name) {
        case 'DescribeTableCommand':
          if (deleted) {
            return Promise.reject(
              new DdbNotFound({ message: 'Requested resource not found', $metadata: {} })
            );
          }
          return Promise.resolve({
            Table: {
              TableName: NAME,
              TableStatus: 'ACTIVE',
              DeletionProtectionEnabled: protection.get(region) === true,
              GlobalSecondaryIndexes: [],
              Replicas: [...protection.keys()].map((r) => ({
                RegionName: r,
                ReplicaStatus: 'ACTIVE',
              })),
            },
          });
        case 'UpdateTableCommand': {
          const drops = (input['ReplicaUpdates'] as Array<{ Delete?: { RegionName: string } }>) ?? [];
          for (const d of drops) if (d.Delete) protection.delete(d.Delete.RegionName);
          if (typeof input['DeletionProtectionEnabled'] === 'boolean') {
            protection.set(region, input['DeletionProtectionEnabled']);
          }
          return Promise.resolve({});
        }
        case 'DeleteTableCommand':
          deleted = true;
          return Promise.resolve({});
        case 'DescribeScalableTargetsCommand':
          return Promise.resolve({ ScalableTargets: [] });
        case 'DescribeScalingPoliciesCommand':
          return Promise.resolve({ ScalingPolicies: [] });
        default:
          return Promise.resolve({});
      }
    };

    await new CloudControlProvider().delete('R', NAME, 'AWS::DynamoDB::GlobalTable', {}, {
      expectedRegion: CC_REGION,
      deletionPolicy: 'Delete',
      removeProtection: true,
    });

    expect(ccDeleteResourceSent()).toBe(false);
    expect(h.ambientSend).not.toHaveBeenCalled();
    const flipsOff = h.sends.filter(
      (s) => s.name === 'UpdateTableCommand' && s.input['DeletionProtectionEnabled'] === false
    );
    expect(flipsOff.map((s) => s.region).sort()).toEqual([REPLICA_REGION, CC_REGION].sort());
    // The drop is the source table's call, in the Cloud Control region.
    const drops = h.sends.filter(
      (s) => s.name === 'UpdateTableCommand' && s.input['ReplicaUpdates'] !== undefined
    );
    expect(drops.map((s) => s.region)).toEqual([CC_REGION]);
    expect(h.sends.filter((s) => s.name === 'DeleteTableCommand').map((s) => s.region)).toEqual([
      CC_REGION,
    ]);
    // Auto-scaling teardown: the replica's in its region, the local in the Cloud Control one.
    const scaling = h.sends.filter((s) => s.name === 'DeregisterScalableTargetCommand');
    expect(new Set(scaling.map((s) => s.region))).toEqual(new Set([REPLICA_REGION, CC_REGION]));
    // Nothing reached a third region.
    expect(new Set(h.sends.map((s) => s.region))).toEqual(new Set([REPLICA_REGION, CC_REGION]));
  });
});

describe('go-to-k/cdkd#8549: the Cloud Control provider reports a hand-off delegate\'s deadline floor', () => {
  // Every type some hand-off table names, with the context that hands it off.
  const HANDED_OFF: ReadonlyArray<[string, DeleteContext]> = [
    ...[...SDK_DELETE_FAMILIES.keys()].map((t): [string, DeleteContext] => [t, { deletionPolicy: 'Delete' }]),
    ...[...SNAPSHOT_SDK_DELETE_FAMILIES.keys()].map((t): [string, DeleteContext] => [
      t,
      { deletionPolicy: 'Snapshot', finalSnapshotIdentifier: 'snap-1' },
    ]),
    ...[...REMOVE_PROTECTION_SDK_DELETE_FAMILIES.keys()].map((t): [string, DeleteContext] => [
      t,
      { deletionPolicy: 'Delete', removeProtection: true },
    ]),
  ];

  it.each(HANDED_OFF)("%s: the floor is the built delegate's own", async (type, context) => {
    const cc = new CloudControlProvider();
    const delegate = await cc.sdkDeleteDelegateInCcRegion(type, 'R', 'r-1');
    expect(cc.getMinResourceTimeoutMs(type, context)).toBe(delegate.getMinResourceTimeoutMs?.() ?? 0);
  });

  it('a DynamoDB table keeps its 30-minute floor under --remove-protection, and only when handed off', () => {
    const cc = new CloudControlProvider();
    for (const type of ['AWS::DynamoDB::Table', 'AWS::DynamoDB::GlobalTable']) {
      expect(cc.getMinResourceTimeoutMs(type, { deletionPolicy: 'Delete', removeProtection: true })).toBe(
        DYNAMODB_DELETE_MIN_RESOURCE_TIMEOUT_MS
      );
      expect(cc.getMinResourceTimeoutMs(type, { deletionPolicy: 'Delete' })).toBe(0);
    }
    expect(cc.getMinResourceTimeoutMs()).toBe(0);
  });
});
