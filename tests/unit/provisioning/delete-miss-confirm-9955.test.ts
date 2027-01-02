/**
 * go-to-k/cdkd#9955: a database delete answered not-found drops its record only once a read
 * confirms it. Every type of `joinUnlessDatabaseGone` against every answer of that read.
 */
import { DocDBClient } from '@aws-sdk/client-docdb';
import { ElastiCacheClient } from '@aws-sdk/client-elasticache';
import { GameLiftClient } from '@aws-sdk/client-gamelift';
import { NeptuneClient } from '@aws-sdk/client-neptune';
import { RDSClient } from '@aws-sdk/client-rds';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';
import { isAlreadyDeletedFailure } from '../../../src/deployment/already-deleted.js';
import { replacedDeleteFailureVerdict } from '../../../src/deployment/rollback-executor/replaced-survivor.js';
import { hasRedactedCause, isMarkedNonRetryable } from '../../../src/deployment/retryable-errors.js';
import { isDeleteStarted } from '../../../src/provisioning/delete-started.js';
import { isMarkedNotGone } from '../../../src/provisioning/not-gone.js';
import { RecordedIdentityError } from '../../../src/provisioning/recorded-identity.js';
import { DocDBProvider } from '../../../src/provisioning/providers/docdb-provider.js';
import { ElastiCacheProvider } from '../../../src/provisioning/providers/elasticache-provider.js';
import { GameLiftGameServerGroupProvider } from '../../../src/provisioning/providers/gamelift-game-server-group-provider.js';
import { NeptuneProvider } from '../../../src/provisioning/providers/neptune-provider.js';
import { RDSProvider } from '../../../src/provisioning/providers/rds-provider.js';
import type { ResourceProvider } from '../../../src/types/resource.js';
import { MISS_VERDICTS } from './delete-miss-verdicts.js';

const ID = 'my-database';
const REGION = 'us-east-2';
const named = (name: string, message: string): Error =>
  Object.assign(new Error(message), { name, $metadata: { httpStatusCode: 404 } });

interface Kind {
  readonly send: string;
  readonly read: string;
  readonly fault: string;
  readonly page: (status: string) => object;
  readonly empty: object;
  readonly snapshots: string;
  /** A page with one manual snapshot of the database. */
  readonly taken: (id: string, status: string) => object;
}
const INSTANCE: Kind = {
  send: 'DeleteDBInstanceCommand',
  read: 'DescribeDBInstancesCommand',
  fault: 'DBInstanceNotFoundFault',
  page: (DBInstanceStatus) => ({ DBInstances: [{ DBInstanceIdentifier: ID, DBInstanceStatus }] }),
  empty: { DBInstances: [] },
  snapshots: 'DescribeDBSnapshotsCommand',
  taken: (id, Status) => ({
    DBSnapshots: [{ DBSnapshotIdentifier: id, DBInstanceIdentifier: ID, Status, SnapshotType: 'manual' }],
  }),
};
const CLUSTER: Kind = {
  send: 'DeleteDBClusterCommand',
  read: 'DescribeDBClustersCommand',
  fault: 'DBClusterNotFoundFault',
  page: (Status) => ({ DBClusters: [{ DBClusterIdentifier: ID, Status }] }),
  empty: { DBClusters: [] },
  snapshots: 'DescribeDBClusterSnapshotsCommand',
  taken: (id, Status) => ({
    DBClusterSnapshots: [
      { DBClusterSnapshotIdentifier: id, DBClusterIdentifier: ID, Status, SnapshotType: 'manual' },
    ],
  }),
};
const CACHE: Kind = {
  send: 'DeleteCacheClusterCommand',
  read: 'DescribeCacheClustersCommand',
  fault: 'CacheClusterNotFoundFault',
  page: (CacheClusterStatus) => ({ CacheClusters: [{ CacheClusterId: ID, CacheClusterStatus }] }),
  empty: { CacheClusters: [] },
  snapshots: 'DescribeSnapshotsCommand',
  taken: (id, SnapshotStatus) => ({
    Snapshots: [{ SnapshotName: id, CacheClusterId: ID, SnapshotStatus, SnapshotSource: 'manual' }],
  }),
};

type Client = { prototype: { send: (...args: never[]) => unknown } };
const TYPES: Record<string, [Client, () => ResourceProvider, Kind]> = {
  'AWS::RDS::DBInstance': [RDSClient, () => new RDSProvider(), INSTANCE],
  'AWS::RDS::DBCluster': [RDSClient, () => new RDSProvider(), CLUSTER],
  'AWS::DocDB::DBInstance': [DocDBClient, () => new DocDBProvider(), INSTANCE],
  'AWS::DocDB::DBCluster': [DocDBClient, () => new DocDBProvider(), CLUSTER],
  'AWS::Neptune::DBInstance': [NeptuneClient, () => new NeptuneProvider(), INSTANCE],
  'AWS::Neptune::DBCluster': [NeptuneClient, () => new NeptuneProvider(), CLUSTER],
  'AWS::ElastiCache::CacheCluster': [ElastiCacheClient, () => new ElastiCacheProvider(), CACHE],
};
const TAKES_SNAPSHOT = Object.keys(TYPES).filter(
  (type) => !['AWS::DocDB::DBInstance', 'AWS::Neptune::DBInstance'].includes(type)
);

beforeEach(() => vi.stubEnv('AWS_REGION', REGION));
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.useRealTimers();
});

/** `deleteAnswer` for the delete, then `reads` in order, the last one repeating. */
function wire(
  type: string,
  deleteAnswer: Error | object,
  reads: readonly (Error | object)[],
  snapshots: object = {}
) {
  const [client, make, kind] = TYPES[type]!;
  const sent: string[] = [];
  const queue = [...reads];
  vi.spyOn(client.prototype, 'send').mockImplementation((async (command: object) => {
    const name = command.constructor.name;
    sent.push(name);
    const reply =
      name === kind.send
        ? deleteAnswer
        : name === kind.read
          ? queue.length > 1
            ? queue.shift()!
            : queue[0]!
          : name === kind.snapshots
            ? snapshots
            : {};
    if (reply instanceof Error) throw reply;
    return reply;
  }) as never);
  const provider = make();
  const debug: string[] = [];
  const logger = (provider as unknown as { logger: Record<string, (m: string) => void> }).logger;
  for (const level of ['debug', 'info', 'warn'] as const) {
    vi.spyOn(logger, level).mockImplementation((m: string) => void debug.push(m));
  }
  // The providers pause between status reads.
  (provider as unknown as { sleep: () => Promise<void> }).sleep = async () => undefined;
  const remove = (context: object = {}) =>
    provider.delete('Db', ID, type, {}, {
      expectedRegion: REGION,
      maskSecrets: (text: string) => text.replaceAll('sensitive', '***'),
      ...context,
    } as never);
  return { sent, remove, kind, lines: debug };
}
const rejection = async (request: Promise<unknown>): Promise<Error> => {
  const failure = await request.then(
    () => undefined,
    (e: unknown) => e as Error
  );
  expect(failure).toBeInstanceOf(Error);
  return failure!;
};
const keepsRecord = (failure: Error): void => {
  expect(isMarkedNotGone(failure)).toBe(true);
  expect(isAlreadyDeletedFailure(failure, failure.message, ['Db', ID])).toBe(false);
};
const missOf = (kind: Kind): Error => named(kind.fault, `${ID} not found.`);

it('covers every type that confirms through the shared database step', () => {
  const listed = Object.entries(MISS_VERDICTS)
    .filter(([, v]) => v.kind === 'confirmed' && v.via === 'joinUnlessDatabaseGone')
    .map(([type]) => type);
  expect(Object.keys(TYPES).sort()).toEqual(listed.sort());
});

describe.each(Object.keys(TYPES))('%s', (type) => {
  const kind = TYPES[type]![2];
  const miss = missOf(kind);

  it('is done once the read confirms the miss', async () => {
    const { sent, remove } = wire(type, miss, [miss]);
    await remove();
    expect(sent).toEqual([kind.send, kind.read]);
  });

  it('makes no extra read on an ordinary delete', async () => {
    const { sent, remove } = wire(type, {}, [miss]);
    await remove();
    expect(sent).toEqual([kind.send, kind.read]);
  });

  it.each(['creating', 'available', 'backing-up', 'modifying'])('keeps the record of one that reads %s', async (status) => {
    const { sent, remove } = wire(type, miss, [kind.page(status)]);
    const failure = await rejection(remove());
    keepsRecord(failure);
    expect(isMarkedNonRetryable(failure)).toBe(true);
    expect(failure.message).toContain(status);
    expect(failure.message).toContain('retry');
    expect(hasRedactedCause(failure)).toBe(true);
    expect(sent).toEqual([kind.send, kind.read]);
  });

  it('waits for a delete already under way', async () => {
    const { sent, remove } = wire(type, miss, [kind.page('deleting'), kind.page('deleting'), miss]);
    await remove();
    expect(sent.filter((name) => name === kind.send)).toHaveLength(1);
    expect(sent.filter((name) => name === kind.read)).toHaveLength(3);
  });

  it('does not read a denied wait as proof that the database was kept', async () => {
    for (const answer of [miss, {}]) {
      const reads = [kind.page('deleting'), named('AccessDenied', 'no')];
      const failure = await rejection(wire(type, answer, reads).remove());
      expect(replacedDeleteFailureVerdict(failure)).toBe('unconfirmed');
      vi.restoreAllMocks();
    }
  });

  it.each([
    ['an empty answer', kind.empty],
    ['a denied read', named('AccessDenied', 'sensitive')],
    ['a lookalike message', new Error('the thing was not found')],
  ])('keeps the record on %s', async (_label, answer) => {
    const { remove, lines } = wire(type, miss, [answer]);
    const failure = await rejection(remove());
    keepsRecord(failure);
    expect(failure.message).toContain('Cannot confirm deletion');
    expect(isDeleteStarted(failure)).toBe(true);
    expect([failure.message, ...lines].join('\n')).not.toContain('sensitive');
  });

  it('checks the region before it trusts the miss', async () => {
    const { sent, remove } = wire(type, miss, [miss]);
    const failure = await rejection(remove({ expectedRegion: 'us-west-1' }));
    keepsRecord(failure);
    expect(failure.message).toContain('us-west-1');
    expect(isDeleteStarted(failure)).toBe(true);
    expect(sent).toEqual([kind.send]);
  });
});

describe.each(TAKES_SNAPSHOT)('%s with a final snapshot asked for', (type) => {
  const kind = TYPES[type]![2];

  it("waits for the delete under way that takes cdkd's", async () => {
    const own = kind.taken('cdkd-final-1', 'creating');
    const { sent, remove } = wire(type, missOf(kind), [kind.page('deleting'), missOf(kind)], own);
    await remove({ finalSnapshotIdentifier: 'cdkd-final-1' });
    expect(sent).toContain(kind.snapshots);
    expect(sent.filter((name) => name === kind.send)).toHaveLength(1);
  });

  it("fails when the delete under way takes none of cdkd's", async () => {
    const { sent, remove } = wire(type, missOf(kind), [kind.page('deleting')]);
    const failure = await rejection(remove({ finalSnapshotIdentifier: 'cdkd-final-1' }));
    keepsRecord(failure);
    expect(failure.message).toContain('no final snapshot of its own');
    expect(isDeleteStarted(failure)).toBe(true);
    expect(sent).toContain(kind.snapshots);
  });
});

// Protection is turned back on by name, so never on a database that took the name meanwhile.
it.each([
  ['AWS::RDS::DBInstance', 'DbiResourceId', 'ModifyDBInstanceCommand'],
  ['AWS::RDS::DBCluster', 'DbClusterResourceId', 'ModifyDBClusterCommand'],
  ['AWS::DocDB::DBCluster', 'DbClusterResourceId', 'ModifyDBClusterCommand'],
  ['AWS::Neptune::DBCluster', 'DbClusterResourceId', 'ModifyDBClusterCommand'],
])('%s: leaves the protection of another database under the name alone', async (type, key, modify) => {
  const kind = TYPES[type]![2];
  const live = (id: string, DeletionProtection: boolean) => {
    const [[list, [item]]] = Object.entries(kind.page('available')) as [[string, object[]]];
    return { [list]: [{ ...item, [key]: id, DeletionProtection }] };
  };
  vi.useFakeTimers();
  // Gone when cdkd looks again right before the delete, and another one by the confirming read.
  const reads = [live('OURS', true), missOf(kind), live('OTHER', false)];
  const { sent, remove } = wire(type, missOf(kind), reads);
  const recordedAttributes = {
    DbiResourceId: 'OURS',
    DBClusterResourceId: 'OURS',
    ClusterResourceId: 'OURS',
  };
  const [failure] = await Promise.all([
    rejection(remove({ removeProtection: true, recordedAttributes })),
    vi.runAllTimersAsync(),
  ]);
  expect(failure).toBeInstanceOf(RecordedIdentityError);
  keepsRecord(failure);
  expect(sent.filter((name) => name === modify)).toHaveLength(1);
  expect(sent).not.toContain(kind.send);
});

// `deleteThenWaitGone` confirms too: the miss it throws again must not read as already deleted.
describe('AWS::GameLift::GameServerGroup', () => {
  const ARN = `arn:aws:gamelift:${REGION}:123456789012:gameservergroup/one`;
  const miss = named('NotFoundException', 'The group was not found.');
  const group = (Status: string) => ({
    GameServerGroup: { GameServerGroupArn: ARN, AutoScalingGroupArn: 'asg-1', Status },
  });
  const remove = (read: Error | object) => {
    let deleted = false;
    vi.spyOn(GameLiftClient.prototype, 'send').mockImplementation((async (command: object) => {
      if (command.constructor.name === 'DeleteGameServerGroupCommand') {
        deleted = true;
        throw miss;
      }
      const answer = deleted ? read : group('ACTIVE');
      if (answer instanceof Error) throw answer;
      return answer;
    }) as never);
    return new GameLiftGameServerGroupProvider().delete(
      'Db',
      ARN,
      'AWS::GameLift::GameServerGroup',
      {},
      { expectedRegion: REGION, recordedAttributes: { AutoScalingGroupArn: 'asg-1' } } as never
    );
  };

  it('is done once the read confirms the miss', () => expect(remove(miss)).resolves.toBeUndefined());

  it.each([
    ['one that is still there', group('ACTIVE')],
    ['a denied read', named('AccessDeniedException', 'no')],
  ])('keeps the record of %s', async (_label, read) => {
    keepsRecord(await rejection(remove(read)));
  });
});
