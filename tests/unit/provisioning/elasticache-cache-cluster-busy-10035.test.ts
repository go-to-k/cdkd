// go-to-k/cdkd#10035: AWS refuses ModifyCacheCluster and DeleteCacheCluster while the cluster is
// not `available`. cdkd waits and sends the call again, as it does for RDS.
import { beforeEach, describe, expect, it, vi } from 'vite-plus/test';

const send = vi.hoisted(() => vi.fn());
vi.mock('@aws-sdk/client-elasticache', async () => ({
  ...(await vi.importActual<object>('@aws-sdk/client-elasticache')),
  ElastiCacheClient: vi.fn(() => ({ send, config: { region: async () => 'us-east-1' } })),
}));
vi.mock('../../../src/utils/logger.js', () => {
  const child: Record<string, unknown> = {};
  for (const level of ['debug', 'info', 'warn', 'error']) child[level] = vi.fn();
  child['child'] = () => child;
  return { getLogger: () => child };
});

import {
  disarmInterruptWatchForTests,
  interruptWatchTestSeam,
  startInterruptWatch,
} from '../../../src/provisioning/interrupt-watch.js';
import { ElastiCacheProvider } from '../../../src/provisioning/providers/elasticache-provider.js';

const TYPE = 'AWS::ElastiCache::CacheCluster';
const fault = (message: string): Error =>
  Object.assign(new Error(message), { name: 'InvalidCacheClusterStateFault' });
const refusals = {
  Modify: () => fault('Cache cluster is not in available state.'),
  Delete: (status: string) =>
    fault(
      `Can only delete cache clusters with state in: available, failed. Cluster c has state: ${status}.`
    ),
};

/** AWS refuses while the cluster is busy; each describe moves it one status on. */
function cluster(statuses: string[]) {
  const calls: string[] = [];
  let deleted = false;
  const inputs: unknown[] = [];
  send.mockImplementation(async (cmd: { constructor: { name: string }; input: unknown }) => {
    const name = cmd.constructor.name.replace('Command', '');
    const status = statuses[0]!;
    if (name === 'DescribeCacheClusters') {
      if (deleted) throw Object.assign(new Error('gone'), { name: 'CacheClusterNotFoundFault' });
      const answer = { CacheClusters: [{ CacheClusterStatus: status, CacheNodes: [] }] };
      if (statuses.length > 1) statuses.shift();
      return answer;
    }
    if (name === 'ModifyCacheCluster' || name === 'DeleteCacheCluster') {
      calls.push(name);
      inputs.push(cmd.input);
      if (status !== 'available') {
        throw name === 'ModifyCacheCluster' ? refusals.Modify() : refusals.Delete(status);
      }
      if (name === 'DeleteCacheCluster') deleted = true;
    }
    return {};
  });
  return { calls, inputs };
}

function provider(): ElastiCacheProvider {
  const made = new ElastiCacheProvider();
  (made as unknown as { sleep: () => Promise<void> }).sleep = async () => undefined;
  return made;
}
const update = () =>
  provider().update('Redis', 'c', TYPE, { SnapshotRetentionLimit: 1 }, { SnapshotRetentionLimit: 0 });

describe('a cache cluster that is not available (#10035)', () => {
  beforeEach(() => {
    send.mockReset();
    vi.useFakeTimers({ shouldAdvanceTime: true, advanceTimeDelta: 5_000 });
    return () => vi.useRealTimers();
  });

  for (const busy of ['creating', 'modifying', 'snapshotting', 'rebooting cluster nodes']) {
    it(`update waits out '${busy}' and sends the same request again`, async () => {
      const { calls, inputs } = cluster([busy, busy, busy, 'available']);
      await update();
      expect(calls.length).toBeGreaterThan(1);
      expect(inputs.at(-1)).toEqual(inputs[0]);
    });

    it(`delete waits out '${busy}'`, async () => {
      const { calls, inputs } = cluster([busy, busy, busy, 'available']);
      await provider().delete('Redis', 'c', TYPE, {});
      expect(calls.length).toBeGreaterThan(1);
      expect(inputs.at(-1)).toEqual(inputs[0]);
    });
  }

  it('keeps the final snapshot on every repeated delete', async () => {
    const { inputs } = cluster(['creating', 'creating', 'creating', 'available']);
    await provider().delete('Redis', 'c', TYPE, {}, { finalSnapshotIdentifier: 'snap' } as never);
    expect(inputs.length).toBeGreaterThan(1);
    for (const input of inputs) expect(input).toHaveProperty('FinalSnapshotIdentifier', 'snap');
  });

  it('joins a delete already under way, without a second one', async () => {
    let reads = 0;
    let deletes = 0;
    send.mockImplementation(async (cmd: { constructor: { name: string } }) => {
      if (cmd.constructor.name === 'DeleteCacheClusterCommand') {
        deletes++;
        throw refusals.Delete('deleting');
      }
      if (++reads < 3) return { CacheClusters: [{ CacheClusterStatus: 'deleting' }] };
      throw Object.assign(new Error('gone'), { name: 'CacheClusterNotFoundFault' });
    });
    await provider().delete('Redis', 'c', TYPE, {});
    expect(deletes).toBe(1);
  });

  it('deletes a cluster whose create ended failed, and one that someone else deletes', async () => {
    for (const end of ['failed', 'deleting']) {
      const statuses = [...Array<string>(6).fill('creating'), end, end];
      let deletes = 0;
      let gone = false;
      send.mockReset();
      send.mockImplementation(async (cmd: { constructor: { name: string } }) => {
        const missing = Object.assign(new Error('gone'), { name: 'CacheClusterNotFoundFault' });
        if (cmd.constructor.name === 'DeleteCacheClusterCommand') {
          deletes++;
          if (gone) throw missing;
          if (statuses[0] !== 'failed') throw refusals.Delete(statuses[0]!);
          gone = true;
          return {};
        }
        if (gone) throw missing;
        const status = statuses.shift();
        if (statuses.length === 0) gone = true;
        return { CacheClusters: [{ CacheClusterStatus: status }] };
      });
      await provider().delete('Redis', 'c', TYPE, {});
      expect(deletes, end).toBe(end === 'failed' ? 2 : 1);
    }
  });

  it('does not delete a new cluster that takes the name of the one being deleted', async () => {
    const statuses = [...Array<string>(6).fill('creating'), 'deleting', 'deleting', 'available'];
    let deletes = 0;
    let last = 'creating';
    send.mockImplementation(async (cmd: { constructor: { name: string } }) => {
      if (cmd.constructor.name === 'DeleteCacheClusterCommand') {
        deletes++;
        if (last === 'available') return {};
        throw refusals.Delete(last);
      }
      last = statuses.shift() ?? 'gone';
      if (last === 'gone') {
        throw Object.assign(new Error('gone'), { name: 'CacheClusterNotFoundFault' });
      }
      return { CacheClusters: [{ CacheClusterStatus: last }] };
    });
    await provider().delete('Redis', 'c', TYPE, {});
    expect(deletes).toBe(1);
  });

  it('does not take a foreign delete for its own when a final snapshot is owed', async () => {
    for (const first of ['creating', 'deleting']) {
      let deletes = 0;
      let reads = 0;
      let snapshotReads = 0;
      send.mockReset();
      send.mockImplementation(async (cmd: { constructor: { name: string } }) => {
        if (cmd.constructor.name === 'DeleteCacheClusterCommand') {
          deletes++;
          throw refusals.Delete(first);
        }
        if (cmd.constructor.name === 'DescribeSnapshotsCommand') {
          snapshotReads++;
          return { Snapshots: [] };
        }
        if (++reads > 12) {
          throw Object.assign(new Error('gone'), { name: 'CacheClusterNotFoundFault' });
        }
        return { CacheClusters: [{ CacheClusterStatus: reads < 3 ? first : 'deleting' }] };
      });
      await expect(
        provider().delete('Redis', 'c', TYPE, {}, { finalSnapshotIdentifier: 'snap' } as never),
        first
      ).rejects.toThrow('Can only delete cache clusters with state in');
      expect(deletes, first).toBe(1);
      expect(snapshotReads, first).toBeGreaterThan(1);
    }
  });

  it('ends on a status that does not clear by itself', async () => {
    cluster(['creating', 'incompatible-network']);
    await expect(update()).rejects.toThrow(/incompatible-network/);
  });

  it('does not repeat the same fault with another meaning', async () => {
    let sent = 0;
    send.mockImplementation(async (cmd: { constructor: { name: string } }) => {
      if (cmd.constructor.name === 'ModifyCacheClusterCommand') {
        sent++;
        throw fault('The cluster belongs to a replication group.');
      }
      return { CacheClusters: [{ CacheClusterStatus: 'available' }] };
    });
    await expect(update()).rejects.toThrow();
    expect(sent).toBe(1);
  });

  it.each([
    ['update', () => update()],
    ['delete', () => provider().delete('Redis', 'c', TYPE, {})],
  ])('%s sends nothing more after a Ctrl-C during the wait', async (_name, run) => {
    interruptWatchTestSeam.commandOwnsInterrupts = () => true;
    interruptWatchTestSeam.forceQuit = () => undefined;
    const { calls } = cluster(['creating', 'creating', 'creating', 'available']);
    const answer = send.getMockImplementation()!;
    send.mockImplementation(async (cmd: { constructor: { name: string } }) => {
      if (calls.length > 0) process.emit('SIGINT');
      return answer(cmd);
    });
    const other = (): void => undefined;
    process.on('SIGINT', other);
    startInterruptWatch('arms the shared handler').dispose();
    try {
      await expect(run()).rejects.toThrow();
      expect(calls).toHaveLength(1);
    } finally {
      process.off('SIGINT', other);
      disarmInterruptWatchForTests();
      delete interruptWatchTestSeam.commandOwnsInterrupts;
      delete interruptWatchTestSeam.forceQuit;
    }
  });

  it('a not-found answer to the repeated delete is confirmed before the record is dropped', async () => {
    let deletes = 0;
    send.mockImplementation(async (cmd: { constructor: { name: string } }) => {
      if (cmd.constructor.name === 'DeleteCacheClusterCommand') {
        deletes++;
        if (deletes === 1) throw refusals.Delete('creating');
        throw Object.assign(new Error('not found'), { name: 'CacheClusterNotFoundFault' });
      }
      return { CacheClusters: [{ CacheClusterStatus: 'available' }] };
    });
    await expect(provider().delete('Redis', 'c', TYPE, {})).rejects.toThrow();
    expect(deletes).toBe(2);
  });

  it('names the nodes to remove from what the cluster lists once it is available', async () => {
    const removed: unknown[] = [];
    let nodes: string[] = [];
    send.mockImplementation(
      async (cmd: { constructor: { name: string }; input: Record<string, unknown> }) => {
        if (cmd.constructor.name === 'ModifyCacheClusterCommand') {
          removed.push(cmd.input['CacheNodeIdsToRemove']);
          if (removed.length === 1) {
            nodes = ['0001', '0002', '0003'];
            throw refusals.Modify();
          }
          nodes = ['0002', '0003'];
          return {};
        }
        return {
          CacheClusters: [
            {
              CacheClusterStatus: 'available',
              NumCacheNodes: nodes.length,
              CacheNodes: nodes.map((CacheNodeId) => ({ CacheNodeId, CacheNodeStatus: 'available' })),
            },
          ],
        };
      }
    );
    await provider().update('Memcached', 'c', TYPE, { NumCacheNodes: 2 }, { NumCacheNodes: 3 });
    expect(removed).toEqual([undefined, ['0001']]);
  });
});
