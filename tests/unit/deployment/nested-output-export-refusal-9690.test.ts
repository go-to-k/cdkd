/**
 * A producer whose export reads a nested stack's output, while a stack outside the run imports it:
 * an update of the nested stack is refused only when the value moves, as CloudFormation refuses it.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';

const printed = vi.hoisted(() => [] as string[]);
vi.mock('../../../src/utils/logger.js', () => {
  const say = (message: unknown): void => void printed.push(String(message));
  const l = { debug: vi.fn(), info: say, warn: say, error: say, setLevel: vi.fn(), child: () => l };
  return { getLogger: () => l };
});
vi.mock('../../../src/utils/live-renderer.js', () => ({
  getLiveRenderer: () => ({
    start: vi.fn(),
    stop: vi.fn(),
    addTask: vi.fn(),
    removeTask: vi.fn(),
    updateTaskLabel: vi.fn(),
    printAbove: (write: () => void) => write(),
  }),
}));
const ssm = vi.hoisted(() => ({
  send: vi.fn(async (command: { input: { Name?: string } }) => ({
    Parameter: {
      Value: 'looked-up',
      Type: command.input.Name === '/current' ? 'String' : 'SecureString',
    },
  })),
}));
vi.mock('../../../src/utils/aws-clients.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../src/utils/aws-clients.js')>()),
  getAwsClients: () => ({
    cloudFormation: { send: () => Promise.reject(new Error('DescribeType unavailable')) },
    ssm,
    ec2: {
      send: async () => ({
        Reservations: [{ Instances: [{ InstanceId: '/i', PublicIpAddress: '198.51.100.1' }] }],
      }),
    },
    sts: { send: vi.fn().mockResolvedValue({ Account: '123456789012' }) },
  }),
}));

import { NestedStackProvider } from '../../../src/provisioning/providers/nested-stack-provider.js';
import { passedSecretMacEntriesFor } from '../../../src/deployment/deploy-engine/noecho-macs.js';
import { STATE_SCHEMA_VERSION_CURRENT } from '../../../src/types/state.js';
import type { CloudFormationTemplate } from '../../../src/types/resource.js';
import { PARENT, REGION, World } from './_nested-failure-world.js';

const EXPORT = 'Parent:Value';

let world: World;
beforeEach(() => {
  world = new World();
  Object.assign(world.lockManager, { listRetiringExports: vi.fn(async () => undefined) });
  printed.length = 0;
  ssm.send.mockClear();
});
afterEach(() => {
  vi.restoreAllMocks();
  world.dispose();
});

const param = (name: string, value: unknown) => ({
  Type: 'AWS::SSM::Parameter',
  Properties: { Name: name, Type: 'String', Value: value },
});
const text = { Type: 'String' };
const output = (logicalId: string, key: string) => ({ 'Fn::GetAtt': [logicalId, `Outputs.${key}`] });

let files = 0;
/** A nested stack row; its URL moves with its template, as CDK's does. */
function row(template: object, parameters?: Record<string, unknown>) {
  const body = JSON.stringify(template);
  const hash = [...body].reduce((h, c) => (h * 31 + c.charCodeAt(0)) >>> 0, 7).toString(16);
  const path = world.file(`t${++files}`, template);
  return {
    path,
    resource: {
      Type: 'AWS::CloudFormation::Stack',
      Metadata: { 'aws:asset:path': path.split('/').at(-1)! },
      Properties: {
        TemplateURL: `https://s3.amazonaws.com/a/${hash}.json`,
        ...(parameters && { Parameters: parameters }),
      },
    },
  };
}
type Row = ReturnType<typeof row>;

function app(
  children: Record<string, Row>,
  value: unknown,
  extra: Record<string, unknown> = {},
  parameters?: Record<string, unknown>
) {
  return {
    parent: {
      ...(parameters && { Parameters: parameters }),
      Resources: {
        ...extra,
        ...Object.fromEntries(Object.entries(children).map(([id, child]) => [id, child.resource])),
      },
      Outputs: { Value: { Value: value, Export: { Name: EXPORT } } },
    } as unknown as CloudFormationTemplate,
    nested: Object.fromEntries(Object.entries(children).map(([id, child]) => [id, child.path])),
  };
}
type App = ReturnType<typeof app>;

async function importedBy(stack: string): Promise<void> {
  await world.backend.saveState(stack, REGION, {
    version: STATE_SCHEMA_VERSION_CURRENT,
    region: REGION,
    stackName: stack,
    resources: {},
    outputs: {},
    imports: [{ sourceStack: PARENT, sourceRegion: REGION, exportName: EXPORT }],
    lastModified: 0,
  } as never);
}

const snapshot = () => JSON.stringify([...world.s3.objects.entries()].map(([k, v]) => [k, String((v as { body?: unknown }).body ?? JSON.stringify(v))]));

/** Deploys `before`, records an importer, and deploys `after`. */
async function update(before: App, after: App, options: Record<string, unknown> = {}) {
  await world.deployApp(before, options);
  await importedBy('Consumer');
  world.writes.length = 0;
  const stored = snapshot();
  const error = await world.deployApp(after, options).then(
    () => undefined,
    (thrown: unknown) => thrown as { code?: string }
  );
  return { code: error?.code, error, untouched: snapshot() === stored };
}

/** `A` holds the edited value; the output reads what `out` says. */
const child = (value: string, out: unknown, extra: Record<string, unknown> = {}, name = '/a') => ({
  Resources: { A: param(name, value) },
  Outputs: { Out: { Value: out } },
  ...extra,
});
const A_REF = { Ref: 'A' };
const bus = (name: unknown) => ({ Type: 'AWS::Events::EventBus', Properties: { Name: name } });
const namedByParameter = (n: number) => ({
  Parameters: { P: text },
  Resources: { A: param('/k', `v${n}`), Bus: bus({ Ref: 'P' }) },
  Outputs: { Out: { Value: { Ref: 'Bus' } } },
});

describe('an in-use export read from an updating nested stack', () => {
  const cases: Array<{ name: string; moves: boolean; at: (step: 1 | 2) => App }> = [
    {
      name: 'an output an edit beside it leaves alone',
      moves: false,
      at: (n) => app({ Kid: row(child(`v${n}`, A_REF)) }, output('Kid', 'Out')),
    },
    {
      name: 'an output that is the edited value',
      moves: true,
      at: (n) => app({ Kid: row(child(`v${n}`, `v${n}`)) }, output('Kid', 'Out')),
    },
    {
      name: 'an output naming a resource the update replaces',
      moves: true,
      at: (n) => app({ Kid: row(child('v', A_REF, {}, `/a${n}`)) }, output('Kid', 'Out')),
    },
    {
      name: 'an output the update removes',
      moves: true,
      at: (n) => {
        const kid = child(`v${n}`, A_REF) as { Outputs?: unknown };
        if (n === 2) kid.Outputs = { Other: { Value: 'x' } };
        return app({ Kid: row(kid) }, output('Kid', 'Out'));
      },
    },
    {
      name: 'a value joining a staying output with a parent literal',
      moves: false,
      at: (n) =>
        app(
          { Kid: row(child(`v${n}`, A_REF)) },
          { 'Fn::Join': ['-', ['x', output('Kid', 'Out')]] }
        ),
    },
    {
      name: 'a value joining a staying output with an edited parent literal',
      moves: true,
      at: (n) =>
        app(
          { Kid: row(child(`v${n}`, A_REF)) },
          { 'Fn::Join': ['-', [`x${n}`, output('Kid', 'Out')]] }
        ),
    },
    {
      name: 'an edited parameter the output does not read',
      moves: false,
      at: (n) =>
        app(
          {
            Kid: row(
              { Parameters: { V: text }, Resources: { A: param('/a', { Ref: 'V' }) }, Outputs: { Out: { Value: A_REF } } },
              { V: `v${n}` }
            ),
          },
          output('Kid', 'Out')
        ),
    },
    {
      name: 'an edited parameter the output reads',
      moves: true,
      at: (n) =>
        app(
          {
            Kid: row(
              { Parameters: { V: text }, Resources: { A: param('/a', 'v') }, Outputs: { Out: { Value: { Ref: 'V' } } } },
              { V: `v${n}` }
            ),
          },
          output('Kid', 'Out')
        ),
    },
    ...[false, true].map((moves) => ({
      name: `an output of a stack nested two levels down that ${moves ? 'moves' : 'stays'}`,
      moves,
      at: (n: 1 | 2) => {
        const grand = row(child(`v${n}`, moves ? `v${n}` : A_REF));
        return app(
          { Kid: row({ Resources: { Grand: grand.resource }, Outputs: { Out: { Value: output('Grand', 'Out') } } }) },
          output('Kid', 'Out')
        );
      },
    })),
    ...[false, true].map((moves) => ({
      name: `an output built from a sibling nested stack's output that ${moves ? 'moves' : 'stays'}`,
      moves,
      at: (n: 1 | 2) =>
        app(
          {
            First: row(child(`v${n}`, moves ? `v${n}` : A_REF)),
            Second: row(
              { Parameters: { P: text }, Resources: { B: param('/b', `w${n}`) }, Outputs: { Out: { Value: { Ref: 'P' } } } },
              { P: output('First', 'Out') }
            ),
          },
          output('Second', 'Out')
        ),
    })),
    {
      name: 'a nested stack passed a resource the deploy creates',
      moves: true,
      at: (n) =>
        app(
          {
            Kid: row(
              { Parameters: { V: text }, Resources: { A: param('/a', { Ref: 'V' }) }, Outputs: { Out: { Value: A_REF } } },
              { V: n === 1 ? 'none' : { Ref: 'New' } }
            ),
          },
          output('Kid', 'Out'),
          n === 1 ? {} : { New: param('/new', 'x') }
        ),
    },
    {
      name: 'an output naming a resource only the deploy can see replaced',
      moves: true,
      at: (n) =>
        app(
          {
            Kid: row({
              Resources: { A: param('/a', `/n${n}`), B: bus({ 'Fn::GetAtt': ['A', 'Value'] }) },
              Outputs: { Out: { Value: { Ref: 'B' } } },
            }),
          },
          output('Kid', 'Out')
        ),
    },
    {
      name: 'a nested stack passed a resource only the deploy can see replaced',
      moves: true,
      at: (n) =>
        app({ Kid: row(namedByParameter(n), { P: { Ref: 'B' } }) }, output('Kid', 'Out'), {
          A: param('/a', `/n${n}`),
          B: bus({ 'Fn::GetAtt': ['A', 'Value'] }),
        }),
    },
    {
      name: 'a nested stack passed the id of a custom resource the deploy updates',
      moves: true,
      at: (n) =>
        app({ Kid: row(namedByParameter(n), { P: { Ref: 'Cr' } }) }, output('Kid', 'Out'), {
          Cr: { Type: 'Custom::Probe', Properties: { ServiceToken: 'arn:x', Name: '/cr', Value: n } },
        }),
    },
    ...[false, true].map((moves) => ({
      name: `a nested stack reading Parameter Store ${moves ? 'beside another change' : 'in an update of its own'}`,
      moves,
      at: (n: 1 | 2) =>
        app(
          {
            Kid: row({
              Parameters: { S: { Type: 'AWS::SSM::Parameter::Value<String>', Default: '/current' } },
              Resources: { A: param('/a', `v${n}`) },
              Outputs: { Out: { Value: { Ref: 'S' } } },
            }),
          },
          output('Kid', 'Out'),
          { Current: param('/current', moves ? `w${n}` : 'w') }
        ),
    })),
    {
      name: 'a nested stack with a dynamic reference in a condition',
      moves: true,
      at: (n) =>
        app(
          {
            Kid: row({
              ...(n === 2 && {
                Conditions: { C: { 'Fn::Equals': ['{{resolve:ssm-secure:/secret:1}}', 'x'] } },
              }),
              Resources: { A: param('/a', `v${n}`) },
              Outputs: { Out: { Value: A_REF } },
            }),
          },
          output('Kid', 'Out')
        ),
    },
    {
      name: 'a nested stack assembling a dynamic reference in a condition',
      moves: true,
      at: (n) =>
        app(
          {
            Kid: row({
              ...(n === 2 && {
                Conditions: {
                  C: {
                    'Fn::Equals': [
                      { 'Fn::Join': ['', ['{{res', 'olve:ssm-secure:/secret:1}}']] },
                      'x',
                    ],
                  },
                },
              }),
              Resources: { A: param('/a', `v${n}`) },
              Outputs: { Out: { Value: A_REF } },
            }),
          },
          output('Kid', 'Out')
        ),
    },
    {
      name: 'a nested resource named by a parameter the deploy writes',
      moves: true,
      at: (n) =>
        app(
          {
            Kid: row({
              Resources: { A: param('/a', `v${n}`), B: bus('{{resolve:ssm:/current}}') },
              Outputs: { Out: { Value: { Ref: 'B' } } },
            }),
          },
          output('Kid', 'Out'),
          { Current: param('/current', `w${n}`) }
        ),
    },
    ...['beside it', 'by its physical id', 'in a stack nested below it'].map((where) => ({
      name: `an instance address an Elastic IP added ${where} takes over`,
      moves: true,
      at: (n: 1 | 2) => {
        const eip = (instance: unknown) => ({
          E: { Type: 'AWS::EC2::EIP', Properties: { Name: '/e', InstanceId: instance } },
        });
        const below = row(
          { Parameters: { P: text }, Resources: eip({ Ref: 'P' }) },
          { P: { Ref: 'I' } }
        );
        const added = {
          'beside it': eip({ Ref: 'I' }),
          'by its physical id': eip('/i'),
          'in a stack nested below it': { Below: below.resource },
        }[where];
        return app(
          {
            Kid: row({
              Resources: {
                I: { Type: 'AWS::EC2::Instance', Properties: { Name: '/i', Value: 'x' } },
                ...(n === 2 && added),
              },
              Outputs: { Out: { Value: { 'Fn::GetAtt': ['I', 'PublicIp'] } } },
            }),
          },
          output('Kid', 'Out')
        );
      },
    })),
    {
      name: 'an address of this stack an Elastic IP added in the nested one takes over',
      moves: true,
      at: (n) =>
        app(
          {
            Kid: row({
              Resources: {
                A: param('/a', 'v'),
                ...(n === 2 && {
                  E: { Type: 'AWS::EC2::EIP', Properties: { Name: '/e', InstanceId: '/i' } },
                }),
              },
              Outputs: { Out: { Value: A_REF } },
            }),
          },
          { 'Fn::Join': [':', [{ 'Fn::GetAtt': ['I', 'PublicIp'] }, output('Kid', 'Out')]] },
          { I: { Type: 'AWS::EC2::Instance', Properties: { Name: '/i', Value: 'x' } } }
        ),
    },
    {
      name: 'an attribute of this stack no audit says stays, joined with a nested output',
      moves: true,
      at: (n) =>
        app(
          {
            Kid: row({
              Resources: { A: param('/a', 'v'), B: param('/b', `v${n}`) },
              Outputs: { Out: { Value: A_REF } },
            }),
          },
          { 'Fn::Join': [':', [{ 'Fn::GetAtt': ['F', 'PortfolioName'] }, output('Kid', 'Out')]] },
          {
            F: {
              Type: 'AWS::ServiceCatalog::Portfolio',
              Properties: { Name: '/f', DisplayName: `d${n}`, ProviderName: 'p' },
            },
          }
        ),
    },
    {
      name: 'an attribute no audit says stays',
      moves: true,
      at: (n) =>
        app(
          {
            Kid: row({
              Resources: {
                F: {
                  Type: 'AWS::ServiceCatalog::Portfolio',
                  Properties: { Name: '/f', DisplayName: `d${n}`, ProviderName: 'p' },
                },
              },
              Outputs: { Out: { Value: { 'Fn::GetAtt': ['F', 'PortfolioName'] } } },
            }),
          },
          output('Kid', 'Out')
        ),
    },
    {
      name: 'a nested stack passed a dynamic reference',
      moves: true,
      at: (n) =>
        app(
          {
            Kid: row(
              { Parameters: { V: text }, Resources: { A: param('/a', `v${n}`) }, Outputs: { Out: { Value: A_REF } } },
              n === 1 ? { V: 'x' } : { V: '{{resolve:ssm-secure:/secret:1}}' }
            ),
          },
          output('Kid', 'Out')
        ),
    },
  ];

  it.each(cases)('$name: refused when the value moves ($moves)', async ({ moves, at }) => {
    const done = await update(at(1), at(2));
    if (moves) {
      expect(done.code).toBe('EXPORT_IN_USE');
      expect(done.untouched).toBe(true);
      expect(world.writes).toEqual([]);
      expect(ssm.send.mock.calls.filter(([c]) => c.input.Name?.startsWith('/secret'))).toEqual([]);
    } else {
      expect(done.error).toBeUndefined();
      expect(world.writes.length).toBeGreaterThan(0);
      expect(printed.join('\n')).not.toContain('The old value stays in');
    }
  });

  it('deploys with a NoEcho value passed to the nested stack, and prints it nowhere', async () => {
    const at = (n: number): App =>
      app(
        {
          Kid: row(
            {
              Parameters: { Secret: { Type: 'String', NoEcho: true } },
              Resources: { A: param('/a', { Ref: 'Secret' }), B: param('/b', `v${n}`) },
              Outputs: { Out: { Value: A_REF } },
            },
            { Secret: { Ref: 'Password' } }
          ),
        },
        output('Kid', 'Out'),
        {},
        { Password: { Type: 'String', NoEcho: true } }
      );
    const done = await update(at(1), at(2), { parameters: { Password: 'hunter2-value' } });
    expect(done.error).toBeUndefined();
    expect(world.writes).toEqual(['/b=v2']);
    expect(printed.join('\n')).not.toContain('hunter2-value');
    expect(snapshot()).not.toContain('hunter2-value');
  });

  it('plans no nested stack when nothing imports the export', async () => {
    const plan = vi.spyOn(NestedStackProvider.prototype, 'planOutputs');
    const [first] = cases;
    await world.deployApp(first!.at(1));
    await world.deployApp(first!.at(2));
    expect(plan).not.toHaveBeenCalled();
    await importedBy('Consumer');
    await world.deployApp(app({ Kid: row(child('v3', A_REF)) }, output('Kid', 'Out')));
    expect(plan).toHaveBeenCalledTimes(1);
  });

  it('keeps the refusal when the nested plan fails', async () => {
    vi.spyOn(NestedStackProvider.prototype, 'planOutputs').mockRejectedValue(new Error('no plan'));
    const done = await update(cases[0]!.at(1), cases[0]!.at(2));
    expect(done.code).toBe('EXPORT_IN_USE');
    expect(done.untouched).toBe(true);
  });

  it('judges an updated resource as replaceable under --replace', async () => {
    const at = (n: number): App =>
      app({ Kid: row(child(`v${n}`, A_REF)) }, output('Kid', 'Out'));
    const done = await update(at(1), at(2), { replace: true });
    expect(done.code).toBe('EXPORT_IN_USE');
  });

  it('plans without locking the nested stack', async () => {
    const acquire = vi.spyOn(world.lockManager, 'acquireLockWithRetry');
    await world.deployApp(cases[0]!.at(1));
    await importedBy('Consumer');
    acquire.mockClear();
    await world.deployApp(cases[0]!.at(2), { dryRun: true });
    expect(acquire.mock.calls.map((call: unknown[]) => call[0])).toEqual([PARENT]);
  });

  it.each([true, false])('asks for the MAC key with createKey: %s', async (createKey) => {
    const macs = vi.fn(async () => undefined);
    const noEchoRun = {
      passedSecretMacEntries: new Map(),
      passedSecretParameters: new Set(['P']),
      noEchoMacs: { macs },
    };
    await passedSecretMacEntriesFor(
      { noEchoRun } as never,
      'Kid',
      { passedSecretBinding: async () => ({ fingerprint: 'f', parameters: ['P'] }) } as never,
      { Parameters: 'f' },
      createKey
    );
    expect(macs.mock.calls).toEqual([[{ createKey }]]);
  });

  it('keeps the refusal when the published value holds a mask beside the nested output', async () => {
    const at = (n: number): App =>
      app(
        {
          Kid: row({
            Resources: { A: param('/a', 'v'), B: param('/b', `v${n}`) },
            Outputs: { Out: { Value: A_REF } },
          }),
        },
        { 'Fn::Join': [':', [{ Ref: 'Password' }, output('Kid', 'Out')]] },
        {},
        { Password: { Type: 'String', NoEcho: true } }
      );
    const done = await update(at(1), at(2), { parameters: { Password: 'hunter2-value' } });
    expect(done.code).toBe('EXPORT_IN_USE');
    expect(done.untouched).toBe(true);
  });

  it('keeps the refusal when the nested record is ahead of the parent', async () => {
    vi.spyOn(NestedStackProvider.prototype, 'planOutputs').mockResolvedValue(
      new Map([['Out', 'saved-by-an-interrupted-deploy']])
    );
    const done = await update(cases[0]!.at(1), cases[0]!.at(2));
    expect(done.code).toBe('EXPORT_IN_USE');
  });

  it('names the importer when the value moves although the plan kept it', async () => {
    vi.spyOn(NestedStackProvider.prototype, 'planOutputs').mockResolvedValue(new Map([['Out', 'v1']]));
    const done = await update(cases[1]!.at(1), cases[1]!.at(2));
    expect(done.error).toBeUndefined();
    expect(printed.join('\n')).toContain('The old value stays in Consumer');
  });

  it.each([0, 1])('gives --dry-run the verdict of the deploy and writes nothing (case %i)', async (i) => {
    const { at, moves } = cases[i]!;
    await world.deployApp(at(1));
    await importedBy('Consumer');
    world.writes.length = 0;
    const stored = snapshot();
    const run = world.deployApp(at(2), { dryRun: true });
    if (moves) await expect(run).rejects.toMatchObject({ code: 'EXPORT_IN_USE' });
    else await run;
    expect(snapshot()).toBe(stored);
    expect(world.writes).toEqual([]);
  });
});

describe('the port of a DB instance, which its cluster moves', () => {
  const PORT = { 'Fn::GetAtt': ['M', 'Endpoint.Port'] };
  const db = (port: number, extra: Record<string, unknown> = {}) => ({
    Type: 'AWS::RDS::DBCluster',
    Properties: { Name: '/db', Port: port, ...extra },
  });
  const member = (id: unknown) => ({
    Type: 'AWS::RDS::DBInstance',
    Properties: { Name: '/m', DBClusterIdentifier: id },
  });

  it.each<[string, boolean, (n: number) => Record<string, unknown>]>([
    ['the port moves', true, (n) => ({ Db: db(5431 + n), M: member({ Ref: 'Db' }) })],
    ['the port moves, the id a literal', true, (n) => ({ Db: db(5431 + n), M: member('/db') })],
    [
      'another property of the cluster changes',
      false,
      (n) => ({ Db: db(5432, { BackupRetentionPeriod: n }), M: member({ Ref: 'Db' }) }),
    ],
    [
      'the cluster is unchanged',
      false,
      (n) => ({ Db: db(5432), M: member({ Ref: 'Db' }), A: param('/a', `v${n}`) }),
    ],
    [
      'the cluster is in another stack',
      false,
      (n) => ({ M: member('/elsewhere'), A: param('/a', `v${n}`) }),
    ],
  ])('read by an exported nested output: %s', async (_name, moves, resources) => {
    const at = (n: number) =>
      app(
        { Kid: row({ Resources: resources(n), Outputs: { Out: { Value: PORT } } }) },
        output('Kid', 'Out')
      );
    const done = await update(at(1), at(2));
    expect(done.code).toBe(moves ? 'EXPORT_IN_USE' : undefined);
    if (moves) expect(world.writes).toEqual([]);
    else expect(done.error).toBeUndefined();
  });

  it.each<[string, (n: number) => Record<string, unknown>, unknown]>([
    [
      'only an arm not taken reads it',
      (n) => ({ Db: db(5431 + n), M: member({ Ref: 'Db' }) }),
      { 'Fn::If': ['No', PORT, 'fixed'] },
    ],
    [
      'the member can name two clusters and the other one moves',
      (n) => ({
        Db: db(5432),
        Db2: { ...db(5431 + n), Properties: { Name: '/db2', Port: 5431 + n } },
        M: member({ 'Fn::If': ['No', { Ref: 'Db2' }, { Ref: 'Db' }] }),
      }),
      PORT,
    ],
  ])('read by an exported nested output, conditionally: %s', async (_name, resources, value) => {
    const at = (n: number) =>
      app(
        {
          Kid: row({
            Conditions: { No: { 'Fn::Equals': ['a', 'b'] } },
            Resources: resources(n),
            Outputs: { Out: { Value: value } },
          }),
        },
        output('Kid', 'Out')
      );
    const done = await update(at(1), at(2));
    expect(done.error).toBeUndefined();
  });

  it('passed to a nested stack whose output is exported', async () => {
    const at = (n: number) =>
      app(
        {
          Kid: row(
            {
              Parameters: { P: text },
              Resources: { A: param('/a', { Ref: 'P' }) },
              Outputs: { Out: { Value: { 'Fn::GetAtt': ['A', 'Value'] } } },
            },
            { P: PORT }
          ),
        },
        output('Kid', 'Out'),
        { Db: db(5431 + n), M: member({ Ref: 'Db' }) }
      );
    const done = await update(at(1), at(2));
    expect(done.code).toBe('EXPORT_IN_USE');
    expect(done.untouched).toBe(true);
  });
});
