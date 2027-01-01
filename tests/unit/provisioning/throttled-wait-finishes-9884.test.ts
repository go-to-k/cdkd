/**
 * go-to-k/cdkd#9884: a wait that an undo, a restore or an accepted delete needs goes on after a
 * Ctrl-C when AWS does not answer one of its reads. An ordinary wait ends there.
 */
import { FileSystemNotFound } from '@aws-sdk/client-fsx';
import { ACMClient } from '@aws-sdk/client-acm';
import { ResourceNotFoundException as WebGone } from '@aws-sdk/client-lambda-web';
import { ResourceNotFoundException as CoreGone } from '@aws-sdk/client-lambda-core';
import { ResourceNotFoundException as MicrovmGone } from '@aws-sdk/client-lambda-microvms';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';
import {
  beginCommandInterruptScope,
  disarmInterruptWatchForTests,
  interruptWatchTestSeam,
} from '../../../src/provisioning/interrupt-watch.js';
import { ASGProvider } from '../../../src/provisioning/providers/asg-provider.js';
import { DocDBProvider } from '../../../src/provisioning/providers/docdb-provider.js';
import { DynamoDBGlobalTableProvider } from '../../../src/provisioning/providers/dynamodb-globaltable-provider.js';
import { EFSProvider } from '../../../src/provisioning/providers/efs-provider.js';
import { ElastiCacheProvider } from '../../../src/provisioning/providers/elasticache-provider.js';
import { EMRClusterProvider } from '../../../src/provisioning/providers/emr-cluster-provider.js';
import { FSxFileSystemProvider } from '../../../src/provisioning/providers/fsx-filesystem-provider.js';
import { LakeFormationDataLakeSettingsProvider } from '../../../src/provisioning/providers/lakeformation-data-lake-settings-provider.js';
import { LambdaMicrovmImageProvider } from '../../../src/provisioning/providers/lambda-microvm-image-provider.js';
import { LambdaNetworkConnectorProvider } from '../../../src/provisioning/providers/lambda-network-connector-provider.js';
import { LambdaWebFunctionEndpointProvider } from '../../../src/provisioning/providers/lambda-web-function-endpoint-provider.js';
import { LambdaWebFunctionRevisionProvider } from '../../../src/provisioning/providers/lambda-web-function-revision-provider.js';
import { NeptuneProvider } from '../../../src/provisioning/providers/neptune-provider.js';
import { RDSProvider } from '../../../src/provisioning/providers/rds-provider.js';
import type { ResourceProvider } from '../../../src/types/resource.js';

type Bag = Record<string, unknown>;

const named = (name: string, message = name): Error =>
  Object.assign(new Error(message), { name, $metadata: { httpStatusCode: 400 } });
const throttle = (): Error => named('ThrottlingException', 'Rate exceeded');

/** Every command cdkd sent, by name without its suffix. */
let sent: Array<{ name: string; input: Bag }>;
let answer: (name: string, input: Bag) => Bag | undefined;
/** The next read this names is throttled, and the user presses Ctrl-C during it. */
let interruptAt: string | undefined;
let interrupted: boolean;
let printed: string[];

beforeEach(() => {
  vi.stubEnv('AWS_REGION', 'us-east-1');
  vi.stubEnv('AWS_ACCOUNT_ID', '123456789012');
  vi.stubEnv('CDKD_NO_WAIT', undefined);
  vi.useFakeTimers();
  sent = [];
  printed = [];
  interruptAt = undefined;
  interrupted = false;
  for (const sink of ['log', 'warn', 'error'] as const) {
    vi.spyOn(console, sink).mockImplementation((...text) => void printed.push(text.join(' ')));
  }
  // Every SDK client inherits this one `send`.
  vi.spyOn(Object.getPrototypeOf(ACMClient.prototype) as ACMClient, 'send').mockImplementation(
    (async (command: { constructor: { name: string }; input: Bag }) => {
      const name = command.constructor.name.replace('Command', '');
      sent.push({ name, input: command.input });
      if (name === interruptAt) {
        interruptAt = undefined;
        interrupted = true;
        process.emit('SIGINT');
        throw throttle();
      }
      return answer(name, command.input) ?? {};
    }) as never
  );
  beginCommandInterruptScope();
  interruptWatchTestSeam.forceQuit = () => {};
});

afterEach(() => {
  disarmInterruptWatchForTests();
  delete interruptWatchTestSeam.forceQuit;
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

const settle = async (work: Promise<unknown>): Promise<unknown> => {
  let done = false;
  const outcome = work.then(
    () => 'ok',
    (error: unknown) => error
  );
  void outcome.then(() => (done = true));
  for (let i = 0; i < 2_000 && !done; i++) await vi.advanceTimersByTimeAsync(5_000);
  expect(done).toBe(true);
  expect(interrupted).toBe(true);
  return outcome;
};
const names = (): string[] => sent.map(({ name }) => name);

describe('the deletion protection a failed destroy turned off', () => {
  const rows: Array<[string, () => ResourceProvider, 'Cluster' | 'Instance']> = [
    ['RDS', () => new RDSProvider(), 'Cluster'],
    ['RDS', () => new RDSProvider(), 'Instance'],
    ['DocDB', () => new DocDBProvider(), 'Cluster'],
    ['Neptune', () => new NeptuneProvider(), 'Cluster'],
    ['Neptune', () => new NeptuneProvider(), 'Instance'],
  ];

  describe.each(rows)('%s %# %s', (service, provider, kind) => {
    const destroy = async (again: Error | undefined): Promise<boolean> => {
      let protection = true;
      let refused = false;
      answer = (name, input) => {
        if (name === `ModifyDB${kind}`) {
          if (input['DeletionProtection'] === false) protection = false;
          else if (!refused) {
            refused = true;
            interruptAt = `DescribeDB${kind}s`;
            throw named(
              `InvalidDB${kind}StateFault`,
              kind === 'Cluster'
                ? 'DB cluster is not in available state.'
                : 'Database instance is not in available state.'
            );
          } else if (again) throw again;
          else protection = true;
        }
        if (name === `DeleteDB${kind}`) throw named('AccessDeniedException', 'no');
        if (name === 'DescribeDBClusters') {
          return {
            DBClusters: [
              { DBClusterIdentifier: 'one', Status: 'available', DeletionProtection: protection },
            ],
          };
        }
        if (name === 'DescribeDBInstances') {
          return {
            DBInstances: [
              {
                DBInstanceIdentifier: 'one',
                DBInstanceStatus: 'available',
                DeletionProtection: protection,
              },
            ],
          };
        }
        return {};
      };
      const error = await settle(
        provider().delete('Thing', 'one', `AWS::${service}::DB${kind}`, {}, {
          removeProtection: true,
        } as never) as Promise<unknown>
      );
      expect((error as Error).message).toContain('Failed to delete');
      return protection;
    };

    it('is turned back on after a Ctrl-C at an unanswered read', async () => {
      expect(await destroy(undefined)).toBe(true);
    });

    it('is reported as off when AWS refuses that too', async () => {
      expect(await destroy(named('AccessDeniedException', 'no'))).toBe(false);
      expect(printed.join('\n')).toContain(
        'is LIVE with its deletion protection still off'
      );
    });
  });
});

describe('DynamoDB global table', () => {
  const mask = (text: string): string => text;
  const restore = (): Promise<unknown> => {
    interruptAt = 'DescribeTable';
    return settle(
      new DynamoDBGlobalTableProvider().restoreReplicaDeletionProtection(
        'one',
        'eu-west-1',
        'Thing',
        mask,
        'the destroy was interrupted'
      )
    );
  };
  const table = { Table: { TableStatus: 'ACTIVE', Replicas: [] } };

  it('waits for the table before it restores the protection of a replica', async () => {
    answer = (name) => (name === 'DescribeTable' ? table : {});
    expect(await restore()).toBe('ok');
    expect(names()).toEqual(['DescribeTable', 'DescribeTable', 'DescribeTable', 'UpdateTable']);
    expect(sent.at(-1)?.input['DeletionProtectionEnabled']).toBe(true);
  });

  it('says that the replica is left unprotected when AWS refuses the restore', async () => {
    answer = (name) => {
      if (name === 'UpdateTable') throw named('AccessDeniedException', 'no');
      return table;
    };
    expect(await restore()).toBe('ok');
    expect(names()).toEqual(['DescribeTable', 'DescribeTable', 'DescribeTable', 'UpdateTable']);
    expect(printed.join('\n')).toContain('LEFT UNPROTECTED');
  });

  it('warns and returns when AWS already accepted the DeleteTable', async () => {
    answer = () => table;
    interruptAt = 'DescribeTable';
    expect(await settle(new DynamoDBGlobalTableProvider().waitForTableGone('one', 'Thing'))).toBe(
      'ok'
    );
    expect(printed.join('\n')).toContain('AWS ACCEPTED the DeleteTable');
  });
});

describe('the undo of a failed data lake settings write', () => {
  const admin = (name: string): Bag => ({
    DataLakePrincipalIdentifier: `arn:aws:iam::<ACCOUNT_ID>:role/${name}`,
  });
  const create = async (undoFails: boolean): Promise<Bag> => {
    let live: Bag = { DataLakeAdmins: [admin('before')] };
    let reads = 0;
    answer = (name, input) => {
      if (name === 'PutDataLakeSettings') live = input['DataLakeSettings'] as Bag;
      if (name !== 'GetDataLakeSettings') return {};
      reads++;
      // The read that verifies the write is denied, which starts the undo.
      if (reads === 2) {
        interruptAt = name;
        throw named('AccessDeniedException', 'no');
      }
      if (reads > 2 && undoFails) throw throttle();
      return { DataLakeSettings: live };
    };
    const provider = new LakeFormationDataLakeSettingsProvider();
    const error = await settle(
      provider.create('Thing', 'AWS::LakeFormation::DataLakeSettings', {
        Admins: [admin('added')],
        MutationType: 'APPEND',
      })
    );
    expect((error as Error).message).toContain('AccessDenied');
    return live;
  };

  it('takes out what the write added', async () => {
    expect((await create(false))['DataLakeAdmins']).toEqual([admin('before')]);
  });

  it('warns when it cannot', async () => {
    await create(true);
    expect(printed.join('\n')).toContain('cdkd could not take back data lake settings');
  });
});

describe('a delete AWS accepted', () => {
  const CHILD = (kind: string): string =>
    `arn:aws:lambda:us-east-1:123456789012:web-function/one/${kind}/two`;
  const lambdaGone = (): Error =>
    new WebGone({ message: 'gone', $metadata: {} } as never);
  interface Row {
    type: string;
    provider: () => ResourceProvider;
    id: string;
    accepted: string;
    read: string;
    before?: Bag;
    gone: () => Bag;
  }
  const refuses = (error: () => Error) => (): Bag => {
    throw error();
  };
  const rows: Row[] = [
    {
      type: 'AWS::AutoScaling::AutoScalingGroup',
      provider: () => new ASGProvider(),
      id: 'one',
      accepted: 'DeleteAutoScalingGroup',
      read: 'DescribeAutoScalingGroups',
      gone: () => ({ AutoScalingGroups: [] }),
    },
    {
      type: 'AWS::RDS::DBInstance',
      provider: () => new RDSProvider(),
      id: 'one',
      accepted: 'DeleteDBInstance',
      read: 'DescribeDBInstances',
      gone: refuses(() => named('DBInstanceNotFoundFault')),
    },
    {
      type: 'AWS::ElastiCache::CacheCluster',
      provider: () => new ElastiCacheProvider(),
      id: 'one',
      accepted: 'DeleteCacheCluster',
      read: 'DescribeCacheClusters',
      gone: refuses(() => named('CacheClusterNotFoundFault')),
    },
    {
      type: 'AWS::EFS::MountTarget',
      provider: () => new EFSProvider(),
      id: 'fsmt-1',
      accepted: 'DeleteMountTarget',
      read: 'DescribeMountTargets',
      gone: () => ({ MountTargets: [] }),
    },
    {
      type: 'AWS::EMR::Cluster',
      provider: () => new EMRClusterProvider(),
      id: 'j-1',
      accepted: 'TerminateJobFlows',
      read: 'DescribeCluster',
      before: { Cluster: { Status: { State: 'RUNNING' } } },
      gone: () => ({ Cluster: { Status: { State: 'TERMINATED' } } }),
    },
    {
      type: 'AWS::FSx::FileSystem',
      provider: () => new FSxFileSystemProvider(),
      id: 'fs-1',
      accepted: 'DeleteFileSystem',
      read: 'DescribeFileSystems',
      gone: refuses(() => new FileSystemNotFound({ message: 'gone', $metadata: {} })),
    },
    {
      type: 'AWS::Lambda::WebFunctionEndpoint',
      provider: () => new LambdaWebFunctionEndpointProvider(),
      id: CHILD('endpoint'),
      accepted: 'DeleteWebFunctionEndpoint',
      read: 'GetWebFunctionEndpoint',
      gone: refuses(lambdaGone),
    },
    {
      type: 'AWS::Lambda::WebFunctionRevision',
      provider: () => new LambdaWebFunctionRevisionProvider(),
      id: CHILD('revision'),
      accepted: 'DeleteWebFunctionRevision',
      read: 'GetWebFunctionRevision',
      gone: refuses(lambdaGone),
    },
    {
      type: 'AWS::Lambda::NetworkConnector',
      provider: () => new LambdaNetworkConnectorProvider(),
      id: 'one',
      accepted: 'DeleteNetworkConnector',
      read: 'GetNetworkConnector',
      gone: refuses(() => new CoreGone({ message: 'gone', $metadata: {} } as never)),
    },
    {
      type: 'AWS::Lambda::MicrovmImage',
      provider: () => new LambdaMicrovmImageProvider(),
      id: 'one',
      accepted: 'DeleteMicrovmImage',
      read: 'GetMicrovmImage',
      gone: refuses(() => new MicrovmGone({ message: 'gone', $metadata: {} } as never)),
    },
  ];

  it.each(rows.map((row) => [row.type, row] as const))(
    '%s: is watched to its end after a Ctrl-C at an unanswered read',
    async (_type, row) => {
      answer = (name) => {
        if (name === row.accepted) interruptAt = row.read;
        if (name !== row.read) return {};
        return names().includes(row.accepted) ? row.gone() : row.before;
      };
      expect(await settle(row.provider().delete('Thing', row.id, row.type, {}) as never)).toBe('ok');
      const after = names().slice(names().indexOf(row.accepted) + 1);
      expect(after.filter((name) => name === row.read)).toHaveLength(2);
    }
  );
});
