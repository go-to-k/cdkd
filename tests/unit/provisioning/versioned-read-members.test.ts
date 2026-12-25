import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vite-plus/test';

import { computeDriftChanges } from '../../../src/cli/commands/drift/compare-changes.js';
import { S3StateBackend } from '../../../src/state/s3-state-backend.js';
import type { ResourceState, StackState } from '../../../src/types/state.js';
import { CloudControlProvider } from '../../../src/provisioning/cloud-control-provider.js';
import {
  CURRENT_VERSION_MEMBERS,
  withCurrentVersionMembers,
  withCurrentVersionSnapshot,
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
    ['an empty description', { Revision: 3, Description: '' }, ''],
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

describe('a snapshot captured before the member was read from its version', () => {
  const record = (properties: object, observedProperties: object, extra: object = {}) =>
    ({ resourceType: TYPE, physicalId: 'arn', properties, observedProperties, ...extra }) as
      unknown as ResourceState;
  const drift = (resource: ResourceState, aws: Record<string, unknown>) =>
    computeDriftChanges({
      resource,
      logicalId: 'Config',
      provider: new CloudControlProvider(),
      comparisonBaseline: resource.observedProperties ?? {},
      aws: withCurrentVersionMembers(TYPE, aws),
      resolvePrincipalUniqueId: async () => undefined,
      readOnlyPathsLookup: Promise.resolve([]),
    } as unknown as Parameters<typeof computeDriftChanges>[0]);

  /** What S3 holds after a save of the record, and the record a later load answers. */
  async function saveAndLoad(resource: ResourceState): Promise<ResourceState> {
    let body = '';
    const send = async (command: { input: { Body?: string } }): Promise<unknown> => {
      if (command.input.Body !== undefined) body = command.input.Body;
      return { ETag: '"e"', Body: { transformToString: async () => body } };
    };
    const client = { send, config: { region: async () => 'us-east-1' } };
    const backend = new S3StateBackend(client as never, { bucket: 'b', prefix: 'cdkd' });
    Object.assign(backend, { ensureClientForBucket: async () => undefined });
    const state = { version: 3, resources: { Config: resource }, outputs: {} };
    await backend.saveState('S', 'us-east-1', state as unknown as StackState);
    return (await backend.getState('S', 'us-east-1'))!.state.resources['Config']!;
  }

  it.each([
    ['changed', { Description: 'second' }, { Revision: 2, Description: 'second' }],
    ['removed', {}, { Revision: 3 }],
    ['never changed', { Description: 'first' }, { Revision: 1, Description: 'first' }],
  ])('%s: no drift while AWS is untouched, and drift once it moves', async (_n, props, latest) => {
    const old = record({ Name: 'c', ...props }, model(latest), {
      provisionedBy: 'cc-api',
      ccUnsetKeysAtCapture: ['ServerProperties'],
    });
    const healed = withCurrentVersionSnapshot(old);
    expect(healed.observedProperties).toEqual({ Name: 'c', ...props });
    expect(await drift(healed, model(latest))).toEqual([]);
    const moved = await drift(healed, model({ Revision: 9, Description: 'by hand' }));
    expect(moved.map((c) => [c.path, c.stateValue ?? null, c.awsValue])).toEqual([
      ['Description', (props as { Description?: string }).Description ?? null, 'by hand'],
    ]);
  });

  it('an accepted value survives a save and a load', async () => {
    const accepted = record({ Name: 'c' }, { ...model({ Revision: 2 }), Description: 'accepted' }, {
      observedMaskedLeaves: [['Name'], ['LatestRevision', 'Description']],
    });
    const loaded = await saveAndLoad(accepted);
    expect(loaded.observedProperties).toEqual({ Name: 'c', Description: 'accepted' });
    expect(loaded.observedMaskedLeaves).toEqual([['Name']]);
  });

  it('is healed when state and the rollback journal are loaded', async () => {
    const old = record({ Name: 'c', Description: 'second' }, model({ Revision: 2, Description: 'second' }));
    const bodies: Record<string, unknown> = {
      'state.json': { version: 3, stackName: 'S', region: 'us-east-1', resources: { C: old }, outputs: {} },
      'rollback-journal.json': {
        journalVersion: 1,
        stackName: 'S',
        region: 'us-east-1',
        segments: [
          {
            runId: 'r',
            timestamp: 0,
            operations: [
              { logicalId: 'C', changeType: 'UPDATE', resourceType: TYPE, physicalId: 'arn', previousState: old },
            ],
          },
        ],
      },
    };
    const send = async (command: { input: { Key?: string } }): Promise<unknown> => {
      const name = command.input.Key?.split('/').at(-1) ?? '';
      return { ETag: '"e"', Body: { transformToString: async () => JSON.stringify(bodies[name]) } };
    };
    const client = { send, config: { region: async () => 'us-east-1' } };
    const backend = new S3StateBackend(client as never, { bucket: 'b', prefix: 'cdkd' });
    Object.assign(backend, { ensureClientForBucket: async () => undefined });
    const healed = { Name: 'c', Description: 'second' };
    const state = (await backend.getState('S', 'us-east-1'))!.state;
    expect(state.resources['C']!.observedProperties).toEqual(healed);
    const journal = (await backend.loadRollbackJournal('S', 'us-east-1'))!;
    expect(journal.segments[0]!.operations[0]!.previousState!.observedProperties).toEqual(healed);
  });

  it('lists as unset only a member the record does not declare', () => {
    const unset = (properties: object): string[] | undefined =>
      withCurrentVersionSnapshot(
        record(properties, model({ Revision: 3 }), { ccUnsetKeysAtCapture: ['ServerProperties'] })
      ).ccUnsetKeysAtCapture;
    expect(unset({ Name: 'c' })).toEqual(['Description', 'ServerProperties']);
    expect(unset({ Name: 'c', Description: 'd' })).toEqual(['ServerProperties']);
  });

  it('moves the masked position of a value only the version object masks', () => {
    const out = withCurrentVersionSnapshot(
      record({}, model({ Revision: 2, Description: '***' }), {
        observedMaskedLeaves: [['LatestRevision', 'Description'], ['Name']],
      })
    );
    expect(out.observedProperties).toEqual({ Name: 'c', Description: '***' });
    expect(out.observedMaskedLeaves).toEqual([['Name'], ['Description']]);
  });

  const REFERENCE = '{{resolve:secretsmanager:s:SecretString:d}}';
  it.each([
    ['a reference', REFERENCE, REFERENCE, '***', [['LatestRevision', 'Description']], []],
    ['a reference, echo unmasked', REFERENCE, REFERENCE, 'plaintext', [], []],
    ['a reference replacing a literal', REFERENCE, 'first', 'plaintext', [], []],
    ['a NoEcho value, echo unmasked', '***', '***', 'plaintext', undefined, undefined],
    ['a masked echo alone', 'other', '***', 'plaintext', [['Description']], [['Description']]],
  ])('keeps %s, never the version text', async (_n, declared, top, version, before, after) => {
    const snapshot = { ...model({ Revision: 2, Description: version }), Description: top };
    const healed = withCurrentVersionSnapshot(
      record({ Name: 'c', Description: declared }, snapshot, {
        ...(before !== undefined && { observedMaskedLeaves: before }),
      })
    );
    const spelled = declared === 'other' ? top : declared;
    expect(healed.observedProperties).toEqual({ Name: 'c', Description: spelled });
    expect(healed.observedMaskedLeaves).toEqual(after);
    expect(JSON.stringify(healed)).not.toContain('plaintext');
  });

  it.each([
    ['a masked description removed since', {}, { Revision: 3 }, ['Description']],
    ['a mask a declared literal replaced', { Description: 'd' }, { Revision: 3, Description: 'd' }, []],
    ['a mask beside a declared literal AWS does not hold', { Description: 'd' }, { Revision: 3 }, []],
  ])('drops %s, with its masked position', async (_n, declared, latest, unset) => {
    const old = record({ Name: 'c', ...declared }, { ...model(latest), Description: '***' }, {
      observedMaskedLeaves: [['Description']],
      ccUnsetKeysAtCapture: [],
    });
    const healed = withCurrentVersionSnapshot(old);
    const { Revision: _revision, ...held } = latest as { Revision: number; Description?: string };
    expect(healed.observedProperties).toEqual({ Name: 'c', ...held });
    expect(healed.observedMaskedLeaves).toEqual([]);
    expect(healed.ccUnsetKeysAtCapture).toEqual(unset);
    expect(await drift(healed, model(latest))).toEqual([]);
  });

  it('leaves every other record as it is', () => {
    const other = { ...record({}, model({ Description: 'x' })), resourceType: 'AWS::Test::Type' };
    for (const odd of [other, record({}, model()), { resourceType: TYPE }, null, 'x']) {
      expect(withCurrentVersionSnapshot(odd)).toBe(odd);
    }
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
