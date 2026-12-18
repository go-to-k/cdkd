// go-to-k/cdkd#8475: AWS::RDS::DBCluster `EnableVPCNetworking` /
// `EnableInternetAccessGateway` on the SDK route. Every path that writes the
// network mode is driven here: CreateDBCluster, both restore calls,
// ModifyDBCluster (both flags when either changed, nothing on a removal, then
// a wait for the move), the malformed-value refusals on create and update, the
// readback and the drift comparison (declared only).
import { describe, it, expect, vi, beforeEach, afterEach } from 'vite-plus/test';

const mockSend = vi.fn();
const warn = vi.fn();

vi.mock('@aws-sdk/client-rds', async () => {
  const actual = await vi.importActual('@aws-sdk/client-rds');
  return {
    ...actual,
    RDSClient: vi.fn(() => ({
      send: mockSend,
      config: { region: () => Promise.resolve('us-east-1') },
    })),
  };
});

vi.mock('../../../src/utils/logger.js', () => {
  const childLogger = {
    debug: vi.fn(),
    info: vi.fn(),
    warn: (...args: unknown[]) => warn(...args),
    error: vi.fn(),
    child: vi.fn(function (this: unknown) {
      return this;
    }),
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

import { RDSProvider } from '../../../src/provisioning/providers/rds-provider.js';
import {
  pointInTimeRestoreInput,
  readClusterRestore,
  snapshotRestoreInput,
  type ClusterPointInTimeRestore,
  type ClusterSnapshotRestore,
} from '../../../src/provisioning/providers/rds/cluster-restore.js';
import {
  clusterNetworkingApplied,
  clusterNetworkingCombinationRefusal,
} from '../../../src/provisioning/providers/rds/cluster-networking.js';
import { PROPERTY_COVERAGE_BY_TYPE } from '../../../src/provisioning/property-coverage.js';

type Input = Record<string, unknown>;

const CLUSTER = 'AWS::RDS::DBCluster';
const KEYS = ['EnableVPCNetworking', 'EnableInternetAccessGateway'] as const;

/**
 * DescribeDBClusters answers an `available` cluster whose network mode follows
 * the last create / ModifyDBCluster (starting at `live`), unless `stuck`
 * holds it at the starting values; every other call answers `{}`.
 */
function arm(options: { live?: Input; stuck?: boolean } = {}): void {
  let mode: Input = { ...options.live };
  mockSend.mockImplementation((command: { constructor: { name: string }; input: Input }) => {
    switch (command.constructor.name) {
      case 'DescribeDBClustersCommand':
        return Promise.resolve({
          DBClusters: [
            {
              DBClusterIdentifier: 'c-1',
              DBClusterArn: 'arn:aws:rds:us-east-1:123456789012:cluster:c-1',
              Status: 'available',
              DBClusterMembers: [],
              ...mode,
            },
          ],
        });
      case 'CreateDBClusterCommand':
        return Promise.resolve({ DBCluster: { DBClusterIdentifier: 'c-1' } });
      case 'ModifyDBClusterCommand': {
        if (options.stuck !== true) {
          const input = command.input;
          mode = {
            ...mode,
            ...(input['EnableVPCNetworking'] !== undefined && {
              VPCNetworkingEnabled: input['EnableVPCNetworking'],
            }),
            ...(input['EnableInternetAccessGateway'] !== undefined && {
              InternetAccessGatewayEnabled: input['EnableInternetAccessGateway'],
            }),
          };
        }
        return Promise.resolve({});
      }
      case 'ListTagsForResourceCommand':
        return Promise.resolve({ TagList: [] });
      default:
        return Promise.resolve({});
    }
  });
}

function sent(name: string): Input[] {
  return mockSend.mock.calls
    .map(([command]) => command as { constructor: { name: string }; input: Input })
    .filter((command) => command.constructor.name === name)
    .map((command) => command.input);
}

const BASE: Input = {
  DBClusterIdentifier: 'c-1',
  Engine: 'aurora-postgresql',
  MasterUsername: 'admin',
};
const OUT_OF_VPC: Input = { EnableVPCNetworking: false, EnableInternetAccessGateway: true };
const IN_VPC: Input = { EnableVPCNetworking: true, EnableInternetAccessGateway: false };

describe('RDSProvider AWS::RDS::DBCluster network mode (go-to-k/cdkd#8475)', () => {
  let provider: RDSProvider;
  let sleeps: number;

  beforeEach(() => {
    mockSend.mockReset();
    warn.mockReset();
    delete process.env['CDKD_NO_WAIT'];
    provider = new RDSProvider();
    sleeps = 0;
    (provider as unknown as { sleep: (ms: number) => Promise<void> }).sleep = async () => {
      sleeps += 1;
      if (sleeps > 5) throw new Error('test sleep budget exceeded: a wait never settled');
    };
  });

  afterEach(() => {
    delete process.env['CDKD_NO_WAIT'];
  });

  const update = (next: Input, prev: Input, context?: Record<string, unknown>) =>
    provider.update('L', 'c-1', CLUSTER, { ...BASE, ...next }, { ...BASE, ...prev }, context);

  it.each(KEYS)('%s is handled, so a template declaring it keeps the SDK route', (key) => {
    expect(provider.handledProperties.get(CLUSTER)?.has(key)).toBe(true);
    expect(PROPERTY_COVERAGE_BY_TYPE.get(CLUSTER)?.sdkUnwired.has(key)).toBe(false);
  });

  describe('create', () => {
    it('sends both declared flags on CreateDBCluster, a CFn string spelling as a boolean', async () => {
      arm();
      await provider.create('L', CLUSTER, {
        ...BASE,
        EnableVPCNetworking: 'false',
        EnableInternetAccessGateway: true,
      });
      expect(sent('CreateDBClusterCommand')[0]).toMatchObject(OUT_OF_VPC);
    });

    it('sends neither when the template declares neither', async () => {
      arm();
      await provider.create('L', CLUSTER, { ...BASE });
      const input = sent('CreateDBClusterCommand')[0]!;
      for (const key of KEYS) expect(input).not.toHaveProperty(key);
    });

    it.each(KEYS)('refuses a malformed %s before any call', async (key) => {
      arm();
      await expect(provider.create('L', CLUSTER, { ...BASE, [key]: 'yes' })).rejects.toThrow(
        new RegExp(`${key} must be true or false`)
      );
      expect(mockSend).not.toHaveBeenCalled();
    });

    it("refuses a gateway alone on a non-express cluster (RDS's default keeps VPC networking on)", async () => {
      arm();
      await expect(
        provider.create('L', CLUSTER, { ...BASE, EnableInternetAccessGateway: true })
      ).rejects.toThrow(/both VPC networking and an internet access gateway.*Declare EnableVPCNetworking: false/);
      expect(mockSend).not.toHaveBeenCalled();
    });

    it('an express cluster takes a gateway alone (its default VPC networking is off)', () => {
      expect(
        clusterNetworkingCombinationRefusal(
          { ...BASE, WithExpressConfiguration: true, EnableInternetAccessGateway: true },
          'L'
        )
      ).toBeUndefined();
    });

    it('an express cluster declaring VPC networking alone is refused (its default gateway is on)', async () => {
      arm();
      await expect(
        provider.create('L', CLUSTER, {
          ...BASE,
          WithExpressConfiguration: true,
          EnableVPCNetworking: true,
        })
      ).rejects.toThrow(/both VPC networking and an internet access gateway/);
    });

    it('a restore of a gateway alone reads the non-express default (a restore takes no express configuration)', async () => {
      arm();
      await expect(
        provider.create('L', CLUSTER, {
          ...BASE,
          WithExpressConfiguration: true,
          SnapshotIdentifier: 'snap',
          EnableInternetAccessGateway: true,
        })
      ).rejects.toThrow(/both VPC networking and an internet access gateway/);
    });

    it('refuses both VPC networking and a gateway before any call, naming the fix', async () => {
      arm();
      await expect(
        provider.create('L', CLUSTER, {
          ...BASE,
          EnableVPCNetworking: true,
          EnableInternetAccessGateway: 'true',
        })
      ).rejects.toThrow(/both VPC networking and an internet access gateway.*set EnableInternetAccessGateway to false/);
      expect(mockSend).not.toHaveBeenCalled();
    });

    it('refuses a gateway beside a DBSubnetGroupName before any call, naming the fix', async () => {
      arm();
      await expect(
        provider.create('L', CLUSTER, { ...BASE, ...OUT_OF_VPC, DBSubnetGroupName: 'sng' })
      ).rejects.toThrow(/beside a DBSubnetGroupName, which RDS refuses.*Remove DBSubnetGroupName/);
      expect(mockSend).not.toHaveBeenCalled();
    });

    it('refuses the same on a restore, which sends the same members', async () => {
      arm();
      await expect(
        provider.create('L', CLUSTER, {
          ...BASE,
          ...OUT_OF_VPC,
          DBSubnetGroupName: 'sng',
          SnapshotIdentifier: 'snap',
        })
      ).rejects.toThrow(/beside a DBSubnetGroupName/);
      expect(mockSend).not.toHaveBeenCalled();
    });

    it('a subnet group beside VPC networking, or a blank one beside a gateway, is not refused', async () => {
      arm();
      await provider.create('L', CLUSTER, { ...BASE, ...IN_VPC, DBSubnetGroupName: 'sng' });
      await provider.create('L', CLUSTER, { ...BASE, ...OUT_OF_VPC, DBSubnetGroupName: '' });
      expect(sent('CreateDBClusterCommand')).toHaveLength(2);
    });

    it('a rollback re-create of a gateway beside a subnet group is left to RDS', async () => {
      arm();
      await provider.create(
        'L',
        CLUSTER,
        { ...BASE, ...OUT_OF_VPC, DBSubnetGroupName: 'sng' },
        { replayingState: true }
      );
      expect(sent('CreateDBClusterCommand')).toHaveLength(1);
    });

    it('a rollback re-create of a record holding both flags true is not refused (RDS decides)', async () => {
      arm();
      await provider.create(
        'L',
        CLUSTER,
        { ...BASE, EnableVPCNetworking: true, EnableInternetAccessGateway: true },
        { replayingState: true }
      );
      expect(sent('CreateDBClusterCommand')[0]).toMatchObject({
        EnableVPCNetworking: true,
        EnableInternetAccessGateway: true,
      });
    });

    it.each(KEYS)('a rollback re-create skipping a malformed %s sends neither flag and records neither', async (key) => {
      arm();
      const result = await provider.create(
        'L',
        CLUSTER,
        { ...BASE, ...OUT_OF_VPC, [key]: 'yes' },
        { replayingState: true }
      );
      for (const k of KEYS) {
        expect(sent('CreateDBClusterCommand')[0]).not.toHaveProperty(k);
        expect(result.effectiveProperties).not.toHaveProperty(k);
      }
      expect(warn.mock.calls.flat().join('\n')).toContain(`the replayed ${key} is not true or false`);
    });
  });

  describe('restore', () => {
    it('a point-in-time restore carries both flags', () => {
      const bag = { ...BASE, SourceDBClusterIdentifier: 'src', UseLatestRestorableTime: true, ...OUT_OF_VPC };
      const restore = readClusterRestore(bag, CLUSTER, 'L') as ClusterPointInTimeRestore;
      expect(pointInTimeRestoreInput(bag, restore, 'c-1', [], undefined, false)).toMatchObject(OUT_OF_VPC);
    });

    it('a snapshot restore carries both flags', () => {
      const bag = { ...BASE, SnapshotIdentifier: 'snap', ...IN_VPC };
      const restore = readClusterRestore(bag, CLUSTER, 'L') as ClusterSnapshotRestore;
      expect(snapshotRestoreInput(bag, restore, 'c-1', [], undefined, undefined, false)).toMatchObject(
        IN_VPC
      );
    });

    it('a restore without them sends neither', () => {
      const bag = { ...BASE, SnapshotIdentifier: 'snap' };
      const restore = readClusterRestore(bag, CLUSTER, 'L') as ClusterSnapshotRestore;
      const input = snapshotRestoreInput(bag, restore, 'c-1', [], undefined, undefined, false);
      for (const key of KEYS) expect(input).not.toHaveProperty(key);
    });
  });

  describe('update', () => {
    it('a move out of the VPC sends both flags, then waits until the cluster reports them', async () => {
      arm({ live: { VPCNetworkingEnabled: true, InternetAccessGatewayEnabled: false } });
      await update(OUT_OF_VPC, IN_VPC);
      const modify = sent('ModifyDBClusterCommand');
      expect(modify).toHaveLength(1);
      expect(modify[0]).toMatchObject({ ...OUT_OF_VPC, ApplyImmediately: true });
      // The wait read the cluster after the move went out.
      const names = mockSend.mock.calls.map(
        ([command]) => (command as { constructor: { name: string } }).constructor.name
      );
      expect(names.lastIndexOf('DescribeDBClustersCommand')).toBeGreaterThan(
        names.indexOf('ModifyDBClusterCommand')
      );
    });

    it('a change to one flag still sends the other declared one, as one move', async () => {
      arm();
      await update(
        { EnableVPCNetworking: true, EnableInternetAccessGateway: false },
        { EnableVPCNetworking: false, EnableInternetAccessGateway: false }
      );
      expect(sent('ModifyDBClusterCommand')[0]).toMatchObject(IN_VPC);
    });

    it('an unchanged mode sends neither (a string spelling of the same value included)', async () => {
      arm();
      await update(OUT_OF_VPC, { EnableVPCNetworking: 'false', EnableInternetAccessGateway: 'true' });
      for (const key of KEYS) {
        expect(sent('ModifyDBClusterCommand')[0]).not.toHaveProperty(key);
      }
    });

    it('a removal sends neither: the cluster keeps its network mode', async () => {
      arm();
      await update({}, OUT_OF_VPC);
      for (const key of KEYS) {
        expect(sent('ModifyDBClusterCommand')[0]).not.toHaveProperty(key);
      }
    });

    it('a removal warns that the cluster keeps its mode, naming each removed flag', async () => {
      arm();
      await update({}, OUT_OF_VPC);
      const line = warn.mock.calls.flat().join('\n');
      expect(line).toContain('EnableVPCNetworking and EnableInternetAccessGateway are no longer declared');
      expect(line).toContain('an internet access gateway stays on');
    });

    it('no removal warning on a replay, a drift revert, or an unchanged template', async () => {
      arm();
      await update({}, OUT_OF_VPC, { replayingState: true });
      await update({}, OUT_OF_VPC, { desiredFromAwsReadback: true });
      await update(OUT_OF_VPC, OUT_OF_VPC);
      expect(warn.mock.calls.flat().join('\n')).not.toContain('no longer declared');
    });

    describe('a rollback replay restoring a record that declares neither flag (maintainer decision: restores the pre-deploy mode, unlike CloudFormation)', () => {
      // The forward deploy (previous side) moved the cluster out of its VPC.
      const replay = (observed: Input | undefined, restored: Input = {}, forward = OUT_OF_VPC) =>
        update(restored, forward, {
          replayingState: true,
          ...(observed !== undefined && { restoredObservedProperties: observed }),
        });

      it("sends the restored record's observed mode back", async () => {
        arm();
        await replay(IN_VPC);
        expect(sent('ModifyDBClusterCommand')[0]).toMatchObject(IN_VPC);
      });

      it("falls back to RDS's default for the record's kind when nothing was observed", async () => {
        arm();
        await replay(undefined);
        expect(sent('ModifyDBClusterCommand')[0]).toMatchObject(IN_VPC);
      });

      it('an express cluster defaults to no VPC and a gateway', async () => {
        arm();
        await replay({ EnableVPCNetworking: 'yes' }, { WithExpressConfiguration: true }, IN_VPC);
        expect(sent('ModifyDBClusterCommand')[0]).toMatchObject(OUT_OF_VPC);
      });

      it('the observed mode wins over the default for the record kind', async () => {
        arm();
        await replay(OUT_OF_VPC, {}, IN_VPC);
        expect(sent('ModifyDBClusterCommand')[0]).toMatchObject(OUT_OF_VPC);
      });

      it('a restored record declaring a flag takes the template path, not the observed mode', async () => {
        arm();
        await update({ EnableVPCNetworking: true }, { EnableVPCNetworking: true }, {
          replayingState: true,
          restoredObservedProperties: OUT_OF_VPC,
        });
        for (const key of KEYS) {
          expect(sent('ModifyDBClusterCommand')[0]).not.toHaveProperty(key);
        }
      });

      it('reads the engine in any case', async () => {
        arm();
        await replay(undefined, { Engine: 'Aurora-PostgreSQL' });
        expect(sent('ModifyDBClusterCommand')[0]).toMatchObject(IN_VPC);
      });

      it('an Aurora MySQL record sends no default the engine cannot take', async () => {
        arm();
        await replay(undefined, { Engine: 'aurora-mysql' });
        for (const key of KEYS) {
          expect(sent('ModifyDBClusterCommand')[0]).not.toHaveProperty(key);
        }
      });

      it('sends no flag the forward deploy left at the restored value', async () => {
        arm();
        await update({}, { EnableVPCNetworking: true }, {
          replayingState: true,
          restoredObservedProperties: { EnableVPCNetworking: true },
        });
        expect(sent('ModifyDBClusterCommand')[0]).not.toHaveProperty('EnableVPCNetworking');
      });

      it('sends nothing when the forward deploy never declared the mode either', async () => {
        arm();
        await update({}, {}, { replayingState: true });
        for (const key of KEYS) {
          expect(sent('ModifyDBClusterCommand')[0]).not.toHaveProperty(key);
        }
      });

      it('warns nothing about a removal on a replay', async () => {
        arm();
        await replay(IN_VPC);
        expect(warn.mock.calls.flat().join('\n')).not.toContain('no longer declared');
      });
    });

    it('waits for the move: a cluster that never reports the new mode times the wait out', async () => {
      arm({ stuck: true, live: { VPCNetworkingEnabled: true, InternetAccessGatewayEnabled: false } });
      await expect(update(OUT_OF_VPC, IN_VPC)).rejects.toThrow(
        /test sleep budget exceeded|network mode change/
      );
      expect(sleeps).toBeGreaterThan(0);
    });

    it('under --no-wait sends the move and does not wait', async () => {
      process.env['CDKD_NO_WAIT'] = 'true';
      arm({ stuck: true, live: { VPCNetworkingEnabled: true, InternetAccessGatewayEnabled: false } });
      await update(OUT_OF_VPC, IN_VPC);
      expect(sent('ModifyDBClusterCommand')[0]).toMatchObject(OUT_OF_VPC);
      expect(sleeps).toBe(0);
    });

    it('drift --revert of a drifted mode sends both recorded flags', async () => {
      arm({ live: { VPCNetworkingEnabled: false, InternetAccessGatewayEnabled: true } });
      await update(IN_VPC, OUT_OF_VPC, { desiredFromAwsReadback: true });
      expect(sent('ModifyDBClusterCommand')[0]).toMatchObject(IN_VPC);
    });

    it.each(KEYS)('a rollback replay skipping a malformed %s sends neither flag and records both at their previous values', async (key) => {
      arm();
      const result = await update({ ...IN_VPC, [key]: 'yes' }, OUT_OF_VPC, { replayingState: true });
      for (const k of KEYS) expect(sent('ModifyDBClusterCommand')[0]).not.toHaveProperty(k);
      expect(warn.mock.calls.flat().join('\n')).toContain(`the replayed ${key} is not true or false`);
      expect(result.effectiveProperties).toMatchObject(OUT_OF_VPC);
    });

    it('a template update refuses both VPC networking and a gateway before any call', async () => {
      arm();
      await expect(
        update({ EnableVPCNetworking: true, EnableInternetAccessGateway: true }, OUT_OF_VPC)
      ).rejects.toThrow(/both VPC networking and an internet access gateway/);
      expect(sent('ModifyDBClusterCommand')).toHaveLength(0);
    });

    it('an update turning only the gateway on, beside the previous VPC networking, is refused', async () => {
      arm();
      await expect(
        update({ EnableInternetAccessGateway: true }, { EnableVPCNetworking: true })
      ).rejects.toThrow(/both VPC networking and an internet access gateway/);
      expect(sent('ModifyDBClusterCommand')).toHaveLength(0);
    });

    it('an update turning the gateway on over a record declaring neither is left to RDS (the live mode is unknown)', async () => {
      arm();
      // v1 declared VPC off / gateway on, v2 removed both (kept live), v3 declares the gateway alone.
      await update({ EnableInternetAccessGateway: true }, {});
      expect(sent('ModifyDBClusterCommand')[0]).toMatchObject({ EnableInternetAccessGateway: true });
    });

    it('an update turning only the gateway on beside a previous VPC-off is sent', async () => {
      arm();
      await update(
        { EnableVPCNetworking: false, EnableInternetAccessGateway: true },
        { EnableVPCNetworking: false, EnableInternetAccessGateway: false }
      );
      expect(sent('ModifyDBClusterCommand')[0]).toMatchObject(OUT_OF_VPC);
    });

    it.each([
      ['a rollback replay', { replayingState: true }],
      ['a drift revert', { desiredFromAwsReadback: true }],
    ])('%s holding both flags true is not refused (RDS decides)', async (_name, context) => {
      arm();
      const both = { EnableVPCNetworking: true, EnableInternetAccessGateway: true };
      await update(both, OUT_OF_VPC, context);
      expect(sent('ModifyDBClusterCommand')[0]).toMatchObject(both);
    });

    it('an update moving onto a gateway is not refused over a declared subnet group (an update never sends it)', async () => {
      arm();
      await update({ ...OUT_OF_VPC, DBSubnetGroupName: 'sng' }, { ...IN_VPC, DBSubnetGroupName: 'sng' });
      expect(sent('ModifyDBClusterCommand')[0]).toMatchObject(OUT_OF_VPC);
      expect(sent('ModifyDBClusterCommand')[0]).not.toHaveProperty('DBSubnetGroupName');
    });

    it('an update that sends neither flag is not refused over an unchanged pair', async () => {
      arm();
      const both = { EnableVPCNetworking: true, EnableInternetAccessGateway: true };
      await update({ ...both, BackupRetentionPeriod: 7 }, { ...both, BackupRetentionPeriod: 1 });
      expect(sent('ModifyDBClusterCommand')[0]).toMatchObject({ BackupRetentionPeriod: 7 });
      for (const key of KEYS) expect(sent('ModifyDBClusterCommand')[0]).not.toHaveProperty(key);
    });

    it.each(KEYS)('a template update refuses a malformed %s before any call', async (key) => {
      arm();
      await expect(update({ [key]: 'yes' }, {})).rejects.toThrow(
        new RegExp(`${key} must be true or false`)
      );
      expect(sent('ModifyDBClusterCommand')).toHaveLength(0);
    });
  });

  describe('clusterNetworkingApplied', () => {
    const applied = clusterNetworkingApplied({ EnableVPCNetworking: false });
    it('holds once the cluster reports the flag sent with nothing pending', () => {
      expect(applied({ VPCNetworkingEnabled: false })).toBe(true);
    });
    it('waits while the old value is reported', () => {
      expect(applied({ VPCNetworkingEnabled: true })).toBe(false);
    });
    it('a flag the describe does not report has nothing to wait on (the gateway is Aurora PostgreSQL only)', () => {
      const both = clusterNetworkingApplied({
        EnableVPCNetworking: true,
        EnableInternetAccessGateway: false,
      });
      expect(both({ VPCNetworkingEnabled: true })).toBe(true);
      expect(both({ VPCNetworkingEnabled: false })).toBe(false);
      expect(clusterNetworkingApplied({ EnableVPCNetworking: false })({})).toBe(true);
    });
    it('waits for the gateway flag too', () => {
      const gateway = clusterNetworkingApplied({ EnableInternetAccessGateway: true });
      expect(gateway({ InternetAccessGatewayEnabled: false })).toBe(false);
      expect(gateway({ InternetAccessGatewayEnabled: true })).toBe(true);
      expect(
        gateway({
          InternetAccessGatewayEnabled: true,
          PendingModifiedValues: { InternetAccessGatewayEnabled: false },
        })
      ).toBe(false);
    });

    it('waits while a network change is pending', () => {
      expect(
        applied({ VPCNetworkingEnabled: false, PendingModifiedValues: { VPCNetworkingEnabled: true } })
      ).toBe(false);
    });
  });

  describe('readback and drift', () => {
    it('reads both flags back under their CFn names, a pending value first', async () => {
      arm({
        live: {
          VPCNetworkingEnabled: true,
          InternetAccessGatewayEnabled: false,
          PendingModifiedValues: { VPCNetworkingEnabled: false },
        },
      });
      const state = (await provider.readCurrentState('c-1', 'L', CLUSTER)) as Input;
      expect(state['EnableVPCNetworking']).toBe(false);
      expect(state['EnableInternetAccessGateway']).toBe(false);
    });

    it('reads a pending gateway value first too', async () => {
      arm({
        live: {
          VPCNetworkingEnabled: false,
          InternetAccessGatewayEnabled: false,
          PendingModifiedValues: { InternetAccessGatewayEnabled: true },
        },
      });
      const state = (await provider.readCurrentState('c-1', 'L', CLUSTER)) as Input;
      expect(state['EnableInternetAccessGateway']).toBe(true);
    });

    it('reads neither when RDS reports neither', async () => {
      arm();
      const state = (await provider.readCurrentState('c-1', 'L', CLUSTER)) as Input;
      for (const key of KEYS) expect(state).not.toHaveProperty(key);
    });

    it('compares them only where the template declares them', () => {
      const undeclared = provider.getDriftUnknownPaths(CLUSTER, { ...BASE });
      const declared = provider.getDriftUnknownPaths(CLUSTER, { ...BASE, ...OUT_OF_VPC });
      for (const key of KEYS) {
        expect(undeclared).toContain(key);
        expect(declared).not.toContain(key);
      }
    });

    it('folds a CFn string spelling to the boolean the readback reports', () => {
      expect(
        provider.canonicalizeDriftProperties(CLUSTER, {
          ...BASE,
          EnableVPCNetworking: 'false',
          EnableInternetAccessGateway: 'true',
        })
      ).toMatchObject(OUT_OF_VPC);
    });
  });
});
