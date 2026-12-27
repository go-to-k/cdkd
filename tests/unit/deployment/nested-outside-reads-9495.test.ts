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

import { outsideReadsOf } from '../../../src/deployment/nested-outside-reads.js';
import { aws, resetDoubles } from './_held-reference-doubles.js';
import type { Bag } from './_held-reference-harness.js';
import { warnings, World } from './_held-reference-world.js';

const store = new Map<string, string>();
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
    return { Parameter: { Value: value, Type: 'String', Version: 1 } };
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

    const first = w.states.get(stack)!.lastModified;
    expect((await w.diff(template)).changed).toEqual([]);
    expect(await w.deploy(template)).toBeUndefined();
    expect(w.sent).toEqual([]);
    expect(w.states.get(stack)!.lastModified).toBe(first);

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
    const { lastModified } = w.states.get('R~C')!;
    expect(await w.deploy(template, options)).toBeUndefined();
    expect(w.sent).toEqual([]);
    expect(w.states.get('R~C')!.lastModified).toBe(lastModified);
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
    ['an import', { 'Fn::ImportValue': 'X' }, true],
    ['an output of another stack', { 'Fn::GetStackOutput': { StackName: 'S' } }, true],
    ['an IAM policy Condition block', { Statement: [{ Condition: { Bool: { a: 'b' } } }] }, false],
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
