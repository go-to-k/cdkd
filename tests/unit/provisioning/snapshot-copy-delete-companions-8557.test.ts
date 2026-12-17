import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';

/**
 * go-to-k/cdkd#8557: the snapshots Redshift copied to another region, which
 * a delete was MEASURED to leave, named after the delete:
 *
 * - `AWS::Redshift::Cluster` with cross-region snapshot copy;
 * - `AWS::RedshiftServerless::Namespace` with `SnapshotCopyConfigurations`.
 */

type Handler = (cmd: { constructor: { name: string }; input: Record<string, unknown> }) => unknown;

const calls = vi.hoisted(() => [] as string[]);
const mockCloudControlSend = vi.hoisted(() => vi.fn());
const redshift = vi.hoisted(() => new Map<string, Handler>());
const serverless = vi.hoisted(() => new Map<string, Handler>());
const warnSpy = vi.hoisted(() => vi.fn());

vi.mock('../../../src/utils/ambient-client-defaults.js', () => ({
  ambientClientDefaults: () => ({ credentials: async () => ({ accessKeyId: 'B', secretAccessKey: 'b' }) }),
}));

vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({
    cloudControl: {
      send: mockCloudControlSend,
      config: {
        region: () => Promise.resolve('us-east-1'),
        credentials: async () => ({ accessKeyId: 'A', secretAccessKey: 'a' }),
      },
    },
  }),
}));

function regional(handlers: Map<string, Handler>) {
  return class {
    region: string;
    constructor(config: { region: string }) {
      this.region = config.region;
    }
    send(cmd: { constructor: { name: string }; input: Record<string, unknown> }, options?: { abortSignal?: AbortSignal }) {
      calls.push(`${cmd.constructor.name}@${this.region}`);
      // A read under an already-aborted signal is a read that never ran.
      if (options?.abortSignal?.aborted === true) return Promise.reject(new Error('aborted'));
      const handler = handlers.get(this.region);
      return Promise.resolve(handler?.(cmd) ?? {});
    }
  };
}

vi.mock('@aws-sdk/client-redshift', async (orig) => ({
  ...(await orig<Record<string, unknown>>()),
  RedshiftClient: regional(redshift),
}));

vi.mock('@aws-sdk/client-redshift-serverless', async (orig) => ({
  ...(await orig<Record<string, unknown>>()),
  RedshiftServerlessClient: regional(serverless),
}));

vi.mock('../../../src/utils/logger.js', () => {
  const child = {
    debug: vi.fn(),
    info: vi.fn(),
    warn: warnSpy,
    error: vi.fn(),
    child: vi.fn(function (this: unknown) {
      return this;
    }),
  };
  return {
    getLogger: () => ({ child: () => child, debug: vi.fn(), info: vi.fn(), warn: warnSpy, error: vi.fn() }),
  };
});

import { CloudControlProvider } from '../../../src/provisioning/cloud-control-provider.js';

const CLUSTER = 'AWS::Redshift::Cluster';
const NAMESPACE = 'AWS::RedshiftServerless::Namespace';
const CREATED = '2026-12-17T21:40:38.337Z';

function cc(): void {
  mockCloudControlSend.mockImplementation((cmd: { constructor: { name: string } }) => {
    const name = cmd.constructor.name;
    calls.push(name);
    if (name === 'DeleteResourceCommand') return Promise.resolve({ ProgressEvent: { RequestToken: 't' } });
    if (name === 'GetResourceRequestStatusCommand') {
      return Promise.resolve({ ProgressEvent: { OperationStatus: 'SUCCESS', Operation: 'DELETE' } });
    }
    return Promise.reject(Object.assign(new Error('gone'), { name: 'ResourceNotFoundException' }));
  });
}

function provider(): CloudControlProvider {
  const p = new CloudControlProvider();
  (p as unknown as { sleep: () => Promise<void> }).sleep = () => Promise.resolve();
  return p;
}

const warnings = (): string[] => warnSpy.mock.calls.map((c) => String(c[0]));

const at = (call: string): number => calls.indexOf(call);

describe('Redshift cluster delete names the cross-region snapshot copies (#8557)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    calls.length = 0;
    redshift.clear();
    cc();
  });

  function cluster(copyRegion: string | undefined): void {
    redshift.set('us-east-1', (cmd) =>
      cmd.constructor.name === 'DescribeClustersCommand'
        ? {
            Clusters: [
              {
                ClusterIdentifier: 'rs1',
                ClusterCreateTime: new Date(CREATED),
                ...(copyRegion !== undefined && {
                  ClusterSnapshotCopyStatus: { DestinationRegion: copyRegion, RetentionPeriod: 7 },
                }),
              },
            ],
          }
        : undefined
    );
  }

  it('reads the live copy status before the delete and names each copy of THIS cluster after it, across pages', async () => {
    cluster('us-west-2');
    redshift.set('us-west-2', (cmd) => {
      if (cmd.constructor.name !== 'DescribeClusterSnapshotsCommand') return undefined;
      expect(cmd.input['ClusterIdentifier']).toBe('rs1');
      if (cmd.input['Marker'] === undefined) {
        return {
          Snapshots: [
            { SnapshotIdentifier: 'copy:rs:rs1-auto', SnapshotType: 'automated', SourceRegion: 'us-east-1', ClusterCreateTime: new Date(CREATED) },
            // An earlier cluster of the same name: another creation time.
            { SnapshotIdentifier: 'copy:old', SnapshotType: 'manual', SourceRegion: 'us-east-1', ClusterCreateTime: new Date('2025-01-01T00:00:00Z') },
            // Copied from another region.
            { SnapshotIdentifier: 'copy:eu', SnapshotType: 'manual', SourceRegion: 'eu-west-1', ClusterCreateTime: new Date(CREATED) },
          ],
          Marker: 'm2',
        };
      }
      return {
        Snapshots: [
          { SnapshotIdentifier: 'copy:rs1-manual', SnapshotType: 'manual', SourceRegion: 'us-east-1', ClusterCreateTime: CREATED },
        ],
      };
    });
    await provider().delete('Cluster', 'rs1', CLUSTER, { DestinationRegion: 'us-west-2' });
    expect(at('DescribeClustersCommand@us-east-1')).toBeLessThan(at('DeleteResourceCommand'));
    expect(at('DescribeClusterSnapshotsCommand@us-west-2')).toBeGreaterThan(at('DeleteResourceCommand'));
    const text = warnings().find((w) => w.includes('may have created'))!;
    // An automated copy is named, never with a delete AWS refuses.
    expect(text).toContain(
      'Redshift automated snapshot copy:rs:rs1-auto in us-west-2, copied by the cross-region snapshot copy; ' +
        'Redshift deletes it when the copy retention period (7 days from the copy) ends'
    );
    expect(text).not.toContain('--snapshot-identifier copy:rs:rs1-auto');
    expect(text).toContain(
      'aws redshift delete-cluster-snapshot --snapshot-identifier copy:rs1-manual --snapshot-cluster-identifier rs1 --region us-west-2'
    );
    expect(text).toContain('which may have been created by the cross-region snapshot copy: check it before deleting it');
    expect(text).toContain('Each may also be one of yours: check it before deleting it');
    expect(text).not.toContain('copy:old');
    expect(text).not.toContain('copy:eu');
    expect(text).not.toContain('--force');
  });

  it('a declared copy that never ran (CloudFormation\'s create ignores DestinationRegion) lists nothing and warns nothing', async () => {
    cluster(undefined);
    await provider().delete('Cluster', 'rs1', CLUSTER, { DestinationRegion: 'us-west-2' });
    expect(calls).toContain('DescribeClustersCommand@us-east-1');
    expect(calls.some((c) => c.startsWith('DescribeClusterSnapshotsCommand'))).toBe(false);
    expect(warnings().filter((w) => w.includes('Redshift'))).toEqual([]);
  });

  it('a record that declares no copy makes no Redshift call', async () => {
    cluster('us-west-2');
    await provider().delete('Cluster', 'rs1', CLUSTER, { NodeType: 'ra3.large' });
    expect(calls.filter((c) => c.includes('@'))).toEqual([]);
  });

  it('says nothing when the destination holds no copy of the cluster', async () => {
    cluster('us-west-2');
    redshift.set('us-west-2', () => ({ Snapshots: [] }));
    await provider().delete('Cluster', 'rs1', CLUSTER, { DestinationRegion: 'us-west-2' });
    expect(calls).toContain('DescribeClusterSnapshotsCommand@us-west-2');
    expect(warnings().filter((w) => w.includes('Redshift'))).toEqual([]);
  });
});

describe('Redshift Serverless namespace delete names the copied snapshots (#8557)', () => {
  const ID = '3161d837-7b59-4a6d-9345-3bd3c90d2030';

  beforeEach(() => {
    vi.clearAllMocks();
    calls.length = 0;
    serverless.clear();
    cc();
    serverless.set('us-east-1', (cmd) => {
      if (cmd.constructor.name === 'GetNamespaceCommand') {
        return { namespace: { namespaceName: 'ns1', namespaceId: ID } };
      }
      if (cmd.constructor.name === 'ListSnapshotCopyConfigurationsCommand') {
        return {
          snapshotCopyConfigurations: [{ destinationRegion: 'us-west-2' }, { destinationRegion: 'eu-west-1' }],
        };
      }
      return undefined;
    });
  });

  it('reads the copy configurations before the delete and names each copy of THIS namespace after it, in its region', async () => {
    serverless.set('us-west-2', (cmd) =>
      cmd.constructor.name === 'ListSnapshotsCommand'
        ? {
            snapshots: [
              { snapshotName: 'copy:snap1', namespaceArn: `arn:aws:redshift-serverless:us-west-2:123456789012:namespace/${ID}` },
              // A later namespace of the same name.
              { snapshotName: 'copy:other', namespaceArn: 'arn:aws:redshift-serverless:us-west-2:123456789012:namespace/aaaa' },
            ],
          }
        : undefined
    );
    serverless.set('eu-west-1', () => ({ snapshots: [] }));
    await provider().delete('Ns', 'ns1', NAMESPACE, {
      SnapshotCopyConfigurations: [{ DestinationRegion: 'us-west-2' }],
    });
    expect(at('GetNamespaceCommand@us-east-1')).toBeLessThan(at('DeleteResourceCommand'));
    expect(at('ListSnapshotCopyConfigurationsCommand@us-east-1')).toBeLessThan(at('DeleteResourceCommand'));
    expect(at('ListSnapshotsCommand@us-west-2')).toBeGreaterThan(at('DeleteResourceCommand'));
    expect(calls).toContain('ListSnapshotsCommand@eu-west-1');
    const text = warnings().find((w) => w.includes('may have created'))!;
    expect(text).toContain('aws redshift-serverless delete-snapshot --snapshot-name copy:snap1 --region us-west-2');
    expect(text).toContain('which may have been created by the snapshot copy configuration: check it before deleting it');
    expect(text).not.toContain('copy:other');
    // The account id in an ARN is never printed.
    expect(text).not.toContain('123456789012');
  });

  it('a record that declares no copy configuration makes no Redshift Serverless call', async () => {
    await provider().delete('Ns', 'ns1', NAMESPACE, { NamespaceName: 'ns1' });
    expect(calls.filter((c) => c.includes('@'))).toEqual([]);
  });

  it('a namespace whose copy configurations are gone lists nothing', async () => {
    serverless.set('us-east-1', (cmd) =>
      cmd.constructor.name === 'GetNamespaceCommand'
        ? { namespace: { namespaceId: ID } }
        : { snapshotCopyConfigurations: [] }
    );
    await provider().delete('Ns', 'ns1', NAMESPACE, {
      SnapshotCopyConfigurations: [{ DestinationRegion: 'us-west-2' }],
    });
    expect(calls.some((c) => c.startsWith('ListSnapshotsCommand'))).toBe(false);
    expect(warnings().filter((w) => w.includes('Redshift'))).toEqual([]);
  });
});
