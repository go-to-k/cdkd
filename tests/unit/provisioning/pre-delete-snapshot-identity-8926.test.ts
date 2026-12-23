import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';
import { DELETE_IDENTITY_ATTRIBUTES } from '../../../src/deployment/recorded-identity-attributes.js';
import {
  createPreDeleteFinalSnapshot,
  PRE_DELETE_SNAPSHOT_TYPES,
  type PreDeleteSnapshotClients,
} from '../../../src/provisioning/final-snapshot.js';
import { SNAPSHOT_SOURCE_IDENTITY_READERS } from '../../../src/provisioning/final-snapshot/pre-delete.js';
import { RecordedIdentityMismatchError } from '../../../src/provisioning/recorded-identity.js';

const TYPE = 'AWS::Redshift::Cluster';
const MINE = 'arn:aws:redshift:us-east-1:123456789012:namespace:mine';
const OTHER = 'arn:aws:redshift:us-east-1:123456789012:namespace:other';
const logger = { info: vi.fn(), debug: vi.fn() };

let sent: string[];
beforeEach(() => {
  vi.useFakeTimers();
  sent = [];
});
afterEach(() => vi.useRealTimers());

/** `namespaces` answers DescribeClusters in turn, the last one stays; an Error is thrown. */
function clients(...namespaces: Array<string | undefined | Error>): PreDeleteSnapshotClients {
  let at = 0;
  const redshift = {
    send: vi.fn(async (command: { constructor: { name: string } }) => {
      const name = command.constructor.name;
      sent.push(name);
      if (name === 'DescribeClustersCommand') {
        const answer = namespaces[Math.min(at++, namespaces.length - 1)];
        if (answer instanceof Error) throw answer;
        return { Clusters: [{ ClusterStatus: 'available', ClusterNamespaceArn: answer }] };
      }
      if (name === 'DescribeClusterSnapshotsCommand') {
        return sent.includes('CreateClusterSnapshotCommand')
          ? { Snapshots: [{ Status: 'available' }] }
          : { Snapshots: [] };
      }
      return {};
    }),
  };
  return { ec2: {}, elastiCache: {}, redshift } as unknown as PreDeleteSnapshotClients;
}

async function run(
  c: PreDeleteSnapshotClients,
  attributes: Record<string, unknown> | undefined
): Promise<unknown> {
  const result = createPreDeleteFinalSnapshot(TYPE, 'my-cluster', 'Cluster', c, logger, {
    recorded: { recordedAttributes: attributes },
  }).catch((error: unknown) => error);
  await vi.runAllTimersAsync();
  return result;
}

describe('a pre-delete final snapshot of a resource whose name another one took (#8926)', () => {
  it('every pre-delete type whose delete compares an identity has a reader here', () => {
    expect(Object.keys(SNAPSHOT_SOURCE_IDENTITY_READERS).sort()).toEqual(
      [...PRE_DELETE_SNAPSHOT_TYPES].filter((type) => Object.hasOwn(DELETE_IDENTITY_ATTRIBUTES, type)).sort()
    );
    expect(DELETE_IDENTITY_ATTRIBUTES[TYPE]).toBe('ClusterNamespaceArn');
  });

  it('refuses before any snapshot call', async () => {
    const error = await run(clients(OTHER), { ClusterNamespaceArn: MINE });
    expect(error).toBeInstanceOf(RecordedIdentityMismatchError);
    expect(sent).toEqual(['DescribeClustersCommand', 'DescribeClustersCommand']);
  });

  it("snapshots the stack's own cluster", async () => {
    expect(await run(clients(MINE), { ClusterNamespaceArn: MINE })).toMatch(/^my-cluster-final-/);
    expect(sent[0]).toBe('DescribeClustersCommand');
    expect(sent).toContain('CreateClusterSnapshotCommand');
  });

  it('a stale first answer is read again', async () => {
    expect(await run(clients(OTHER, MINE), { ClusterNamespaceArn: MINE })).toMatch(/^my-cluster-final-/);
  });

  it.each([[undefined], [{}], [{ ClusterNamespaceArn: '***' }]])(
    'a record without the value (%o) is snapshotted with no read first',
    async (attributes) => {
      expect(await run(clients(OTHER), attributes)).toMatch(/^my-cluster-final-/);
      expect(sent[0]).toBe('DescribeClusterSnapshotsCommand');
    }
  );

  it('a failed read takes no snapshot', async () => {
    const error = await run(clients(new Error('Throttled')), { ClusterNamespaceArn: MINE });
    expect(error).toMatchObject({
      code: 'FINAL_SNAPSHOT_FAILED',
      message: expect.stringContaining('No snapshot was taken and the resource was NOT deleted.'),
    });
    expect(sent).toEqual(['DescribeClustersCommand']);
  });

  it('an answer without the value takes no snapshot', async () => {
    const error = await run(clients(undefined), { ClusterNamespaceArn: MINE });
    expect((error as Error).message).toContain('AWS answered without its ClusterNamespaceArn');
    expect(sent).toEqual(['DescribeClustersCommand']);
  });

  it('a cluster that is gone is not snapshotted, whatever takes the name next', async () => {
    const gone = Object.assign(new Error('Cluster my-cluster not found.'), { name: 'ClusterNotFoundFault' });
    expect(await run(clients(gone, OTHER), { ClusterNamespaceArn: MINE })).toBeNull();
    expect(sent).toEqual(['DescribeClustersCommand', 'DescribeClusterSnapshotsCommand']);
  });

  it('a snapshot an earlier attempt started is still waited for once the cluster is gone', async () => {
    const id = 'my-cluster-final-20261223-010101';
    const gone = Object.assign(new Error('Cluster my-cluster not found.'), { name: 'ClusterNotFoundFault' });
    const c = clients(gone);
    const states = ['creating', 'creating', 'available'];
    const send = vi.mocked(c.redshift.send) as unknown as ReturnType<typeof vi.fn>;
    const base = send.getMockImplementation()!;
    send.mockImplementation(async (command: { constructor: { name: string } }) => {
      const answer: unknown = await base(command);
      return command.constructor.name === 'DescribeClusterSnapshotsCommand'
        ? { Snapshots: [{ SnapshotIdentifier: id, Status: states.shift() ?? 'available' }] }
        : answer;
    });
    expect(await run(c, { ClusterNamespaceArn: MINE })).toBe(id);
    expect(states).toEqual([]);
    expect(sent).not.toContain('CreateClusterSnapshotCommand');
  });
});
