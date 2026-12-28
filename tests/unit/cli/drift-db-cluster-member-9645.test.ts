import { describe, expect, it } from 'vite-plus/test';
import { computeDriftChanges } from '../../../src/cli/commands/drift/compare-changes.js';
import { buildReadCurrentStateContext } from '../../../src/deployment/read-current-state-context.js';
import type { ResourceProvider } from '../../../src/types/resource.js';
import type { ResourceState } from '../../../src/types/state.js';

type Bag = Record<string, unknown>;
const RDS = 'AWS::RDS::DBInstance';
const NEPTUNE = 'AWS::Neptune::DBInstance';
const DOCDB = 'AWS::DocDB::DBInstance';

interface Case {
  type?: string;
  /** What the template declares on the instance. */
  declared?: Bag;
  before: Bag;
  live: Bag;
  /** The cluster's record; no `observed` is a cluster without a snapshot. */
  cluster?: { declared?: Bag; observed?: Bag; id?: unknown };
  /** The instance is in no cluster, whatever its template says. */
  standalone?: boolean;
}

const record = (resourceType: string, physicalId: unknown, properties: Bag, observed?: Bag) =>
  ({
    physicalId,
    resourceType,
    properties,
    ...(observed && { observedProperties: observed }),
    attributes: {},
    dependencies: [],
  }) as unknown as ResourceState;

/** Path to the value drift expects there, which is also what `--revert` sends. */
async function drifted({ type = RDS, ...c }: Case): Promise<Bag> {
  const id = { DBClusterIdentifier: 'My-Cluster' };
  const Member = record(type, 'member-1', { ...id, ...c.declared }, { ...id, ...c.before });
  const Db =
    c.cluster &&
    record(
      type.replace('DBInstance', 'DBCluster'),
      c.cluster.id ?? 'my-cluster',
      c.cluster.declared ?? {},
      c.cluster.observed
    );
  const changes = await computeDriftChanges({
    resource: Member,
    logicalId: 'Member',
    provider: {} as ResourceProvider,
    comparisonBaseline: Member.observedProperties!,
    aws: { ...(c.standalone !== true && id), ...c.live },
    resolvePrincipalUniqueId: async () => undefined,
    readContext: buildReadCurrentStateContext(
      { resources: { Member, ...(Db && { Db }) } },
      'Member'
    ),
  });
  return Object.fromEntries(changes.map((change) => [change.path, change.stateValue]));
}

/** Member key, cluster key, value before, value the cluster's update set, value set by hand. */
const COPIED: [string, string, unknown, unknown, unknown][] = [
  ['VPCSecurityGroups', 'VpcSecurityGroupIds', ['sg-1'], ['sg-3', 'sg-2'], ['sg-2', 'sg-9']],
  ['Port', 'Port', 5432, 5433, 5434],
  ['BackupRetentionPeriod', 'BackupRetentionPeriod', 7, 1, 9],
  ['PreferredBackupWindow', 'PreferredBackupWindow', '01:00-02:00', '03:00-04:00', '05:00-06:00'],
  ['StorageType', 'StorageType', 'aurora', 'aurora-iopt1', 'gp3'],
  ['NetworkType', 'NetworkType', 'IPV4', 'DUAL', 'OTHER'],
  ['EnableIAMDatabaseAuthentication', 'EnableIAMDatabaseAuthentication', true, false, 'other'],
  ['EnablePerformanceInsights', 'PerformanceInsightsEnabled', false, true, 'other'],
  ['PerformanceInsightsKMSKeyId', 'PerformanceInsightsKmsKeyId', 'k1', 'k2', 'k3'],
  ['PerformanceInsightsRetentionPeriod', 'PerformanceInsightsRetentionPeriod', 7, 465, 31],
  ['DatabaseInsightsMode', 'DatabaseInsightsMode', 'standard', 'advanced', 'other'],
];

describe('a DB cluster member and the values its cluster decides (go-to-k/cdkd#9645)', () => {
  describe.each(COPIED)('%s', (key, clusterKey, before, wanted, byHand) => {
    const copy = Array.isArray(wanted) ? [...wanted].reverse() : wanted;
    const moved = { before: { [key]: before }, live: { [key]: copy } };

    // A cluster's update can also REMOVE the property, so its record decides, not its template.
    it('is no drift when the update of the cluster set it, declared or not', async () => {
      const observed = { [clusterKey]: wanted };
      // One accepted on the instance alone and then undone there must not go silent.
      expect(await drifted({ ...moved, cluster: { observed } })).toEqual(
        /Insights/.test(key) ? { [key]: before } : {}
      );
      expect(await drifted({ ...moved, cluster: { observed, declared: observed } })).toEqual({});
      expect(await drifted({ ...moved, cluster: { declared: observed } })).toEqual({});
    });

    it('stays reported when it is another value', async () => {
      const cluster = { observed: { [clusterKey]: wanted } };
      // An instance's own Performance Insights setting can differ from the cluster's.
      const expected = /Insights/.test(key) ? before : wanted;
      expect(
        await drifted({ before: { [key]: before }, live: { [key]: byHand }, cluster })
      ).toEqual({ [key]: expected });
    });

    it('stays reported when the member declares it, or the cluster is unknown', async () => {
      const observed = { [clusterKey]: wanted };
      const declared = { [key]: before };
      for (const c of [
        { ...moved, declared, cluster: { observed } },
        moved,
        { ...moved, cluster: { observed, id: 'another' } },
        { ...moved, cluster: { observed, id: 1 } },
        { ...moved, cluster: { observed: { [clusterKey]: before } } },
      ]) {
        expect(Object.keys(await drifted(c))).toEqual([key]);
      }
      // A restore from a snapshot ignores the declared cluster.
      expect(await drifted({ ...moved, standalone: true, cluster: { observed } })).toEqual({
        DBClusterIdentifier: 'My-Cluster',
        [key]: before,
      });
    });
  });

  it.each(['***', '{{resolve:ssm:/port}}'])('never expects the unresolved value %s', async (Port) => {
    const before = { Port: 5432 };
    expect(
      await drifted({ before, live: { Port: 5433 }, cluster: { observed: { Port } } })
    ).toEqual(before);
  });

  it('reports enhanced monitoring, which an instance has on its own', async () => {
    const before = { MonitoringInterval: 60, MonitoringRoleArn: 'r1' };
    const cluster = { observed: { MonitoringInterval: 0 } };
    expect(await drifted({ before, live: { MonitoringInterval: 0 }, cluster })).toEqual(before);
  });

  it.each(['PerformanceInsightsKMSKeyId', 'PerformanceInsightsRetentionPeriod'])(
    'is no drift when %s went away with a feature the cluster turned off',
    async (key) => {
      const lost = { before: { [key]: 'x' }, live: {} };
      const clusterKey = key.replace('KMS', 'Kms');
      expect(
        await drifted({ ...lost, cluster: { declared: { PerformanceInsightsEnabled: false } } })
      ).toEqual({});
      expect(await drifted({ ...lost, cluster: { observed: { Port: 1 } } })).toEqual({
        [key]: 'x',
      });
      expect(await drifted({ ...lost, cluster: { observed: { [clusterKey]: 'x' } } })).toEqual({
        [key]: 'x',
      });
      expect(await drifted({ ...lost, cluster: { declared: {} } })).toEqual({ [key]: 'x' });
    }
  );

  describe('an engine upgrade', () => {
    /** Engine, version and default groups before and after. */
    const ENGINES: [string, string, string, string, string, string, string, string][] = [
      [RDS, 'aurora-postgresql', '16.13', '17.12', 'aurora-postgresql16', 'aurora-postgresql17', 'aurora-postgresql-16', 'aurora-postgresql-17'],
      [RDS, 'aurora-mysql', '5.7.mysql_aurora.2.12.5', '8.0.mysql_aurora.3.10.0', 'aurora-mysql5.7', 'aurora-mysql8.0', 'aurora-mysql-5-7', 'aurora-mysql-8-0'],
      [NEPTUNE, 'neptune', '1.4.7.0', '1.5.0.0', 'neptune1.4', 'neptune1.5', 'neptune-1-4', 'neptune-1-5'],
      [DOCDB, 'docdb', '4.0.0', '5.0.0', 'docdb4.0', 'docdb5.0', 'docdb-4-0', 'docdb-5-0'],
    ];

    describe.each(ENGINES)('%s %s', (type, Engine, from, to, pg, pgNew, og, ogNew) => {
      // Only RDS reads the version of an instance.
      const versionOf = (v: string): Bag => (type === RDS ? { EngineVersion: v } : {});
      const group = (name: string): Bag => ({ DBParameterGroupName: name });
      const before = { ...versionOf(from), ...group(`default.${pg}`), OptionGroupName: `default:${og}` };
      const live = { ...versionOf(to), ...group(`default.${pgNew}`), OptionGroupName: `default:${ogNew}` };
      const upgraded = { Engine, EngineVersion: to };
      const named = { ...upgraded, DBInstanceParameterGroupName: 'Mine-New' };

      it('is no drift with the default groups, or the group the cluster names', async () => {
        expect(await drifted({ type, before, live, cluster: { observed: upgraded } })).toEqual({});
        expect(
          await drifted({
            type,
            before,
            live: { ...live, ...group('mine-new') },
            cluster: { declared: named, observed: upgraded },
          })
        ).toEqual({});
      });

      it('expects the new group, never the old engine’s, after a change by hand', async () => {
        const byHand = { ...live, ...group('by-hand') };
        expect(
          await drifted({ type, before, live: byHand, cluster: { observed: upgraded } })
        ).toEqual(group(`default.${pgNew}`));
        const cluster = { declared: named, observed: upgraded };
        expect(await drifted({ type, before, live: byHand, cluster })).toEqual(group('mine-new'));
        // Put back to the default, which the cluster does not report.
        expect(await drifted({ type, before, live, cluster })).toEqual(group('mine-new'));
      });

      it('reports the named group attached by hand without an upgrade', async () => {
        expect(
          await drifted({
            type,
            before: live,
            live: { ...live, ...group('mine-new') },
            cluster: { declared: named, observed: upgraded },
          })
        ).toEqual(group(`default.${pgNew}`));
      });

      it('reports everything the member itself declares', async () => {
        expect(
          await drifted({ type, declared: before, before, live, cluster: { observed: upgraded } })
        ).toEqual(before);
      });

      it('reports an upgrade made outside cdkd', async () => {
        const cluster = { observed: { Engine, EngineVersion: from } };
        expect(await drifted({ type, before, live, cluster })).toEqual(before);
      });
    });

    it('knows that a Neptune family has one part before 1.2', async () => {
      const group = (name: string): Bag => ({ DBParameterGroupName: `default.${name}` });
      const at = (EngineVersion: string) => ({ observed: { Engine: 'neptune', EngineVersion } });
      const before = group('neptune1');
      const run = (live: Bag, version: string) =>
        drifted({ type: NEPTUNE, before, live, cluster: at(version) });
      expect(await run(group('neptune1.2'), '1.2.1.0')).toEqual({});
      expect(await run({ DBParameterGroupName: 'by-hand' }, '1.1.1.0')).toEqual(before);
    });

    it('is no drift when AWS holds what the instance recorded after its cluster did', async () => {
      const cluster = (EngineVersion: string, declared: Bag = {}) => ({
        declared,
        observed: { Engine: 'aurora-postgresql', EngineVersion },
      });
      // A reader added after AWS upgraded the cluster on its own.
      const added = { EngineVersion: '16.9', MonitoringInterval: 0 };
      expect(await drifted({ before: added, live: added, cluster: cluster('16.8') })).toEqual({});
      // `--accept` records the group only.
      const group = { DBParameterGroupName: 'by-hand' };
      const named = { DBInstanceParameterGroupName: 'mine-17' };
      expect(
        await drifted({
          before: { EngineVersion: '16.13', ...group },
          live: { EngineVersion: '17.12', ...group },
          cluster: cluster('17.12', named),
        })
      ).toEqual({});
    });

    it.each(['{{resolve:ssm:/PG}}', '***'])(
      'never expects the unresolved group name %s',
      async (DBInstanceParameterGroupName) => {
        const cluster = {
          declared: { DBInstanceParameterGroupName },
          observed: { Engine: 'aurora-postgresql', EngineVersion: '17.12' },
        };
        const before = { DBParameterGroupName: 'default.aurora-postgresql16' };
        expect(
          await drifted({ before, live: { DBParameterGroupName: 'by-hand' }, cluster })
        ).toEqual(before);
      }
    );

    it.each(['{{resolve:ssm:/db/version}}', '***'])(
      'never expects the unresolved version %s, and still reports a group attached by hand',
      async (EngineVersion) => {
        const cluster = { observed: { Engine: 'aurora-postgresql', EngineVersion } };
        const before = {
          EngineVersion: '16.13',
          DBParameterGroupName: 'default.aurora-postgresql16',
        };
        const live = { EngineVersion: '17.12', DBParameterGroupName: 'by-hand' };
        expect(await drifted({ before, live, cluster })).toEqual(before);
      }
    );

    it('takes a version the template names in part, and only whole parts of it', async () => {
      const cluster = { declared: { Engine: 'aurora-postgresql', EngineVersion: '16' } };
      const before = { EngineVersion: '15.3' };
      expect(await drifted({ before, live: { EngineVersion: '16.4' }, cluster })).toEqual({});
      expect(await drifted({ before, live: { EngineVersion: '160.4' }, cluster })).toEqual({
        EngineVersion: '16',
      });
      // The start names the version the instance already had, so this upgrade came from outside.
      const had = { EngineVersion: '16.2' };
      expect(await drifted({ before: had, live: { EngineVersion: '16.4' }, cluster })).toEqual(had);
    });
  });
});
