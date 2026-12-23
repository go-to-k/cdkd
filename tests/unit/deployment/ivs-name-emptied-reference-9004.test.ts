import { describe, it, expect, vi } from 'vite-plus/test';

vi.mock('../../../src/utils/logger.js', () => {
  const fns = {
    setLevel: vi.fn(),
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    child: () => fns,
  };
  return { getLogger: () => fns };
});
vi.mock('../../../src/utils/aws-clients.js', () => {
  const clients = (region: string): Record<string, unknown> => ({
    sts: { send: async () => ({ Account: '123456789012' }) },
    secretsManager: {
      send: async () => ({ SecretString: JSON.stringify({ empty: '', other: 'beta' }) }),
      config: { region: () => Promise.resolve(region) },
    },
    credentialConfig: {},
    withRegion: (target: string) => clients(target),
  });
  return { getAwsClients: () => clients('us-east-1') };
});
vi.mock('../../../src/provisioning/create-only-properties.js', async (importOriginal) => ({
  ...(await importOriginal<
    typeof import('../../../src/provisioning/create-only-properties.js')
  >()),
  getCreateOnlyPropertyPaths: async () => [],
}));

import { DagBuilder } from '../../../src/analyzer/dag-builder.js';
import { DiffCalculator } from '../../../src/analyzer/diff-calculator.js';
import { DeployEngine } from '../../../src/deployment/deploy-engine.js';
import type { StackState } from '../../../src/types/state.js';

const AD = 'AWS::IVS::AdConfiguration';

/** The ad configuration's name moves from `a` to a reference that reads empty until Config is updated. */
async function deploy(
  configAfter: string,
  recorded = 'a',
  name: unknown = { 'Fn::GetAtt': ['Config', 'Value'] },
  configBefore = '',
  options: { noEcho?: boolean; parameter?: string; type?: string; key?: string; replace?: boolean; configId?: string } = {}
): Promise<string[]> {
  const calls: string[] = [];
  const key = options.key ?? 'Name';
  const type = options.type ?? AD;
  const configType = options.noEcho === true ? 'Custom::Name' : 'AWS::SSM::Parameter';
  const provider = {
    create: vi.fn(async (id: string, _type: string, props: Record<string, unknown>) => {
      calls.push(`create ${id} ${JSON.stringify(props[key])}`);
      return { physicalId: 'new', attributes: {} };
    }),
    update: vi.fn(
      async (id: string, physicalId: string, _type: string, props: Record<string, unknown>) => {
        if (id === 'Ad') calls.push(`update ${id} ${JSON.stringify(props[key])}`);
        if (id !== 'Config') return { physicalId, attributes: {} };
        return {
          physicalId: options.configId ?? physicalId,
          wasReplaced: options.configId !== undefined, attributes: { Value: configAfter }, noEchoAttributes: options.noEcho };
      }
    ),
    delete: vi.fn(async (id: string) => void calls.push(`delete ${id}`)),
    getAttribute: vi.fn(),
    readCurrentState: vi.fn().mockResolvedValue(undefined),
  };
  const state = {
    version: 11,
    stackName: 's',
    region: 'us-east-1',
    resources: {
      Config: {
        physicalId: 'config',
        resourceType: configType,
        properties: { Type: 'String', Value: configBefore },
        attributes: { Value: configBefore },
        dependencies: [],
      },
      Ad: { physicalId: 'old', resourceType: type, properties: { [key]: recorded }, attributes: {}, dependencies: [] },
    },
    outputs: {},
    lastModified: 0,
  } as unknown as StackState;
  const engine = new DeployEngine(
    {
      getState: vi.fn().mockResolvedValue({ state, etag: 'e0' }),
      saveState: vi.fn().mockResolvedValue('etag'),
      loadRollbackJournal: vi.fn().mockResolvedValue(null),
      purgeRollbackJournalVersions: vi.fn().mockResolvedValue(undefined),
      rollbackJournalReadAbsent: vi.fn().mockReturnValue(false),
      warmConnections: vi.fn().mockResolvedValue(undefined),
      appendRollbackJournalSegment: vi.fn(),
      popRollbackJournalSegment: vi.fn(),
      deleteRollbackJournal: vi.fn(),
    } as never,
    { acquireLockWithRetry: vi.fn().mockResolvedValue(true), releaseLock: vi.fn() } as never,
    new DagBuilder(),
    new DiffCalculator(),
    {
      getProvider: vi.fn().mockReturnValue(provider),
      getProviderFor: vi.fn().mockReturnValue({ provider, provisionedBy: 'sdk' }),
      getRegisteredTypes: vi.fn().mockReturnValue([]),
      hasProvider: () => false,
      validateResourceTypes: vi.fn(),
      validateResourceProperties: vi.fn(),
    } as never,
    {
      dryRun: false,
      ...(options.replace === true && { replaceResources: { stackName: 's', logicalIds: new Set(['Ad']) } }),
    },
    'us-east-1'
  );
  await engine.deploy('s', {
    ...(options.parameter !== undefined && {
      Parameters: { P: { Type: 'String', NoEcho: true, Default: options.parameter } },
    }),
    Resources: {
      Config: {
        Type: configType,
        // A changed description updates Config whatever its value becomes.
        Properties: { Type: 'String', Value: configAfter, Description: 'moved' },
      },
      Ad: { Type: type, Properties: { [key]: name } },
    },
  } as never);
  return calls;
}

describe('an ad configuration name read from a resource the same deploy updates', () => {
  it('is a rename when it resolves to a name', async () => {
    expect(await deploy('b')).toEqual(['update Ad "b"']);
  });

  it.each([
    ['the same id', {}],
    ['a new id', { configId: 'config2' }],
  ])('is replaced as asked by --replace-resource (Config keeps %s)', async (_, more) => {
    const calls = await deploy('b', 'a', undefined, '', { replace: true, ...more });
    expect(calls).toEqual(['create Ad "b"', 'delete Ad']);
  });

  it('is a replacement when it still resolves to empty', async () => {
    expect(await deploy('')).toEqual(['create Ad ""', 'delete Ad']);
  });

  it('is a replacement when it read a name before the deploy and resolves to empty', async () => {
    const part = { 'Fn::Select': [1, { 'Fn::Split': [':', { 'Fn::GetAtt': ['Config', 'Value'] }] }] };
    expect(await deploy('x:', 'a', part, 'x:a')).toEqual(['create Ad ""', 'delete Ad']);
  });
});

describe('a name that reads a NoEcho value, over a recorded plain name', () => {
  const VALUE = { 'Fn::GetAtt': ['Config', 'Value'] };
  it.each([
    ['another name', 'beta', 'alpha', ['update Ad "beta"']],
    ['another name, after reading empty', 'beta', '', ['update Ad "beta"']],
    ['empty', '', 'alpha', ['create Ad ""', 'delete Ad']],
    ['empty, after reading empty', '', '', ['create Ad ""', 'delete Ad']],
  ])('a custom resource attribute that resolves to %s', async (_l, value, before, expected) => {
    expect(await deploy(value, 'alpha', VALUE, before, { noEcho: true })).toEqual(expected);
  });

  it.each([
    ['another name', 'beta', ['update Ad "beta"']],
    ['empty', '', ['create Ad ""', 'delete Ad']],
  ])('a parameter that holds %s', async (_l, parameter, expected) => {
    expect(await deploy('x', 'alpha', { Ref: 'P' }, 'x', { parameter })).toEqual(expected);
  });
});

describe('a secret field read by a dynamic reference, over a recorded plain name', () => {
  it.each([
    ['another name', 'other', ['update Ad "beta"']],
    ['empty', 'empty', ['create Ad ""', 'delete Ad']],
  ])('that holds %s', async (_l, field, expected) => {
    const name = `{{resolve:secretsmanager:names:SecretString:${field}::}}`;
    expect(await deploy('x', 'alpha', name, 'x')).toEqual(expected);
  });
});

describe('other types whose rule reads the value act as before', () => {
  // As before the rule for ad configurations: an empty tenancy was not measured to replace. A VPC
  // is replaced by the plan, which sees only the mask.
  it.each([
    ['AWS::EC2::Instance', 'Tenancy', 'default', ['update Ad ""']],
    ['AWS::EC2::VPC', 'InstanceTenancy', 'dedicated', ['create Ad ""', 'delete Ad']],
  ])('%s %s keeps its verdict for a NoEcho parameter that is empty', async (type, key, recorded, expected) => {
    const calls = await deploy('x', recorded, { Ref: 'P' }, 'x', { parameter: '', type, key });
    expect(calls).toEqual(expected);
  });

  it.each([false, true])('an address respelled after reading empty is replaced (NoEcho: %s)', async (noEcho) => {
    const arn = 'arn:aws:lambda:us-east-1:123456789012:function:fn';
    const row = { type: 'AWS::Lambda::EventInvokeConfig', key: 'FunctionName', noEcho };
    const read = { 'Fn::GetAtt': ['Config', 'Value'] };
    expect(await deploy(arn, 'fn', read, '', row)).toEqual([`create Ad "${arn}"`, 'delete Ad']);
  });
});

describe('a name recorded only as a NoEcho mask, which may hide an empty one', () => {
  it.each([
    ['removed', null, 'update Ad undefined'],
    ['emptied', '', 'update Ad ""'],
  ])('is not replaced when %s', async (_label, name, expected) => {
    expect(await deploy('b', '***', name ?? { Ref: 'AWS::NoValue' })).toEqual([expected]);
  });
});
