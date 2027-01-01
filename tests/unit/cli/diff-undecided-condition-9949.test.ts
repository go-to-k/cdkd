/**
 * go-to-k/cdkd#9949: a condition over a parameter the diff cannot read was taken as false, so a
 * gate passed a deploy that replaces, deletes or widens. The invariant, generated over what the
 * condition decides, its deployed verdict, where it sits and every gate: a gate that fails with
 * credentials that can read the parameter never passes with ones that cannot.
 */
import { beforeEach, describe, expect, it, vi } from 'vite-plus/test';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { CloudFormationTemplate } from '../../../src/types/resource.js';
import type { ResourceState, StackState } from '../../../src/types/state.js';

const states = vi.hoisted(() => ({ byName: {} as Record<string, StackState> }));
const lines = vi.hoisted(() => ({ info: [] as string[], warn: [] as string[], error: [] as string[] }));
vi.mock('../../../src/utils/logger.js', () => {
  const logger = {
    setLevel: vi.fn(),
    debug: vi.fn(),
    info: (line: string) => void lines.info.push(line),
    warn: (line: string) => void lines.warn.push(line),
    error: (line: string) => void lines.error.push(line),
    child: () => logger,
  };
  return { getLogger: () => logger };
});
const live = vi.hoisted(() => ({ mode: 'on', denied: false, deniedName: '' }));
const asked = vi.hoisted(() => [] as Array<string | string[]>);
const ssm = vi.hoisted(() => ({
  send: async ({ input }: { input: { Name?: string; Names?: string[] } }) => {
    asked.push(input.Names ?? input.Name!);
    if (live.denied || input.Name === live.deniedName || input.Names?.includes(live.deniedName)) {
      throw Object.assign(new Error('not authorized to perform: ssm:GetParameter'), {
        name: 'AccessDeniedException',
      });
    }
    const read = (Name: string) => ({ Name, Type: 'String', Value: live.mode });
    return input.Names ? { Parameters: input.Names.map(read) } : { Parameter: read(input.Name!) };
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
    getState: async (name: string) => {
      const state = states.byName[name];
      return state ? { state: structuredClone(state), etag: 'e' } : null;
    },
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

import { buildConditionVerdictRecord } from '../../../src/deployment/condition-verdicts.js';
import { createDiffCommand } from '../../../src/cli/commands/diff.js';

type Bag = Record<string, unknown>;
type Verdict = 'on' | 'off';
interface Shape {
  type: string;
  /** What the deploy sends while the condition is true, and while it is false; absent: nothing. */
  on?: Bag;
  off?: Bag;
  retain?: true;
  /** Reads the parameter itself, no condition, where it holds `values`. */
  direct?: (mode: unknown) => Bag;
  values?: Record<Verdict, string>;
}
const allow = (Action: string): Bag => ({
  Version: '2012-10-17',
  Statement: [{ Effect: 'Allow', Action, Resource: '*' }],
});
const policy = (document: Bag): Bag => ({
  PolicyName: 'p',
  Roles: ['r'],
  PolicyDocument: document,
});
const ingress = (CidrIp: string): Bag => ({
  GroupDescription: 'd',
  SecurityGroupIngress: [{ IpProtocol: 'tcp', FromPort: 443, ToPort: 443, CidrIp }],
});
const recordSet = (Name: string): Bag => ({
  HostedZoneId: 'Z',
  Name,
  Type: 'A',
  TTL: '60',
  ResourceRecords: ['192.0.2.1'],
});
const directly = (type: string, direct: (mode: unknown) => Bag, on: string, off: string): Shape => ({
  type,
  direct,
  values: { on, off },
  on: direct(on),
  off: direct(off),
});
const SHAPES: Record<string, Shape> = {
  'a create-only name': {
    type: 'AWS::SQS::Queue',
    on: { QueueName: 'a' },
    off: { QueueName: 'b' },
  },
  'an updatable property': {
    type: 'AWS::SQS::Queue',
    on: { VisibilityTimeout: 30 },
    off: { VisibilityTimeout: 60 },
  },
  'a policy statement': {
    type: 'AWS::IAM::Policy',
    on: policy(allow('s3:*')),
    off: policy(allow('s3:GetObject')),
  },
  'an open port': {
    type: 'AWS::EC2::SecurityGroup',
    on: ingress('0.0.0.0/0'),
    off: ingress('10.0.0.0/8'),
  },
  'a renamed record set': {
    type: 'AWS::Route53::RecordSet',
    on: recordSet('b.example.org.'),
    off: recordSet('a.example.org.'),
  },
  'a cleared name': {
    type: 'AWS::IVS::AdConfiguration',
    on: { MediaTailorPlaybackConfigurations: [] },
    off: { Name: 'n', MediaTailorPlaybackConfigurations: [] },
  },
  'a name read directly': directly('AWS::SQS::Queue', (QueueName) => ({ QueueName }), 'a', 'b'),
  'an effect read directly': directly(
    'AWS::IAM::Policy',
    (Effect) =>
      policy({ Version: '2012-10-17', Statement: [{ Effect, Action: 's3:*', Resource: '*' }] }),
    'Allow',
    'Deny'
  ),
  'a whole resource': { type: 'AWS::SQS::Queue', on: { QueueName: 'a' } },
  'a whole retained resource': { type: 'AWS::SQS::Queue', on: { QueueName: 'a' }, retain: true },
  'a whole policy': { type: 'AWS::IAM::Policy', on: policy(allow('s3:*')) },
  'a whole deny policy': {
    type: 'AWS::IAM::Policy',
    on: policy({
      Version: '2012-10-17',
      Statement: [{ Effect: 'Deny', Action: 's3:*', Resource: '*' }],
    }),
  },
};
/** Where the condition sits, and what feeds it. */
const PLACES = [
  'the stack',
  'a nested stack',
  'a nested stack that reads the parameter itself',
  'the row of a nested stack',
] as const;
type Place = (typeof PLACES)[number];
const GATES = ['any-change', 'destructive', 'broadening'] as const;

const dir = mkdtempSync(join(tmpdir(), 'cdkd-9949-'));
const row = (resourceType: string, properties: Bag, extra: Partial<ResourceState> = {}) =>
  ({
    physicalId: 'physical',
    resourceType,
    properties,
    attributes: {},
    dependencies: [],
    ...extra,
  }) as ResourceState;
const stateOf = (stackName: string, resources: StackState['resources']): StackState => ({
  stackName,
  region: 'us-east-1',
  version: 16,
  resources,
  outputs: {},
  exportNames: [],
  lastModified: 0,
});

const PARAMETER = { Type: 'AWS::SSM::Parameter::Value<String>', Default: '/mode' };
const CONDITIONS = {
  On: { 'Fn::Equals': [{ Ref: 'Mode' }, 'on'] },
  Off: { 'Fn::Not': [{ Condition: 'On' }] },
};

const NO_VALUE = { Ref: 'AWS::NoValue' };
const retainOf = (shape: Shape): Bag => (shape.retain ? { DeletionPolicy: 'Retain' } : {});

/** `negated` spells the same template through a condition over the condition. */
function target(shape: Shape, negated: boolean): CloudFormationTemplate['Resources'][string] {
  const retain = retainOf(shape);
  if (shape.off === undefined) {
    const Condition = negated ? 'StillOn' : 'On';
    return { Type: shape.type, Properties: shape.on!, Condition, ...retain } as never;
  }
  if (shape.direct) return { Type: shape.type, Properties: shape.direct({ Ref: 'Mode' }) };
  const Properties = Object.fromEntries(
    Object.entries({ ...shape.off, ...shape.on }).map(([key]) => [key, shape.on![key] ?? NO_VALUE] as const).map(([key, on]) => [
      key,
      JSON.stringify(on) === JSON.stringify(shape.off![key])
        ? on
        : { 'Fn::If': negated ? ['Off', shape.off![key], on] : ['On', on, shape.off![key]] },
    ])
  );
  return { Type: shape.type, Properties };
}

interface Case {
  shape: Shape;
  deployed: Verdict;
  place: Place;
  negated: boolean;
  /** A reference elsewhere in the stack: the diff then also compares as an earlier cdkd did. */
  reference?: boolean;
}
function arrange({ shape, deployed, place, negated, reference }: Case): void {
  const onRow = place === 'the row of a nested stack';
  const nested = place !== 'the stack';
  const readsItself = place === 'a nested stack that reads the parameter itself';
  const sent = shape[deployed];
  const resources: StackState['resources'] = {
    ...(!onRow && { Still: row('AWS::SQS::Queue', { QueueName: 'still' }) }),
    ...(sent && { Target: row(shape.type, sent, shape.retain && { deletionPolicy: 'Retain' }) }),
  };
  const holder: CloudFormationTemplate = {
    Parameters: { Mode: nested && !readsItself ? { Type: 'String' } : PARAMETER },
    Conditions: { ...CONDITIONS, StillOn: { 'Fn::Not': [{ Condition: 'Off' }] } },
    Resources: {
      Still: { Type: 'AWS::SQS::Queue', Properties: { QueueName: 'still' } },
      Target: target(shape, negated),
    },
  } as never;
  if (reference) {
    holder.Mappings = { M: { K: { V: '{{resolve:secretsmanager:other:SecretString:k}}' } } } as never;
  }
  if (onRow) {
    holder.Resources = { Target: { Type: shape.type, Properties: shape.on!, ...retainOf(shape) } } as never;
    delete holder.Conditions;
  }
  let template = holder;
  let nestedTemplates: Record<string, string> = {};
  if (nested) {
    const file = join(dir, 'kid.json');
    writeFileSync(file, JSON.stringify(holder));
    nestedTemplates = { Kid: file };
    const passed = (Mode: unknown): Bag => ({
      TemplateURL: 'https://example.com/t.json',
      ...(!readsItself && { Parameters: { Mode } }),
    });
    template = {
      Parameters: { Mode: PARAMETER },
      ...(reference && { Mappings: holder.Mappings }),
      Conditions: { ...CONDITIONS, StillOn: { 'Fn::Not': [{ Condition: 'Off' }] } },
      Resources: {
        Kid: {
          Type: 'AWS::CloudFormation::Stack',
          Properties: passed(onRow ? 'fixed' : { Ref: 'Mode' }),
          ...(onRow && { Condition: negated ? 'StillOn' : 'On' }),
          Metadata: { 'aws:asset:path': 'kid.json' },
        },
      },
    } as never;
    states.byName = {
      App: stateOf(
        'App',
        onRow && deployed === 'off'
          ? {}
          : { Kid: row('AWS::CloudFormation::Stack', passed(onRow ? 'fixed' : (shape.values?.[deployed] ?? deployed))) }
      ),
      ...(!(onRow && deployed === 'off') && { 'App~Kid': stateOf('App~Kid', resources) }),
    };
  } else {
    states.byName = { App: stateOf('App', resources) };
  }
  mockSynthesize.mockResolvedValue({
    stacks: [
      {
        stackName: 'App',
        displayName: 'App',
        artifactId: 'App',
        region: 'us-east-1',
        account: '123456789012',
        template,
        nestedTemplates,
        dependencyNames: [], dependencyIds: [],
        assets: [],
      },
    ],
  });
}

async function diff(...given: string[]): Promise<{ exit: number; out: string }> {
  const text = given.includes('--text');
  const flags = given.filter((flag) => flag !== '--text');
  let exit = 0;
  let out = '';
  const exitSpy = vi.spyOn(process, 'exit').mockImplementation(((code?: number) => {
    exit = code ?? 0;
    throw new Error('__process_exit__');
  }) as never);
  const writeSpy = vi.spyOn(process.stdout, 'write').mockImplementation(((chunk: unknown) => {
    out += String(chunk);
    return true;
  }) as never);
  try {
    await createDiffCommand().parseAsync([
      'node',
      'cdkd',
      'App',
      '--state-bucket',
      'b',
      ...(text ? [] : ['--json']),
      '--recursive',
      ...flags,
    ]);
  } catch (error) {
    if (!(error instanceof Error) || error.message !== '__process_exit__') throw error;
  } finally {
    exitSpy.mockRestore();
    writeSpy.mockRestore();
  }
  return { exit, out };
}

beforeEach(() => {
  live.mode = 'on';
  live.denied = false;
  live.deniedName = '';
  asked.length = 0;
  lines.info.length = 0;
  lines.warn.length = 0;
  lines.error.length = 0;
});

const CASES = Object.entries(SHAPES).flatMap(([name, shape]) =>
  PLACES.filter((place) => place !== 'the row of a nested stack' || shape.off === undefined).flatMap(
    (place) =>
      (['on', 'off'] as const).flatMap((deployed) =>
        [false, true].flatMap((negated) =>
          [false, true].map((reference) => ({ name, shape, deployed, place, negated, reference }))
        )
      )
  )
);

describe('a condition over an SSM parameter the diff cannot read (#9949)', () => {
  const failed = { 'any-change': 0, destructive: 0, broadening: 0 };
  it.each(Object.keys(SHAPES))('never lets a gate pass %s on a guess', async (shape) => {
    for (const one of CASES.filter(({ name }) => name === shape)) {
      arrange(one);
      for (const gate of GATES) {
        const label = `${one.name}, deployed ${one.deployed}, in ${one.place}, negated ${one.negated}, reference ${one.reference}, ${gate}`;
        let worst = 0;
        live.denied = false;
        for (const mode of ['on', 'off'] as const) {
          live.mode = one.shape.values?.[mode] ?? mode;
          const { exit } = await diff('--fail-on', gate);
          expect([0, 1], label).toContain(exit);
          if (mode === one.deployed) expect(exit, `${label}, unchanged`).toBe(0);
          worst = Math.max(worst, exit);
        }
        live.denied = true;
        const { exit } = await diff('--fail-on', gate);
        if (worst === 1) {
          failed[gate]++;
          expect(exit, label).toBe(1);
        } else if (!one.shape.direct) {
          expect(exit, `${label}, neither value fails it`).toBe(0);
        }
      }
    }
  }, 60_000);

  it('saw each gate fail', () => {
    expect(failed['any-change']).toBe(CASES.length);
    expect(failed.destructive).toBeGreaterThanOrEqual(8);
    expect(failed.broadening).toBeGreaterThanOrEqual(12);
  });

  it('never prints a guessed branch as the new value', async () => {
    for (const one of CASES.filter(({ shape }) => shape.off !== undefined && !shape.direct)) {
      arrange(one);
      live.denied = true;
      const { out } = await diff();
      const trees = JSON.parse(out) as Array<{ changes: unknown[]; children: unknown[] }>;
      expect(JSON.stringify(trees)).toContain('Fn::If');
    }
    expect(lines.warn.join('\n')).not.toContain('assuming false');
  }, 60_000);

  it('says a replacement may happen, as the value may be the deployed one', async () => {
    live.denied = true;
    for (const negated of [false, true]) {
      arrange({ shape: SHAPES['a create-only name']!, deployed: 'on', place: 'the stack', negated });
      const [tree] = JSON.parse((await diff()).out) as Array<{ destructiveChanges: unknown[] }>;
      expect(tree!.destructiveChanges).toEqual([
        { logicalId: 'Target', resourceType: 'AWS::SQS::Queue', impact: 'MAY_REPLACE' },
      ]);
    }
  });

  it('names a resource the deploy may destroy or orphan', async () => {
    live.denied = true;
    for (const [name, impact] of [
      ['a whole resource', 'MAY_DESTROY'],
      ['a whole retained resource', 'MAY_ORPHAN'],
    ] as const) {
      arrange({ shape: SHAPES[name]!, deployed: 'on', place: 'the stack', negated: false });
      const { out } = await diff('--fail-on', 'destructive');
      const [tree] = JSON.parse(out) as Array<{ destructiveChanges: unknown[] }>;
      expect(tree!.destructiveChanges).toEqual([
        { logicalId: 'Target', resourceType: 'AWS::SQS::Queue', impact },
      ]);
    }
    expect(lines.error.join('\n')).toContain('may be destroyed');
    expect(lines.error.join('\n')).toContain('may be orphaned');
  });

  it('lets --allow-change approve exactly the resource it names', async () => {
    live.denied = true;
    arrange({ shape: SHAPES['a whole resource']!, deployed: 'on', place: 'the stack', negated: false });
    for (const gate of ['any-change', 'destructive']) {
      const allowed = await diff('--fail-on', gate, '--allow-change', 'AWS::SQS::Queue');
      expect(allowed.exit, gate).toBe(0);
      const other = await diff('--fail-on', gate, '--allow-change', 'AWS::SNS::Topic');
      expect(other.exit, gate).toBe(1);
    }
    arrange({ shape: SHAPES['a whole deny policy']!, deployed: 'on', place: 'the stack', negated: false });
    expect((await diff('--fail-on', 'broadening')).exit).toBe(1);
    expect(
      (await diff('--fail-on', 'broadening', '--allow-change', 'AWS::IAM::Policy')).exit
    ).toBe(0);
  });

  it('leaves what does not depend on the parameter alone', async () => {
    live.denied = true;
    arrange({ shape: SHAPES['a whole resource']!, deployed: 'on', place: 'the stack', negated: false });
    const { out } = await diff();
    const [tree] = JSON.parse(out) as Array<{ changes: unknown[] }>;
    expect(tree!.changes).toEqual([]);
  });

  let nestedOf: Record<string, string> = {};
  /** A template and a state of `App` alone, with `Mode` unreadable. */
  const only = (
    parts: Partial<CloudFormationTemplate>,
    resources: StackState['resources'],
    outputs: Bag = {}
  ): void => {
    live.denied = true;
    nestedOf = {};
    states.byName = { App: { ...stateOf('App', resources), outputs } as StackState };
    const template = { Parameters: { Mode: PARAMETER }, Conditions: CONDITIONS, ...parts };
    mockSynthesize.mockResolvedValue({
      stacks: [
        {
          stackName: 'App',
          displayName: 'App',
          artifactId: 'App',
          region: 'us-east-1',
          account: '123456789012',
          template,
          nestedTemplates: nestedOf,
          dependencyNames: [], dependencyIds: [],
          assets: [],
        },
      ],
    });
  };
  const deny = policy({
    Version: '2012-10-17',
    Statement: [{ Effect: 'Deny', Action: 's3:*', Resource: '*' }],
  });
  const POLICY = 'AWS::IAM::Policy';
  const QUEUE = 'AWS::SQS::Queue';

  it('judges a removed Deny without the undecided resource that states it again', async () => {
    for (const recorded of [{}, { Target: row(POLICY, policy(allow('s3:GetObject'))) }]) {
      only(
        { Resources: { Target: { Type: POLICY, Properties: deny, Condition: 'On' } } } as never,
        { Gone: row(POLICY, deny), ...recorded } as StackState['resources']
      );
      expect((await diff('--fail-on', 'broadening')).exit).toBe(1);
      const flags = ['--allow-change', 'AWS::SQS::Queue'];
      expect((await diff('--fail-on', 'broadening', ...flags)).exit).toBe(1);
    }
  });

  it.each([
    ['condition', { Value: 'v', Condition: 'On' }, { O: 'v' }, []],
    ['condition, not deployed', { Value: 'v', Condition: 'On' }, {}, []],
    ['value', { Value: { 'Fn::If': ['On', 'v', 'w'] } }, { O: 'v' }, []],
    ['value read directly', { Value: { Ref: 'Mode' } }, { O: 'v' }, []],
    [
      'export name',
      { Value: 'v', Export: { Name: { 'Fn::If': ['On', 'E', 'F'] } } },
      { O: 'v', F: 'v' },
      ['F'],
    ],
    [
      'export name read directly',
      { Value: 'v', Export: { Name: { 'Fn::Sub': '${Mode}-e' } } },
      { O: 'v', 'x-e': 'v' },
      ['x-e'],
    ],
  ])('counts an output whose %s is undecided', async (_what, output, stored, exportNames) => {
    const Resources = { Still: { Type: QUEUE, Properties: { QueueName: 'still' } } };
    const still = { Still: row(QUEUE, { QueueName: 'still' }) };
    only({ Resources, Outputs: { O: output } } as never, still, stored);
    states.byName['App']!.exportNames = exportNames;
    const { exit, out } = await diff('--fail-on', 'any-change');
    expect(exit).toBe(1);
    const [tree] = JSON.parse(out) as Array<{ undecidedOutputs?: string[]; outputChanges: Bag[] }>;
    expect([...(tree!.undecidedOutputs ?? []), ...tree!.outputChanges.map((c) => c['name'])]).toEqual(['O']);
    const flags = ['--allow-change', QUEUE];
    expect((await diff('--fail-on', 'any-change', ...flags)).exit).toBe(1);
    only({ Resources, Outputs: { O: { Value: 'v' } } } as never, still, { O: 'v' });
    expect((await diff('--fail-on', 'any-change')).exit).toBe(0);
  });

  it('leaves a condition and an output alone that no unknown value reaches', async () => {
    const Parameters = { Mode: PARAMETER, On: { Type: 'String', Default: 'yes' } };
    const Conditions = {
      ...CONDITIONS,
      Y: { 'Fn::Equals': [{ Ref: 'On' }, 'yes'] },
      Never: { 'Fn::Equals': ['a', 'b'] },
    };
    only(
      {
        Parameters,
        Conditions,
        Resources: { Target: { Type: QUEUE, Properties: { QueueName: 'a' }, Condition: 'Y' } },
        Outputs: {
          Kept: { Value: 'v' },
          None: { Value: { Ref: 'Mode' }, Condition: 'Never' },
          Arm: { Value: { 'Fn::If': ['Y', 'x', { Ref: 'Mode' }] } },
        },
      } as never,
      { Target: row(QUEUE, { QueueName: 'a' }) },
      { Kept: 'v', Arm: 'x' }
    );
    for (const gate of GATES) expect((await diff('--fail-on', gate)).exit, gate).toBe(0);
  });

  it('judges a renamed record set whose type is undecided', async () => {
    const type = 'AWS::Route53::RecordSet';
    const Properties = { ...recordSet('b.example.org.'), Type: { 'Fn::If': ['On', 'A', 'AAAA'] } };
    only({ Resources: { Target: { Type: type, Properties } } } as never, {
      Target: row(type, recordSet('a.example.org.')),
    });
    expect((await diff('--fail-on', 'destructive')).exit).toBe(1);
  });

  it('judges a property whose verdict takes in an undecided one beside it', async () => {
    const type = 'AWS::RDS::DBInstance';
    const rest = { DBInstanceClass: 'db.t3.micro', Engine: 'mysql' };
    for (const [zone, exit] of [
      [{}, 1],
      [{ AvailabilityZone: 'us-east-1a' }, 0],
    ] as const) {
      const Properties = { ...rest, ...zone, MultiAZ: { 'Fn::If': ['On', true, false] } };
      only({ Resources: { Target: { Type: type, Properties } } } as never, {
        Target: row(type, { ...rest, AvailabilityZone: 'us-east-1a', MultiAZ: false }),
      });
      expect((await diff('--fail-on', 'destructive')).exit, JSON.stringify(zone)).toBe(exit);
    }
  });

  it('reports a record set named after what the same deploy changes', async () => {
    const type = 'AWS::Route53::RecordSet';
    const BUCKET = 'AWS::S3::Bucket';
    const SSM = 'AWS::SSM::Parameter';
    const site = (name: string) => ({ BucketName: name });
    const zone = (name: string) => ({ Type: 'String', Name: '/z', Value: name });
    const never = (read: unknown) => ({ 'Fn::If': ['Never', read, 'old.example.org'] });
    const Conditions = { ...CONDITIONS, Never: { 'Fn::Equals': ['a', 'b'] } };
    const old = 'old.example.org';
    const cases = [
      [BUCKET, site, { Ref: 'Source' }, old, 0],
      [BUCKET, site, { Ref: 'Source' }, 'new.example.org', 1],
      [BUCKET, site, never({ Ref: 'Source' }), 'new.example.org', 0],
      [SSM, zone, { 'Fn::GetAtt': ['Source', 'Value'] }, old, 0],
      [SSM, zone, { 'Fn::GetAtt': ['Source', 'Value'] }, 'new.example.org', 1],
      [SSM, zone, never({ 'Fn::GetAtt': ['Source', 'Value'] }), 'new.example.org', 0],
      [
        SSM,
        zone,
        { 'Fn::Select': [0, [old, { 'Fn::GetAtt': ['Source', 'Value'] }]] },
        'new.example.org',
        0,
      ],
      // Spelled otherwise in the record, so the comparison has a row of its own.
      [SSM, zone, { 'Fn::GetAtt': ['Source', 'Value'] }, 'new.example.org', 1, `${old}.`],
      [
        SSM,
        zone,
        { 'Fn::If': ['Never', { 'Fn::GetAtt': ['Source', 'Value'] }, { Ref: 'Source' }] },
        'new.example.org',
        0,
        '/z',
      ],
    ] as ReadonlyArray<readonly [string, (name: string) => Bag, unknown, string, number, string?]>;
    for (const [source, properties, Name, name, exit, recorded = old] of cases) {
      only(
        {
          Conditions,
          Resources: {
            Source: { Type: source, Properties: properties(name) },
            Target: { Type: type, Properties: recordSet(Name as never) },
          },
        } as never,
        {
          Source: row(source, properties(old), {
            physicalId: source === SSM ? '/z' : old,
            attributes: source === SSM ? { Value: old, Type: 'String' } : {},
          }),
          Target: row(type, recordSet(recorded), { dependencies: ['Source'] }),
        }
      );
      live.denied = false;
      const gate = await diff('--fail-on', 'destructive', '--allow-change', source);
      expect(gate.exit, `${JSON.stringify(Name)} ${name}`).toBe(exit);
    }
  });

  it('carries a possible replacement into the resource that reads the id', async () => {
    const type = 'AWS::IVS::AdConfiguration';
    const rest = { MediaTailorPlaybackConfigurations: [] };
    const arn = 'arn:aws:ivs:us-east-1:123456789012:ad-configuration/abc';
    const Name = (source: unknown) => ({
      'Fn::Select': [1, { 'Fn::Split': ['/', source] }],
    });
    only(
      {
        Resources: {
          Ad: { Type: type, Properties: { ...rest, Name: { 'Fn::If': ['On', NO_VALUE, 'n'] } } },
          Reader: {
            Type: 'AWS::SSM::Parameter',
            Properties: { Type: 'String', Value: 'v', Name: Name({ Ref: 'Ad' }) },
          },
        },
      } as never,
      {
        Ad: row(type, { ...rest, Name: 'n' }, { physicalId: arn, attributes: { Arn: arn } }),
        Reader: row(
          'AWS::SSM::Parameter',
          { Type: 'String', Value: 'v', Name: 'abc' },
          { dependencies: ['Ad'] }
        ),
      }
    );
    for (const gate of ['any-change', 'destructive']) {
      expect((await diff('--fail-on', gate, '--allow-change', type)).exit, gate).toBe(1);
    }
  });

  it('asks for the possible deletion beside an allowed property', async () => {
    const Properties = { QueueName: 'a', VisibilityTimeout: 60 };
    only(
      { Resources: { Target: { Type: QUEUE, Properties, Condition: 'On' } } } as never,
      { Target: row(QUEUE, { QueueName: 'a', VisibilityTimeout: 30 }) }
    );
    const flags = (rule: string) => ['--fail-on', 'any-change', '--allow-change', rule];
    expect((await diff(...flags(`${QUEUE}#VisibilityTimeout`))).exit).toBe(1);
    expect((await diff(...flags(QUEUE))).exit).toBe(0);
  });

  it('keeps a replacement that --replace-resource forces certain', async () => {
    const Properties = { QueueName: { 'Fn::If': ['On', 'a', 'b'] } };
    only({ Resources: { Target: { Type: QUEUE, Properties } } } as never, {
      Target: row(QUEUE, { QueueName: 'a' }),
    });
    const { out } = await diff('--replace-resource', 'Target');
    const [tree] = JSON.parse(out) as Array<{ destructiveChanges: Array<{ impact: string }> }>;
    expect(tree!.destructiveChanges.map(({ impact }) => impact)).toEqual(['WILL_REPLACE']);
  });

  it('names what it cannot decide in the text output', async () => {
    only(
      {
        Resources: { Target: { Type: QUEUE, Properties: { QueueName: 'a' }, Condition: 'On' } },
        Outputs: { O: { Value: 'v', Condition: 'On' } },
      } as never,
      { Target: row(QUEUE, { QueueName: 'a' }) },
      { O: 'v' }
    );
    const { out } = await diff('--text');
    const text = [out, ...lines.info].join('\n');
    expect(text).toContain('Target (AWS::SQS::Queue) may be destroyed');
    expect(text).toContain('1 output(s) the deploy may add, change or remove');
  });

  it('leaves a resource behind a condition it can decide out', async () => {
    const Condition = 'Plain';
    only(
      {
        Conditions: { ...CONDITIONS, Plain: { 'Fn::Equals': ['a', 'a'] } },
        Resources: {
          Target: { Type: QUEUE, Properties: { QueueName: 'a' }, Condition },
          Other: { Type: QUEUE, Properties: { QueueName: 'b' }, Condition: 'On' },
        },
      } as never,
      { Target: row(QUEUE, { QueueName: 'a' }), Other: row(QUEUE, { QueueName: 'b' }) }
    );
    const [tree] = JSON.parse((await diff()).out) as Array<{
      destructiveChanges: Array<{ logicalId: string }>;
    }>;
    expect(tree!.destructiveChanges.map(({ logicalId }) => logicalId)).toEqual(['Other']);
  });

  describe('in a nested stack that is passed a secret reference', () => {
    const token = (name: string): string => `{{resolve:secretsmanager:${name}:SecretString:k}}`;
    /** `App~Kid` with a queue behind a condition over what the parent passes as `Given`. */
    const kid = (
      passed: unknown,
      recordedPass: unknown,
      Given: Bag,
      extra: Partial<StackState> = {},
      over: Bag = {}
    ): void => {
      const file = join(dir, 'fed.json');
      const child = {
        Parameters: { Given },
        Conditions: { Hold: { 'Fn::Equals': [{ Ref: 'Given' }, 'on'] }, ...over },
        Resources: { Target: { Type: QUEUE, Properties: { QueueName: 'a' }, Condition: Object.keys(over)[0] ?? 'Hold' } },
      };
      writeFileSync(file, JSON.stringify(child));
      const properties = (value: unknown): Bag => ({
        TemplateURL: 'https://example.com/t.json',
        Parameters: { Given: value },
      });
      const type = 'AWS::CloudFormation::Stack';
      const Metadata = { 'aws:asset:path': 'fed.json' };
      only({ Resources: { Kid: { Type: type, Properties: properties(passed), Metadata } } } as never, {
        Kid: row(type, properties(recordedPass)),
      });
      states.byName['App~Kid'] = {
        ...stateOf('App~Kid', { Target: row(QUEUE, { QueueName: 'a' }) }),
        ...extra,
      };
      nestedOf.Kid = file;
    };

    it('does not decide a condition whose reference the parent changes', async () => {
      kid(token('new'), token('old'), { Type: 'String' });
      expect((await diff('--fail-on', 'destructive')).exit).toBe(1);
      kid(token('old'), token('old'), { Type: 'String' });
      expect((await diff('--fail-on', 'any-change')).exit).toBe(0);
    });

    it('leaves an unchanged app alone where the reference is the key of a parameter', async () => {
      kid(token('key'), token('key'), { Type: 'AWS::SSM::Parameter::Value<String>' });
      expect((await diff('--fail-on', 'destructive')).exit).toBe(0);
    });

    it('does not trust a recorded verdict that no longer matches', async () => {
      const conditionVerdicts = { Hold: { verdict: true, fingerprint: `sha256:${'0'.repeat(64)}` } };
      const extra = { conditionVerdicts } as Partial<StackState>;
      kid(token('new'), token('old'), { Type: 'String' }, extra);
      const { out } = await diff();
      const [tree] = JSON.parse(out) as Array<{ children: Array<{ destructiveChanges: unknown[] }> }>;
      expect(tree!.children[0]!.destructiveChanges).toEqual([
        { logicalId: 'Target', resourceType: QUEUE, impact: 'MAY_DESTROY' },
      ]);
    });

    it('carries a verdict that no longer matches into the conditions over it', async () => {
      const conditionVerdicts = { Hold: { verdict: true, fingerprint: `sha256:${'0'.repeat(64)}` } };
      const extra = { conditionVerdicts } as Partial<StackState>;
      kid(token('new'), token('old'), { Type: 'String' }, extra, {
        Other: { 'Fn::Not': [{ Condition: 'Hold' }] },
      });
      expect((await diff('--fail-on', 'destructive')).exit).toBe(1);
      const { conditions: _none, ...state } = { conditions: 0, ...states.byName['App~Kid']! };
      kid(token('old'), token('old'), { Type: 'String' }, state as Partial<StackState>, {
        Other: { 'Fn::Not': [{ Condition: 'Hold' }] },
      });
      expect((await diff('--fail-on', 'destructive')).exit).toBe(0);
    });

    it('does not bind an unknown value of the parent to the default', async () => {
      const file = join(dir, 'direct.json');
      const child = {
        Parameters: { Given: { Type: 'String', Default: 'Deny' } },
        Resources: {
          Target: {
            Type: POLICY,
            Properties: policy({
              Version: '2012-10-17',
              Statement: [{ Effect: { Ref: 'Given' }, Action: 's3:*', Resource: '*' }],
            }),
          },
        },
      };
      writeFileSync(file, JSON.stringify(child));
      const Type = 'AWS::CloudFormation::Stack';
      const properties = (Given: unknown): Bag => ({
        TemplateURL: 'https://example.com/t.json',
        Parameters: { Given },
      });
      const Kid = {
        Type,
        Properties: properties({ Ref: 'Mode' }),
        Metadata: { 'aws:asset:path': 'direct.json' },
      };
      only({ Resources: { Kid } } as never, { Kid: row(Type, properties('Allow')) });
      nestedOf['Kid'] = file;
      states.byName['App~Kid'] = stateOf('App~Kid', {
        Target: row(POLICY, policy(allow('s3:GetObject'))),
      });
      expect((await diff('--fail-on', 'broadening')).exit).toBe(1);
    });

    it('leaves an unchanged app alone that writes the parameter a secret condition reads', async () => {
      const Parameters = {
        Given: { Type: 'String' },
        Mode: { Type: 'AWS::SSM::Parameter::Value<String>', Default: '/mode' },
      };
      const Conditions = {
        K: {
          'Fn::And': [
            { 'Fn::Equals': [{ Ref: 'Given' }, 'x'] },
            { 'Fn::Equals': [{ Ref: 'Mode' }, 'on'] },
          ],
        },
      };
      const child = {
        Parameters,
        Conditions,
        Resources: {
          Target: { Type: QUEUE, Properties: { QueueName: { 'Fn::If': ['K', 'a', 'b'] } } },
        },
      } as unknown as CloudFormationTemplate;
      const file = join(dir, 'writes.json');
      writeFileSync(file, JSON.stringify(child));
      const Type = 'AWS::CloudFormation::Stack';
      const Properties = {
        TemplateURL: 'https://example.com/t.json',
        Parameters: { Given: token('x') },
      };
      const written = { Type: 'String', Name: '/mode', Value: 'on' };
      for (const [verdict, Value, exit] of [
        [false, 'on', 0],
        [true, 'on', 0],
        // The row stays as it is, and the deploy still runs its stack, after the write.
        [true, 'off', 1],
      ] as const) {
        only(
          {
            Resources: {
              Writer: { Type: 'AWS::SSM::Parameter', Properties: { ...written, Value } },
              Kid: {
                Type,
                Properties,
                DependsOn: ['Writer'],
                Metadata: { 'aws:asset:path': 'writes.json' },
              },
            },
          } as never,
          {
            Writer: row('AWS::SSM::Parameter', written, { physicalId: '/mode' }),
            Kid: row(Type, Properties),
          }
        );
        live.denied = false;
        live.mode = 'on';
        nestedOf['Kid'] = file;
        states.byName['App~Kid'] = {
          ...stateOf('App~Kid', { Target: row(QUEUE, { QueueName: verdict ? 'a' : 'b' }) }),
          conditionVerdicts: buildConditionVerdictRecord(child, { K: verdict }, (name) =>
            name === 'Given'
              ? { kind: 'token', expression: token('x') }
              : { kind: 'value', value: 'on' }
          ),
        } as StackState;
        expect((await diff('--fail-on', 'destructive')).exit, `${verdict} ${Value}`).toBe(exit);
      }
    });

    const Stack = 'AWS::CloudFormation::Stack';
    /** `App~Kid` from `child`, whose row passes `now` and was deployed with `before`. */
    const nest = (child: object, now: Bag, before: Bag, more: Bag = {}, recorded: Bag = {}): void => {
      const file = join(dir, 'nest.json');
      writeFileSync(file, JSON.stringify(child));
      const properties = (Parameters: Bag): Bag => ({
        TemplateURL: 'https://example.com/t.json',
        Parameters,
      });
      const Kid = {
        Type: Stack,
        Properties: properties(now),
        Metadata: { 'aws:asset:path': 'nest.json' },
      };
      only({ Resources: { ...more, Kid } } as never, {
        ...(recorded as StackState['resources']),
        Kid: row(Stack, properties(before)),
      });
      nestedOf['Kid'] = file;
      live.denied = false;
    };
    const named = (name: unknown): Bag => ({ Target: { Type: QUEUE, Properties: { QueueName: name } } });

    it('does not trust a record made from another value, whatever the parent passes', async () => {
      const Hold = { 'Fn::Equals': [{ Ref: 'Given' }, 'on'] };
      const String = { Type: 'String' };
      const child = {
        Parameters: { Given: String, Extra: String },
        Conditions: { Hold },
        Resources: named({ 'Fn::If': ['Hold', 'a', 'b'] }),
      };
      const Given = token('same');
      nest(child, { Given, Extra: '2' }, { Given, Extra: '1' });
      states.byName['App~Kid'] = {
        ...stateOf('App~Kid', { Target: row(QUEUE, { QueueName: 'b' }) }),
        conditionVerdicts: { Hold: { verdict: false, fingerprint: `sha256:${'0'.repeat(64)}` } },
      } as StackState;
      expect((await diff('--fail-on', 'destructive')).exit).toBe(1);
    });

    it('asks where only a value outside the app moves the verdict of an unchanged row', async () => {
      const child = {
        Parameters: { Given: { Type: 'String' }, Mode: PARAMETER },
        Conditions: {
          K: {
            'Fn::And': [
              { 'Fn::Equals': [{ Ref: 'Given' }, 'x'] },
              { 'Fn::Equals': [{ Ref: 'Mode' }, 'on'] },
            ],
          },
        },
        Resources: named({ 'Fn::If': ['K', 'a', 'b'] }),
      };
      const Given = token('same');
      for (const [mode, exit] of [
        ['off', 0],
        ['on', 1],
      ] as const) {
        nest(child, { Given }, { Given });
        live.mode = mode;
        states.byName['App~Kid'] = {
          ...stateOf('App~Kid', { Target: row(QUEUE, { QueueName: 'b' }) }),
          conditionVerdicts: buildConditionVerdictRecord(child as never, { K: false }, (name) =>
            name === 'Given'
              ? { kind: 'token', expression: Given }
              : { kind: 'value', value: 'off' }
          ),
        } as StackState;
        expect((await diff('--fail-on', 'destructive')).exit, mode).toBe(exit);
      }
    });

    it('keeps a resource in the plan that is gated on a value the parent moves', async () => {
      const child = {
        Parameters: { Given: { Type: 'String' } },
        Conditions: { K: { 'Fn::Equals': [{ Ref: 'Given' }, 'never'] } },
        Resources: { Target: { Type: QUEUE, Properties: { QueueName: 'a' }, Condition: 'K' } },
      };
      nest(
        child,
        { Given: { Ref: 'Q' } },
        { Given: 'physical' },
        { Q: { Type: QUEUE, Properties: { QueueName: 'new' } } },
        { Q: row(QUEUE, { QueueName: 'old' }) }
      );
      states.byName['App~Kid'] = stateOf('App~Kid', {});
      const [tree] = JSON.parse((await diff()).out) as Array<{ children: Array<{ changes: Bag[] }> }>;
      expect(tree!.children[0]!.changes).toMatchObject([
        { logicalId: 'Target', changeType: 'CREATE' },
      ]);
    });

    it('judges a record set named after a resource the parent renames', async () => {
      const type = 'AWS::Route53::RecordSet';
      const BUCKET = 'AWS::S3::Bucket';
      const child = {
        Parameters: { Given: { Type: 'String' } },
        Resources: { Target: { Type: type, Properties: recordSet({ Ref: 'Given' } as never) } },
      };
      nest(
        child,
        { Given: { Ref: 'Site' } },
        { Given: 'old.example.org' },
        { Site: { Type: BUCKET, Properties: { BucketName: 'new.example.org' } } },
        { Site: row(BUCKET, { BucketName: 'old.example.org' }, { physicalId: 'old.example.org' }) }
      );
      states.byName['App~Kid'] = stateOf('App~Kid', {
        Target: row(type, recordSet('old.example.org')),
      });
      expect((await diff('--fail-on', 'destructive', '--allow-change', BUCKET)).exit).toBe(1);
    });

    it('leaves a filter edit alone beside a queue the parent renames', async () => {
      const type = 'AWS::SNS::Subscription';
      const subscription = (deadLetterTargetArn: unknown, v: string): Bag => ({
        TopicArn: 'arn:aws:sns:us-east-1:123456789012:t',
        Protocol: 'sqs',
        Endpoint: 'arn:aws:sqs:us-east-1:123456789012:q',
        FilterPolicy: { k: [v] },
        RedrivePolicy: { deadLetterTargetArn },
      });
      const arn = 'arn:aws:sqs:us-east-1:123456789012:old';
      const attributes = { Arn: arn, QueueName: 'old' };
      const physicalId = 'https://sqs.us-east-1.amazonaws.com/123456789012/old';
      nest(
        {
          Parameters: { Given: { Type: 'String' } },
          Resources: { Target: { Type: type, Properties: subscription({ Ref: 'Given' }, 'v2') } },
        },
        { Given: { 'Fn::GetAtt': ['Dlq', 'Arn'] } },
        { Given: arn },
        { Dlq: { Type: QUEUE, Properties: { QueueName: 'new' } } },
        { Dlq: row(QUEUE, { QueueName: 'old' }, { physicalId, attributes }) }
      );
      states.byName['App~Kid'] = stateOf('App~Kid', { Target: row(type, subscription(arn, 'v1')) });
      expect((await diff('--fail-on', 'destructive')).exit).toBe(1);
      const gate = await diff('--fail-on', 'destructive', '--allow-change', QUEUE);
      expect(gate.exit).toBe(0);
    });

    it('tells a subscription the service updates from one it replaces', async () => {
      const type = 'AWS::SNS::Subscription';
      const SSM = 'AWS::SSM::Parameter';
      const written = (Value: string): Bag => ({ Type: 'String', Name: '/site', Value });
      const subscription = (site: unknown, FilterPolicyScope: string): Bag => ({
        TopicArn: 'arn:aws:sns:us-east-1:123456789012:t',
        Protocol: 'sqs',
        Endpoint: 'arn:aws:sqs:us-east-1:123456789012:q',
        FilterPolicy: { site: [site] },
        FilterPolicyScope,
      });
      for (const [scope, exit] of [
        ['MessageAttributes', 0],
        ['MessageBody', 1],
      ] as const) {
        nest(
          {
            Parameters: { Given: { Type: 'String' } },
            Resources: { Target: { Type: type, Properties: subscription({ Ref: 'Given' }, scope) } },
          },
          { Given: { 'Fn::GetAtt': ['Source', 'Value'] } },
          { Given: 'a' },
          { Source: { Type: SSM, Properties: written('b') } },
          {
            Source: row(SSM, written('a'), {
              physicalId: '/site',
              attributes: { Value: 'a', Type: 'String' },
            }),
          }
        );
        states.byName['App~Kid'] = stateOf('App~Kid', {
          Target: row(type, subscription('a', 'MessageAttributes')),
        });
        expect((await diff('--fail-on', 'destructive')).exit, scope).toBe(exit);
      }
    });

    it('leaves a readable filter edit to the provider beside an unrelated move', async () => {
      const type = 'AWS::SNS::Subscription';
      const SSM = 'AWS::SSM::Parameter';
      const written = (Value: string): Bag => ({ Type: 'String', Name: '/owner', Value });
      const body = { FilterPolicy: { k: ['v'] }, FilterPolicyScope: 'MessageBody' };
      const subscription = (filter: Bag): Bag => ({
        TopicArn: 'arn:aws:sns:us-east-1:123456789012:t',
        Protocol: 'sqs',
        Endpoint: 'arn:aws:sqs:us-east-1:123456789012:q',
        ...filter,
      });
      for (const [label, was, will, exit] of [
        ['both removed', body, {}, 0],
        [
          'the default scope written out',
          { FilterPolicy: { k: ['v'] } },
          { FilterPolicy: { k: ['w'] }, FilterPolicyScope: 'MessageAttributes' },
          0,
        ],
        ['both changed', body, { FilterPolicy: { k: ['w'] } }, 1],
      ] as const) {
        nest(
          {
            Parameters: { Given: { Type: 'String' } },
            Resources: {
              Other: { Type: QUEUE, Properties: { Tags: [{ Key: 'o', Value: { Ref: 'Given' } }] } },
              Target: { Type: type, Properties: subscription(will) },
            },
          },
          { Given: { 'Fn::GetAtt': ['Source', 'Value'] } },
          { Given: 'a' },
          { Source: { Type: SSM, Properties: written('b') } },
          {
            Source: row(SSM, written('a'), {
              physicalId: '/owner',
              attributes: { Value: 'a', Type: 'String' },
            }),
          }
        );
        states.byName['App~Kid'] = stateOf('App~Kid', {
          Other: row(QUEUE, { Tags: [{ Key: 'o', Value: 'a' }] }),
          Target: row(type, subscription(was)),
        });
        expect((await diff('--fail-on', 'destructive')).exit, label).toBe(exit);
      }
    });

    it('does not pass on a write that may not happen', async () => {
      const SSM = 'AWS::SSM::Parameter';
      const child = {
        Parameters: { Color: { ...PARAMETER, Default: '/color' } },
        Conditions: { Green: { 'Fn::Equals': [{ Ref: 'Color' }, 'green'] } },
        Resources: named({ 'Fn::If': ['Green', 'a', 'b'] }),
      };
      const written = (Value: string): Bag => ({ Type: 'String', Name: '/color', Value });
      const writers: Record<string, Bag> = {
        'behind a condition': { Properties: written('green'), Condition: 'On' },
        'to an undecided name': {
          Properties: { ...written('green'), Name: { 'Fn::If': ['On', '/color', '/other'] } },
        },
      };
      for (const [label, writer] of Object.entries(writers)) {
      nest(
        child,
        {},
        {},
        {
          Writer: { Type: SSM, DeletionPolicy: 'Retain', UpdateReplacePolicy: 'Retain', ...writer },
        },
        { Writer: row(SSM, written('blue'), { physicalId: '/color', deletionPolicy: 'Retain' }) }
      );
      const [synth] = (await mockSynthesize()).stacks as Array<{ template: CloudFormationTemplate }>;
      synth!.template.Resources['Kid']!.DependsOn = ['Writer'];
      states.byName['App~Kid'] = stateOf('App~Kid', { Target: row(QUEUE, { QueueName: 'a' }) });
      live.mode = 'blue';
      live.deniedName = '/mode';
      expect((await diff('--fail-on', 'destructive', '--allow-change', SSM)).exit, label).toBe(1);
      }
    });

    it('reads the parameters of a stack in one batch, but no key a parent may have hidden', async () => {
      const typed = (Default: string) => ({ ...PARAMETER, Default });
      const Resources = {
        Target: { Type: QUEUE, Properties: { QueueName: { 'Fn::Sub': '${A}-${B}-${Pad}' } } },
      };
      const Parameters = { A: typed('/a'), B: typed('/b'), Pad: { Type: 'Number', Default: ' 1 ' } };
      only({ Parameters, Resources } as never, {
        Target: row(QUEUE, { QueueName: 'on-on-1' }),
      });
      live.denied = false;
      asked.length = 0;
      await diff();
      expect(asked).toEqual([['/a', '/b']]);

      const child = { Parameters: { A: typed('/x'), B: typed('/y') }, Resources: named('a') };
      child.Resources['Target'] = {
        Type: QUEUE,
        Properties: { QueueName: { 'Fn::Sub': '${A}-${B}' } },
      };
      nest(child, { A: { Ref: 'Hidden' }, B: '/b' }, { A: '/h', B: '/b' });
      const [synth] = (await mockSynthesize()).stacks as Array<{ template: CloudFormationTemplate }>;
      synth!.template.Parameters = { Hidden: { Type: 'String', NoEcho: true, Default: '/h' } } as never;
      states.byName['App~Kid'] = stateOf('App~Kid', {});
      asked.length = 0;
      await diff();
      // The check of the recorded keys batches them; the binding of the passed ones does not.
      expect(asked.filter((names) => typeof names === 'string').sort()).toEqual(['/b', '/h']);
    });
  });

  it('survives a policy an older cdkd recorded unresolved', async () => {
    const shape = SHAPES['a whole resource']!;
    arrange({ shape, deployed: 'on', place: 'the row of a nested stack', negated: false });
    live.denied = true;
    const kidRow = states.byName['App']!.resources['Kid']!;
    kidRow.deletionPolicy = { 'Fn::If': ['On', 'Retain', 'Delete'] } as never;
    expect((await diff('--fail-on', 'any-change')).exit).toBe(1);
  });

  it('leaves the resources of a retained nested stack alone', async () => {
    const shape = SHAPES['a whole resource']!;
    arrange({ shape, deployed: 'on', place: 'the row of a nested stack', negated: false });
    live.denied = true;
    states.byName['App']!.resources['Kid']!.deletionPolicy = 'Retain';
    const { out } = await diff();
    const [tree] = JSON.parse(out) as Array<{
      destructiveChanges: Array<{ impact: string }>;
      children: Array<{ destructiveChanges: unknown[] }>;
    }>;
    expect(tree!.destructiveChanges.map(({ impact }) => impact)).toEqual(['MAY_ORPHAN']);
    expect(tree!.children[0]!.destructiveChanges).toEqual([]);
  });
});
