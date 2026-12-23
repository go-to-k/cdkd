/**
 * Types that hold data and that only Cloud Control handles: a create must record the value AWS
 * assigned, and a delete must compare it with the live one.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';

const send = vi.hoisted(() => vi.fn());
const describeType = vi.hoisted(() => vi.fn());

vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({
    cloudControl: { send, config: { region: () => Promise.resolve('us-east-1') } },
    cloudFormation: { send: describeType },
  }),
}));
vi.mock('../../../src/utils/logger.js', () => {
  const child = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), child: (): unknown => child };
  return { getLogger: () => child };
});

import { CloudControlProvider } from '../../../src/provisioning/cloud-control-provider.js';
import { RecordedIdentityMismatchError } from '../../../src/provisioning/recorded-identity.js';
import { DELETE_IDENTITY_ATTRIBUTES, isSameIdentityValue } from '../../../src/deployment/recorded-identity-attributes.js';
import { isUnexposedRecordedIdentity } from '../../../src/deployment/unexposed-identity-attribute.js';
import { SDK_PHYSICAL_ID_CLASSES } from '../../../src/deployment/physical-id-classes.js';

const registry = <T>(name: string): Record<string, T> =>
    (JSON.parse(readFileSync(join(__dirname, `../../fixtures/cfn-registry-${name}.json`), 'utf8')) as { types: Record<string, T> }).types;

const arn = (rest: string): string => `arn:aws:${rest.replace('ACCT', '123456789012')}`;
/** `mine` is a value in the format AWS returned it. */
const ROWS: Array<[type: string, key: string, id: string, mine: string, other: string]> = [
  ['AWS::Athena::WorkGroup', 'CreationTime', 'wg', '1797970666', '1797970803'],
  ['AWS::CloudFront::KeyValueStore', 'Id', 'kvs', '934fc20a-9c3d-4b18-9be1-14e6a6894ab2', '484b89e9-7019-46db-af01-19a88608cbdf'],
  ['AWS::CustomerProfiles::Domain', 'CreatedAt', 'dom', '2026-12-22T20:24:40.978Z', '2026-12-22T20:28:01.112Z'],
  ['AWS::CustomerProfiles::ObjectType', 'CreatedAt', 'dom|ot', '2026-12-22T20:25:04.644Z', '2026-12-22T20:27:24.711Z'],
  ['AWS::ElastiCache::ServerlessCache', 'CreateTime', 'cache', '2026-12-23T03:36:44.403Z', '2026-12-23T04:03:36.283Z'],
  ['AWS::ElastiCache::ServerlessCacheSnapshot', 'CreateTime', arn('elasticache:us-east-1:ACCT:serverlesscachesnapshot:s'), '2026-12-23T03:49:45.520Z', '2026-12-23T03:57:37.921Z'],
  ['AWS::IoTTwinMaker::Entity', 'CreationDateTime', 'ws|en', '2026-12-22T20:20:04.476Z', '2026-12-22T20:23:10.001Z'],
  ['AWS::IoTTwinMaker::Workspace', 'CreationDateTime', 'ws', '2026-12-22T20:18:21.275Z', '2026-12-22T20:23:40.001Z'],
  ['AWS::KinesisAnalyticsV2::Snapshot', 'SnapshotCreationTimestamp', arn('kinesisanalytics:us-east-1:ACCT:application/a/snapshot/s'), '2026-12-22T20:43:17Z', '2026-12-22T20:45:50Z'],
  ['AWS::Lightsail::DatabaseSnapshot', 'CreatedAt', 'snap', '2026-12-23T03:46:46.984Z', '2026-12-23T03:51:07.416Z'],
  ['AWS::Lightsail::DiskSnapshot', 'CreatedAt', 'snap', '2026-12-22T20:17:56.487Z', '2026-12-22T20:20:20.785Z'],
  ['AWS::Location::GeofenceCollection', 'CreateTime', 'gc', '2026-12-22T20:17:46.876Z', '2026-12-22T20:19:34.813Z'],
  ['AWS::Location::Tracker', 'CreateTime', 'tr', '2026-12-22T20:19:50.312Z', '2026-12-22T20:22:01.500Z'],
  ['AWS::MediaPackage::Asset', 'CreatedAt', 'asset', '2026-12-23T05:14:50.496000+00:00', '2026-12-23T05:17:04.308000+00:00'],
  ['AWS::OpenSearchServerless::Index', 'Uuid', 'ix|https://c.us-east-1.aoss.amazonaws.com', '-puaoaibn8tx6kscdgq1', 'zfx8okibn8tx6kscy2q5'],
  ['AWS::RDS::ClusterSnapshot', 'SnapshotCreateTime', arn('rds:us-east-1:ACCT:cluster-snapshot:s'), '2026-12-22T20:42:02.216Z', '2026-12-22T20:49:34.103Z'],
  ['AWS::RDS::DBShardGroup', 'DBShardGroupResourceId', 'sg', 'shardgroup-41276893640b47f6b67f1bef53485db0', 'shardgroup-45b89a923cbb45c3bad4452295f22d8b'],
  ['AWS::RDS::DBSnapshot', 'SnapshotCreateTime', arn('rds:us-east-1:ACCT:snapshot:s'), '2026-12-22T20:35:50.425Z', '2026-12-22T20:41:11.351Z'],
  ['AWS::RUM::AppMonitor', 'Id', 'rum', '64801845-0c7b-44db-893b-de0d08a445af', '484b89e9-7019-46db-af01-19a88608cbdf'],
  ['AWS::Redshift::Snapshot', 'SnapshotCreateTime', arn('redshift:us-east-1:ACCT:snapshot:c/s'), '2026-12-22T20:32:54.191Z', '2026-12-22T20:37:54.636Z'],
  ['AWS::S3Vectors::Index', 'CreationTime', arn('s3vectors:us-east-1:ACCT:bucket/b/index/i'), '2026-12-22T20:31:13Z', '2026-12-22T20:32:44Z'],
  ['AWS::SCN::Dataset', 'CreatedTime', arn('scn:us-east-1:ACCT:instance/05311b25-3218-410e-9dfc-6fa19824b80a/namespaces/default/datasets/ds'), '2026-12-23T05:19:46.335Z', '2026-12-23T05:22:26.333Z'],
  ['AWS::SageMaker::FeatureGroup', 'CreationTime', 'fg', '2026-12-22T20:17:47.002Z', '2026-12-22T20:37:49.300Z'],
  ['AWS::SageMaker::ModelPackage', 'CreationTime', arn('sagemaker:us-east-1:ACCT:model-package/g/1'), '2026-12-22T20:32:38.620Z', '2026-12-22T20:35:20.010Z'],
  ['AWS::SageMaker::ModelPackageGroup', 'CreationTime', arn('sagemaker:us-east-1:ACCT:model-package-group/g'), '2026-12-22T20:31:06.789Z', '2026-12-22T20:35:01.020Z'],
];

const names = (): string[] => send.mock.calls.map(([command]) => (command as object).constructor.name);

/** `GetResource` answers the models in turn; the last one stays. */
function live(...models: Array<Record<string, unknown> | Error>): void {
  let at = 0;
  send.mockImplementation(async (command: object) => {
    switch (command.constructor.name) {
      case 'GetResourceCommand': {
        const model = models[Math.min(at++, models.length - 1)]!;
        if (model instanceof Error) throw model;
        return { ResourceDescription: { Properties: JSON.stringify(model) } };
      }
      case 'GetResourceRequestStatusCommand':
        return { ProgressEvent: { OperationStatus: 'SUCCESS', Identifier: identifier } };
      default:
        return { ProgressEvent: { RequestToken: 'tok', OperationStatus: 'IN_PROGRESS' } };
    }
  });
}
let identifier = '';

async function settled<T>(work: Promise<T>): Promise<T | Error> {
  let done = false;
  const result = work
    .catch((error: unknown) => error as Error)
    .finally(() => {
      done = true;
    });
  while (!done) await vi.advanceTimersByTimeAsync(1000);
  return result;
}

beforeEach(() => {
  send.mockReset();
  vi.useFakeTimers({ toFake: ['setTimeout'] });
});
afterEach(() => {
  vi.useRealTimers();
});

describe.each(ROWS)('%s compares %s', (type, key, id, mine, other) => {
  const destroy = (recordedAttributes: Record<string, unknown>): Promise<unknown> =>
    settled(
      new CloudControlProvider().delete('Res', id, type, {}, { expectedRegion: 'us-east-1', recordedAttributes })
    );

  it('a create records the value with the one read it makes already, and a delete takes it back', async () => {
    identifier = id;
    // The status event of each create carries no model.
    live({ [key]: mine, NotAnAttribute: 'x' });
    const readOnlyProperties = registry<string[][]>('read-only-paths')[type]!.map((path) => `/properties/${path.join('/properties/')}`);
    describeType.mockResolvedValue({ Schema: JSON.stringify({ typeName: type, properties: {}, readOnlyProperties }) });
    const made = await settled(new CloudControlProvider().create('Res', type, {}));
    expect((made as { attributes?: Record<string, unknown> }).attributes?.[key]).toBe(mine);
    expect((made as { attributes: Record<string, unknown> }).attributes['NotAnAttribute']).toBe('***');
    expect(names().filter((name) => name === 'GetResourceCommand')).toHaveLength(1);

    send.mockClear();
    expect(await destroy((made as { attributes: Record<string, unknown> }).attributes)).toBeUndefined();
    expect(names().slice(0, 2)).toEqual(['GetResourceCommand', 'DeleteResourceCommand']);
  });

  it('a same-named successor is not deleted', async () => {
    live({ [key]: other });
    const error = await destroy({ [key]: mine });
    expect(error).toBeInstanceOf(RecordedIdentityMismatchError);
    expect((error as Error).message).toContain(`its ${key} differs from the recorded one`);
    expect(names()).toEqual(['GetResourceCommand', 'GetResourceCommand']);
  });

  it('a record without the value is deleted by name, with no read', async () => {
    live(new Error('GetResource must not be sent'));
    expect(await destroy({ Arn: 'a' })).toBeUndefined();
    expect(names()).toContain('DeleteResourceCommand');
    expect(names()).not.toContain('GetResourceCommand');
  });
});

describe('a time with six fraction digits and an offset', () => {
  it.each([
    ['2026-12-23T05:14:50.496000+00:00', true],
    ['2026-12-23T05:14:50.496Z', true],
    ['2026-12-23T05:14:50Z', true],
    ['2026-12-23T05:14:50.498000+00:00', false],
    ['2026-12-23T05:17:04.308000+00:00', false],
    ['2026-12-23T05:14:50.496000+01:00', false],
  ])('%s is the recorded instant: %s', (live, same) => {
    expect(isSameIdentityValue('2026-12-23T05:14:50.496000+00:00', live)).toBe(same);
  });
});

/** Data types without a row, with why. */
const NO_ROW: Record<string, string> = Object.fromEntries(
  (
    [
      ['its ARN holds an id AWS assigned, so the delete is exact', ['AWS::CloudTrail::EventDataStore', 'AWS::Connect::DataTable', 'AWS::DocDBElastic::ClusterSnapshot', 'AWS::Kinesis::Channel', 'AWS::Kinesis::Queue', 'AWS::NeptuneGraph::GraphSnapshot', 'AWS::Omics::RunCache', 'AWS::SageMaker::MlflowApp']],
      ['its documented ARN holds an id AWS assigned (not measured)', ['AWS::CleanRoomsML::TrainingDataset', 'AWS::ElasticLoadBalancingV2::TrustStore', 'AWS::Rekognition::Dataset', 'AWS::ResourceExplorer2::Index', 'AWS::WorkSpacesWeb::TrustStore']],
      ['not measured: needs a parent resource that is costly or slow to make', ['AWS::StorageGateway::Tape']],
      ['not measured: AWS takes no new customers for it', ['AWS::IoTAnalytics::Channel', 'AWS::IoTAnalytics::Dataset', 'AWS::IoTAnalytics::Datastore', 'AWS::Omics::AnnotationStore', 'AWS::Omics::VariantStore']],
      ['not measured: needs a paid subscription', ['AWS::QuickSight::DataSet', 'AWS::QuickSight::KnowledgeBase', 'AWS::QuickSight::Space']],
      ['its Id is the account and the domain name, and the model has no creation time', ['AWS::OpenSearchService::Domain']],
      ['its CacheClusterCreateTime is the cache cluster\'s, and the model has no time of its own', ['AWS::ElastiCache::Snapshot']],
      ['its model has no top-level id or creation time of its own', ['AWS::Cassandra::Table', 'AWS::DataBrew::Dataset', 'AWS::Forecast::Dataset', 'AWS::Lightsail::Database', 'AWS::Lightsail::InstanceSnapshot', 'AWS::MemoryDB::Snapshot', 'AWS::OpenSearchServerless::CollectionIndex', 'AWS::Personalize::Dataset', 'AWS::RedshiftServerless::Snapshot', 'AWS::Rekognition::Collection', 'AWS::Timestream::Database', 'AWS::Timestream::Table']],
      ['holds no data: a place index is a setting for searches of the map data AWS keeps', ['AWS::Location::PlaceIndex']],
    ] as Array<[string, string[]]>
  ).flatMap(([reason, types]) => types.map((type) => [type, reason]))
);

describe('the data types only Cloud Control handles', () => {
  const readOnly = registry<string[][]>('read-only-paths');
  const identifiers = registry<string[]>('primary-identifiers');
  const sdk = new Set(SDK_PHYSICAL_ID_CLASSES.map(([type]) => type));
  const ccRows = Object.keys(DELETE_IDENTITY_ATTRIBUTES).filter((type) => !sdk.has(type));

  it('every row has a case above', () => {
    expect(Object.fromEntries(ccRows.map((type) => [type, DELETE_IDENTITY_ATTRIBUTES[type]]))).toEqual(
      Object.fromEntries(ROWS.map(([type, key]) => [type, key]))
    );
  });

  it('every row names a top-level value the schema says AWS sets', () => {
    const wrong = ccRows.filter(
      (type) => !readOnly[type]?.some((path) => path.length === 1 && path[0] === DELETE_IDENTITY_ATTRIBUTES[type])
    );
    expect(wrong).toEqual([]);
    // So `Fn::GetAtt` of it keeps resolving.
    expect(ccRows.filter((type) => isUnexposedRecordedIdentity(type, DELETE_IDENTITY_ATTRIBUTES[type]!))).toEqual([]);
  });

  // By name only: a workgroup, a domain or a model package holds data too, and no name says so.
  it('a type named like a store of data has a row or a written reason, and never both', () => {
    const undecided: string[] = [];
    for (const [type, paths] of Object.entries(identifiers)) {
      if (sdk.has(type)) continue;
      const own = type.split('::')[2]!;
      if (!/(?:Snapshot|Backup|Tape|Table|Database|Data[sS]et|Data[sS]tore|Store|Index|Collection|Cache)$/.test(own)) continue;
      const assigned = (readOnly[type] ?? []).filter((path) => path.length === 1).map((path) => path[0]!);
      const parts = paths.map((path) => path.split('/').pop()!);
      const isArn = /arn$/i.test(parts.at(-1)!);
      if (parts.some((part) => assigned.includes(part) && !/arn$/i.test(part))) continue;
      // An id of its own beside the ARN is what the ARN ends in.
      if (isArn && assigned.some((name) => name === 'Id' || name === `${own}Id` || (name.endsWith('Id') && own.endsWith(name.slice(0, -2))))) continue;
      if (!Object.hasOwn(NO_ROW, type) && !ccRows.includes(type)) undecided.push(type);
    }
    expect(undecided).toEqual([]);
    expect(Object.keys(NO_ROW).filter((type) => ccRows.includes(type) || sdk.has(type))).toEqual([]);
    expect(Object.keys(NO_ROW).filter((type) => !Object.hasOwn(identifiers, type))).toEqual([]);
  });
});
