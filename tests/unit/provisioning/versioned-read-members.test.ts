import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vite-plus/test';

import { CloudControlProvider } from '../../../src/provisioning/cloud-control-provider.js';
import {
  CURRENT_VERSION_MEMBERS,
  withCurrentVersionMembers,
} from '../../../src/provisioning/cloud-control/versioned-read-members.js';

const TYPE = 'AWS::MSK::Configuration';
const model = (latest?: Record<string, unknown> | null): Record<string, unknown> => ({
  Name: 'c',
  Description: 'first',
  ...(latest !== undefined && { LatestRevision: latest }),
});

describe('withCurrentVersionMembers', () => {
  it.each([
    ['a changed description', { Revision: 2, Description: 'second' }, 'second'],
    ['a removed description', { Revision: 3 }, undefined],
    ['a null description', { Revision: 3, Description: null }, undefined],
    ['the first revision', { Revision: 1, Description: 'first' }, 'first'],
  ])('reads %s from the latest revision', (_name, latest, expected) => {
    const out = withCurrentVersionMembers(TYPE, model(latest));
    expect(out['Description']).toBe(expected);
    expect(Object.hasOwn(out, 'Description')).toBe(expected !== undefined);
    expect(out['LatestRevision']).toEqual(latest);
  });

  it('keeps the read as it is without the version object, and on every other type', () => {
    expect(withCurrentVersionMembers(TYPE, model())).toEqual(model());
    expect(withCurrentVersionMembers(TYPE, model(null))).toEqual(model(null));
    const other = model({ Description: 'x' });
    expect(withCurrentVersionMembers('AWS::Test::Type', other)).toBe(other);
  });

  it('both Cloud Control model reads go through it', async () => {
    const provider = new CloudControlProvider();
    const send = async (): Promise<unknown> => ({
      ResourceDescription: {
        Properties: JSON.stringify(model({ Revision: 2, Description: 'second' })),
      },
    });
    Object.assign(provider, { cloudControlClient: { send, config: {} } });
    expect(await provider.readCurrentState('arn', 'Config', TYPE, {})).toMatchObject({
      Description: 'second',
    });
    expect(await provider.readCcResourceModel(TYPE, 'arn')).toMatchObject({
      Description: 'second',
    });
  });
});

/** Read-only copies of an updatable top-level member, by the object holding them. */
function copiesInRegistry(): Map<string, string[]> {
  const load = (name: string): Record<string, string[][]> =>
    (
      JSON.parse(
        readFileSync(new URL(`../../fixtures/${name}.json`, import.meta.url), 'utf8')
      ) as { types: Record<string, string[][]> }
    ).types;
  const topLevel = load('cfn-registry-top-level-properties');
  const out = new Map<string, string[]>();
  for (const [type, paths] of Object.entries(load('cfn-registry-read-only-paths'))) {
    const names = new Set((topLevel[type] ?? []).filter((p) => p.length === 1).map((p) => p[0]));
    const readOnly = new Set(paths.filter((p) => p.length === 1).map((p) => p[0]));
    const copies = paths.filter(
      (p) => p.length === 2 && names.has(p[1]) && !readOnly.has(p[1]) && p[1] !== p[0]
    );
    if (copies.length > 0) out.set(type, [...new Set(copies.map((p) => p[0]!))].sort());
  }
  return out;
}

/** Reviewed: an endpoint, a location or an echo of the resource itself, never an older version. */
const NOT_VERSIONED: Readonly<Record<string, readonly string[]>> = {
  'AWS::Backup::BackupAccessPoint': ['AccessPointMetadata'],
  'AWS::DLM::LifecyclePolicy': ['PolicyDetails'],
  'AWS::ElastiCache::CacheCluster': ['ConfigurationEndpoint', 'RedisEndpoint'],
  'AWS::ElastiCache::ReplicationGroup': [
    'ConfigurationEndPoint',
    'PrimaryEndPoint',
    'ReaderEndPoint',
  ],
  'AWS::Lightsail::Disk': ['Location'],
  'AWS::Lightsail::Instance': ['Location'],
  'AWS::MemoryDB::Cluster': ['ClusterEndpoint'],
  'AWS::NotificationsContacts::EmailContact': ['EmailContact'],
  'AWS::RDS::DBCluster': ['Endpoint'],
  'AWS::RDS::DBInstance': ['Endpoint', 'ListenerEndpoint'],
  'AWS::Redshift::Cluster': ['Endpoint'],
  'AWS::RedshiftServerless::Namespace': ['Namespace'],
  'AWS::RedshiftServerless::Snapshot': ['Snapshot'],
  'AWS::RedshiftServerless::Workgroup': ['Workgroup'],
};

it('every registry type repeating a top-level member in a read-only object is reviewed', () => {
  const versioned = [...CURRENT_VERSION_MEMBERS].map(([type, row]) => [type, [row.current]]);
  expect(Object.fromEntries(copiesInRegistry())).toEqual({
    ...NOT_VERSIONED,
    ...Object.fromEntries(versioned),
  });
});
