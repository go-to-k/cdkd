/** An output or an export name that reads a Number parameter publishes its given text. */
import { beforeEach, describe, expect, it, vi } from 'vite-plus/test';

vi.mock('../../../src/utils/logger.js', async () =>
  (await import('./_held-reference-doubles.js')).loggerModule()
);
vi.mock('../../../src/utils/aws-clients.js', async () =>
  (await import('./_held-reference-doubles.js')).awsClientsModule()
);
vi.mock('@aws-sdk/client-cloudformation', async (actual) =>
  (await import('./_held-reference-doubles.js')).cloudFormationModule(await actual<object>())
);
vi.mock('@aws-sdk/client-secrets-manager', async (actual) =>
  (await import('./_held-reference-doubles.js')).secretsManagerModule(await actual<object>())
);
vi.mock('@aws-sdk/client-ssm', async (actual) =>
  (await import('./_held-reference-doubles.js')).ssmModule(await actual<object>())
);
vi.mock('@aws-sdk/client-kms', async (actual) =>
  (await import('./_held-reference-doubles.js')).kmsModule(await actual<object>())
);
vi.mock('p-limit', () => ({ default: vi.fn(() => <T>(fn: () => T) => fn()) }));

import { logged, resetDoubles } from './_held-reference-doubles.js';
import type { Bag } from './_held-reference-harness.js';
import { REGION, World } from './_held-reference-world.js';
import { resolvedExportNames } from '../../../src/analyzer/cross-stack-preview.js';
import { IntrinsicFunctionResolver } from '../../../src/deployment/intrinsic-function-resolver.js';
import { ChangeAllowance } from '../../../src/analyzer/allow-change.js';
import {
  NO_NUMBER_SPELLINGS,
  numberRespellingsHandedTo,
  numberSpellingExportHint,
  numberSpellingsOf,
  passNumberRespellings,
} from '../../../src/deployment/number-spelling-refusal.js';
import { givenParameterTexts, withChildSpellings } from '../../../src/deployment/child-number-spellings.js';

/** [parameter type, given text]. */
const SPELLINGS: ReadonlyArray<readonly [string, string]> = [
  ['Number', '1.50'],
  ['Number', '007'],
  ['Number', '+1'],
  ['Number', '1e3'],
  ['Number', '7'],
  ['List<Number>', '5,1.50'],
  ['List<Number>', '5,007'],
];
const WRAPS: Record<string, (node: unknown) => unknown> = {
  bare: (node) => node,
  'Fn::If': (node) => ({ 'Fn::If': ['Yes', node, 'other'] }),
  'Fn::Select over a literal list': (node) => ({ 'Fn::Select': [1, ['x', node]] }),
  'Fn::Select over a list an Fn::If takes': (node) => ({
    'Fn::Select': ['0', { 'Fn::If': ['Yes', [node], ['z']] }],
  }),
  'Fn::Select past a dropped AWS::NoValue': (node) => ({
    'Fn::Select': [1, [{ 'Fn::If': ['Yes', { Ref: 'AWS::NoValue' }, 'n'] }, 'x', node]],
  }),
  'Fn::FindInMap default': (node) => ({
    'Fn::FindInMap': ['M', 'a', 'none', { DefaultValue: node }],
  }),
  'Fn::Select at a mapped index': (node) => ({
    'Fn::Select': [{ 'Fn::FindInMap': ['M', 'a', 'one'] }, ['x', node]],
  }),
  'Fn::Select at a String parameter index': (node) => ({
    'Fn::Select': [{ Ref: 'One' }, ['x', node]],
  }),
  'Fn::Sub': (node) => ({ 'Fn::Sub': ['${V}', { V: node }] }),
  'Fn::Join': (node) => ({ 'Fn::Join': ['', [node]] }),
};
const LEVELS = ['the stack', 'a child, read by its parent'] as const;

const readOf = (type: string): unknown =>
  type === 'Number' ? { Ref: 'P' } : { 'Fn::Select': [1, { Ref: 'P' }] };
const textOf = (type: string, given: string): string =>
  type === 'Number' ? given : given.split(',')[1]!;

const QUEUE = { Type: 'AWS::SQS::Queue', Properties: { DelaySeconds: 1 } };

function templateOf(w: World, level: (typeof LEVELS)[number], type: string, given: string, value: unknown): Bag {
  const own = {
    Parameters: { P: { Type: type, Default: given }, One: { Type: 'String', Default: '1' } },
    Mappings: { M: { a: { one: 1 } } },
    Conditions: { Yes: { 'Fn::Equals': ['a', 'a'] } },
    Resources: { Q: QUEUE },
    Outputs: { O: { Value: value } },
  };
  if (level === 'the stack') {
    return { ...own, Outputs: { O: { Value: value, Export: { Name: 'exported' } } } };
  }
  return {
    Resources: { C: w.nested(own) },
    Outputs: { O: { Value: { 'Fn::GetAtt': ['C', 'Outputs.O'] } } },
  };
}

/** Every output change of a `cdkd diff --json` document, nested stacks included. */
function outputRows(json: string): unknown[] {
  const rows: unknown[] = [];
  JSON.parse(json, (key, value: unknown) => {
    if (key === 'outputChanges') rows.push(...(value as unknown[]));
    return value;
  });
  return rows;
}

/** Another stack imports the export `name` of `R`. */
function importedBy(w: World, name = 'exported'): void {
  w.states.set('Consumer', {
    ...w.states.get('R')!,
    stackName: 'Consumer',
    resources: {},
    outputs: {},
    exportNames: [],
    imports: [{ sourceStack: 'R', sourceRegion: REGION, exportName: name }],
  } as never);
}

const outputsOf = (w: World): Bag => w.states.get('R')!.outputs as Bag;

beforeEach(resetDoubles);

describe.each(
  SPELLINGS.flatMap(([type, given]) =>
    Object.keys(WRAPS).flatMap((wrap) =>
      LEVELS.map((level) => [`${type} ${given}, ${wrap}, ${level}`, { type, given, wrap, level }] as const)
    )
  )
)('%s', (_name, { type, given, wrap, level }) => {
  it('publishes the given text, and the next diff and deploy change nothing', async () => {
    const w = new World();
    const template = templateOf(w, level, type, given, WRAPS[wrap]!(readOf(type)));
    expect(await w.deploy(template)).toBeUndefined();
    expect(String(outputsOf(w)['O'])).toBe(textOf(type, given));
    if (level === 'the stack') expect(String(outputsOf(w)['exported'])).toBe(textOf(type, given));
    const before = structuredClone(outputsOf(w));
    expect(outputRows((await w.diff(template)).json)).toEqual([]);
    importedBy(w);
    const approveDeployment = vi.fn(async () => undefined);
    expect(await w.deploy(template, { requireApproval: 'any-change', approveDeployment })).toBeUndefined();
    expect(approveDeployment).not.toHaveBeenCalled();
    expect(w.sent).toEqual([]);
    expect(outputsOf(w)).toEqual(before);
  });
});

it('a canonical item of a respelled list stays as recorded, so its export does not change', async () => {
  const w = new World();
  const template = (ports: string) => ({
    Parameters: { P: { Type: 'List<Number>', Default: ports } },
    Resources: { Q: QUEUE },
    Outputs: { O: { Value: { 'Fn::Select': [0, { Ref: 'P' }] }, Export: { Name: 'exported' } } },
  });
  expect(await w.deploy(template('5,7'))).toBeUndefined();
  importedBy(w);
  expect(await w.deploy(template('5,007'))).toBeUndefined();
});

describe('an export name that reads a Number parameter', () => {
  it.each([
    ['007', '007'],
    ['7', '7'],
  ])('%s is exported as %s', async (given, name) => {
    const w = new World();
    const template = {
      Parameters: { P: { Type: 'Number', Default: given } },
      Resources: { Q: QUEUE },
      Outputs: { O: { Value: 'v', Export: { Name: { Ref: 'P' } } } },
    };
    expect(await w.deploy(template)).toBeUndefined();
    expect(outputsOf(w)).toEqual({ O: 'v', [name]: 'v' });
    expect(w.states.get('R')!.exportNames).toEqual([name]);
    expect(outputRows((await w.diff(template)).json)).toEqual([]);
    importedBy(w, name);
    expect(await w.deploy(template)).toBeUndefined();
    expect(outputsOf(w)).toEqual({ O: 'v', [name]: 'v' });
  });
});

describe('over a record an earlier cdkd wrote with the number', () => {
  const template = {
    Parameters: { P: { Type: 'Number', Default: '15.10' } },
    Resources: { Q: QUEUE },
    Outputs: { O: { Value: { Ref: 'P' }, Export: { Name: 'exported' } } },
  };
  const upgraded = async (): Promise<World> => {
    const w = new World();
    expect(await w.deploy(template)).toBeUndefined();
    const state = w.states.get('R')!;
    w.states.set('R', { ...state, outputs: { O: 15.1, exported: 15.1 } as never });
    return w;
  };

  it('diff shows the move and the deploy takes the text, touching no resource', async () => {
    const w = await upgraded();
    expect(outputRows((await w.diff(template)).json)).not.toEqual([]);
    expect(await w.deploy(template)).toBeUndefined();
    expect(outputsOf(w)).toEqual({ O: '15.10', exported: '15.10' });
    expect(w.sent).toEqual([]);
  });

  it('refuses the move while another stack imports it, saying why, until the parameter is the number', async () => {
    const w = await upgraded();
    importedBy(w);
    expect(await w.deploy(template)).toMatchObject({ code: 'EXPORT_IN_USE' });
    expect(logged.warn.join('\n')).toMatch(/output O differs from the published value only by/);
    expect(outputsOf(w)).toEqual({ O: 15.1, exported: 15.1 });
    const asPublished = { ...template, Parameters: { P: { Type: 'Number', Default: '15.1' } } };
    expect(await w.deploy(asPublished)).toBeUndefined();
    expect(outputsOf(w)).toEqual({ O: 15.1, exported: 15.1 });
  });
});

describe('over a nested record an earlier cdkd wrote with the number', () => {
  const child = {
    Parameters: { P: { Type: 'Number', Default: '15.10' } },
    Resources: { Q: QUEUE },
    Outputs: { O: { Value: { Ref: 'P' } } },
  };
  const upgraded = async (passed: unknown, reader: Bag): Promise<{ w: World; template: Bag }> => {
    const w = new World();
    const template = {
      Parameters: { S: { Type: 'String', Default: '15.10' } },
      Resources: {
        C:
          passed === undefined
            ? w.nested(child)
            : w.nested(
                { ...child, Parameters: { P: { Type: 'Number' } } },
                { P: passed }
              ),
        ...reader,
      },
      Outputs: { O: { Value: { 'Fn::GetAtt': ['C', 'Outputs.O'] } } },
    };
    expect(await w.deploy(template)).toBeUndefined();
    const earlier = (node: unknown): unknown =>
      JSON.parse(
        JSON.stringify(node)
          .replaceAll(/"(O|Outputs\.O)":"15\.10"/g, '"$1":15.1')
          .replaceAll('v15.10', 'v15.1')
      );
    for (const [name, state] of w.states) w.states.set(name, earlier(state) as never);
    for (const [id, live] of w.live) w.live.set(id, earlier(live) as Bag);
    return { w, template };
  };

  let ordinaryReads = 0;
  it('reads the child record of a canonical number', async () => {
    const w = new World();
    const canonical = { ...child, Parameters: { P: { Type: 'Number', Default: '15' } } };
    const template = { Resources: { C: w.nested(canonical) } };
    expect(await w.deploy(template)).toBeUndefined();
    const getState = vi.spyOn(w.backend, 'getState');
    expect(await w.deploy(template)).toBeUndefined();
    ordinaryReads = getState.mock.calls.filter(([name]) => name === 'R~C').length;
  });

  it('the deploy runs the child once, and then diff and deploy change nothing', async () => {
    const { w, template } = await upgraded(undefined, {});
    expect((await w.diff(template)).changed).toEqual(['R/C']);
    expect(await w.deploy(template)).toBeUndefined();
    expect(outputsOf(w)).toEqual({ O: '15.10' });
    expect(w.states.get('R~C')!.outputs).toEqual({ O: '15.10' });
    const getState = vi.spyOn(w.backend, 'getState');
    expect(await w.deploy(template)).toBeUndefined();
    expect(getState.mock.calls.filter(([name]) => name === 'R~C')).toHaveLength(ordinaryReads);
    const after = await w.diff(template);
    expect(after.changed).toEqual([]);
    expect(outputRows(after.json)).toEqual([]);
  });

  const joined = { 'Fn::Join': ['', ['v', { 'Fn::GetAtt': ['C', 'Outputs.O'] }]] };
  it.each([
    ['its own default', undefined, joined],
    ['a String the parent passes', { Ref: 'S' }, joined],
    ['its own default, read by Fn::Sub', undefined, { 'Fn::Sub': 'v${C.Outputs.O}' }],
  ])('refuses to replace a parent resource over the spelling of %s', async (_what, passed, read) => {
    const { w, template } = await upgraded(passed, {
      L: {
        Type: 'AWS::AutoScaling::LaunchConfiguration',
        Properties: {
          ImageId: 'ami-1',
          UserData: read,
        },
      },
    });
    const outcome = await w.deploy(template);
    const messages: string[] = [];
    for (let e = outcome as Error | undefined; e; e = e.cause as Error | undefined) messages.push(e.message);
    expect(messages.join('\n')).toMatch(
      /cdkd refuses to replace L: UserData differs.*This resource was not changed/
    );
    expect(w.sent.filter((s) => s.id === 'L')).toEqual([]);
  });
});

it('replaces for an edit that matches the spelling of a Number no output of the child reads', async () => {
  const w = new World();
  const template = (tail: string) => ({
    Resources: {
      C: w.nested({
        Parameters: { P: { Type: 'Number', Default: '007' } },
        Resources: { Q: QUEUE },
        Outputs: { O: { Value: 'v' } },
      }),
      L: {
        Type: 'AWS::AutoScaling::LaunchConfiguration',
        Properties: {
          ImageId: 'ami-1',
          UserData: { 'Fn::Join': ['', [{ 'Fn::GetAtt': ['C', 'Outputs.O'] }, tail]] },
        },
      },
    },
  });
  expect(await w.deploy(template('7'))).toBeUndefined();
  expect(await w.deploy(template('007'))).toBeUndefined();
  expect(w.sent.filter((s) => s.id === 'L').map((s) => s.op)).toContain('create');
});

it('leaves a nested stack alone whose export name may read a NoEcho Number parameter', async () => {
  const w = new World();
  const template = {
    Resources: {
      C: w.nested({
        Parameters: { P: { Type: 'Number', NoEcho: true, Default: '007' } },
        Conditions: {
          Prod: { 'Fn::Equals': ['{{resolve:ssm:/app/env}}', '{{resolve:ssm:/app/env}}'] },
        },
        Resources: { Q: QUEUE },
        Outputs: {
          O: { Value: 'v', Export: { Name: { 'Fn::If': ['Prod', { Ref: 'P' }, 'other'] } } },
        },
      }),
    },
  };
  expect(await w.deploy(template)).toBeUndefined();
  expect((await w.diff(template)).changed).toEqual([]);
});

it('a mapping that has the key after one that did not is read from the mapping', async () => {
  const resolver = new IntrinsicFunctionResolver('us-east-1');
  const lookup = { 'Fn::FindInMap': ['M', 'a', { Ref: 'K' }, { DefaultValue: { Ref: 'P' } }] };
  const resolve = (key: string) =>
    resolver.resolve(lookup, {
      template: { Mappings: { M: { a: { one: 7 } } }, Resources: {} },
      resources: {},
      parameters: { K: key, P: 7 },
      givenNumberTexts: new Map([['P', '007']]),
      publishes: true,
    } as never);
  expect(await resolve('none')).toBe('007');
  expect(await resolve('one')).toBe(7);
});

it.each(['7', '007'])(
  'runs a nested stack once to publish the export an earlier cdkd dropped (%s)',
  async (name) => {
    const w = new World();
    const template = {
      Resources: {
        C: w.nested({
          Parameters: { P: { Type: 'Number', Default: name } },
          Resources: { Q: QUEUE },
          Outputs: { O: { Value: 'v', Export: { Name: { Ref: 'P' } } } },
        }),
      },
    };
    expect(await w.deploy(template)).toBeUndefined();
    const child = w.states.get('R~C')!;
    w.states.set('R~C', { ...child, outputs: { O: 'v' }, exportNames: [] } as never);
    expect((await w.diff(template)).changed).toEqual(['R/C']);
    expect(await w.deploy(template)).toBeUndefined();
    expect(w.states.get('R~C')!.exportNames).toEqual([name]);
    const after = await w.diff(template);
    expect(after.changed).toEqual([]);
    expect(outputRows(after.json)).toEqual([]);
  }
);

it('leaves a nested stack alone whose Number names an export another output takes', async () => {
  const w = new World();
  const template = {
    Resources: {
      C: w.nested({
        Parameters: { P: { Type: 'Number', Default: '7' } },
        Resources: { Q: QUEUE },
        Outputs: { O: { Value: 'v', Export: { Name: { Ref: 'P' } } }, '7': { Value: 'w' } },
      }),
    },
  };
  expect(await w.deploy(template)).toBeUndefined();
  expect((await w.diff(template)).changed).toEqual([]);
});

it.each([
  ['a masked Number', { P: { Type: 'Number' } }, {}, { Ref: 'P' }, { P: { Ref: 'Hidden' } }],
  [
    'a hidden condition',
    { P: { Type: 'Number', Default: '7' }, H: { Type: 'String' } },
    { C: { 'Fn::Equals': [{ Ref: 'H' }, '80801'] } },
    { 'Fn::If': ['C', 'lit', { Ref: 'P' }] },
    { H: { Ref: 'Hidden' } },
  ],
])('leaves a nested stack alone whose export name depends on %s', async (_what, Parameters, Conditions, Name, passed) => {
  const w = new World();
  const template = {
    Parameters: { Hidden: { Type: 'String', NoEcho: true, Default: '80801' } },
    Resources: {
      C: w.nested(
        {
          Parameters,
          Conditions,
          Resources: { Q: QUEUE },
          Outputs: { O: { Value: 'v', Export: { Name } } },
        },
        passed
      ),
    },
  };
  expect(await w.deploy(template)).toBeUndefined();
  expect((await w.diff(template)).changed).toEqual([]);
});

it.each([
  ['an output of its own child', { Value: { 'Fn::GetAtt': ['G', 'Outputs.O'] } }],
  ['an export name that is text', { Value: 'v', Export: { Name: { 'Fn::Sub': 'x-${P}' } } }],
])('reads the child record no more often for a canonical Number beside %s', async (_what, output) => {
  const readsWith = async (Parameters: Bag): Promise<number> => {
    const w = new World();
    const template = {
      Resources: {
        C: w.nested({
          Parameters,
          Resources: {
            Q: QUEUE,
            G: w.nested({ Resources: { Q: QUEUE }, Outputs: { O: { Value: 'v' } } }),
          },
          Outputs: { M: output },
        }),
      },
    };
    expect(await w.deploy(template)).toBeUndefined();
    const getState = vi.spyOn(w.backend, 'getState');
    expect(await w.deploy(template)).toBeUndefined();
    return getState.mock.calls.length;
  };
  expect(await readsWith({ P: { Type: 'Number', Default: '7' } })).toBe(
    await readsWith({ P: { Type: 'String', Default: '7' } })
  );
});

it('runs a nested stack once whose export name was built from the number', async () => {
  const w = new World();
  const template = {
    Resources: {
      C: w.nested({
        Parameters: {
          Versions: { Type: 'List<Number>', Default: '15.10,14.20' },
          Idx: { Type: 'String', Default: '0' },
        },
        Resources: { Q: QUEUE },
        Outputs: {
          O: {
            Value: 'v',
            Export: {
              Name: {
                'Fn::Join': ['', ['x-', { 'Fn::Select': [{ Ref: 'Idx' }, { Ref: 'Versions' }] }]],
              },
            },
          },
        },
      }),
    },
  };
  expect(await w.deploy(template)).toBeUndefined();
  const record = w.states.get('R~C')!;
  w.states.set('R~C', { ...record, outputs: { O: 'v', 'x-15.1': 'v' }, exportNames: ['x-15.1'] } as never);
  expect(await w.deploy(template)).toBeUndefined();
  expect(w.states.get('R~C')!.exportNames).toEqual(['x-15.10']);
  expect((await w.diff(template)).changed).toEqual([]);
});

it('reads the nested templates for a nested stack only where it is passed an output', () => {
  const spellings = {
    readers: new Set<string>(),
    own: new Map([['007', '7']]),
    get respellings(): ReadonlyMap<string, string> {
      return new Map([['15.10', '15.1']]);
    },
  };
  const passed = (P: unknown) => {
    const bag = {};
    passNumberRespellings(bag, spellings, { P });
    return numberRespellingsHandedTo(bag);
  };
  expect(passed({ Ref: 'X' })).toEqual(new Map([['007', '7']]));
  expect(passed({ 'Fn::GetAtt': ['C', 'Outputs.O'] })).toEqual(new Map([['15.10', '15.1']]));
});

it('a parameter passed AWS::NoValue may hold its default', () => {
  const template = { Parameters: { P: { Type: 'Number', Default: '15.10' } } } as never;
  const P = { 'Fn::If': ['Prod', { Ref: 'AWS::NoValue' }, '14.2'] };
  expect(givenParameterTexts(template, { P }).get('P')).toEqual({
    texts: ['14.2', '15.10'],
    open: false,
  });
});

it('a text an Fn::If passes is open only where an arm is', () => {
  const given = (arm: unknown) =>
    givenParameterTexts({ Parameters: { P: { Type: 'Number' } } } as never, {
      P: { 'Fn::If': ['Prod', 443, arm] },
    }).get('P');
  expect(given('8443')).toEqual({ texts: ['443', '8443'], open: false });
  expect(given({ 'Fn::GetAtt': ['R', 'Port'] })?.open).toBe(true);
});

describe('withChildSpellings', () => {
  const grandchild = {
    Parameters: { P: { Type: 'Number' } },
    Resources: {},
    Outputs: { O: { Value: { Ref: 'P' } } },
  };
  const child = {
    Parameters: { S: { Type: 'String', Default: '007' }, N: { Type: 'Number', Default: '1.50' } },
    Resources: {
      G: { Type: 'AWS::CloudFormation::Stack', Properties: { Parameters: { P: { Ref: 'S' } } } },
    },
    Outputs: {
      O: { Value: { 'Fn::GetAtt': ['G', 'Outputs.O'] } },
      Other: { Value: { Ref: 'N' } },
    },
  };
  const spellingsRead = (reader: unknown, passed: unknown = { Ref: 'S' }) =>
    withChildSpellings(
      NO_NUMBER_SPELLINGS,
      {
        Resources: {
          C: { Type: 'AWS::CloudFormation::Stack', Properties: {} },
          L: { Type: 'AWS::AutoScaling::LaunchConfiguration', Properties: { UserData: reader } },
        },
      } as never,
      () =>
        ({
          identity: 'c',
          template: {
            ...child,
            Resources: {
              G: {
                Type: 'AWS::CloudFormation::Stack',
                Properties: { Parameters: { P: passed } },
              },
            },
          },
          childTemplate: () => ({
            identity: 'g',
            template: grandchild,
            childTemplate: () => undefined,
          }),
        }) as never,
      {}
    ).respellings;

  it('takes every text an Fn::If may pass down', () => {
    const passed = { 'Fn::If': ['Prod', { Ref: 'S' }, '14.20'] };
    expect(spellingsRead({ 'Fn::GetAtt': ['C', 'Outputs.O'] }, passed)).toEqual(
      new Map([
        ['007', '7'],
        ['14.20', '14.2'],
      ])
    );
  });

  it('follows a text passed down by Ref, and only through the output that is read', () => {
    expect(spellingsRead({ 'Fn::GetAtt': ['C', 'Outputs.O'] })).toEqual(new Map([['007', '7']]));
    expect(spellingsRead({ 'Fn::Sub': '${C.Outputs.Other}' })).toEqual(
      new Map([['1.50', '1.5']])
    );
  });
});

describe('an importer that names the export by a Number parameter', () => {
  it.each(['007', '7'])('reads the export %s', async (name) => {
    const w = new World();
    w.states.set('Producer', {
      version: 19,
      stackName: 'Producer',
      region: REGION,
      resources: {},
      outputs: { O: 'v', [name]: 'v' },
      exportNames: [name],
      lastModified: 0,
    } as never);
    const template = {
      Parameters: { P: { Type: 'Number', Default: name } },
      Resources: { Q: QUEUE },
      Outputs: { Read: { Value: { 'Fn::ImportValue': { Ref: 'P' } } } },
    };
    expect(await w.deploy(template)).toBeUndefined();
    expect(outputsOf(w)).toEqual({ Read: 'v' });
  });
});

it('refuses to move an imported export under the name of a NoEcho Number parameter', async () => {
  const w = new World();
  const template = (name: unknown) => ({
    ...(typeof name !== 'string' && {
      Parameters: { P: { Type: 'Number', NoEcho: true, Default: '7' } },
    }),
    Resources: { Q: QUEUE },
    Outputs: { O: { Value: 'v', Export: { Name: name } } },
  });
  expect(await w.deploy(template('7'))).toBeUndefined();
  importedBy(w, '7');
  expect(await w.deploy(template({ Ref: 'P' }))).toMatchObject({ code: 'EXPORT_IN_USE' });
});

describe('resolvedExportNames', () => {
  it('previews an export that a canonical Number parameter names', async () => {
    const template = { Outputs: { O: { Value: 'v', Export: { Name: { Ref: 'P' } } } } } as never;
    expect(await resolvedExportNames(template, async () => 7)).toEqual(new Map([['O', '7']]));
  });
});

describe('a deploy whose every change is allowed', () => {
  it('asks no approval for an output that reads a Number parameter', async () => {
    const w = new World();
    const template = (delay: number) => ({
      Parameters: { P: { Type: 'Number', Default: '15.10' } },
      Resources: { Q: { Type: 'AWS::SQS::Queue', Properties: { DelaySeconds: delay } } },
      Outputs: { O: { Value: { Ref: 'P' }, Export: { Name: { Ref: 'P' } } } },
    });
    expect(await w.deploy(template(1))).toBeUndefined();
    const approveDeployment = vi.fn(async () => true);
    const allowChange = new ChangeAllowance(['AWS::SQS::Queue']);
    expect(
      await w.deploy(template(2), { requireApproval: 'any-change', approveDeployment, allowChange })
    ).toBeUndefined();
    expect(w.sent.map((s) => s.op)).toEqual(['update']);
    expect(approveDeployment).not.toHaveBeenCalled();
  });
});

describe('an export compared after an update', () => {
  it('a Number parameter beside a changed attribute still equals what was published', async () => {
    const w = new World();
    const template = (delay: number) => ({
      Parameters: { P: { Type: 'Number', Default: '15.10' } },
      Resources: {
        Q: { Type: 'Custom::Thing', Properties: { ServiceToken: 'arn:aws:lambda:us-east-1:123456789012:function:h', Delay: delay } },
      },
      Outputs: {
        O: {
          Value: { 'Fn::Select': [1, [{ Ref: 'Q' }, { Ref: 'P' }]] },
          Export: { Name: 'exported' },
        },
      },
    });
    expect(await w.deploy(template(1))).toBeUndefined();
    importedBy(w);
    expect(await w.deploy(template(2))).toBeUndefined();
    expect(outputsOf(w)['exported']).toBe('15.10');
  });
});

describe('numberSpellingExportHint', () => {
  const hint = (published: unknown, now: unknown, refused = ['exported']) =>
    numberSpellingExportHint({
      stackName: 'R',
      outputs: { O: { Value: { Ref: 'P' }, Export: { Name: 'exported' } } } as never,
      published: { exported: published },
      refusedExports: new Set(refused),
      resolve: async () => now,
      spellings: numberSpellingsOf(new Map([['P', '15.10']]), undefined, ['P']),
    });

  it('names the output whose only move is the spelling', async () => {
    expect(await hint(15.1, '15.10')).toMatch(/^R: output O differs from the published value only by/);
  });
  it('says nothing of a real move, or of an export not refused', async () => {
    expect(await hint(15.2, '15.10')).toBeUndefined();
    expect(await hint(15.1, '15.10', ['other'])).toBeUndefined();
  });
});
