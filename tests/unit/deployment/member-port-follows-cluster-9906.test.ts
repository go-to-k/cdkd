/**
 * go-to-k/cdkd#9906: a port change of a DB cluster moves the port of its member instances with no
 * update of the instance, so its record, its readers and the diff have to follow the cluster.
 */
import { beforeEach, describe, expect, it, vi } from 'vite-plus/test';
import { DeployEngine } from '../../../src/deployment/deploy-engine.js';
import { DiffCalculator } from '../../../src/analyzer/diff-calculator.js';
import { DagBuilder } from '../../../src/analyzer/dag-builder.js';
import { SIBLING_MOVED_ATTRS } from '../../../src/analyzer/diff-calculator/sibling-moved-attrs.js';
import {
  findAffectedExports,
  outputsDependOnPendingChanges,
} from '../../../src/deployment/export-change-guard.js';
import { resetAccountInfoCache } from '../../../src/deployment/intrinsic-function-resolver.js';
import {
  replayRollback,
  type RollbackExecutorContext,
} from '../../../src/deployment/rollback-executor.js';
import {
  PORT_OWNERS,
  memberPortAttributes,
  memberPortMayBeOld,
  followPortMove,
} from '../../../src/provisioning/db-cluster-member-port.js';
import { loadSpec } from '../../../scripts/gen-getatt-attributes.js';
import type { CloudFormationTemplate } from '../../../src/types/resource.js';
import type { ResourceChange, ResourceState, StackState } from '../../../src/types/state.js';
import { STATE_SCHEMA_VERSION_CURRENT } from '../../../src/types/state.js';

vi.mock('../../../src/utils/logger.js', () => {
  const fns = {
    setLevel: vi.fn(),
    debug: vi.fn(),
    info: vi.fn(),
    warn,
    error: vi.fn(),
    child: () => fns,
  };
  return { getLogger: () => fns };
});
const renderer = {
  start: vi.fn(),
  stop: vi.fn(),
  addTask: vi.fn(),
  removeTask: vi.fn(),
  updateTaskLabel: vi.fn(),
  printAbove: (write: () => void) => write(),
};
vi.mock('../../../src/utils/live-renderer.js', () => ({ getLiveRenderer: () => renderer }));
vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({
    cloudFormation: {
      send: vi.fn(() =>
        Promise.reject(
          Object.assign(new Error('not authorized to perform: cloudformation:DescribeType'), {
            name: 'AccessDeniedException',
            $metadata: { httpStatusCode: 403 },
          })
        )
      ),
    },
    sts: { send: vi.fn().mockResolvedValue({ Account: '123456789012' }) },
  }),
}));
vi.mock('../../../src/provisioning/create-only-properties.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../src/provisioning/create-only-properties.js')>()),
  getCreateOnlyPropertyPaths: vi.fn(async () => []),
}));
vi.mock('p-limit', () => ({ default: vi.fn(() => <T>(fn: () => T) => fn()) }));


const warn = vi.hoisted(() => vi.fn());
const REGION = 'us-east-1';
const STACK = 'member-port-stack';
const READER = 'AWS::SSM::Parameter';
const PORT_PROPERTY: Record<string, string> = {
  'AWS::RDS::DBCluster': 'Port',
  'AWS::DocDB::DBCluster': 'Port',
  'AWS::Neptune::DBCluster': 'DBPort',
  'AWS::Redshift::Cluster': 'Port',
};
/** Spelled out: a name missing from the source's own list has to fail here. */
const PORT_ATTRIBUTES: Record<string, readonly string[]> = {
  'AWS::RDS::DBInstance': ['Endpoint.Port'],
  'AWS::DocDB::DBInstance': ['Port', 'Endpoint.Port'],
  'AWS::Neptune::DBInstance': ['Port', 'Endpoint.Port'],
  'AWS::Redshift::EndpointAccess': ['Port'],
};
const FAMILIES = Object.entries(PORT_OWNERS).map(([member, { clusterType, namedBy }]) => ({
  member,
  namedBy,
  cluster: clusterType,
  port: PORT_PROPERTY[clusterType]!,
  attribute: PORT_ATTRIBUTES[member]![0]!,
}));
type Family = (typeof FAMILIES)[number];

const record = (
  resourceType: string,
  physicalId: string,
  properties: Record<string, unknown>,
  attributes: Record<string, unknown> = {},
  dependencies: string[] = []
): ResourceState => ({
  physicalId,
  resourceType,
  properties,
  attributes,
  dependencies,
  provisionedBy: 'sdk',
});

const portAttributes = (f: Family, port: string): Record<string, unknown> => ({
  Address: 'm.example',
  ...Object.fromEntries(
    PORT_ATTRIBUTES[f.member]!.map((name) => [name, port])
  ),
});
const clusterAttributes = (port: string) => ({ 'Endpoint.Port': port });

function records(f: Family, clusterPort: string, memberPort: string): Record<string, ResourceState> {
  return {
    Db: record(f.cluster, 'db', { [f.port]: Number(clusterPort) }, clusterAttributes(clusterPort)),
    Member: record(f.member, 'member', { [f.namedBy]: 'db' }, portAttributes(f, memberPort), [
      'Db',
    ]),
    Reader: record(READER, '/r', { Name: '/r', Type: 'String', Value: memberPort }, {}, ['Member']),
  };
}

const template = (f: Family, port: number, extra = false): CloudFormationTemplate => {
  const reader = (name: string) => ({
    Type: READER,
    Properties: { Name: name, Type: 'String', Value: { 'Fn::GetAtt': ['Member', f.attribute] } },
  });
  return {
    Resources: {
      Db: { Type: f.cluster, Properties: { [f.port]: port } },
      Member: { Type: f.member, Properties: { [f.namedBy]: { Ref: 'Db' } } },
      Reader: reader('/r'),
      ...(extra && { Later: reader('/later') }),
    },
  };
};

const stateOf = (resources: Record<string, ResourceState>): StackState => ({
  version: STATE_SCHEMA_VERSION_CURRENT,
  region: REGION,
  stackName: STACK,
  outputs: {},
  exportNames: [],
  lastModified: 0,
  resources,
});

/** AWS as one port: a cluster update moves it, and every read answers it. */
function world(f: Family, livePort: string) {
  let port = livePort;
  const sent: Record<string, unknown> = {};
  const provider = {
    create: vi.fn(async (id: string, _type: string, props: Record<string, unknown>) => {
      sent[id] = props['Value'];
      return { physicalId: String(props['Name'] ?? id), attributes: {} };
    }),
    update: vi.fn(
      async (id: string, physicalId: string, type: string, props: Record<string, unknown>) => {
        if (type === f.cluster) {
          port = String(props[f.port]);
          return { physicalId, wasReplaced: false, attributes: clusterAttributes(port) };
        }
        sent[id] = props['Value'];
        return { physicalId, wasReplaced: false, attributes: {} };
      }
    ),
    delete: vi.fn(),
    getAttribute: vi.fn(),
    readCurrentState: vi.fn(async () => undefined),
    import: vi.fn(async () => ({ physicalId: 'member', attributes: portAttributes(f, port) })),
  };
  return { provider, sent };
}

async function deploy(
  f: Family,
  resources: Record<string, ResourceState>,
  desired: CloudFormationTemplate,
  livePort: string,
  {
    prepare,
    outputs = {},
    route = 'sdk',
  }: {
    prepare?: (provider: ReturnType<typeof world>['provider']) => void;
    outputs?: Record<string, unknown>;
    route?: 'sdk' | 'cc-api';
  } = {}
) {
  const { provider, sent } = world(f, livePort);
  prepare?.(provider);
  const saveState = vi.fn(async (..._args: unknown[]) => 'e2');
  const engine = new DeployEngine(
    {
      getState: vi.fn(async () => ({ state: structuredClone({ ...stateOf(resources), outputs }), etag: 'e' })),
      saveState,
      listStacks: vi.fn(async () => []),
      saveRollbackJournal: vi.fn(),
      deleteRollbackJournal: vi.fn(),
      getRollbackJournal: vi.fn(async () => null),
    } as never,
    {
      acquireLockWithRetry: vi.fn(async () => true),
      releaseLock: vi.fn(async () => undefined),
      listRetiringExports: vi.fn(async () => undefined),
    } as never,
    new DagBuilder(),
    new DiffCalculator(),
    {
      getProvider: () => provider,
      getProviderFor: () => ({ provider, provisionedBy: route }),
      getRegisteredTypes: () => [],
      validateResourceTypes: vi.fn(),
      validateResourceProperties: vi.fn(),
      ccRouteUnavailableReason: () => undefined,
    } as never,
    { dryRun: false },
    REGION,
    {
      updateForStack: vi.fn(async () => undefined),
      prefetch: vi.fn(async () => undefined),
      lookup: vi.fn(async () => null),
      loadCount: 1,
      patchEntry: vi.fn(async () => undefined),
    } as never
  );
  const error = await engine.deploy(STACK, desired).then(
    () => undefined,
    (thrown: unknown) => thrown
  );
  const saved = saveState.mock.calls.at(-1)?.[2] as StackState | undefined;
  return { provider, sent, saved, error, saves: saveState.mock.calls.length };
}

beforeEach(() => {
  vi.clearAllMocks();
  resetAccountInfoCache();
});

describe.each(FAMILIES)('$member follows the port of its cluster (#9906)', (f) => {
  it('is listed as moved by the cluster', () => {
    expect(SIBLING_MOVED_ATTRS[f.member]?.[f.attribute]).toEqual([
      expect.objectContaining({ moverType: f.cluster, movingProperties: new Set(f.member === 'AWS::Neptune::DBInstance' ? ['DBPort', 'Port'] : ['Port']) }),
    ]);
    expect(memberPortAttributes(f.member)).toEqual(
      expect.arrayContaining([...PORT_ATTRIBUTES[f.member]!])
    );
  });

  it('updates the reader and the record in the deploy that moves the port', async () => {
    const { provider, sent, saved } = await deploy(
      f,
      records(f, '5432', '5432'),
      template(f, 5433, true),
      '5432'
    );
    expect(sent).toEqual({ Reader: '5433', Later: '5433' });
    expect(saved!.resources['Member']!.attributes).toEqual(portAttributes(f, '5433'));
    expect(provider.import).not.toHaveBeenCalled();
  });

  it('reads AWS once for a record an earlier deploy left on the old port, and saves it', async () => {
    const { provider, sent, saved } = await deploy(
      f,
      records(f, '5433', '5432'),
      template(f, 5433, true),
      '5433'
    );
    expect(sent).toEqual({ Reader: '5433', Later: '5433' });
    expect(provider.import).toHaveBeenCalledTimes(1);
    expect(saved!.resources['Member']!.attributes).toEqual(portAttributes(f, '5433'));
  });

  it('a record left on an old port takes the port this deploy moves it to', async () => {
    const { sent, saved } = await deploy(
      f,
      records(f, '5433', '5432'),
      template(f, 5434, true),
      '5433'
    );
    expect(sent).toEqual({ Reader: '5434', Later: '5434' });
    expect(saved!.resources['Member']!.attributes).toEqual(portAttributes(f, '5434'));
  });

  it('an earlier read of AWS does not undo setting the port back', async () => {
    const { sent, saved } = await deploy(
      f,
      records(f, '5433', '5432'),
      template(f, 5432, true),
      '5433'
    );
    expect(sent['Later']).toBe('5432');
    expect(saved!.resources['Member']!.attributes).toEqual(portAttributes(f, '5432'));
  });

  it('a member of a cluster of another stack is read, and saved only when it moved', async () => {
    const alone = (port: string) => {
      const { Db: _db, ...rest } = records(f, '5432', port);
      rest['Member']!.dependencies = [];
      return rest;
    };
    const desired = template(f, 5432);
    delete desired.Resources['Db'];
    desired.Resources['Member']!.Properties = { [f.namedBy]: 'db' };
    const same = await deploy(f, alone('5432'), desired, '5432');
    expect(same.error).toBeUndefined();
    expect(same.provider.import).toHaveBeenCalledTimes(1);
    expect(same.saves).toBe(0);
    const moved = await deploy(f, alone('5432'), desired, '5433');
    expect(moved.sent).toEqual({ Reader: '5433' });
    expect(moved.saved!.resources['Member']!.attributes).toEqual(portAttributes(f, '5433'));
  });

  it('serves the port the cluster records when AWS cannot be read', async () => {
    const { sent, error } = await deploy(
      f,
      records(f, '5433', '5432'),
      template(f, 5433, true),
      '5433',
      { prepare: (p) => p.import.mockRejectedValue(new Error('timed out')) }
    );
    expect(error).toBeUndefined();
    expect(sent['Later']).toBe('5433');
  });

  it('serves it too when the answer of AWS withholds the port', async () => {
    const { sent, error } = await deploy(
      f,
      records(f, '5433', '5432'),
      template(f, 5433, true),
      '5433',
      {
        prepare: (p) =>
          p.import.mockResolvedValue({ physicalId: 'member', attributes: { Address: 'm.example' } }),
      }
    );
    expect(error).toBeUndefined();
    expect(sent['Later']).toBe('5433');
  });

  it('says so once when neither AWS nor a record of the cluster gives the port', async () => {
    const { Db: _db, ...rest } = records(f, '5432', '5432');
    rest['Member']!.dependencies = [];
    const desired = template(f, 5432, true);
    delete desired.Resources['Db'];
    desired.Resources['Member']!.Properties = { [f.namedBy]: 'db' };
    const { sent, error } = await deploy(f, rest, desired, '5433', {
      prepare: (p) => p.import.mockRejectedValue(new Error('timed out')),
    });
    expect(error).toBeUndefined();
    expect(sent).toEqual({ Later: '5432' });
    const said = warn.mock.calls.filter(([m]) => String(m).includes('current port of Member'));
    expect(said).toHaveLength(1);
  });

  it.each(['sdk', 'cc-api'] as const)('creating such a member through %s reads nothing', async (route) => {
    const desired = template(f, 5432, true);
    delete desired.Resources['Db'];
    desired.Resources['Member']!.Properties = { [f.namedBy]: 'db' };
    const { provider, sent, error } = await deploy(f, {}, desired, '5432', {
      route,
      prepare: (p) => {
        const create = p.create.getMockImplementation()!;
        p.create.mockImplementation(async (id, type, props) => ({
          ...(await create(id, type, props)),
          attributes: id === 'Member' ? portAttributes(f, '5432') : {},
        }));
      },
    });
    expect(error).toBeUndefined();
    expect(sent).toMatchObject({ Reader: '5432', Later: '5432' });
    expect(provider.import).not.toHaveBeenCalled();
    expect(warn.mock.calls.filter(([m]) => String(m).includes('current port'))).toEqual([]);
  });

  it('a reader of another attribute of such a member reads nothing', async () => {
    const { Db: _db, ...rest } = records(f, '5432', '5432');
    rest['Member']!.dependencies = [];
    rest['Reader']!.properties!['Value'] = 'm.example';
    const desired = template(f, 5432);
    delete desired.Resources['Db'];
    desired.Resources['Member']!.Properties = { [f.namedBy]: 'db' };
    desired.Resources['Reader']!.Properties!['Value'] = { 'Fn::GetAtt': ['Member', 'Address'] };
    const { provider, error } = await deploy(f, rest, desired, '5432');
    expect(error).toBeUndefined();
    expect(provider.import).not.toHaveBeenCalled();
  });

  it('the automatic rollback of a failed deploy gives the member its port back', async () => {
    const { saved, error } = await deploy(
      f,
      records(f, '5432', '5432'),
      template(f, 5433),
      '5432',
      {
        prepare: (p) => {
          const update = p.update.getMockImplementation()!;
          p.update.mockImplementation(async (id, physicalId, type, props) => {
            if (id === 'Reader' && props['Value'] === '5433') throw new Error('refused');
            return update(id, physicalId, type, props);
          });
        },
      }
    );
    expect(error).toBeDefined();
    expect(saved!.resources['Db']!.attributes).toEqual(clusterAttributes('5432'));
    expect(saved!.resources['Member']!.attributes).toEqual(portAttributes(f, '5432'));
  });

  it('a record lacking attributes is still read in the deploy that moves the port', async () => {
    const resources = records(f, '5432', '5432');
    const [port, ...others] = [...PORT_ATTRIBUTES[f.member]!].reverse();
    resources['Member']!.attributes = { [port!]: '5432' };
    const desired = template(f, 5433, true);
    const get = (name: string) => ({
      Type: READER,
      Properties: { Name: `/${name}`, Type: 'String', Value: { 'Fn::GetAtt': ['Member', name] } },
    });
    desired.Resources['Lacking'] = get('Address');
    others.forEach((name) => (desired.Resources[`Lacking${name}`] = get(name)));
    // AWS reports the instance's old port for some time after the cluster's update.
    const { sent, saved, error } = await deploy(f, resources, desired, '5432', {
      prepare: (p) =>
        p.import.mockImplementation(async () => ({
          physicalId: 'member',
          attributes: portAttributes(f, '5432'),
        })),
    });
    expect(error).toBeUndefined();
    expect(sent).toEqual({
      Reader: '5433',
      Later: '5433',
      Lacking: 'm.example',
      ...Object.fromEntries(others.map((name) => [`Lacking${name}`, '5433'])),
    });
    expect(saved!.resources['Member']!.attributes).toEqual(portAttributes(f, '5433'));
  });

  it('an update of the member itself does not bring back the port AWS still reports', async () => {
    const desired = template(f, 5433, true);
    desired.Resources['Member']!.Properties!['Tags'] = [{ Key: 'k', Value: 'v' }];
    const { sent, saved } = await deploy(f, records(f, '5432', '5432'), desired, '5432', {
      prepare: (p) => {
        const update = p.update.getMockImplementation()!;
        p.update.mockImplementation(async (id, physicalId, type, props) => {
          const result = await update(id, physicalId, type, props);
          return id === 'Member' ? { ...result, attributes: portAttributes(f, '5432') } : result;
        });
      },
    });
    expect(sent).toMatchObject({ Reader: '5433', Later: '5433' });
    expect(saved!.resources['Member']!.attributes).toEqual(portAttributes(f, '5433'));
  });

  it('an output of the port follows it', async () => {
    const desired = template(f, 5433);
    desired.Outputs = { P: { Value: { 'Fn::GetAtt': ['Member', f.attribute] } } };
    const { saved } = await deploy(f, records(f, '5432', '5432'), desired, '5432', {
      outputs: { P: '5432' },
    });
    expect(saved!.outputs).toEqual({ P: '5433' });
  });

  it.each([
    ['the same spelling', 'db', 'db'],
    ['another case', 'DB', 'db'],
    ['another case the other way round', 'db', 'DB'],
  ])('a literal cluster id in %s puts the reader in the plan', async (_name, physicalId, named) => {
    const resources = records(f, '5432', '5432');
    resources['Db']!.physicalId = physicalId;
    resources['Member']!.properties = { [f.namedBy]: named };
    const desired = template(f, 5433);
    desired.Resources['Member'] = {
      Type: f.member,
      Properties: { [f.namedBy]: named },
      DependsOn: 'Db',
    };
    const { sent, saved } = await deploy(f, resources, desired, '5432');
    expect(sent).toEqual({ Reader: '5433' });
    expect(saved!.resources['Member']!.attributes).toEqual(portAttributes(f, '5433'));
  });

  it('a port change of another cluster leaves the reader out of the plan', async () => {
    const resources = records(f, '5432', '5432');
    resources['Db2'] = record(f.cluster, 'db2', { [f.port]: 5432 }, clusterAttributes('5432'));
    const desired = template(f, 5432);
    desired.Resources['Db2'] = { Type: f.cluster, Properties: { [f.port]: 5433 } };
    const changes = await new DiffCalculator().calculateDiff(
      stateOf(resources),
      desired,
      async (value) => JSON.parse(
        JSON.stringify(value)
          .replace(/\{"Ref":"Db"\}/, '"db"')
          .replace(/\{"Fn::GetAtt":[^}]*\}/, '"5432"')
      )
    );
    expect(changes.get('Db2')?.changeType).toBe('UPDATE');
    expect(changes.get('Reader')?.changeType).toBe('NO_CHANGE');
  });

  it('a stack whose records agree reads nothing and writes nothing', async () => {
    const { provider, sent } = await deploy(
      f,
      records(f, '5432', '5432'),
      template(f, 5432),
      '5432'
    );
    expect(sent).toEqual({});
    expect(provider.import).not.toHaveBeenCalled();
    expect(provider.update).not.toHaveBeenCalled();
  });

  it('a rollback of the cluster gives the member its port back', async () => {
    const before = records(f, '5432', '5432');
    const state = records(f, '5433', '5433');
    const { provider } = world(f, '5433');
    const result = await replayRollback(
      [
        {
          logicalId: 'Db',
          changeType: 'UPDATE' as const,
          resourceType: f.cluster,
          physicalId: 'db',
          previousState: before['Db']!,
          provisionedBy: 'sdk' as const,
          properties: { [f.port]: 5433 },
          oldResourceRetained: false,
        },
      ],
      state,
      STACK,
      {
        region: REGION,
        logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), child: vi.fn() },
        providerRegistry: { getProviderFor: () => ({ provider, provisionedBy: 'sdk' }) },
        recordEvent: () => {},
      } as unknown as RollbackExecutorContext
    );
    expect(result.failures).toBe(0);
    expect(state['Member']!.attributes).toEqual(portAttributes(f, '5432'));
  });

  const READ = { 'Fn::GetAtt': ['Member', f.attribute] };
  it.each([
    ['the port moves', f.port, 'deferred', READ],
    ['another property changes', 'BackupRetentionPeriod', undefined, READ],
    ['only an Fn::If arm not taken reads it', f.port, undefined, { 'Fn::If': ['No', READ, 'x'] }],
  ])('an export of the port: %s', async (_name, path, reason, value) => {
    const resources = records(f, '5432', '5432');
    const affected = await findAffectedExports({
      template: {
        ...template(f, 5433),
        Outputs: {
          P: { Value: value, Export: { Name: 'port' } },
        },
      },
      conditions: { No: false },
      changes: new Map<string, ResourceChange>([
        [
          'Db',
          {
            logicalId: 'Db',
            resourceType: f.cluster,
            changeType: 'UPDATE',
            propertyChanges: [
              { path, oldValue: 5432, newValue: 5433, requiresReplacement: false },
            ],
          },
        ],
      ]),
      currentState: { resources, outputs: { P: '5432', port: '5432' }, exportNames: ['port'] },
      resolve: async (value) => (typeof value === 'string' ? value : '5432'),
      replaces: () => false,
    });
    expect(affected.map((a) => a.reason)).toEqual(reason === undefined ? [] : [reason]);
  });
});

describe('which member record a cluster speaks for', () => {
  const RDS = FAMILIES.find((f) => f.member === 'AWS::RDS::DBInstance')!;
  const DOC = FAMILIES.find((f) => f.member === 'AWS::DocDB::DBInstance')!;

  it.each<[string, string, (r: Record<string, ResourceState>) => void, boolean]>([
    ['the ports differ', '5432', () => undefined, true],
    ['the ports agree', '5433', () => undefined, false],
    ['the id differs only in case', '5433', (r) => (r['Db']!.physicalId = 'DB'), false],
    ['the cluster is in no record of this stack', '5433', (r) => delete r['Db'], true],
    ['the instance names no cluster', '5432', (r) => (r['Member']!.properties = {}), false],
    [
      'a read found the instance outside the cluster it declares',
      '5432',
      (r) => (r['Member']!.observedProperties = {}),
      false,
    ],
    [
      'a read found it in the cluster its properties do not name',
      '5432',
      (r) => {
        r['Member']!.properties = {};
        r['Member']!.observedProperties = { DBClusterIdentifier: 'db' };
      },
      true,
    ],
    [
      'only a cluster of another family has the id',
      '5433',
      (r) => (r['Db']!.resourceType = DOC.cluster),
      true,
    ],
    [
      'the cluster port is masked',
      '5433',
      (r) => (r['Db']!.attributes = { 'Endpoint.Port': '***' }),
      true,
    ],
    ['the member port is masked', '***', () => undefined, false],
    ['the member port is masked, its cluster elsewhere', '***', (r) => delete r['Db'], false],
  ])('may be old: %s', (_name, memberPort, edit, expected) => {
    const resources: Record<string, ResourceState> = {
      Bad: null as never,
      ...records(RDS, '5433', memberPort),
    };
    edit(resources);
    expect(memberPortMayBeOld(resources['Member']!, resources)).toBe(expected);
  });

  it.each([
    ['a same-named cluster it does not depend on', [], '5432'],
    ['the cluster of this stack it refers to', ['Db'], '5433'],
  ])('an endpoint declaring an owner account: %s', (_name, dependencies, port) => {
    const REDSHIFT = FAMILIES.find((f) => f.member === 'AWS::Redshift::EndpointAccess')!;
    const resources = records(REDSHIFT, '5433', '5432');
    resources['Member']!.properties = { ClusterIdentifier: 'db', ResourceOwner: '111122223333' };
    resources['Member']!.dependencies = dependencies;
    followPortMove(resources, 'Db', records(REDSHIFT, '5432', '5432')['Db']!);
    expect(resources['Member']!.attributes).toEqual(portAttributes(REDSHIFT, port));
    expect(memberPortMayBeOld(resources['Member']!, resources)).toBe(port === '5432');
  });

  it.each<[string, unknown, Record<string, unknown>, string]>([
    ['a same-named cluster of another account', 'db', { ResourceOwner: '111122223333' }, 'NO_CHANGE'],
    ['the cluster it refers to, its owner declared', { Ref: 'Db' }, { ResourceOwner: '1' }, 'UPDATE'],
    ['a cluster chosen by a condition', { 'Fn::If': ['Yes', { Ref: 'Db' }, 'x'] }, {}, 'UPDATE'],
  ])('the diff of a reader of an endpoint of %s', async (_name, named, extra, expected) => {
    const REDSHIFT = FAMILIES.find((f) => f.member === 'AWS::Redshift::EndpointAccess')!;
    const resources = records(REDSHIFT, '5432', '5432');
    resources['Member']!.properties = { ClusterIdentifier: 'db', ...extra };
    const desired = template(REDSHIFT, 5433);
    desired.Resources['Member']!.Properties = { ClusterIdentifier: named, ...extra };
    const changes = await new DiffCalculator().calculateDiff(
      stateOf(resources),
      desired,
      async (value) => JSON.parse(
        JSON.stringify(value)
          .replace(/\{"Fn::If":\["Yes",(\{[^}]*\}),"x"\]\}/, '$1')
          .replace(/\{"Ref":"Db"\}/, '"db"')
          .replace(/\{"Fn::GetAtt":[^}]*\}/, '"5432"')
      )
    );
    expect(changes.get('Member')?.changeType).toBe('NO_CHANGE');
    expect(changes.get('Reader')?.changeType).toBe(expected);
  });

  it("Neptune's older Port property moves the port too", async () => {
    const NEPTUNE = FAMILIES.find((f) => f.member === 'AWS::Neptune::DBInstance')!;
    const f = { ...NEPTUNE, port: 'Port' };
    const { sent } = await deploy(f, records(f, '5432', '5432'), template(f, 5433), '5432');
    expect(sent).toEqual({ Reader: '5433' });
  });

  it('keeps a numeric port a number when it takes the one the cluster records', async () => {
    const REDSHIFT = FAMILIES.find((f) => f.member === 'AWS::Redshift::EndpointAccess')!;
    const resources = records(REDSHIFT, '5433', '5432');
    resources['Member']!.attributes = { Address: 'm.example', Port: 5432 };
    const desired = template(REDSHIFT, 5433);
    desired.Outputs = { P: { Value: { 'Fn::GetAtt': ['Member', 'Port'] } } };
    const { saved } = await deploy(REDSHIFT, resources, desired, '5433', {
      prepare: (p) => p.import.mockRejectedValue(new Error('timed out')),
      outputs: { P: 5432 },
    });
    expect(saved!.outputs).toEqual({ P: 5433 });
  });

  const whole = (name: string) => ({
    Type: 'Custom::Reader',
    Properties: { ServiceToken: 'arn:aws:lambda:us-east-1:111122223333:function:f', Name: name, Value: { 'Fn::GetAtt': ['Member', 'Endpoint'] } },
  });
  const endpoint = (port: string) => ({
    'Endpoint.Address': 'a',
    'Endpoint.Port': port,
    'Endpoint.HostedZoneId': 'z',
  });
  it.each<[string, string, (p: ReturnType<typeof world>['provider']) => void]>([
    ['the cluster moves', '5432', () => undefined],
    ['AWS cannot be read', '5433', (p) => p.import.mockRejectedValue(new Error('timed out'))],
  ])('a reader of the whole Endpoint object gets the new port: %s', async (_name, from, prepare) => {
    const resources = records(RDS, from, '5432');
    resources['Member']!.attributes = endpoint('5432');
    resources['Reader'] = record('Custom::Reader', '/r', {
      ...whole('/r').Properties,
      Value: { Address: 'a', HostedZoneId: 'z', Port: '5432' },
    });
    const desired = template(RDS, 5433);
    desired.Resources['Reader'] = whole('/r');
    desired.Resources['Later'] = whole('/later');
    const { sent, error } = await deploy(RDS, resources, desired, from, { prepare });
    expect(error).toBeUndefined();
    const moved = { Address: 'a', HostedZoneId: 'z', Port: '5433' };
    expect(sent).toEqual({ Reader: moved, Later: moved });
  });

  it('a port recorded only inside an Endpoint object follows the cluster when AWS cannot be read', async () => {
    const resources = records(RDS, '5433', '5432');
    resources['Member']!.attributes = { Endpoint: { Address: 'a', Port: '5432' } };
    const { sent, error } = await deploy(RDS, resources, template(RDS, 5433, true), '5433', {
      prepare: (p) => p.import.mockRejectedValue(new Error('timed out')),
    });
    expect(error).toBeUndefined();
    expect(sent).toEqual({ Reader: '5433', Later: '5433' });
  });

  it('never serves the bare port to a reader of the whole Endpoint object', async () => {
    const resources = records(RDS, '5433', '5432');
    resources['Member']!.attributes = { 'Endpoint.Address': 'a', 'Endpoint.Port': '5432' };
    const desired = template(RDS, 5433);
    desired.Resources['Later'] = whole('/later');
    const { sent, error } = await deploy(RDS, resources, desired, '5433', {
      prepare: (p) => p.import.mockRejectedValue(new Error('timed out')),
    });
    expect(error).toBeDefined();
    expect(sent).not.toHaveProperty('Later');
  });

  it.each<[string, Record<string, unknown>]>([
    ['lacking a member', { 'Endpoint.Address': 'a', 'Endpoint.Port': '5432' }],
    ['without an endpoint', {}],
  ])('a whole Endpoint read in the deploy that moves the port, from a record %s', async (_name, attributes) => {
    const resources = records(RDS, '5432', '5432');
    resources['Member']!.attributes = attributes;
    delete resources['Reader'];
    const desired = template(RDS, 5433);
    desired.Resources['Reader'] = whole('/r');
    const { sent, error } = await deploy(RDS, resources, desired, '5432', {
      prepare: (p) =>
        p.import.mockResolvedValue({ physicalId: 'member', attributes: endpoint('5432') }),
    });
    expect(error).toBeUndefined();
    expect(sent).toEqual({ Reader: { Address: 'a', HostedZoneId: 'z', Port: '5433' } });
  });

  it('a reader whose Fn::If does not take the port stays out of the plan', async () => {
    const desired = template(RDS, 5433);
    desired.Conditions = { Direct: { 'Fn::Equals': ['a', 'b'] } };
    desired.Resources['Reader']!.Properties!['Value'] = {
      'Fn::If': ['Direct', { 'Fn::GetAtt': ['Member', 'Endpoint.Port'] }, '6432'],
    };
    const resources = records(RDS, '5432', '5432');
    resources['Reader']!.properties!['Value'] = '6432';
    const diff: unknown[] = [
      stateOf(resources),
      desired,
      async (value: unknown) =>
        JSON.parse(
          JSON.stringify(value)
            .replace(/\{"Fn::If":\[.*?"6432"\]\}/, '"6432"')
            .replace(/\{"Ref":"Db"\}/, '"db"')
        ),
      ...Array.from({ length: 12 }, () => undefined),
      { conditions: { Direct: false } },
    ];
    const changes = await new DiffCalculator().calculateDiff(
      ...(diff as Parameters<DiffCalculator['calculateDiff']>)
    );
    expect(changes.get('Reader')?.changeType).toBe('NO_CHANGE');
  });

  it.each([
    ['Endpoint.Port', 'Port', true],
    ['Endpoint', 'Port', true],
    ['Endpoint.Address', 'Port', false],
    ['Endpoint.Port', 'BackupRetentionPeriod', false],
  ])('an approval of outputs: %s while %s changes', (attribute, path, expected) => {
    const desired = template(RDS, 5433);
    desired.Outputs = { P: { Value: { 'Fn::GetAtt': ['Member', attribute] } } };
    const changes = new Map<string, ResourceChange>([
      [
        'Db',
        {
          logicalId: 'Db',
          resourceType: RDS.cluster,
          changeType: 'UPDATE',
          propertyChanges: [{ path, oldValue: 1, newValue: 2, requiresReplacement: false }],
        },
      ],
    ]);
    const state = stateOf(records(RDS, '5432', '5432'));
    expect(outputsDependOnPendingChanges(desired, changes, state, {})).toBe(expected);
  });

  it.each([
    ['Endpoint.Address', 'NO_CHANGE'],
    ['Endpoint.HostedZoneId', 'NO_CHANGE'],
    ['Endpoint', 'UPDATE'],
  ])('the diff of a reader of %s of an instance', async (attribute, expected) => {
    const desired = template(RDS, 5433);
    desired.Resources['Reader']!.Properties!['Value'] = { 'Fn::GetAtt': ['Member', attribute] };
    const changes = await new DiffCalculator().calculateDiff(
      stateOf(records(RDS, '5432', '5432')),
      desired,
      async (value) => JSON.parse(
        JSON.stringify(value)
          .replace(/\{"Ref":"Db"\}/, '"db"')
          .replace(/\{"Fn::GetAtt":[^}]*\}/, '"5432"')
      )
    );
    expect(changes.get('Reader')?.changeType).toBe(expected);
  });

  it.each([
    ['only inside an Endpoint object', {}],
    ['in both shapes', { 'Endpoint.Port': '5432' }],
  ])('heals a record holding the port %s', async (_name, flat) => {
    const resources = records(RDS, '5433', '5432');
    resources['Member']!.attributes = { Endpoint: { Address: 'a', Port: 5432 } };
    Object.assign(resources['Member']!.attributes!, flat);
    const { sent, error, saved } = await deploy(RDS, resources, template(RDS, 5433, true), '5433', {
      prepare: (p) =>
        p.import.mockResolvedValue({
          physicalId: 'member',
          attributes: { Endpoint: { Address: 'a', Port: 5433 }, 'Endpoint.Port': '5433' },
        }),
    });
    expect(error).toBeUndefined();
    expect(saved!.resources['Member']!.attributes).toEqual({
      Endpoint: { Address: 'a', Port: 5433 },
      'Endpoint.Port': '5433',
    });
    expect(Object.fromEntries(Object.entries(sent).map(([k, v]) => [k, String(v)]))).toEqual({
      Reader: '5433',
      Later: '5433',
    });
  });

  it('keeps the spelling of each recorded port and touches no other member', () => {
    const resources = records(RDS, '5433', '5432');
    resources['Member']!.attributes = { Endpoint: { Address: 'a', Port: 5432 }, Arn: 'arn' };
    resources['Other'] = record(RDS.member, 'o', { DBClusterIdentifier: 'x' }, { 'Endpoint.Port': '5432' });
    resources['Masked'] = record(RDS.member, 'k', { DBClusterIdentifier: 'db' }, { 'Endpoint.Port': '***' });
    resources['Graph'] = record('AWS::Neptune::DBInstance', 'g', { DBClusterIdentifier: 'db' }, { Port: '5432' });
    resources['Bad'] = null as never;
    followPortMove(resources, 'Db', records(RDS, '5432', '5432')['Db']!);
    expect(resources['Graph']!.attributes).toEqual({ Port: '5432' });
    expect(resources['Member']!.attributes).toEqual({
      Endpoint: { Address: 'a', Port: 5433 },
      'Endpoint.Port': '5433',
      Arn: 'arn',
    });
    expect(resources['Other']!.attributes).toEqual({ 'Endpoint.Port': '5432' });
    expect(resources['Masked']!.attributes).toEqual({ 'Endpoint.Port': '***' });
  });

  it('a replaced cluster moves nothing: its members are replaced or repointed on their own', () => {
    const resources = records(RDS, '5433', '5432');
    followPortMove(resources, 'Db', { ...records(RDS, '5432', '5432')['Db']!, physicalId: 'old' });
    expect(resources['Member']!.attributes).toEqual(portAttributes(RDS, '5432'));
  });
});

/** Types whose port is their own property, or a copy that never moves (a snapshot, a backup). */
const OWN_OR_FIXED_PORT: readonly string[] = [
  'AWS::Deadline::MeteredProduct',
  'AWS::DocDB::DBCluster',
  'AWS::ElastiCache::CacheCluster',
  'AWS::ElastiCache::ReplicationGroup',
  'AWS::ElastiCache::ServerlessCache',
  'AWS::ElastiCache::Snapshot',
  'AWS::MediaConnect::Flow',
  'AWS::MediaConnect::FlowSource',
  'AWS::MemoryDB::Cluster',
  'AWS::Neptune::DBCluster',
  'AWS::ODB::CloudVmCluster',
  'AWS::RDS::ClusterSnapshot',
  'AWS::RDS::DBCluster',
  'AWS::RDS::DBSnapshot',
  'AWS::Redshift::Cluster',
  'AWS::Redshift::Snapshot',
  'AWS::RedshiftServerless::Workgroup',
  'AWS::Timestream::InfluxDBBackup',
];

it('every type with a port attribute in the CloudFormation spec is classified', () => {
  const withPort = loadSpec()
    .resources.filter((r) => Object.keys(r.attributes ?? {}).some((name) => /Port$/.test(name)))
    .map((r) => String(r.cloudFormationType));
  expect(withPort.sort()).toEqual([...OWN_OR_FIXED_PORT, ...Object.keys(PORT_OWNERS)].sort());
});
