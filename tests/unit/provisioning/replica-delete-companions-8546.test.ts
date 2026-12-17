import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';

/**
 * go-to-k/cdkd#8546: the same-service copies other than EFS's that a delete
 * was MEASURED to leave, each named after the delete:
 *
 * - `AWS::ECR::ReplicationConfiguration`: the destination repositories ECR
 *   created (the delete only empties the configuration);
 * - `AWS::RDS::DBInstance`: the automated backups replicated to another
 *   region (kept `retained`), on the Cloud Control route and the SDK route.
 */

const calls = vi.hoisted(() => [] as string[]);
const mockCloudControlSend = vi.hoisted(() => vi.fn());
const ecrByRegion = vi.hoisted(() => new Map<string, (cmd: unknown) => unknown>());
const mockRdsSend = vi.hoisted(() => vi.fn());
const warnSpy = vi.hoisted(() => vi.fn());

vi.mock('../../../src/utils/ambient-client-defaults.js', () => ({
  ambientClientDefaults: () => ({ credentials: async () => ({ accessKeyId: 'B', secretAccessKey: 'b' }) }),
}));

vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({
    cloudControl: {
      send: mockCloudControlSend,
      config: {
        region: () => Promise.resolve('us-west-1'),
        credentials: async () => ({ accessKeyId: 'A', secretAccessKey: 'a' }),
      },
    },
  }),
}));

vi.mock('@aws-sdk/client-ecr', async (orig) => ({
  ...(await orig<Record<string, unknown>>()),
  ECRClient: class {
    region: string;
    constructor(config: { region: string }) {
      this.region = config.region;
    }
    send(cmd: unknown) {
      calls.push(`${(cmd as { constructor: { name: string } }).constructor.name}@${this.region}`);
      return Promise.resolve(ecrByRegion.get(this.region)?.(cmd) ?? { repositories: [] });
    }
  },
}));

vi.mock('@aws-sdk/client-rds', async (orig) => ({
  ...(await orig<Record<string, unknown>>()),
  RDSClient: class {
    config = { region: () => Promise.resolve('us-east-1') };
    send(cmd: unknown) {
      calls.push((cmd as { constructor: { name: string } }).constructor.name);
      return mockRdsSend(cmd);
    }
  },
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
import { RDSProvider } from '../../../src/provisioning/providers/rds-provider.js';

const REGISTRY = '123456789012';
const ECR = 'AWS::ECR::ReplicationConfiguration';
const RDS = 'AWS::RDS::DBInstance';
const DBI = 'db-ABCDEFGHIJKLMNOPQRSTUVWXYZ';
const BACKUP_ARN = `arn:aws:rds:us-east-2:${REGISTRY}:auto-backup:ab-xyz`;

function cc(model?: Record<string, unknown>): void {
  mockCloudControlSend.mockImplementation((cmd: { constructor: { name: string } }) => {
    const name = cmd.constructor.name;
    calls.push(name);
    if (name === 'DeleteResourceCommand') return Promise.resolve({ ProgressEvent: { RequestToken: 't' } });
    if (name === 'GetResourceRequestStatusCommand') {
      return Promise.resolve({ ProgressEvent: { OperationStatus: 'SUCCESS', Operation: 'DELETE' } });
    }
    if (name === 'GetResourceCommand' && model !== undefined) {
      return Promise.resolve({ ResourceDescription: { Properties: JSON.stringify(model) } });
    }
    return Promise.reject(Object.assign(new Error('gone'), { name: 'ResourceNotFoundException' }));
  });
}

const warnings = (): string[] => warnSpy.mock.calls.map((c) => String(c[0]));

function ecrModel(destinations: Array<{ Region: string; RegistryId?: string }>, prefix?: string) {
  return {
    RegistryId: REGISTRY,
    ReplicationConfiguration: {
      Rules: [
        {
          Destinations: destinations,
          ...(prefix !== undefined && { RepositoryFilters: [{ Filter: prefix, FilterType: 'PREFIX_MATCH' }] }),
        },
      ],
    },
  };
}

const repos = (...names: string[]) => () => ({ repositories: names.map((repositoryName) => ({ repositoryName })) });

describe('ECR replication configuration delete names the replicated repositories (#8546)', () => {
  let provider: CloudControlProvider;
  beforeEach(() => {
    vi.clearAllMocks();
    calls.length = 0;
    ecrByRegion.clear();
    provider = new CloudControlProvider();
    (provider as unknown as { sleep: () => Promise<void> }).sleep = () => Promise.resolve();
  });

  it('reads before the delete and names each destination repository a filter matches, in its own region', async () => {
    cc(ecrModel([{ Region: 'us-west-2', RegistryId: REGISTRY }], 'app/'));
    ecrByRegion.set('us-west-1', repos('app/web', 'app/api', 'other'));
    ecrByRegion.set('us-west-2', repos('app/web', 'other', 'unrelated'));
    await provider.delete('Repl', REGISTRY, ECR, {});
    expect(calls.indexOf('DescribeRepositoriesCommand@us-west-2')).toBeLessThan(calls.indexOf('DeleteResourceCommand'));
    const text = warnings().find((w) => w.includes('may have created'))!;
    expect(text).toContain('aws ecr delete-repository --repository-name app/web --region us-west-2');
    expect(text).not.toContain('--force');
    expect(text).not.toContain('ECR created resources');
    expect(text).toContain('which may have been created by replication: check its images first');
    // The check comes before the delete, which refuses a repository with images.
    const check = text.indexOf('aws ecr describe-images --repository-name app/web --region us-west-2');
    expect(check).toBeGreaterThanOrEqual(0);
    expect(check).toBeLessThan(text.indexOf('aws ecr delete-repository --repository-name app/web'));
    expect(text).toContain('the delete refuses a repository that still holds images');
    // Not replicated (filter), or not in the destination.
    expect(text).not.toContain('--repository-name other');
    expect(text).not.toContain('app/api');
    expect(text).toContain('a repository of yours with that name receives the copies too');
    // The registry (an account id) is never printed.
    expect(text).not.toContain(REGISTRY);
  });

  it('a rule without a filter names a pre-existing same-named destination only cautiously, never with --force', async () => {
    // Another stack's repository in the destination region that shares a name
    // with a source repository: it cannot be told from a replicated one.
    cc(ecrModel([{ Region: 'us-west-2', RegistryId: REGISTRY }]));
    ecrByRegion.set('us-west-1', repos('shared/name'));
    ecrByRegion.set('us-west-2', repos('shared/name'));
    await provider.delete('Repl', REGISTRY, ECR, {});
    const text = warnings().join('\n');
    expect(text).toContain('ECR repository shared/name in us-west-2, which may have been created by replication');
    expect(text).toContain('Each may also be one of yours: check it before deleting it');
    expect(text).not.toContain('--force');
    expect(text).not.toContain('ECR created resources for it');
  });

  it("names another account's destination as not identified, without its account id", async () => {
    cc(ecrModel([{ Region: 'eu-west-1', RegistryId: '210987654321' }]));
    ecrByRegion.set('us-west-1', repos('app/web'));
    await provider.delete('Repl', REGISTRY, ECR, {});
    const text = warnings().join('\n');
    expect(text).toContain("not identified: the repositories replication created in another account's registry in eu-west-1");
    expect(text).not.toContain('210987654321');
    expect(calls).not.toContain('DescribeRepositoriesCommand@eu-west-1');
  });

  it('says nothing when no destination holds a replicated repository', async () => {
    cc(ecrModel([{ Region: 'us-west-2' }]));
    ecrByRegion.set('us-west-1', repos('app/web'));
    await provider.delete('Repl', REGISTRY, ECR, {});
    expect(warnings().filter((w) => w.includes('ECR'))).toEqual([]);
  });
});

describe('RDS instance delete names the replicated automated backups (#8546)', () => {
  const described = {
    DBInstances: [
      {
        DBInstanceIdentifier: 'db1',
        DBInstanceStatus: 'available',
        DbiResourceId: DBI,
        DBInstanceAutomatedBackupsReplications: [
          { DBInstanceAutomatedBackupsArn: BACKUP_ARN },
        ],
      },
    ],
  };

  beforeEach(() => {
    vi.clearAllMocks();
    calls.length = 0;
  });

  it('on the Cloud Control route: read before the delete, named after it by ARN', async () => {
    mockRdsSend.mockResolvedValue(described);
    cc();
    const provider = new CloudControlProvider();
    (provider as unknown as { sleep: () => Promise<void> }).sleep = () => Promise.resolve();
    await provider.delete('Db', 'db1', RDS, { AutomaticBackupReplicationRegion: 'us-east-2' });
    expect(calls.indexOf('DescribeDBInstancesCommand')).toBeLessThan(calls.indexOf('DeleteResourceCommand'));
    const text = warnings().find((w) => w.includes('leaves in AWS'))!;
    expect(text).toContain(`aws rds delete-db-instance-automated-backup --db-instance-automated-backups-arn ${BACKUP_ARN} --region us-east-2`);
  });

  it('on the Cloud Control route: a record declaring no replication region makes no extra read', async () => {
    mockRdsSend.mockResolvedValue(described);
    cc();
    const provider = new CloudControlProvider();
    (provider as unknown as { sleep: () => Promise<void> }).sleep = () => Promise.resolve();
    await provider.delete('Db', 'db1', RDS, {});
    expect(calls).not.toContain('DescribeDBInstancesCommand');
  });

  it('on the SDK route: a record declaring a replication region is read once before the delete and warned after it', async () => {
    let deleted = false;
    mockRdsSend.mockImplementation((cmd: { constructor: { name: string } }) => {
      if (cmd.constructor.name === 'DeleteDBInstanceCommand') {
        deleted = true;
        return Promise.resolve({});
      }
      if (cmd.constructor.name === 'DescribeDBInstancesCommand') {
        if (deleted) return Promise.reject(Object.assign(new Error('gone'), { name: 'DBInstanceNotFoundFault' }));
        return Promise.resolve(described);
      }
      return Promise.resolve({});
    });
    const provider = new RDSProvider();
    vi.spyOn(provider as unknown as { waitForInstanceDeleted: () => Promise<void> }, 'waitForInstanceDeleted').mockResolvedValue();
    await provider.delete('Db', 'db1', RDS, { AutomaticBackupReplicationRegion: 'us-east-2' });
    expect(calls.indexOf('DescribeDBInstancesCommand')).toBeLessThan(calls.indexOf('DeleteDBInstanceCommand'));
    const text = warnings().find((w) => w.includes('replicated to another region'))!;
    expect(text).toContain(`aws rds delete-db-instance-automated-backup --db-instance-automated-backups-arn ${BACKUP_ARN} --region us-east-2`);
  });

  it('on the SDK route: an ordinary delete (no replication declared, no recorded identity) makes no extra read', async () => {
    mockRdsSend.mockResolvedValue({});
    const provider = new RDSProvider();
    vi.spyOn(provider as unknown as { waitForInstanceDeleted: () => Promise<void> }, 'waitForInstanceDeleted').mockResolvedValue();
    await provider.delete('Db', 'db1', RDS, {});
    expect(calls).not.toContain('DescribeDBInstancesCommand');
    expect(warnings().filter((w) => w.includes('replicated'))).toEqual([]);
  });
});
