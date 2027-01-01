/**
 * go-to-k/cdkd#9284 and #9285, recurrences of #6796: every way one stack of a run hands a value to
 * a later one, crossed with everything its deploy can do to that value. `cdkd diff` previews the
 * reader as the deploy will plan it: never on the value the run is about to change.
 */

import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { CloudFormationTemplate } from '../../../src/types/resource.js';
import type { StackState } from '../../../src/types/state.js';

const states = vi.hoisted(() => ({ byName: {} as Record<string, StackState> }));
const getState = vi.hoisted(() =>
  vi.fn(async (name: string) => {
    const state = states.byName[name];
    return state ? { state: structuredClone(state), etag: 'fake' } : null;
  })
);

const warnings = vi.hoisted(() => [] as string[]);
vi.mock('../../../src/utils/logger.js', () => {
  const logger = {
    setLevel: vi.fn(),
    debug: vi.fn(),
    info: vi.fn(),
    warn: (line: string) => void warnings.push(line),
    error: vi.fn(),
    child: () => logger,
  };
  return { getLogger: () => logger };
});
/** What SSM holds while the diff runs: nothing is deployed yet. */
const live = vi.hoisted(() => ({ values: {} as Record<string, string>, reads: [] as string[] }));
const ssm = vi.hoisted(() => ({
  send: async (command: { input: { Name: string } }) => {
    const asked = command.input.Name;
    live.reads.push(asked);
    const name = asked.startsWith('arn:') ? asked.slice(asked.indexOf(':parameter') + 10) : asked;
    if (!Object.hasOwn(live.values, name)) {
      throw Object.assign(new Error('UnknownError'), { name: 'ParameterNotFound' });
    }
    return { Parameter: { Name: name, Type: 'String', Value: live.values[name], Version: 1 } };
  },
}));
const mockSynthesize = vi.hoisted(() => vi.fn());
vi.mock('../../../src/synthesis/synthesizer.js', () => ({
  Synthesizer: vi.fn(() => ({
    synthesize: mockSynthesize,
    expandMacrosForStacks: vi.fn(async () => undefined),
  })),
  synthesisStatusMessage: (_app: unknown, msg: string) => msg,
}));
vi.mock('../../../src/cli/config-loader.js', () => ({
  loadCdkJson: vi.fn(() => null),
  resolveApp: vi.fn(() => 'node app.ts'),
  resolveStateBucketWithDefault: vi.fn(async () => 'test-bucket'),
  resolveUpdatePolicy: vi.fn(() => undefined),
  resolveSkipPrefix: vi.fn(() => true),
  resolveUseCdkBootstrapAssets: vi.fn(() => false),
}));
vi.mock('../../../src/utils/aws-clients.js', () => ({
  AwsClients: vi.fn((opts?: { region?: string }) => ({
    s3: {},
    ssm,
    configuredRegion: opts?.region,
    destroy: vi.fn(),
  })),
  setAwsClients: vi.fn(),
  getAwsClients: vi.fn(() => ({ ssm, configuredRegion: 'us-east-1', destroy: vi.fn() })),
  runWithStackAwsClients: vi.fn((_clients: unknown, fn: () => unknown): unknown => fn()),
}));
vi.mock('../../../src/utils/role-arn.js', () => ({
  applyRoleArnIfSet: vi.fn(async () => undefined),
}));
vi.mock('../../../src/state/s3-state-backend.js', () => ({
  S3StateBackend: vi.fn(() => ({
    destroyClient: vi.fn(),
    getState,
    saveState: vi.fn(),
    listStacks: vi.fn(async () =>
      Object.keys(states.byName).map((stackName) => ({ stackName, region: 'us-east-1' }))
    ),
  })),
}));
vi.mock('../../../src/provisioning/register-providers.js', () => ({
  loadProviderClasses: vi.fn(async () => ({})),
  registerAllProviders: vi.fn(),
}));
vi.mock('../../../src/provisioning/provider-registry.js', () => ({
  ProviderRegistry: vi.fn(() => ({
    getProvider: vi.fn(),
    ccRouteUnavailableReason: vi.fn(),
    getProviderFor: vi.fn(() => ({ provisionedBy: 'sdk', provider: {} })),
  })),
}));

import { createDiffCommand } from '../../../src/cli/commands/diff.js';


type Resource = CloudFormationTemplate['Resources'][string];
interface Stack {
  region?: string;
  account?: string;
  template: CloudFormationTemplate;
  dependencyNames?: string[];
  dependencyIds?: string[];
  nestedTemplates?: Record<string, string>;
}

const OLD = 'old-name';
const NEW = 'new-name';
const PATH = '/run/name';
const PARAMETER_ARN = `arn:aws:ssm:us-east-1:123456789012:parameter${PATH}`;

const parameter = (value: unknown, name: unknown = PATH): Resource => ({
  Type: 'AWS::SSM::Parameter',
  Properties: { Name: name, Type: 'String', Value: value },
});
const record = (properties: Record<string, unknown>, resourceType: string, physicalId: string) => ({
  physicalId,
  resourceType,
  properties,
  attributes: {},
  dependencies: [],
});
const stateOf = (
  stackName: string,
  resources: StackState['resources'],
  outputs: Record<string, unknown> = {},
  exportNames: string[] = []
): StackState => ({
  stackName,
  region: 'us-east-1',
  version: 16,
  resources,
  outputs,
  exportNames,
  lastModified: 0,
});

/** The producer's plan for the value: a literal it changes, a value AWS assigns, or nothing. */
type Plan = 'known' | 'unknown' | 'removed' | 'unchanged';
const FRESH: Resource = { Type: 'AWS::SQS::Queue', Properties: {} };

interface Channel {
  /** The reader's template around the value it takes from the producer. */
  read: (name: string) => { value: unknown; parameters?: Record<string, unknown> };
  viaSsm: boolean;
}
const ssmTyped = (type: string, path = PATH): Channel => ({
  viaSsm: true,
  read: () => ({
    value: type.includes('List') ? { 'Fn::Select': [0, { Ref: 'P' }] } : { Ref: 'P' },
    parameters: { P: { Type: `AWS::SSM::Parameter::Value<${type}>`, Default: path } },
  }),
});
const token = (value: unknown): Channel => ({ viaSsm: true, read: () => ({ value }) });
const CHANNELS: Record<string, Channel> = {
  'SSM-typed parameter': ssmTyped('String'),
  'SSM-typed list parameter': ssmTyped('List<String>'),
  'SSM-typed parameter by ARN': ssmTyped('String', PARAMETER_ARN),
  'ssm reference': token(`{{resolve:ssm:${PATH}}}`),
  'ssm reference by ARN': token(`{{resolve:ssm:${PARAMETER_ARN}}}`),
  'ssm reference joined': token({ 'Fn::Join': ['', ['{{resolve:ssm:', PATH, '}}']] }),
  'ssm reference in Fn::Sub': token({ 'Fn::Sub': `{{resolve:ssm:${PATH}}}` }),
  'Fn::ImportValue': { viaSsm: false, read: () => ({ value: { 'Fn::ImportValue': 'run-name' } }) },
  'Fn::GetStackOutput': {
    viaSsm: false,
    read: () => ({ value: { 'Fn::GetStackOutput': { StackName: 'Prod', OutputName: 'Name' } } }),
  },
};

const written = (plan: Plan): unknown =>
  plan === 'known' ? NEW : plan === 'unknown' ? { 'Fn::GetAtt': ['Fresh', 'QueueName'] } : OLD;

function producer(channel: Channel, plan: Plan): CloudFormationTemplate {
  const value = written(plan);
  const gone = plan === 'removed';
  return {
    Resources: {
      Keep: parameter('x', '/run/keep'),
      ...(plan === 'unknown' && { Fresh: FRESH }),
      ...(channel.viaSsm && !gone && { Param: parameter(value) }),
    },
    ...(!channel.viaSsm &&
      !gone && { Outputs: { Name: { Value: value, Export: { Name: 'run-name' } } } }),
  } as CloudFormationTemplate;
}
const producerState = (channel: Channel): StackState =>
  stateOf(
    'Prod',
    {
      Keep: record({ Name: '/run/keep', Type: 'String', Value: 'x' }, 'AWS::SSM::Parameter', '/run/keep'),
      ...(channel.viaSsm && {
        Param: record({ Name: PATH, Type: 'String', Value: OLD }, 'AWS::SSM::Parameter', PATH),
      }),
    },
    channel.viaSsm ? {} : { Name: OLD, 'run-name': OLD },
    channel.viaSsm ? [] : ['run-name']
  );

function reader(channel: Channel, name: string): CloudFormationTemplate {
  const { value, parameters } = channel.read(name);
  return {
    ...(parameters && { Parameters: parameters }),
    Resources: { Queue: { Type: 'AWS::SQS::Queue', Properties: { QueueName: value } } },
  } as CloudFormationTemplate;
}
const readerState = (name: string): StackState =>
  stateOf(name, { Queue: record({ QueueName: OLD }, 'AWS::SQS::Queue', `https://sqs/${OLD}`) });

interface Row {
  logicalId: string;
  changeType: string;
  propertyChanges?: Array<{ path: string; newValue: unknown; requiresReplacement: boolean }>;
}
interface Tree {
  stack: string;
  changes: Row[];
  children?: Tree[];
}

async function diff(
  stacks: Record<string, Stack>,
  flags: string[] = []
): Promise<{ trees: Map<string, Tree>; exit: number; out: string }> {
  mockSynthesize.mockResolvedValue({
    stacks: Object.entries(stacks).map(([stackName, stack]) => ({
      stackName,
      displayName: stackName,
      artifactId: stackName,
      region: stack.region ?? 'us-east-1',
      account: stack.account ?? '123456789012',
      template: structuredClone(stack.template),
      nestedTemplates: stack.nestedTemplates ?? {},
      dependencyNames: [],
      dependencyIds: stack.dependencyNames ?? [],
      assets: [],
    })),
  });
  let out = '';
  let exit = 0;
  const exitSpy = vi.spyOn(process, 'exit').mockImplementation(((code?: number) => {
    exit = code ?? 0;
    throw new Error('__process_exit__');
  }) as never);
  const writeSpy = vi.spyOn(process.stdout, 'write').mockImplementation(((chunk: unknown) => {
    out += String(chunk);
    return true;
  }) as never);
  try {
    const argv = [...Object.keys(stacks), '--state-bucket', 'b', '--json', ...flags];
    await createDiffCommand().parseAsync(['node', 'cdkd', ...argv]);
  } catch (error) {
    if (!(error instanceof Error) || error.message !== '__process_exit__') throw error;
  } finally {
    exitSpy.mockRestore();
    writeSpy.mockRestore();
  }
  const trees = new Map<string, Tree>();
  const add = (tree: Tree): void => {
    trees.set(tree.stack, tree);
    tree.children?.forEach(add);
  };
  (JSON.parse(out) as Tree[]).forEach(add);
  return { trees, exit, out };
}

const nameChange = (tree: Tree | undefined) =>
  tree?.changes
    .find((row) => row.logicalId === 'Queue')
    ?.propertyChanges?.find((change) => change.path === 'QueueName');

/** The reader's row under each plan, whatever carried the value and however far it travelled. */
function expectReader(tree: Tree | undefined, plan: Plan): void {
  expect(tree).toBeDefined();
  const change = nameChange(tree);
  if (plan === 'unchanged') {
    expect(change).toBeUndefined();
    return;
  }
  expect(change).toBeDefined();
  if (plan === 'known') {
    expect(change).toMatchObject({ newValue: NEW, requiresReplacement: true });
  } else {
    expect(JSON.stringify(change!.newValue)).not.toContain(OLD);
    expect(JSON.stringify(change!.newValue)).not.toContain(NEW);
    // The unresolved read itself stands in for a value only the deploy knows.
    expect(JSON.stringify(change!.newValue)).toMatch(/resolve:ssm:|"Fn::|"Ref"/);
    expect(change!.requiresReplacement).toBe(true);
  }
}

beforeEach(() => {
  warnings.length = 0;
  live.values = { [PATH]: OLD, '/run/keep': 'x', '/run/relay': OLD };
  live.reads = [];
});

const PLANS: Plan[] = ['known', 'unknown', 'removed', 'unchanged'];

describe.each(Object.entries(CHANNELS))('a value a later stack reads by %s', (_name, channel) => {
  it.each(PLANS)('is previewed as the deploy leaves it: %s', async (plan) => {
    states.byName = { Prod: producerState(channel), Cons: readerState('Cons') };
    const stacks = {
      Cons: { template: reader(channel, 'Cons'), dependencyNames: ['Prod'], dependencyIds: ['Prod'] },
      Prod: { template: producer(channel, plan) },
    };
    const { trees, exit } = await diff(stacks, ['--fail-on', 'destructive']);
    if (plan === 'removed' && channel.read('').parameters) {
      // An unbound parameter stops the deploy before it plans the row.
      expect(exit).toBe(3);
      return;
    }
    expectReader(trees.get('Cons'), plan);
    expect(exit).toBe(plan === 'unchanged' ? 0 : 1);
    const told = warnings.filter((line) => line.includes('Remove the'));
    expect(told).toHaveLength(plan === 'removed' ? 1 : 0);
  });

  it.each(['known', 'unknown'] as const)('travels through a stack in between: %s', async (plan) => {
    const { value, parameters } = channel.read('Mid');
    const middle = (relay: unknown): CloudFormationTemplate =>
      ({
        ...(parameters && { Parameters: parameters }),
        Resources: { Relay: parameter(relay, '/run/relay') },
        Outputs: { Relayed: { Value: relay, Export: { Name: 'relayed' } } },
      }) as CloudFormationTemplate;
    states.byName = {
      Prod: producerState(channel),
      Mid: stateOf(
        'Mid',
        {
          Relay: record(
            { Name: '/run/relay', Type: 'String', Value: OLD },
            'AWS::SSM::Parameter',
            '/run/relay'
          ),
        },
        { Relayed: OLD, relayed: OLD },
        ['relayed']
      ),
      ByExport: readerState('ByExport'),
      BySsm: readerState('BySsm'),
    };
    const last = (read: unknown): CloudFormationTemplate =>
      ({
        Resources: { Queue: { Type: 'AWS::SQS::Queue', Properties: { QueueName: read } } },
      }) as CloudFormationTemplate;
    const { trees } = await diff({
      ByExport: { template: last({ 'Fn::ImportValue': 'relayed' }), dependencyNames: ['Mid'], dependencyIds: ['Mid'] },
      BySsm: { template: last('{{resolve:ssm:/run/relay}}'), dependencyNames: ['Mid'], dependencyIds: ['Mid'] },
      Mid: { template: middle(value), dependencyNames: ['Prod'], dependencyIds: ['Prod'] },
      Prod: { template: producer(channel, plan) },
    });
    expectReader(trees.get('ByExport'), plan);
    expectReader(trees.get('BySsm'), plan);
  });
});

describe('what a diff must not preview as written', () => {
  const typed = CHANNELS['SSM-typed parameter']!;

  it('a stack that does not depend on the writer reads the value AWS holds', async () => {
    states.byName = { Prod: producerState(typed), Cons: readerState('Cons') };
    const { trees } = await diff({
      Prod: { template: producer(typed, 'known') },
      Cons: { template: reader(typed, 'Cons') },
    });
    expectReader(trees.get('Cons'), 'unchanged');
  });

  it('a pinned version keeps naming the old value', async () => {
    live.values[`${PATH}:1`] = OLD;
    const pinned = token(`{{resolve:ssm:${PATH}:1}}`);
    states.byName = { Prod: producerState(pinned), Cons: readerState('Cons') };
    const { trees } = await diff({
      Prod: { template: producer(pinned, 'known') },
      Cons: { template: reader(pinned, 'Cons'), dependencyNames: ['Prod'], dependencyIds: ['Prod'] },
    });
    expectReader(trees.get('Cons'), 'unchanged');
  });

  it('a parameter the producer retains is still there', async () => {
    const state = producerState(typed);
    state.resources['Param']!.deletionPolicy = 'Retain';
    states.byName = { Prod: state, Cons: readerState('Cons') };
    const { trees, exit } = await diff({
      Prod: { template: producer(typed, 'removed') },
      Cons: { template: reader(typed, 'Cons'), dependencyNames: ['Prod'], dependencyIds: ['Prod'] },
    });
    expectReader(trees.get('Cons'), 'unchanged');
    expect(exit).toBe(0);
  });

  it('a removed output is no removed export of the same name', async () => {
    const read = CHANNELS['Fn::ImportValue']!;
    const state = producerState(read);
    state.exportNames = [];
    states.byName = { Prod: state, Cons: readerState('Cons') };
    await diff({
      Prod: { template: producer(read, 'removed') },
      Cons: { template: reader(read, 'Cons'), dependencyNames: ['Prod'], dependencyIds: ['Prod'] },
    });
    expect(warnings.filter((line) => line.includes('stops exporting'))).toEqual([]);
  });

  it('an export another stack of the run takes over is still published', async () => {
    const read = CHANNELS['Fn::ImportValue']!;
    states.byName = { Prod: producerState(read), Cons: readerState('Cons') };
    const { trees } = await diff({
      Next: { template: producer(read, 'known') },
      Prod: { template: producer(read, 'removed') },
      Cons: { template: reader(read, 'Cons'), dependencyNames: ['Prod', 'Next'], dependencyIds: ['Prod', 'Next'] },
    });
    expectReader(trees.get('Cons'), 'known');
  });

  it('costs no SSM read, and a known value saves the one it replaces', async () => {
    states.byName = { Prod: producerState(typed), Cons: readerState('Cons') };
    const stacks = (plan: Plan) => ({
      Prod: { template: producer(typed, plan) },
      Cons: { template: reader(typed, 'Cons'), dependencyNames: ['Prod'], dependencyIds: ['Prod'] },
    });
    await diff(stacks('unchanged'));
    expect(live.reads).toEqual([PATH]);
    live.reads = [];
    await diff(stacks('known'));
    expect(live.reads).toEqual([]);
  });
});

describe('a custom resource that writes the parameter', () => {
  const read = CHANNELS['ssm reference']!;
  const custom = (call: string, value: string): Resource => ({
    Type: 'Custom::AWS',
    Properties: {
      ServiceToken: 'arn:aws:lambda:us-east-1:123456789012:function:f',
      Update: JSON.stringify({ action: call, parameters: { Name: PATH, Value: value } }),
    },
  });
  const run = async (call: string, value: string) => {
    const deployed = custom(call, 'one').Properties!;
    states.byName = {
      Prod: stateOf('Prod', { Call: record(deployed, 'Custom::AWS', 'c') }),
      Cons: readerState('Cons'),
    };
    const { trees } = await diff({
      Prod: { template: { Resources: { Call: custom(call, value) } } as CloudFormationTemplate },
      Cons: { template: reader(read, 'Cons'), dependencyNames: ['Prod'], dependencyIds: ['Prod'] },
    });
    return trees.get('Cons');
  };

  it('makes the reader unknown when it runs', async () => {
    expectReader(await run('putParameter', 'two'), 'unknown');
  });
  it('leaves the reader alone when it does not run, or only reads', async () => {
    expectReader(await run('putParameter', 'one'), 'unchanged');
    expectReader(await run('getParameter', 'two'), 'unchanged');
  });
});

describe('an SSM-typed parameter whose path only a stack of the run creates (go-to-k/cdkd#8903, #8912)', () => {
  const MISSING = '/run/created';
  const consumer = (): CloudFormationTemplate =>
    ({
      Parameters: { P: { Type: 'AWS::SSM::Parameter::Value<String>', Default: MISSING } },
      Resources: { Topic: { Type: 'AWS::SNS::Topic', Properties: { DisplayName: { Ref: 'P' } } } },
    }) as CloudFormationTemplate;
  const run = (writer: Resource, parameters?: Record<string, unknown>) =>
    diff({
      Writer: { template: { ...(parameters && { Parameters: parameters }), Resources: { W: writer } } as CloudFormationTemplate },
      Reader: { template: consumer(), dependencyNames: ['Writer'], dependencyIds: ['Writer'] },
    });
  const warned = (): boolean =>
    warnings.some((line) => line.includes(`writes it first: SSM parameter ${MISSING} `));

  it('previews a literal write: no warning, no read of the missing path, exit 0', async () => {
    const { exit } = await run(parameter('written', MISSING));
    expect(exit).toBe(0);
    expect(warned()).toBe(false);
    expect(live.reads).not.toContain(MISSING);
  });

  it('warns on a custom resource putting a computed name, and exits 0', async () => {
    const split = MISSING.lastIndexOf('/') + 1;
    const { exit } = await run(
      {
        Type: 'Custom::AWS',
        Properties: {
          ServiceToken: 'arn:aws:lambda:us-east-1:123456789012:function:f',
          Create: {
            'Fn::Join': ['', [`{"service":"SSM","action":"putParameter","parameters":{"Name":"${MISSING.slice(0, split)}`, { Ref: 'Last' }, '","Type":"String","Value":"v"}}']],
          },
        },
      },
      { Last: { Type: 'String', Default: MISSING.slice(split) } }
    );
    expect(exit).toBe(0);
    expect(warned()).toBe(true);
  });
});

describe('nested stacks', () => {
  const read = CHANNELS['ssm reference']!;
  const nestedFile = (template: CloudFormationTemplate): string => {
    const file = join(mkdtempSync(join(tmpdir(), 'cdkd-9284-')), 'nested.json');
    writeFileSync(file, JSON.stringify(template));
    return file;
  };
  const row = (version: string, dependsOn?: string): Resource =>
    ({
      Type: 'AWS::CloudFormation::Stack',
      Properties: { Parameters: { V: version } },
      ...(dependsOn && { DependsOn: [dependsOn] }),
    }) as Resource;
  const rowRecord = record({ Parameters: { V: '1' } }, 'AWS::CloudFormation::Stack', 'arn:child');

  it.each([
    ['the parent, before the nested stack', '2', 'Param', 'known'],
    ['the parent, with no order between them', '2', undefined, 'unchanged'],
    ['the parent, over a nested stack the deploy skips', '1', 'Param', 'unchanged'],
  ] as const)('a parameter written by %s', async (_name, version, dependsOn, expected) => {
    states.byName = {
      Top: stateOf('Top', {
        Param: record({ Name: PATH, Type: 'String', Value: OLD }, 'AWS::SSM::Parameter', PATH),
        Child: rowRecord,
      }),
      'Top~Child': readerState('Top~Child'),
    };
    const { trees } = await diff(
      {
        Top: {
          template: {
            Resources: { Param: parameter(NEW), Child: row(version, dependsOn) },
          } as CloudFormationTemplate,
          nestedTemplates: { Child: nestedFile(reader(read, 'Child')) },
        },
      },
      ['--recursive']
    );
    expectReader(trees.get('Top~Child'), expected);
  });

  it.each([
    ['walked', ['--recursive'], 'known'],
    ['not walked', [], 'unchanged'],
  ] as const)('a parameter a nested stack of the producer writes, %s', async (_n, flags, expected) => {
    states.byName = {
      Prod: stateOf('Prod', { Child: rowRecord }),
      'Prod~Child': stateOf('Prod~Child', {
        Param: record({ Name: PATH, Type: 'String', Value: OLD }, 'AWS::SSM::Parameter', PATH),
      }),
      Cons: readerState('Cons'),
    };
    const { trees } = await diff(
      {
        Prod: {
          template: { Resources: { Child: row('2') } } as CloudFormationTemplate,
          nestedTemplates: {
            Child: nestedFile({ Resources: { Param: parameter(NEW) } } as CloudFormationTemplate),
          },
        },
        Cons: { template: reader(read, 'Cons'), dependencyNames: ['Prod'], dependencyIds: ['Prod'] },
      },
      [...flags]
    );
    expectReader(trees.get('Cons'), expected);
  });

  it('a nested stack parameter fed by another SSM parameter is not moved by the writer', async () => {
    const child = {
      Parameters: { Name: { Type: 'String' } },
      Resources: { Queue: { Type: 'AWS::SQS::Queue', Properties: { QueueName: { Ref: 'Name' } } } },
    } as unknown as CloudFormationTemplate;
    const parameters = (v: string, name: string) => ({ V: v, Name: name });
    const run = async (from: string) => {
      states.byName = {
        Prod: stateOf('Prod', {
          Param: record({ Name: PATH, Type: 'String', Value: OLD }, 'AWS::SSM::Parameter', PATH),
        }),
        Top: stateOf('Top', {
          Child: record({ Parameters: parameters('1', OLD) }, 'AWS::CloudFormation::Stack', 'arn:c'),
        }),
        'Top~Child': readerState('Top~Child'),
      };
      const nested = {
        Type: 'AWS::CloudFormation::Stack',
        Properties: { Parameters: parameters('2', `{{resolve:ssm:${from}}}`) },
      };
      const { trees } = await diff(
        {
          Prod: {
            template: {
              Resources: { Fresh: FRESH, Param: parameter(written('unknown')) },
            } as CloudFormationTemplate,
          },
          Top: {
            template: { Resources: { Child: nested } } as CloudFormationTemplate,
            nestedTemplates: { Child: nestedFile(child) },
            dependencyNames: ['Prod'], dependencyIds: ['Prod'],
          },
        },
        ['--recursive']
      );
      return trees.get('Top~Child');
    };
    expectReader(await run('/run/relay'), 'unchanged');
    expectReader(await run(PATH), 'unknown');
  });

  /** Prod and its nested stacks as deployed: `Child` holds the parameter and the export. */
  const deployedNested = (): void => {
    states.byName = {
      Prod: stateOf('Prod', { Child: rowRecord }),
      'Prod~Child': stateOf(
        'Prod~Child',
        { Param: record({ Name: PATH, Type: 'String', Value: OLD }, 'AWS::SSM::Parameter', PATH) },
        { Name: OLD, 'run-name': OLD },
        ['run-name']
      ),
      Cons: readerState('Cons'),
    };
  };
  const nestedProducer = (value: unknown): CloudFormationTemplate =>
    ({
      Resources: { Param: parameter(value) },
      Outputs: { Name: { Value: value, Export: { Name: 'run-name' } } },
    }) as CloudFormationTemplate;
  const IMPORT = CHANNELS['Fn::ImportValue']!;

  it.each([
    ['depends on it', ['Prod'], 'known'],
    ['has no order with it', [], 'unchanged'],
  ] as const)('an export a nested stack changes, for a stack that %s', async (_n, needs, expected) => {
    deployedNested();
    const { trees } = await diff(
      {
        Prod: {
          template: { Resources: { Child: row('2') } } as CloudFormationTemplate,
          nestedTemplates: { Child: nestedFile(nestedProducer(NEW)) },
        },
        Cons: { template: reader(IMPORT, 'Cons'), dependencyNames: [...needs], dependencyIds: [...needs] },
      },
      ['--recursive']
    );
    expectReader(trees.get('Cons'), expected);
  });

  it.each([
    ['an SSM parameter', read, undefined, 'removed'],
    ['an export', IMPORT, undefined, 'removed'],
    ['a retained nested stack', read, 'Retain', 'unchanged'],
  ] as const)('a deleted nested stack takes %s with it', async (_n, channel, policy, expected) => {
    deployedNested();
    if (policy) states.byName['Prod']!.resources['Child']!.deletionPolicy = policy;
    const { trees } = await diff(
      {
        Prod: { template: { Resources: { Fresh: FRESH } } as CloudFormationTemplate },
        Cons: { template: reader(channel, 'Cons'), dependencyNames: ['Prod'], dependencyIds: ['Prod'] },
      },
      ['--recursive']
    );
    expectReader(trees.get('Cons'), expected);
    expect(warnings.filter((line) => line.includes('Remove the'))).toHaveLength(policy ? 0 : 1);
  });

  it('a nested stack reads what an earlier root stack writes', async () => {
    states.byName = {
      Prod: producerState(read),
      Top: stateOf('Top', { Child: rowRecord }),
      'Top~Child': readerState('Top~Child'),
    };
    const { trees } = await diff(
      {
        Prod: { template: producer(read, 'known') },
        Top: {
          template: { Resources: { Child: row('2') } } as CloudFormationTemplate,
          nestedTemplates: { Child: nestedFile(reader(read, 'Child')) },
          dependencyNames: ['Prod'], dependencyIds: ['Prod'],
        },
      },
      ['--recursive']
    );
    expectReader(trees.get('Top~Child'), 'known');
  });

  it.each([
    ['through another resource', 'Between', 'known'],
    ['not at all', undefined, 'unchanged'],
  ] as const)('a nested stack reads its sibling: ordered %s', async (_n, dependsOn, expected) => {
    states.byName = {
      Top: stateOf('Top', { Reader: rowRecord, Writer: rowRecord }),
      'Top~Writer': stateOf('Top~Writer', {
        Param: record({ Name: PATH, Type: 'String', Value: OLD }, 'AWS::SSM::Parameter', PATH),
      }),
      'Top~Reader': readerState('Top~Reader'),
    };
    const { trees } = await diff(
      {
        Top: {
          template: {
            Resources: {
              Reader: row('2', dependsOn),
              Between: { ...FRESH, DependsOn: ['Writer'] },
              Writer: row('2'),
            },
          } as unknown as CloudFormationTemplate,
          nestedTemplates: {
            Reader: nestedFile(reader(read, 'Reader')),
            Writer: nestedFile({ Resources: { Param: parameter(NEW) } } as CloudFormationTemplate),
          },
        },
      },
      ['--recursive']
    );
    expectReader(trees.get('Top~Reader'), expected);
  });

  it.each([
    ['changes', NEW, 'Writer', 'known'],
    ['changes', NEW, undefined, 'unchanged'],
    ['drops', undefined, 'Writer', 'removed'],
    ['drops', undefined, undefined, 'unchanged'],
  ] as const)('an export a sibling %s (%s), ordered after %s', async (_n, value, needs, expected) => {
    deployedNested();
    states.byName = {
      Top: stateOf('Top', { Reader: rowRecord, Writer: rowRecord }),
      'Top~Writer': { ...states.byName['Prod~Child']!, stackName: 'Top~Writer' },
      'Top~Reader': readerState('Top~Reader'),
    };
    const writer = value
      ? nestedProducer(value)
      : ({ Resources: { Fresh: FRESH } } as CloudFormationTemplate);
    const { trees } = await diff(
      {
        Top: {
          template: {
            Resources: { Writer: row('2'), Reader: row('2', needs) },
          } as CloudFormationTemplate,
          nestedTemplates: {
            Reader: nestedFile(reader(IMPORT, 'Reader')),
            Writer: nestedFile(writer),
          },
        },
      },
      ['--recursive']
    );
    expectReader(trees.get('Top~Reader'), expected);
  });

  it.each([
    ['an export', IMPORT, []],
    ['an export', IMPORT, ['--recursive']],
    ['an SSM parameter', read, []],
    ['an SSM parameter', read, ['--recursive']],
  ] as const)('%s moved into a nested stack is not removed', async (_n, channel, flags) => {
    states.byName = { Prod: producerState(channel), Cons: readerState('Cons') };
    const { trees } = await diff(
      {
        Prod: {
          template: { Resources: { Child: row('1') } } as CloudFormationTemplate,
          nestedTemplates: { Child: nestedFile(nestedProducer(OLD)) },
        },
        Cons: { template: reader(channel, 'Cons'), dependencyNames: ['Prod'], dependencyIds: ['Prod'] },
      },
      [...flags]
    );
    expectReader(trees.get('Cons'), 'unchanged');
    expect(warnings.filter((line) => line.includes('Remove the'))).toEqual([]);
  });

  it('a nested stack still finds what its parent renames, and an unrelated joined name', async () => {
    states.byName = {
      Prod: producerState(read),
      Top: stateOf('Top', {
        Param: record({ Name: '/run/relay', Type: 'String', Value: OLD }, 'AWS::SSM::Parameter', '/run/relay'),
        Child: rowRecord,
      }),
      'Top~Child': readerState('Top~Child'),
    };
    const joined = token({ 'Fn::Join': ['', ['{{resolve:ssm:/run/', 'relay', '}}']] });
    const { trees } = await diff(
      {
        Prod: { template: producer(read, 'removed') },
        Top: {
          template: {
            Resources: { Param: parameter(OLD, '/run/moved'), Child: row('2', 'Param') },
          } as CloudFormationTemplate,
          nestedTemplates: { Child: nestedFile(reader(joined, 'Child')) },
          dependencyNames: ['Prod'], dependencyIds: ['Prod'],
        },
      },
      ['--recursive']
    );
    expectReader(trees.get('Top~Child'), 'unchanged');
    expect(warnings.filter((line) => line.includes('Remove the'))).toEqual([]);
  });
});

describe('a value that is not proven public', () => {
  const SECRET = 'made-up-token-9284';
  const noEcho = { Tok: { Type: 'String', NoEcho: true, Default: SECRET } };
  const VALUES: Record<string, { value: unknown; attributes?: Record<string, unknown> }> = {
    'a NoEcho parameter': { value: { Ref: 'Tok' } },
    'a NoEcho parameter inside a text': { value: { 'Fn::Sub': 'pre-${Tok}-post' } },
    'a NoEcho parameter encoded': { value: { 'Fn::Base64': { Ref: 'Tok' } } },
    'a secret reference': { value: '{{resolve:secretsmanager:made/up:SecretString:k}}' },
    'a masked attribute': { value: { 'Fn::GetAtt': ['Call', 'Data'] } },
  };
  describe.each(['SSM-typed parameter', 'ssm reference'])('read by %s', (name) => {
    it.each(Object.entries(VALUES))('%s reaches no output', async (_n, { value }) => {
      const read = CHANNELS[name]!;
      const call = { ServiceToken: 'arn:aws:lambda:us-east-1:123456789012:function:f' };
      const state = producerState(read);
      state.resources['Call'] = {
        ...record(call, 'Custom::Thing', 'c'),
        attributes: { Data: '***' },
      };
      states.byName = { Prod: state, Cons: readerState('Cons') };
      const { trees, out } = await diff({
        Prod: {
          template: {
            Parameters: noEcho,
            Resources: {
              Keep: parameter('x', '/run/keep'),
              Call: { Type: 'Custom::Thing', Properties: call },
              Param: parameter(value),
            },
          } as unknown as CloudFormationTemplate,
        },
        Cons: { template: reader(read, 'Cons'), dependencyNames: ['Prod'], dependencyIds: ['Prod'] },
      });
      expectReader(trees.get('Cons'), 'unknown');
      const shown = [out, ...warnings].join('\n');
      expect(shown).not.toContain(SECRET);
      expect(shown).not.toContain(Buffer.from(SECRET).toString('base64'));
      expect(JSON.stringify(nameChange(trees.get('Cons')))).not.toContain('***');
    });
  });
});

describe('which parameter and which stack a write belongs to', () => {
  const read = CHANNELS['ssm reference']!;
  const run = async (options: {
    prod?: CloudFormationTemplate;
    from?: string;
    account?: string;
    prodAccount?: string;
    edit?: (state: StackState) => void;
    cons?: Record<string, Resource>;
  }) => {
    const state = producerState(read);
    options.edit?.(state);
    states.byName = { Prod: state, Cons: readerState('Cons') };
    const template = reader(token(`{{resolve:ssm:${options.from ?? PATH}}}`), 'Cons');
    Object.assign(template.Resources, options.cons);
    return diff({
      Prod: {
        template: options.prod ?? producer(read, 'known'),
        ...(options.prodAccount && { account: options.prodAccount }),
      },
      Cons: {
        template,
        dependencyNames: ['Prod'], dependencyIds: ['Prod'],
        ...(options.account && { account: options.account }),
      },
    });
  };
  const OTHER_REGION = PARAMETER_ARN.replace('us-east-1', 'us-west-2');
  const OTHER_ACCOUNT = PARAMETER_ARN.replace('123456789012', '999999999999');

  it('another Region holds another parameter', async () => {
    expectReader((await run({ from: OTHER_REGION })).trees.get('Cons'), 'unchanged');
  });
  it('another account holds another parameter', async () => {
    expectReader((await run({ from: OTHER_ACCOUNT })).trees.get('Cons'), 'unchanged');
    const apart = await run({ account: '999999999999' });
    expectReader(apart.trees.get('Cons'), 'unchanged');
  });
  it('a writer whose account is not known next to a reader whose is makes the read unknown', async () => {
    const { trees } = await run({ prodAccount: 'unknown-account' });
    expectReader(trees.get('Cons'), 'unknown');
  });
  it('an ARN in a stack with no known account is unknown, never the written value', async () => {
    const { trees } = await run({ from: OTHER_ACCOUNT, account: 'unknown-account' });
    expectReader(trees.get('Cons'), 'unknown');
  });

  const renamed = {
    Resources: { Keep: parameter('x', '/run/keep'), Param: parameter(OLD, '/run/moved') },
  } as CloudFormationTemplate;
  it('a rename removes the old name and writes the new one', async () => {
    const { trees } = await run({ prod: renamed });
    expectReader(trees.get('Cons'), 'removed');
    expect(warnings.filter((line) => line.includes('Remove the'))).toHaveLength(1);
    live.reads = [];
    const pure = await run({ prod: renamed, from: '/run/moved' });
    expectReader(pure.trees.get('Cons'), 'unchanged');
    expect(live.reads).not.toContain('/run/moved');
    const moved = structuredClone(renamed);
    moved.Resources['Param']!.Properties!['Value'] = NEW;
    expectReader((await run({ prod: moved, from: '/run/moved' })).trees.get('Cons'), 'known');
  });
  it('a rename that keeps the old copy removes nothing', async () => {
    const kept = structuredClone(renamed);
    kept.Resources['Param']!.UpdateReplacePolicy = 'Retain';
    expectReader((await run({ prod: kept })).trees.get('Cons'), 'unchanged');
  });
  it('a parameter the reading stack takes over is read after its own write', async () => {
    const { trees } = await run({
      prod: producer(read, 'removed'),
      cons: { Param: parameter(OLD) },
    });
    expectReader(trees.get('Cons'), 'unchanged');
  });

  it('a stack two dependencies away is still deployed first, and a taken over name still written', async () => {
    states.byName = { Prod: producerState(read), Cons: readerState('Cons') };
    const between = (name: string): CloudFormationTemplate =>
      ({ Resources: { Q: parameter('x', name) } }) as CloudFormationTemplate;
    const far = await diff({
      Prod: { template: producer(read, 'known') },
      Mid: { template: between('/run/mid'), dependencyNames: ['Prod'], dependencyIds: ['Prod'] },
      Cons: { template: reader(read, 'Cons'), dependencyNames: ['Mid'], dependencyIds: ['Mid'] },
    });
    expectReader(far.trees.get('Cons'), 'known');
    const taken = await diff({
      Next: { template: producer(read, 'known') },
      Prod: { template: producer(read, 'removed'), dependencyNames: ['Next'], dependencyIds: ['Next'] },
      Cons: { template: reader(read, 'Cons'), dependencyNames: ['Prod'], dependencyIds: ['Prod'] },
    });
    expectReader(taken.trees.get('Cons'), 'known');
  });
});

describe("CDK's cross-region export writer", () => {
  const read = CHANNELS['ssm reference']!;
  const writer = (exports: Record<string, unknown>, region = 'us-east-1'): Resource => ({
    Type: 'Custom::CrossRegionExportWriter',
    Properties: {
      ServiceToken: 'arn:aws:lambda:us-east-1:123456789012:function:f',
      WriterProps: { region, prefix: '/run', exports },
    },
  });
  it.each([
    ['keeps a name while adding another', { [PATH]: OLD }, { [PATH]: NEW, '/run/b': 'b' }, 'unchanged'],
    ['adds the name', { '/run/b': 'b' }, { '/run/b': 'b', [PATH]: NEW }, 'known'],
    ['adds a value of a new resource', {}, { [PATH]: { Ref: 'Fresh' } }, 'unknown'],
    ['drops the name', { [PATH]: OLD, '/run/b': 'b' }, { '/run/b': 'b' }, 'removed'],
    ['adds it in another Region', {}, { [PATH]: NEW }, 'unchanged', 'us-west-2'],
  ] as const)('%s', async (_name, before, after, expected, region?: string) => {
    states.byName = {
      Prod: stateOf('Prod', {
        W: record(writer(before, region).Properties!, 'Custom::CrossRegionExportWriter', 'w'),
      }),
      Cons: readerState('Cons'),
    };
    const { trees } = await diff({
      Prod: { template: { Resources: { Fresh: FRESH, W: writer(after, region) } } as CloudFormationTemplate },
      Cons: { template: reader(read, 'Cons'), dependencyNames: ['Prod'], dependencyIds: ['Prod'] },
    });
    expectReader(trees.get('Cons'), expected);
  });
});

it('an output removed in the producer Region reaches its reader in another Region (#9975)', async () => {
  const channel: Channel = {
    viaSsm: false,
    read: () => ({
      value: {
        'Fn::GetStackOutput': { StackName: 'Prod', OutputName: 'Name', Region: 'us-west-2' },
      },
    }),
  };
  states.byName = {
    Prod: { ...producerState(channel), region: 'us-west-2' },
    Cons: readerState('Cons'),
  };
  const { trees } = await diff({
    Cons: { template: reader(channel, 'Cons'), dependencyNames: ['Prod'] },
    Prod: { template: producer(channel, 'removed'), region: 'us-west-2' },
  });
  expectReader(trees.get('Cons'), 'removed');
});

describe('a removed export', () => {
  const read = CHANNELS['Fn::ImportValue']!;
  const told = () => warnings.filter((line) => line.includes('stops exporting'));

  it('is not removed for a stack the deploy does not order after it', async () => {
    states.byName = { Prod: producerState(read), Cons: readerState('Cons') };
    const { trees, exit } = await diff(
      { Prod: { template: producer(read, 'removed') }, Cons: { template: reader(read, 'Cons') } },
      ['--fail-on', 'destructive']
    );
    expectReader(trees.get('Cons'), 'unchanged');
    expect([exit, told()]).toEqual([0, []]);
  });
  it('is served by another stack that already exports it', async () => {
    const next = producerState(read);
    next.stackName = 'Next';
    states.byName = { Prod: producerState(read), Next: next, Cons: readerState('Cons') };
    const { trees } = await diff({
      Prod: { template: producer(read, 'removed') },
      Cons: { template: reader(read, 'Cons'), dependencyNames: ['Prod'], dependencyIds: ['Prod'] },
    });
    expectReader(trees.get('Cons'), 'unchanged');
    expect(told()).toEqual([]);
  });
  it.each([
    ['a condition turns its output off', { Condition: 'Off' }, 'run-name', 1],
    ['an export name does not resolve', {}, { 'Fn::GetAtt': ['Fresh', 'QueueName'] }, 0],
  ] as const)('when %s', async (_n, extra, name, count) => {
    states.byName = { Prod: producerState(read), Cons: readerState('Cons') };
    await diff({
      Prod: {
        template: {
          Conditions: { Off: { 'Fn::Equals': ['a', 'b'] } },
          Resources: { Keep: parameter('x', '/run/keep'), Fresh: FRESH },
          Outputs: { Name: { Value: OLD, Export: { Name: name }, ...extra } },
        } as unknown as CloudFormationTemplate,
      },
      Cons: { template: reader(read, 'Cons'), dependencyNames: ['Prod'], dependencyIds: ['Prod'] },
    });
    expect(told()).toHaveLength(count);
  });
});

it('a stack nothing depends on resolves its parameters once', async () => {
  const value = '{{resolve:ssm:/run/missing}}y';
  states.byName = { Prod: producerState(CHANNELS['ssm reference']!) };
  const template = { Resources: { Param: parameter(value) } } as CloudFormationTemplate;
  await diff({ Prod: { template } });
  expect(live.reads).toEqual(['/run/missing']);
});
