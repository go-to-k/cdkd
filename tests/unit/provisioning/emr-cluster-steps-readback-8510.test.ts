import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';

// go-to-k/cdkd#8510: `ListSteps` / `ListBootstrapActions` return the
// `AWS::EMR::Cluster` `Steps` and `BootstrapActions` the provider used to
// declare drift-unknown. The literals below are what EMR answered for a
// throwaway emr-7.14.0 cluster created by `RunJobFlow` (us-east-1,
// 2026-12-17): steps newest first, an omitted `ActionOnFailure` as
// `TERMINATE_CLUSTER`, omitted `Args` / `Properties` as `[]` / `{}`, the
// properties map in an order of EMR's own, and an omitted bootstrap `Args`
// as `[]`.

const mockSend = vi.hoisted(() => vi.fn());

vi.mock('@aws-sdk/client-emr', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@aws-sdk/client-emr')>();
  return {
    ...actual,
    EMRClient: vi.fn(() => ({
      send: mockSend,
      config: { region: () => Promise.resolve('us-east-1') },
    })),
  };
});

import { InvalidRequestException } from '@aws-sdk/client-emr';
import { EMRClusterProvider } from '../../../src/provisioning/providers/emr-cluster-provider.js';
import { matchByName } from '../../../src/provisioning/providers/emr-cluster/steps-readback.js';

const TYPE = 'AWS::EMR::Cluster';
const ID = 'j-07072383TUZLNSV8Q7T7';
const BUCKET = 's3://cdkd-probe-8510h8';

const cluster = {
  Id: ID,
  Name: 'cdkd-probe-8510h8',
  // Measured: RunJobFlow's steps are created 0.2 s after the cluster, which is
  // ready about 4 min later.
  Status: {
    State: 'WAITING',
    Timeline: {
      CreationDateTime: new Date('2026-12-17T06:28:56.551Z'),
      ReadyDateTime: new Date('2026-12-17T06:33:10.642Z'),
    },
  },
  Ec2InstanceAttributes: { IamInstanceProfile: 'EMR_EC2_DefaultRole' },
  InstanceCollectionType: 'INSTANCE_GROUP',
  ReleaseLabel: 'emr-7.14.0',
  AutoTerminate: false,
  ServiceRole: 'EMR_DefaultRole',
};

/** The three declared steps as measured, newest first, plus `extra` newer ones. */
const CREATED = new Date('2026-12-17T06:28:56.738Z');
const LATER = new Date('2026-12-17T06:34:57.655Z');
const status = (state: string, at = CREATED) => ({ State: state, Timeline: { CreationDateTime: at } });
const measuredSteps = (extra: Record<string, unknown>[] = [], states: Record<string, string> = {}) => [
  ...extra,
  {
    Id: 's-3',
    Name: 's3',
    Config: { Jar: 'command-runner.jar', Properties: {}, Args: [] },
    ActionOnFailure: 'CONTINUE',
    Status: status(states['s3'] ?? 'COMPLETED'),
  },
  {
    Id: 's-2',
    Name: 's2',
    Config: {
      Jar: 'command-runner.jar',
      Properties: { a0: 'v0', k1: 'v1' },
      MainClass: 'probe.Main',
      Args: ['false'],
    },
    ActionOnFailure: 'CONTINUE',
    Status: status(states['s2'] ?? 'FAILED'),
  },
  {
    Id: 's-1',
    Name: 's1',
    Config: { Jar: 'command-runner.jar', Properties: {}, Args: ['echo', 's1'] },
    ActionOnFailure: 'TERMINATE_CLUSTER',
    Status: status(states['s1'] ?? 'COMPLETED'),
  },
];

const measuredActions = [
  { Name: 'ba1', ScriptPath: `${BUCKET}/ba.sh`, Args: ['x', 'y'] },
  { Name: 'ba2', ScriptPath: `${BUCKET}/ba.sh`, Args: [] },
];

/** The template that created the measured cluster. */
const declaredSteps = () => [
  { Name: 's1', HadoopJarStep: { Jar: 'command-runner.jar', Args: ['echo', 's1'] } },
  {
    Name: 's2',
    ActionOnFailure: 'CONTINUE',
    HadoopJarStep: {
      Jar: 'command-runner.jar',
      MainClass: 'probe.Main',
      Args: ['false'],
      StepProperties: [
        { Key: 'k1', Value: 'v1' },
        { Key: 'a0', Value: 'v0' },
      ],
    },
  },
  { Name: 's3', ActionOnFailure: 'CONTINUE', HadoopJarStep: { Jar: 'command-runner.jar' } },
];
const declaredActions = () => [
  { Name: 'ba1', ScriptBootstrapAction: { Path: `${BUCKET}/ba.sh`, Args: ['x', 'y'] } },
  { Name: 'ba2', ScriptBootstrapAction: { Path: `${BUCKET}/ba.sh` } },
];
const template = (): Record<string, unknown> => ({
  Name: 'cdkd-probe-8510h8',
  ReleaseLabel: 'emr-7.14.0',
  Steps: declaredSteps(),
  BootstrapActions: declaredActions(),
});

type Pages = Array<{ items: unknown[]; marker?: string }>;
const routes = vi.hoisted(() => ({
  steps: [] as Array<{ items: unknown[]; marker?: string }>,
  actions: [] as Array<{ items: unknown[]; marker?: string }>,
  fail: {} as Record<string, unknown>,
}));

beforeEach(() => {
  routes.steps = [{ items: measuredSteps() }];
  routes.actions = [{ items: measuredActions }];
  routes.fail = {};
  mockSend.mockReset().mockImplementation(async (command: { input: Record<string, unknown> }) => {
    const name = command.constructor.name;
    if (name in routes.fail) throw routes.fail[name];
    const page = (pages: Pages) => {
      const marker = command.input['Marker'];
      const i = marker === undefined ? 0 : Number(String(marker).slice(1));
      return pages[i]!;
    };
    switch (name) {
      case 'DescribeClusterCommand':
        return { Cluster: structuredClone(cluster) };
      case 'ListInstanceGroupsCommand':
        return { InstanceGroups: [] };
      case 'ListStepsCommand': {
        const p = page(routes.steps);
        return { Steps: structuredClone(p.items), Marker: p.marker };
      }
      case 'ListBootstrapActionsCommand': {
        const p = page(routes.actions);
        return { BootstrapActions: structuredClone(p.items), Marker: p.marker };
      }
      default:
        throw new Error(`Unexpected command: ${name}`);
    }
  });
});

const provider = () => new EMRClusterProvider();
const read = async (properties?: Record<string, unknown>) =>
  (await provider().readCurrentState(ID, 'C', TYPE, properties)) as Record<string, unknown>;
const read_ = (properties?: Record<string, unknown>) => read(properties);
const sent = (name: string) =>
  mockSend.mock.calls.filter(([c]) => (c as object).constructor.name === name).length;

/** The drift pair as `cdkd drift` compares it, `baseline` against the read of `properties`. */
async function pair(baseline: Record<string, unknown>, properties = template()) {
  const aws = await read(properties);
  return provider().canonicalizeDriftPair(TYPE, baseline, aws, properties);
}

describe('AWS::EMR::Cluster Steps / BootstrapActions read (go-to-k/cdkd#8510)', () => {
  it('maps the measured ListSteps / ListBootstrapActions answers in the CloudFormation shape, the template order', async () => {
    const state = await read(template());
    expect(state['Steps']).toEqual([
      {
        Name: 's1',
        ActionOnFailure: 'TERMINATE_CLUSTER',
        HadoopJarStep: { Jar: 'command-runner.jar', Args: ['echo', 's1'], StepProperties: [] },
      },
      {
        Name: 's2',
        ActionOnFailure: 'CONTINUE',
        HadoopJarStep: {
          Jar: 'command-runner.jar',
          MainClass: 'probe.Main',
          Args: ['false'],
          // In the template's order, not EMR's.
          StepProperties: [
            { Key: 'k1', Value: 'v1' },
            { Key: 'a0', Value: 'v0' },
          ],
        },
      },
      {
        Name: 's3',
        ActionOnFailure: 'CONTINUE',
        HadoopJarStep: { Jar: 'command-runner.jar', Args: [], StepProperties: [] },
      },
    ]);
    expect(state['BootstrapActions']).toEqual([
      { Name: 'ba1', ScriptBootstrapAction: { Path: `${BUCKET}/ba.sh`, Args: ['x', 'y'] } },
      { Name: 'ba2', ScriptBootstrapAction: { Path: `${BUCKET}/ba.sh`, Args: [] } },
    ]);
  });

  it('makes neither call when the template declares neither (an ordinary read)', async () => {
    const state = await read({ Name: 'x' });
    expect(sent('ListStepsCommand')).toBe(0);
    expect(sent('ListBootstrapActionsCommand')).toBe(0);
    expect('Steps' in state).toBe(false);
    expect('BootstrapActions' in state).toBe(false);
    await read(undefined);
    expect(sent('ListStepsCommand') + sent('ListBootstrapActionsCommand')).toBe(0);
  });

  it('treats a declared empty list as none: no call, no warning, not compared', async () => {
    const p = provider();
    const warn = vi.spyOn(p.logger, 'warn');
    const properties = { ...template(), Steps: [], BootstrapActions: [] };
    const state = (await p.readCurrentState(ID, 'C', TYPE, properties)) as Record<string, unknown>;
    expect(sent('ListStepsCommand') + sent('ListBootstrapActionsCommand')).toBe(0);
    expect(warn).not.toHaveBeenCalled();
    expect('Steps' in state).toBe(false);
    expect(p.getDriftUnknownPaths(TYPE, properties)).toEqual(
      expect.arrayContaining(['Steps', 'BootstrapActions'])
    );
  });

  it('makes only the call for the list the template declares', async () => {
    await read({ Steps: declaredSteps() });
    expect([sent('ListStepsCommand'), sent('ListBootstrapActionsCommand')]).toEqual([1, 0]);
    mockSend.mockClear();
    await read({ BootstrapActions: declaredActions() });
    expect([sent('ListStepsCommand'), sent('ListBootstrapActionsCommand')]).toEqual([0, 1]);
  });

  it('follows every page of both lists', async () => {
    const all = measuredSteps();
    routes.steps = [
      { items: all.slice(0, 1), marker: 'p1' },
      { items: all.slice(1, 2), marker: 'p2' },
      { items: all.slice(2) },
    ];
    routes.actions = [{ items: measuredActions.slice(0, 1), marker: 'p1' }, { items: measuredActions.slice(1) }];
    const state = await read(template());
    expect((state['Steps'] as Array<{ Name: string }>).map((s) => s.Name)).toEqual(['s1', 's2', 's3']);
    expect((state['BootstrapActions'] as Array<{ Name: string }>).map((s) => s.Name)).toEqual(['ba1', 'ba2']);
    expect(sent('ListStepsCommand')).toBe(3);
    expect(sent('ListBootstrapActionsCommand')).toBe(2);
  });

  it('drops every step submitted after creation, one re-submitted under a declared name included', async () => {
    routes.steps = [
      {
        items: measuredSteps([
          { Id: 's-5', Name: 'later', Config: { Jar: 'command-runner.jar', Properties: {}, Args: ['echo'] }, ActionOnFailure: 'CONTINUE', Status: status('CANCELLED', LATER) },
          { Id: 's-4', Name: 's1', Config: { Jar: 'command-runner.jar', Properties: {}, Args: ['echo', 'oob'] }, ActionOnFailure: 'CONTINUE', Status: status('COMPLETED', LATER) },
        ]),
      },
    ];
    const steps = (await read(template()))['Steps'] as Array<Record<string, any>>;
    expect(steps.map((s) => s['Name'])).toEqual(['s1', 's2', 's3']);
    expect(steps[0]!['HadoopJarStep']['Args']).toEqual(['echo', 's1']);
  });

  it('keeps a FAILED or CANCELLED declared step with its definition', async () => {
    routes.steps = [{ items: measuredSteps([], { s1: 'CANCELLED', s2: 'FAILED', s3: 'CANCELLED' }) }];
    const { baseline, aws } = await pair(template());
    expect(aws['Steps']).toEqual(baseline['Steps']);
  });

  it('leaves out a declared step the read lacks, so the list is shorter', async () => {
    // Created with another step in its place (as many creation steps as declared).
    routes.steps = [{ items: measuredSteps().map((s) => (s.Name === 's2' ? { ...s, Name: 'other' } : s)) }];
    const steps = (await read(template()))['Steps'] as Array<{ Name: string }>;
    expect(steps.map((s) => s.Name)).toEqual(['s1', 's3']);
  });

  it('a failed list read leaves only that key out and warns, naming the action; a gone cluster is drift-unknown', async () => {
    const p = provider();
    const warn = vi.spyOn(p.logger, 'warn');
    routes.fail = { ListStepsCommand: Object.assign(new Error('denied'), { name: 'AccessDeniedException' }) };
    const state = (await p.readCurrentState(ID, 'C', TYPE, template())) as Record<string, unknown>;
    expect('Steps' in state).toBe(false);
    expect(state['BootstrapActions']).toBeDefined();
    expect(warn.mock.calls.map(String).join('\n')).toContain('Steps not read (AccessDeniedException; allow elasticmapreduce:ListSteps)');

    routes.fail = {
      ListBootstrapActionsCommand: new InvalidRequestException({ message: 'gone', $metadata: {} }),
    };
    expect(await p.readCurrentState(ID, 'C', TYPE, template())).toBeUndefined();
  });

  it("a step history no longer holding RunJobFlow's steps leaves Steps uncompared, with a warning; one holding them reports a missing step", async () => {
    const later = (name: string, args: string[]) => ({
      Id: `s-${name}`,
      Name: name,
      Config: { Jar: 'command-runner.jar', Properties: {}, Args: args },
      ActionOnFailure: 'CONTINUE',
      Status: status('COMPLETED', LATER),
    });
    // EMR dropped the oldest records: only later steps, one under a declared name.
    routes.steps = [{ items: [later('s1', ['echo', 'oob']), later('x', [])] }];
    const p = provider();
    const warn = vi.spyOn(p.logger, 'warn');
    const state = (await p.readCurrentState(ID, 'C', TYPE, template())) as Record<string, unknown>;
    expect('Steps' in state).toBe(false);
    expect(warn.mock.calls.map(String).join('\n')).toContain('Steps not compared — ListSteps lists fewer steps from the cluster\'s creation than the template declares (they aged out of EMR\'s step history, or the cluster was not created with these steps)');
    const observed = { ...template(), Steps: [] };
    const pairCut = await p.canonicalizeDriftPair(TYPE, observed, state, template());
    expect(pairCut.aws['Steps']).toEqual(pairCut.baseline['Steps']);
    // An empty history proves nothing either.
    routes.steps = [{ items: [] }];
    expect('Steps' in (await read(template()))).toBe(false);
    // Only the oldest creation step dropped, the next ones still listed: a cut too.
    routes.steps = [{ items: [later('x', []), ...measuredSteps().filter((s) => s.Name !== 's1')] }];
    expect('Steps' in (await read(template()))).toBe(false);
    // As many creation steps as declared, one of another name (a cluster
    // created with other steps): the declared one missing is reported.
    const other = measuredSteps().map((s) => (s.Name === 's2' ? { ...s, Name: 'other' } : s));
    routes.steps = [{ items: [later('x', []), ...other] }];
    expect(((await read(template()))['Steps'] as Array<{ Name: string }>).map((s) => s.Name)).toEqual(['s1', 's3']);
    // A step with no creation time proves no cut.
    routes.steps = [{ items: [{ ...later('x', []), Status: { State: 'COMPLETED' } }, ...measuredSteps().filter((s) => s.Name !== 's1')] }];
    expect(((await read(template()))['Steps'] as Array<{ Name: string }>).map((s) => s.Name)).toEqual(['s2', 's3']);
  });

  it('matchByName pairs each declared entry with the OLDEST read entry of its name', () => {
    const read = [
      { Name: 'a', id: 1 },
      { Name: 'b', id: 2 },
      { Name: 'a', id: 3 },
    ];
    expect(matchByName(read, [{ Name: 'a' }, { Name: 'a' }, { Name: 'c' }]).map((m) => m.read.id)).toEqual([1, 3]);
    expect(matchByName(read, undefined)).toEqual([]);
  });
});

describe('AWS::EMR::Cluster Steps / BootstrapActions drift pair (go-to-k/cdkd#8510)', () => {
  it('a template baseline compares clean against the measured read (the members EMR fills dropped)', async () => {
    const { baseline, aws } = await pair(template());
    expect(aws['Steps']).toEqual(baseline['Steps']);
    expect(aws['BootstrapActions']).toEqual(baseline['BootstrapActions']);
  });

  for (const [declared, read] of [
    ['TERMINATE_JOB_FLOW', 'TERMINATE_CLUSTER'],
    ['TERMINATE_CLUSTER', 'TERMINATE_JOB_FLOW'],
  ] as const) {
    it(`a declared ActionOnFailure ${declared} EMR reads back as ${read} (one action, two names) is clean on every baseline`, async () => {
      routes.steps = [
        { items: measuredSteps().map((s) => (s.Name === 's1' ? { ...s, ActionOnFailure: read } : s)) },
      ];
      const properties = template();
      (properties['Steps'] as Array<Record<string, unknown>>)[0]!['ActionOnFailure'] = declared;
      const observed = await read_(properties);
      for (const baseline of [properties, observed, { Name: 'cdkd-probe-8510h8' }]) {
        const { baseline: b, aws } = await pair(baseline, properties);
        expect(aws['Steps']).toEqual(b['Steps']);
      }
    });
  }

  it('a template baseline declaring a non-default ActionOnFailure EMR does not hold is drift', async () => {
    const properties = template();
    (properties['Steps'] as Array<Record<string, unknown>>)[0]!['ActionOnFailure'] = 'CANCEL_AND_WAIT';
    const { baseline, aws } = await pair(properties, properties);
    expect(aws['Steps']).not.toEqual(baseline['Steps']);
  });

  it('an observed baseline captured by this read compares clean, and a missing declared step is drift', async () => {
    const observed = await read(template());
    let p = await pair(observed);
    expect(p.aws['Steps']).toEqual(p.baseline['Steps']);
    routes.steps = [{ items: measuredSteps().map((s) => (s.Name === 's1' ? { ...s, Name: 'other' } : s)) }];
    p = await pair(observed);
    expect(p.aws['Steps']).not.toEqual(p.baseline['Steps']);
  });

  it('a baseline captured before the read (no Steps / BootstrapActions) takes the declared lists and compares clean', async () => {
    const legacy = { Name: 'cdkd-probe-8510h8', ReleaseLabel: 'emr-7.14.0' };
    const { baseline, aws } = await pair(legacy);
    expect(baseline['Steps']).toBeDefined();
    expect(aws['Steps']).toEqual(baseline['Steps']);
    expect(aws['BootstrapActions']).toEqual(baseline['BootstrapActions']);
  });

  it('a list the read could not list is not compared on that read', async () => {
    const observed = await read(template());
    routes.fail = { ListBootstrapActionsCommand: Object.assign(new Error('x'), { name: 'ThrottlingException' }) };
    const { baseline, aws } = await pair(observed);
    expect(aws['BootstrapActions']).toEqual(baseline['BootstrapActions']);
  });

  it('declares Steps / BootstrapActions drift-unknown only where the template does not declare them', () => {
    const p = provider();
    expect(p.getDriftUnknownPaths(TYPE, template())).not.toEqual(expect.arrayContaining(['Steps']));
    expect(p.getDriftUnknownPaths(TYPE, template())).not.toEqual(expect.arrayContaining(['BootstrapActions']));
    expect(p.getDriftUnknownPaths(TYPE, { Name: 'x' })).toEqual(expect.arrayContaining(['Steps', 'BootstrapActions']));
  });
});
