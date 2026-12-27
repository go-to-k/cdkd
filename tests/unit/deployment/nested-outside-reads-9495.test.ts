/**
 * CloudFormation reads an outside value of a nested stack's template again on every update, so a
 * child whose own template reads one runs when it moved, its row unchanged, and only then.
 */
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
vi.mock('@aws-sdk/client-ssm', async (actual) =>
  (await import('./_held-reference-doubles.js')).ssmModule(await actual<object>())
);
vi.mock('p-limit', () => ({ default: vi.fn(() => <T>(fn: () => T) => fn()) }));

import { DeployEngine } from '../../../src/deployment/deploy-engine.js';
import { outsideReadsOf } from '../../../src/deployment/nested-outside-reads.js';
import { aws, logged, resetDoubles } from './_held-reference-doubles.js';
import type { Bag } from './_held-reference-harness.js';
import { warnings, World } from './_held-reference-world.js';

const store = new Map<string, string>();
/** The stacks whose engine ran in `run`, the root's left out. */
async function ranBelow(run: () => Promise<unknown>): Promise<string[]> {
  const spy = vi.spyOn(DeployEngine.prototype, 'deploy');
  try {
    expect(await run()).toBeUndefined();
    return spy.mock.calls.map(([stackName]) => stackName).filter((name) => name !== 'R');
  } finally {
    spy.mockRestore();
  }
}
let reads: string[] = [];
const ssm = aws.ssm;
beforeEach(() => {
  resetDoubles();
  store.clear();
  store.set('/feed', 'one');
  reads = [];
  aws.ssm = async (command: { input?: { Name?: string } }) => {
    const name = command.input?.Name ?? '';
    reads.push(name);
    const value = store.get(name);
    if (value === undefined) throw Object.assign(new Error(''), { name: 'ParameterNotFound' });
    return { Parameter: { Value: value, Type: name === '/secure' ? 'SecureString' : 'String', Version: 1 } };
  };
  return () => {
    aws.ssm = ssm;
  };
});

const topic = (DisplayName: unknown, extra: Bag = {}): Bag => ({
  Type: 'AWS::SNS::Topic',
  Properties: { DisplayName },
  ...extra,
});
const REF = '{{resolve:ssm:/feed}}';
const SSM_TYPED = { Type: 'AWS::SSM::Parameter::Value<String>', Default: '/feed' };
const isOne = { 'Fn::Equals': [{ Ref: 'P' }, 'one'] };

/** Each way a child template reads the value; `T` shows `shown(value)`. */
const READS: Record<string, { child: Bag; passed?: Bag; shown?: (value: string) => string }> = {
  'an inline reference': { child: { Resources: { T: topic(REF) } } },
  'an SSM-typed parameter with its own Default': {
    child: { Parameters: { P: SSM_TYPED }, Resources: { T: topic({ Ref: 'P' }) } },
  },
  'a reference beside a value the parent passes': {
    child: {
      Parameters: { S: { Type: 'String' } },
      Resources: { T: topic({ 'Fn::Sub': `\${S}-${REF}` }) },
    },
    passed: { S: 'own' },
    shown: (value) => `own-${value}`,
  },
  'a reference assembled by Fn::Sub': {
    child: {
      Parameters: { S: { Type: 'String' } },
      Resources: { T: topic({ 'Fn::Sub': '{{resolve:ssm:${S}}}' }) },
    },
    passed: { S: '/feed' },
  },
  'a reference in a plain parameter Default': {
    child: {
      Parameters: { D: { Type: 'String', Default: REF } },
      Resources: { T: topic({ Ref: 'D' }) },
    },
  },
  'a reference in a mapping': {
    child: {
      Mappings: { M: { a: { b: REF } } },
      Resources: { T: topic({ 'Fn::FindInMap': ['M', 'a', 'b'] }) },
    },
  },
  'a condition that picks a property branch': {
    child: {
      Parameters: { P: SSM_TYPED },
      Conditions: { IsOne: isOne },
      Resources: { T: topic({ 'Fn::If': ['IsOne', 'yes', 'no'] }) },
    },
    shown: (value) => (value === 'one' ? 'yes' : 'no'),
  },
  'a value beside AWS::StackName': {
    child: { Resources: { T: topic({ 'Fn::Sub': `\${AWS::StackName}|${REF}` }) } },
    shown: (value) => `*|${value}`,
  },
};

const DEPTHS: Record<string, (w: World, child: Bag, passed?: Bag) => Bag> = {
  child: (w, child, passed) => ({ Resources: { C: w.nested(child, passed) } }),
  grandchild: (w, child, passed) => ({
    Resources: { C: w.nested({ Resources: { D: w.nested(child, passed) } }) },
  }),
};
const display = (w: World, id = 'T'): string => String(w.live.get(id)?.['DisplayName']);
const matches = (actual: string, expected: string): boolean =>
  expected.startsWith('*') ? actual.endsWith(expected.slice(1)) : actual === expected;

describe.each(Object.keys(DEPTHS))('read in a %s', (depth) => {
  it.each(Object.keys(READS))('%s: sent once it moved, and quiet before and after', async (read) => {
    const { child, passed, shown = (v: string) => v } = READS[read]!;
    const w = new World();
    const template = DEPTHS[depth]!(w, child, passed);
    const stack = depth === 'child' ? 'R~C' : 'R~C~D';
    expect(await w.deploy(template)).toBeUndefined();
    expect(matches(display(w), shown('one'))).toBe(true);

    expect((await w.diff(template)).changed).toEqual([]);
    expect(await ranBelow(() => w.deploy(template))).toEqual([]);

    store.set('/feed', 'two');
    const preview = await w.diff(template);
    expect(preview.changed).toContain('R/C');
    expect(preview.changed).toContain(`${stack}/T`);
    expect(preview.text).toContain('a value it reads from outside the stack may have changed');
    const row = (JSON.parse(preview.json) as { changes: Bag[] }).changes[0];
    expect(row?.['nestedChildOutsideRead']).toBe(true);
    expect(row).not.toHaveProperty('nestedChildHeal');
    expect(await w.deploy(template)).toBeUndefined();
    expect(matches(display(w), shown('two'))).toBe(true);
    expect(w.sent.map(({ id }) => id)).toEqual(['T']);

    expect((await w.diff(template)).changed).toEqual([]);
    expect(await w.deploy(template)).toBeUndefined();
    expect(w.sent).toEqual([]);
    expect(warnings()).toEqual([]);
  });
});

describe('what else a moved value reaches', () => {
  it('a condition that creates and removes a resource', async () => {
    const w = new World();
    const template = {
      Resources: {
        C: w.nested({
          Parameters: { P: SSM_TYPED },
          Conditions: { IsOne: isOne, Not: { 'Fn::Not': [{ Condition: 'IsOne' }] } },
          Resources: {
            A: topic('a', { Condition: 'IsOne' }),
            B: topic('b', { Condition: 'Not' }),
          },
        }),
      },
    };
    expect(await w.deploy(template)).toBeUndefined();
    expect(Object.keys(w.states.get('R~C')!.resources)).toEqual(['A']);
    store.set('/feed', 'two');
    expect(await w.deploy(template)).toBeUndefined();
    expect(Object.keys(w.states.get('R~C')!.resources)).toEqual(['B']);
    expect((await w.diff(template)).changed).toEqual([]);
  });

  it('an output, and the parent resource that reads it', async () => {
    const w = new World();
    const template = {
      Resources: {
        C: w.nested({ Resources: { U: topic('fixed') }, Outputs: { V: { Value: REF } } }),
        T: topic({ 'Fn::GetAtt': ['C', 'Outputs.V'] }),
      },
    };
    expect(await w.deploy(template)).toBeUndefined();
    expect(display(w)).toBe('one');
    store.set('/feed', 'two');
    expect((await w.diff(template)).changed).toContain('R/T');
    expect(await w.deploy(template)).toBeUndefined();
    expect(display(w)).toBe('two');
    expect((await w.diff(template)).changed).toEqual([]);
  });

  it('a condition that publishes an output', async () => {
    const w = new World();
    const template = {
      Resources: {
        C: w.nested({
          Parameters: { P: SSM_TYPED },
          Conditions: { IsOne: isOne },
          Resources: { U: topic('u') },
          Outputs: { V: { Condition: 'IsOne', Value: 'fixed' } },
        }),
      },
    };
    expect(await w.deploy(template)).toBeUndefined();
    expect(w.states.get('R~C')!.outputs).toEqual({ V: 'fixed' });
    expect((await w.diff(template)).changed).toEqual([]);
    store.set('/feed', 'two');
    expect((await w.diff(template)).changed).toContain('R/C');
    expect(await w.deploy(template)).toBeUndefined();
    expect(w.states.get('R~C')!.outputs).toEqual({});
  });

  it('a value that can no longer be read stops the deploy, as at the top level', async () => {
    const w = new World();
    const template = { Resources: { C: w.nested(READS['an inline reference']!.child) } };
    expect(await w.deploy(template)).toBeUndefined();
    store.clear();
    expect(await w.deploy(template)).toBeInstanceOf(Error);
  });
});

describe("another stack's value", () => {
  const produce = (w: World, value: string): void => {
    w.states.set('Prod', {
      version: 8,
      stackName: 'Prod',
      region: 'us-east-1',
      resources: { X: { physicalId: 'x', resourceType: 'AWS::SNS::Topic', properties: {} } },
      outputs: { V: value, 'prod-v': value },
      lastModified: 1,
    } as never);
  };
  it.each([
    ['Fn::ImportValue', { 'Fn::ImportValue': 'prod-v' }],
    ['Fn::GetStackOutput', { 'Fn::GetStackOutput': { StackName: 'Prod', OutputName: 'V' } }],
  ])('%s: sent once it moved, and quiet before and after', async (_label, node) => {
    const w = new World();
    produce(w, 'one');
    const template = { Resources: { C: w.nested({ Resources: { T: topic(node) } }) } };
    expect(await w.deploy(template)).toBeUndefined();
    expect(display(w)).toBe('one');
    expect((await w.diff(template)).changed).toEqual([]);
    expect(await w.deploy(template)).toBeUndefined();
    expect(w.sent).toEqual([]);
    produce(w, 'two');
    expect((await w.diff(template)).changed).toEqual(['R/C', 'R~C/T']);
    expect(await w.deploy(template)).toBeUndefined();
    expect(display(w)).toBe('two');
    expect(w.states.get('R')!.imports ?? []).toEqual([]);
    expect(w.states.get('R')!.outputReads ?? []).toEqual([]);
    expect((await w.diff(template)).changed).toEqual([]);
  });
});

describe('a value that did not move, beside one the deploy rewrites', () => {
  it.each<[string, Bag, Bag, Bag]>([
    [
      'the text of a Number the parent passes',
      {
        Parameters: { N: { Type: 'Number' } },
        Resources: { T: topic({ 'Fn::Join': ['-', [{ Ref: 'N' }, REF]] }) },
      },
      { N: '1.50' },
      {},
    ],
    [
      'the text of a Number alone, in a branch the value selects',
      {
        Parameters: { N: { Type: 'Number' }, P: SSM_TYPED },
        Conditions: { IsOne: isOne },
        Resources: { T: topic({ 'Fn::If': ['IsOne', { Ref: 'N' }, 'x'] }) },
      },
      { N: '1.50' },
      {},
    ],
    [
      'a tag, under stack tags',
      { Resources: { T: topic('x', { Properties: { Tags: [{ Key: 'feed', Value: REF }] } }) } },
      {},
      { stackTags: { team: 'a' } },
    ],
    [
      'a list, a removed branch and a padded value',
      {
        Parameters: { L: { Type: 'CommaDelimitedList' }, S: { Type: 'String' } },
        Resources: {
          T: {
            Type: 'AWS::SNS::Topic',
            Properties: {
              DisplayName: { 'Fn::Join': ['|', [{ 'Fn::Join': [',', { Ref: 'L' }] }, { Ref: 'S' }, REF]] },
              TopicName: { 'Fn::If': ['No', REF, { Ref: 'AWS::NoValue' }] },
            },
          },
        },
        Conditions: { No: { 'Fn::Equals': ['a', 'b'] } },
      },
      { L: 'a,b', S: ' padded ' },
      {},
    ],
  ])('%s: the child does not run', async (_label, child, passed, options) => {
    const w = new World();
    const template = { Resources: { C: w.nested(child, passed) } };
    expect(await w.deploy(template, options)).toBeUndefined();
    expect((await w.diff(template, options)).changed).toEqual([]);
    expect(await ranBelow(() => w.deploy(template, options))).toEqual([]);
  });
});

describe('a NoEcho value beside the read, which the records hold masked', () => {
  const Top = { Type: 'String', NoEcho: true, Default: 'hidden-top' };
  const given = { S: { Type: 'String', NoEcho: true, AllowedPattern: 'hidden.*' } };
  const own = { S: { Type: 'String', NoEcho: true, Default: 'hidden-default' } };
  const parent = (w: World, child: Bag, passed: boolean): Bag => ({
    Parameters: { Top },
    Resources: { C: w.nested(child, passed ? { S: { Ref: 'Top' } } : undefined) },
  });
  const tags = (...values: unknown[]): Bag => ({
    T: topic('x', {
      Properties: { DisplayName: 'x', Tags: values.map((Value, i) => ({ Key: `k${i}`, Value })) },
    }),
  });
  const joined = { 'Fn::Sub': `\${S}/${REF}` };
  const secretIs = { 'Fn::Equals': [{ Ref: 'S' }, 'hidden-top'] };

  it.each<[string, Bag, boolean]>([
    ['given by the parent', { Parameters: given, Resources: tags({ Ref: 'S' }, REF) }, true],
    ["the child's own Default", { Parameters: own, Resources: tags({ Ref: 'S' }, REF) }, false],
    [
      "a condition on the child's own Default",
      {
        Parameters: own,
        Conditions: { Is: { 'Fn::Equals': [{ Ref: 'S' }, 'hidden-default'] } },
        Resources: { T: topic({ 'Fn::If': ['Is', REF, 'no'] }) },
      },
      false,
    ],
  ])('%s, in another member: listed and run once it moved, and only then', async (_l, child, passed) => {
    const w = new World();
    const template = parent(w, child, passed);
    expect(await w.deploy(template)).toBeUndefined();
    expect((await w.diff(template)).changed).toEqual([]);
    const ran = await ranBelow(() => w.deploy(template));
    expect(w.sent).toEqual([]);
    // A row that passes a NoEcho value runs its child anyway.
    if (!passed) expect(ran).toEqual([]);
    store.set('/feed', 'two');
    expect((await w.diff(template)).changed).toContain('R/C');
    expect(await w.deploy(template)).toBeUndefined();
    expect(JSON.stringify(w.live.get('T'))).toContain('two');
    expect((await w.diff(template)).changed).toEqual([]);
  });

  it.each<[string, Bag, boolean]>([
    ['joined with a given one', { Parameters: given, Resources: tags(joined) }, true],
    ["joined with the child's own Default", { Parameters: own, Resources: tags(joined) }, false],
    [
      'joined in an output',
      { Parameters: own, Resources: { U: topic('u') }, Outputs: { V: { Value: joined } } },
      false,
    ],
    [
      'read under a condition on a given one',
      {
        Parameters: given,
        Conditions: { Is: secretIs },
        Resources: { T: topic(REF, { Condition: 'Is' }) },
      },
      true,
    ],
    [
      'read in a branch a condition on a given one selects',
      {
        Parameters: given,
        Conditions: { Is: secretIs },
        Resources: { T: topic({ 'Fn::If': ['Is', REF, 'no'] }) },
      },
      true,
    ],
  ])('%s: never listed as a change for good, and sent once it moved', async (label, child, passed) => {
    const w = new World();
    const template = parent(w, child, passed);
    expect(await w.deploy(template)).toBeUndefined();
    expect(await w.deploy(template)).toBeUndefined();
    expect(w.sent).toEqual([]);
    const { changed, text } = await w.diff(template);
    expect(changed).toEqual([]);
    if (label !== 'read under a condition on a given one') {
      expect(text).toContain('this diff cannot tell whether it changed');
    }
    store.set('/feed', 'two');
    expect(await w.deploy(template)).toBeUndefined();
    if (label !== 'joined in an output') {
      expect(JSON.stringify(w.live.get('T'))).toContain('two');
    }
    expect(warnings()).toEqual([]);
    w.expectHidden('hidden-top', 'hidden-default');
  });
});

describe('a read the child does not make', () => {
  const never = { 'Fn::Equals': ['a', 'b'] };
  const absent = { 'Fn::ImportValue': 'absent' };
  it.each<[string, Bag, Bag]>([
    ['an import in the other branch', { Conditions: { Use: never }, Resources: { T: topic({ 'Fn::If': ['Use', absent, 'own'] }) } }, {}],
    [
      'an output of another stack in the other branch',
      {
        Conditions: { Use: never },
        Resources: { T: topic({ 'Fn::If': ['Use', { 'Fn::GetStackOutput': { StackName: 'No', OutputName: 'V' } }, 'own'] }) },
      },
      {},
    ],
    [
      "an import in an output's other branch",
      {
        Conditions: { Use: never },
        Resources: { T: topic('own') },
        Outputs: { V: { Value: { 'Fn::If': ['Use', absent, 'own'] } } },
      },
      {},
    ],
    [
      'a branch the text of a Number selects',
      {
        Parameters: { N: { Type: 'Number' } },
        Conditions: { Big: { 'Fn::Equals': [{ Ref: 'N' }, '1.0'] } },
        Resources: { T: topic({ 'Fn::If': ['Big', REF, 'small'] }) },
      },
      { N: '1.0' },
    ],
    [
      'an import in the other branch, joined with a NoEcho value',
      {
        Parameters: { S: { Type: 'String', NoEcho: true, Default: 'hidden-default' } },
        Conditions: { Use: never },
        Resources: { T: topic({ 'Fn::Join': ['-', [{ Ref: 'S' }, { 'Fn::If': ['Use', absent, 'own'] }]] }) },
        Outputs: { V: { Value: { 'Fn::Join': ['-', [{ Ref: 'S' }, { 'Fn::If': ['Use', absent, 'own'] }]] } } },
      },
      {},
    ],
    [
      'metadata shaped like a condition',
      { Resources: { T: topic(REF, { Metadata: { Condition: { toString: 'text' } } }) } },
      {},
    ],
  ])('%s: the child does not run', async (_label, child, passed) => {
    const w = new World();
    const template = { Resources: { C: w.nested(child, passed) } };
    expect(await w.deploy(template)).toBeUndefined();
    expect((await w.diff(template)).changed).toEqual([]);
    expect(await ranBelow(() => w.deploy(template))).toEqual([]);
  });

  it.each(['two', 'V'])('an export name is one it makes, moved to %s', async (next) => {
    const w = new World();
    const template = {
      Resources: {
        C: w.nested({
          Parameters: { P: SSM_TYPED },
          Resources: { U: topic('u') },
          Outputs: { V: { Value: 'fixed', Export: { Name: { Ref: 'P' } } } },
        }),
      },
    };
    expect(await w.deploy(template)).toBeUndefined();
    expect((await w.diff(template)).changed).toEqual([]);
    store.set('/feed', next);
    expect((await w.diff(template)).changed).toContain('R/C');
    expect(await w.deploy(template)).toBeUndefined();
    expect(w.states.get('R~C')!.outputs).toEqual({ V: 'fixed', [next]: 'fixed' });
    expect((await w.diff(template)).changed).toEqual([]);
  });

  it('two exports that swap their names have moved', async () => {
    const w = new World();
    const named = (Value: string, key: string): Bag => ({ Value, Export: { Name: { Ref: key } } });
    store.set('/x', 'X').set('/y', 'Y');
    const template = {
      Resources: {
        C: w.nested({
          Parameters: { P: { ...SSM_TYPED, Default: '/x' }, Q: { ...SSM_TYPED, Default: '/y' } },
          Resources: { U: topic('u') },
          Outputs: { A: named('red', 'P'), B: named('blue', 'Q') },
        }),
      },
    };
    expect(await w.deploy(template)).toBeUndefined();
    expect((await w.diff(template)).changed).toEqual([]);
    store.set('/x', 'Y').set('/y', 'X');
    expect((await w.diff(template)).changed).toContain('R/C');
    expect(await w.deploy(template)).toBeUndefined();
    expect(w.states.get('R~C')!.outputs).toEqual({ A: 'red', B: 'blue', X: 'blue', Y: 'red' });
  });

  it('an export name behind a condition over a secret reference is not judged', async () => {
    const w = new World();
    const secret = '{{resolve:secretsmanager:s:SecretString:short}}';
    store.set('/x', 'X');
    const template = {
      Resources: {
        C: w.nested({
          Parameters: { P: { ...SSM_TYPED, Default: '/x' } },
          Conditions: { Use: { 'Fn::Equals': [secret, 'q7'] } },
          Resources: { U: topic('u') },
          Outputs: {
            A: { Value: 'red', Export: { Name: { 'Fn::If': ['Use', { Ref: 'P' }, 'X'] } } },
          },
        }),
      },
    };
    expect(await w.deploy(template)).toBeUndefined();
    store.set('/x', 'Y');
    expect(await ranBelow(() => w.deploy(template))).toEqual(['R~C']);
    expect(w.states.get('R~C')!.outputs).toEqual({ A: 'red', Y: 'red' });
  });

  it('a read behind a condition over a secret reference runs the child', async () => {
    const w = new World();
    const secret = '{{resolve:secretsmanager:s:SecretString:short}}';
    const template = {
      Resources: {
        C: w.nested({
          Conditions: { Use: { 'Fn::Equals': [secret, 'q7'] } },
          Resources: { T: topic({ 'Fn::If': ['Use', REF, 'off'] }) },
        }),
      },
    };
    expect(await w.deploy(template)).toBeUndefined();
    expect(display(w)).toBe('one');
    store.set('/feed', 'two');
    expect(await ranBelow(() => w.deploy(template))).toEqual(['R~C']);
    expect(display(w)).toBe('two');
  });
});

describe('a value the records hide, which the check cannot judge', () => {
  const Top = { Type: 'String', NoEcho: true, Default: 'hidden-top' };
  const S = { Type: 'String', NoEcho: true };
  const cannotTell = (row: string): RegExp =>
    new RegExp(`Nested stack ${row}: .*this diff cannot tell whether it changed`);
  const passing = (w: World, child: Bag): Bag => ({
    Parameters: { Top },
    Resources: { C: w.nested(child, { S: { Ref: 'Top' } }) },
  });
  const both = {
    'Fn::And': [{ 'Fn::Equals': [{ Ref: 'S' }, 'hidden-top'] }, isOne],
  };
  const secretIs = { 'Fn::Equals': [{ Ref: 'S' }, 'hidden-top'] };
  const under = { Parameters: { S, P: SSM_TYPED }, Conditions: { Is: both } };

  it.each<[string, Bag]>([
    ['a resource', { ...under, Resources: { U: topic('u'), T: topic('t', { Condition: 'Is' }) } }],
    [
      'an output',
      {
        ...under,
        Resources: { U: topic('u') },
        Outputs: { V: { Condition: 'Is', Value: 'fixed' } },
      },
    ],
    [
      'the branch of an output',
      {
        Parameters: { S },
        Conditions: { Is: secretIs },
        Resources: { U: topic('u') },
        Outputs: { V: { Value: { 'Fn::If': ['Is', REF, 'no'] } } },
      },
    ],
  ])('a condition on a masked value decides %s: named, not listed', async (_label, child) => {
    const w = new World();
    const template = passing(w, child);
    expect(await w.deploy(template)).toBeUndefined();
    const { changed, text } = await w.diff(template);
    expect(changed).toEqual([]);
    expect(text).toMatch(cannotTell('C'));
  });

  it('a grandchild that joins the read with a masked value: its parent row is named too', async () => {
    const w = new World();
    const leaf = {
      Parameters: { S: { ...S, Default: 'hidden-default' } },
      Resources: { T: topic({ 'Fn::Sub': `\${S}/${REF}` }) },
    };
    const template = { Resources: { C: w.nested({ Resources: { D: w.nested(leaf) } }) } };
    expect(await w.deploy(template)).toBeUndefined();
    const { changed, text } = await w.diff(template);
    expect(changed).toEqual([]);
    expect(text).toMatch(cannotTell('C'));
    store.set('/feed', 'two');
    expect(await ranBelow(() => w.deploy(template))).toEqual(['R~C', 'R~C~D']);
    expect(display(w)).toBe('hidden-default/two');
  });

  const produce = (w: World, value: string): void => {
    w.states.set('Prod', {
      version: 8,
      stackName: 'Prod',
      region: 'us-east-1',
      resources: { X: { physicalId: 'x', resourceType: 'AWS::SNS::Topic', properties: {} } },
      outputs: { V: value, 'prod-v': value },
      lastModified: 1,
    } as never);
  };
  const imported = { 'Fn::ImportValue': 'prod-v' };
  const output = { 'Fn::GetStackOutput': { StackName: 'Prod', OutputName: 'V' } };
  it.each<[string, Bag]>([
    ['an import in a property', { Resources: { T: topic(imported) } }],
    ['an output of another stack in a property', { Resources: { T: topic(output) } }],
    [
      'an import in an output',
      { Resources: { U: topic('u') }, Outputs: { V: { Value: imported } } },
    ],
  ])('%s whose producer records it masked: named, not listed', async (_label, child) => {
    const w = new World();
    produce(w, 'one');
    const template = { Resources: { C: w.nested(child) } };
    expect(await w.deploy(template)).toBeUndefined();
    produce(w, '***');
    const { changed, text } = await w.diff(template);
    expect(changed).not.toContain('R/C');
    expect(text).toMatch(cannotTell('C'));
  });

  it.each([true, false])('a comparison that fails, a masked value passed: %s', async (masked) => {
    const w = new World();
    produce(w, 'one');
    const child = { Parameters: { S }, Resources: { T: topic(imported) } };
    const template = masked
      ? passing(w, child)
      : { Resources: { C: w.nested({ Resources: child.Resources }) } };
    expect(await w.deploy(template)).toBeUndefined();
    w.states.delete('Prod');
    const { changed, text } = await w.diff(template);
    expect(changed.includes('R/C')).toBe(!masked);
    expect(cannotTell('C').test(text)).toBe(masked);
  });
});

describe('a condition over a secret reference, which the check does not evaluate', () => {
  const secret = '{{resolve:secretsmanager:s:SecretString:short}}';
  const inline = { 'Fn::Equals': [secret, 'q7'] };
  const given = { Parameters: { S: { Type: 'String' } } };
  const picks = (Conditions: Bag, node: unknown = { 'Fn::If': ['Use', REF, 'off'] }): Bag => ({
    Conditions,
    Resources: { T: topic(node) },
  });
  it.each<[string, Bag, Bag]>([
    [
      'given as a parameter',
      { ...given, ...picks({ Use: { 'Fn::Equals': [{ Ref: 'S' }, 'q7'] } }) },
      { S: secret },
    ],
    [
      'given as a parameter and read by Fn::Sub',
      { ...given, ...picks({ Use: { 'Fn::Equals': [{ 'Fn::Sub': '${S}' }, 'q7'] } }) },
      { S: secret },
    ],
    [
      'to a SecureString',
      picks({ Use: { 'Fn::Equals': ['{{resolve:ssm-secure:/secure}}', 'q7'] } }),
      {},
    ],
    [
      'that another condition names',
      picks(
        { Differs: { 'Fn::Not': [{ Condition: 'Use' }] }, Use: inline },
        { 'Fn::If': ['Differs', 'off', REF] }
      ),
      {},
    ],
  ])('%s: the child runs, and sends what moved', async (_label, child, passed) => {
    const w = new World();
    store.set('/secure', 'q7');
    const template = { Resources: { C: w.nested(child, passed) } };
    expect(await w.deploy(template)).toBeUndefined();
    expect(display(w)).toBe('one');
    store.set('/feed', 'two');
    expect(await ranBelow(() => w.deploy(template))).toEqual(['R~C']);
    expect(display(w)).toBe('two');
  });
});

describe('a row the check cannot force', () => {
  const reader = { Resources: { T: topic(REF) } };
  const told = 'so this deploy does not run it to send that value';

  it('a stored mask nothing explains: named, not run, and its producer keeps the old copies', async () => {
    const w = new World();
    const child = { ...reader, Parameters: { S: { Type: 'String', Default: 's' } } };
    const template = { Resources: { C: w.nested(child, { S: { 'Fn::GetAtt': ['A', 'Secret'] } }), A: topic('a') } };
    const plain = { Resources: { C: w.nested(child, { S: 'x' }), A: topic('a') } };
    expect(await w.deploy(plain)).toBeUndefined();
    const row = w.states.get('R')!.resources['C']!;
    (row.properties['Parameters'] as Bag)['S'] = '***';
    w.states.get('R')!.resources['A']!.attributes = { Secret: '***' };
    store.set('/feed', 'two');
    const left = vi.fn();
    expect(await ranBelow(() => w.deploy(template, { onNestedStackLeftBehind: left }))).toEqual([]);
    expect(left).toHaveBeenCalled();
    expect(display(w)).toBe('one');
    expect(logged.all.join('\n')).toContain(told);
    const { changed, text } = await w.diff(template);
    expect(changed).not.toContain('R/C');
    expect(text).toContain(told);
  });

  it('a deferred row whose policy alone changes is left behind too', async () => {
    const w = new World();
    const child = { ...reader, Parameters: { S: { Type: 'String', Default: 's' } } };
    const withS = (S: unknown, extra: Bag = {}): Bag => ({
      Resources: { C: { ...w.nested(child, { S }), ...extra }, A: topic('a') },
    });
    expect(await w.deploy(withS('x'))).toBeUndefined();
    const { resources } = w.states.get('R')!;
    (resources['C']!.properties['Parameters'] as Bag)['S'] = '***';
    resources['A']!.attributes = { Secret: '***' };
    store.set('/feed', 'two');
    const left = vi.fn();
    const template = withS({ 'Fn::GetAtt': ['A', 'Secret'] }, { DeletionPolicy: 'Retain' });
    expect(await ranBelow(() => w.deploy(template, { onNestedStackLeftBehind: left }))).toEqual([]);
    expect(display(w)).toBe('one');
    expect(left).toHaveBeenCalledTimes(1);
  });

  it('a deferred row planned for a sibling output that comes out the same is left behind too', async () => {
    const w = new World();
    const child = {
      Parameters: { S: { Type: 'String' }, O: { Type: 'String' } },
      Resources: { T: topic(REF) },
    };
    const sibling = w.nested({ Resources: { K: topic(REF) }, Outputs: { V: { Value: 'fixed' } } });
    const O = { 'Fn::GetAtt': ['Sib', 'Outputs.V'] };
    const withS = (S: unknown): Bag => ({
      Resources: { Sib: sibling, C: w.nested(child, { S, O }), A: topic('a') },
    });
    expect(await w.deploy(withS('x'))).toBeUndefined();
    const { resources } = w.states.get('R')!;
    (resources['C']!.properties['Parameters'] as Bag)['S'] = '***';
    resources['A']!.attributes = { Secret: '***' };
    store.set('/feed', 'two');
    const left = vi.fn();
    const template = withS({ 'Fn::GetAtt': ['A', 'Secret'] });
    expect(await ranBelow(() => w.deploy(template, { onNestedStackLeftBehind: left }))).toEqual(['R~Sib']);
    expect(display(w)).toBe('one');
    expect(left).toHaveBeenCalledTimes(1);
  });

  it('an ordinary row planned for a sibling output that comes out the same is not left behind', async () => {
    const w = new World();
    const child = { Parameters: { O: { Type: 'String' } }, Resources: { U: topic('u') } };
    const sibling = w.nested({ Resources: { K: topic(REF) }, Outputs: { V: { Value: 'fixed' } } });
    const O = { 'Fn::GetAtt': ['Sib', 'Outputs.V'] };
    const template = { Resources: { Sib: sibling, C: w.nested(child, { O }) } };
    expect(await w.deploy(template)).toBeUndefined();
    store.set('/feed', 'two');
    const left = vi.fn();
    expect(await ranBelow(() => w.deploy(template, { onNestedStackLeftBehind: left }))).toEqual(['R~Sib']);
    expect(logged.all.join('\n')).toContain('Skipping C: no actual changes');
    expect(logged.all.join('\n')).not.toContain(told);
    expect(left).not.toHaveBeenCalled();
  });

  it('an unfinished row that reads a masked value is skipped with a warning and left behind', async () => {
    const w = new World();
    const child = { ...reader, Parameters: { S: { Type: 'String' } } };
    const withS = (S: unknown): Bag => ({ Resources: { A: topic('a'), C: w.nested(child, { S }) } });
    expect(await w.deploy(withS('x'))).toBeUndefined();
    store.set('/feed', 'two');
    w.failing.add('T');
    const run = { runId: 'run-1', record: () => undefined, flush: async () => undefined };
    const failed = await w.deploy(withS('y'), { noRollback: true, eventRecorder: run });
    expect(failed).toBeInstanceOf(Error);
    const { resources } = w.states.get('R')!;
    (resources['C']!.properties['Parameters'] as Bag)['S'] = '***';
    resources['A']!.attributes = { Secret: '***' };
    const left = vi.fn();
    const template = withS({ 'Fn::GetAtt': ['A', 'Secret'] });
    expect(await ranBelow(() => w.deploy(template, { onNestedStackLeftBehind: left }))).toEqual([]);
    expect(warnings().join('\n')).toContain(
      'C: an earlier deploy left the update of this nested stack unfinished'
    );
    expect(left).toHaveBeenCalledTimes(1);
    expect(display(w)).toBe('one');
  });

  it('a child record that cannot be read counts as moved, a missing one does not', async () => {
    const template = (w: World): Bag => ({ Resources: { C: w.nested(reader) } });
    const w = new World();
    const own = template(w);
    expect(await w.deploy(own)).toBeUndefined();
    const { states } = w;
    const get = states.get.bind(states);
    const broken = vi.spyOn(states, 'get').mockImplementation((name) => {
      if (name === 'R~C') throw new Error('unreadable');
      return get(name);
    });
    await expect(w.deploy(own)).resolves.toBeInstanceOf(Error);
    broken.mockRestore();
    const gone = new World();
    const same = template(gone);
    expect(await gone.deploy(same)).toBeUndefined();
    gone.states.delete('R~C');
    expect(await ranBelow(() => gone.deploy(same))).toEqual([]);
  });
});

describe('what the comparison resolves as the deploy does', () => {
  it.each<[string, Bag, Bag]>([
    [
      'a list the parent passes',
      {
        Parameters: { L: { Type: 'CommaDelimitedList' } },
        Resources: { T: topic({ 'Fn::Join': ['', [{ 'Fn::Select': [1, { Ref: 'L' }] }, REF]] }) },
      },
      { L: ['a', 'b'] },
    ],
    [
      'a value outside what the parameter allows, which the record holds',
      {
        Parameters: { S: { Type: 'String', AllowedPattern: 'o.*' } },
        Resources: { T: topic({ 'Fn::Sub': `\${S}-${REF}` }) },
      },
      { S: 'own' },
    ],
    [
      'an SSM-typed parameter in Fn::Sub',
      { Parameters: { P: SSM_TYPED }, Resources: { T: topic({ 'Fn::Sub': 'v-\${P}' }) } },
      {},
    ],
    [
      'a mapping a parameter names',
      {
        Parameters: { Name: { Type: 'String' } },
        Mappings: { M: { a: { b: REF } } },
        Resources: { T: topic({ 'Fn::FindInMap': [{ Ref: 'Name' }, 'a', 'b'] }) },
      },
      { Name: 'M' },
    ],
    [
      'an object output',
      {
        Resources: { T: topic(REF) },
        Outputs: { V: { Value: { 'Fn::Join': [',', { 'Fn::Split': ['-', REF] }] } } },
      },
      {},
    ],
  ])('%s: quiet until it moves', async (_label, child, passed) => {
    const w = new World();
    const template = { Resources: { C: w.nested(child, passed) } };
    expect(await w.deploy(template)).toBeUndefined();
    expect((await w.diff(template)).changed).toEqual([]);
    expect(await ranBelow(() => w.deploy(template))).toEqual([]);
    store.set('/feed', 'two');
    expect((await w.diff(template)).changed).toContain('R~C/T');
    expect(await ranBelow(() => w.deploy(template))).toEqual(['R~C']);
    expect(display(w)).toContain('two');
  });
});

describe('a child that reads nothing from outside', () => {
  it('costs no read of its record or of AWS', async () => {
    const w = new World();
    const template = {
      Resources: {
        C: w.nested({ Parameters: { S: { Type: 'String' } }, Resources: { T: topic({ Ref: 'S' }) } }, { S: 'x' }),
      },
    };
    expect(await w.deploy(template)).toBeUndefined();
    const calls = aws.calls;
    reads = [];
    expect(await w.deploy(template)).toBeUndefined();
    expect([reads, aws.calls]).toEqual([[], calls]);
  });
});

describe('outsideReadsOf', () => {
  const holds = (value: unknown, extra: Bag = {}, passed?: Bag): boolean =>
    outsideReadsOf(
      { Resources: { T: { Type: 'AWS::SNS::Topic', Properties: { V: value } } }, ...extra } as never,
      passed
    ) !== undefined;
  it.each([
    ['an unversioned ssm reference', REF, true],
    ['a pinned ssm reference', '{{resolve:ssm:/feed:3}}', false],
    ['a pinned one beside an unpinned one', `{{resolve:ssm:/a:3}}${REF}`, true],
    ['a Secrets Manager reference', '{{resolve:secretsmanager:s:SecretString:k}}', false],
    ['a SecureString reference', '{{resolve:ssm-secure:/s:1}}', false],
    [
      'a Secrets Manager reference joined from pieces',
      { 'Fn::Join': ['', ['{{resolve:secretsmanager:', { Ref: 'S' }, ':SecretString:password::}}']] },
      false,
    ],
    ['one in Fn::Sub', { 'Fn::Sub': '{{resolve:secretsmanager:${S}:SecretString:k::}}' }, false],
    ['a joined SecureString one', { 'Fn::Join': ['', ['{{resolve:ssm-secure:', { Ref: 'S' }, ':1}}']] }, false],
    ['a joined ssm one', { 'Fn::Join': ['', ['{{resolve:ssm:', { Ref: 'S' }, '}}']] }, true],
    ['an import', { 'Fn::ImportValue': 'X' }, true],
    ['an output of another stack', { 'Fn::GetStackOutput': { StackName: 'S' } }, true],
    ['an IAM policy Condition block', { Statement: [{ Condition: { Bool: { a: 'b' } } }] }, false],
    ['a member named Condition', { Variables: { Condition: REF } }, true],
    ['a literal Fn::Sub escape', { 'Fn::Sub': '${!P}' }, false],
  ])('%s', (_label, value, expected) => {
    expect(holds(value, { Parameters: { P: SSM_TYPED } })).toBe(expected);
  });
  it('a Default the parent replaces does not count', () => {
    const extra = { Parameters: { D: { Type: 'String', Default: REF } } };
    expect(holds({ Ref: 'D' }, extra, { D: 'given' })).toBe(false);
    expect(holds({ Ref: 'D' }, extra, {})).toBe(true);
  });
  it('an SSM-typed parameter nothing reads does not count', () => {
    expect(holds('x', { Parameters: { P: SSM_TYPED } })).toBe(false);
  });
});
