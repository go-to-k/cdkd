/**
 * CloudFormation reads an SSM-typed parameter on every update of its stack, so a nested stack whose
 * row passes a key to one runs on every deploy and diff, its row changed or not.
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

import { aws, resetDoubles } from './_held-reference-doubles.js';
import type { Bag } from './_held-reference-harness.js';
import { warnings, World } from './_held-reference-world.js';

const KEY = '/app/key';
const store = new Map<string, string>();
let reads: string[] = [];
const ssm = aws.ssm;
beforeEach(() => {
  resetDoubles();
  store.clear();
  store.set(KEY, 'stored-one').set('/app/default', 'stored-default');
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

const child = (noEcho = false): Bag => ({
  Parameters: {
    P: {
      Type: 'AWS::SSM::Parameter::Value<String>',
      Default: '/app/default',
      ...(noEcho && { NoEcho: true }),
    },
  },
  Resources: { T: { Type: 'AWS::SNS::Topic', Properties: { DisplayName: { Ref: 'P' } } } },
});

const flagged = (flag: string, rows: Bag): Bag => ({
  Parameters: {
    Flag: { Type: 'String', Default: flag },
    K: { Type: 'String', Default: KEY },
  },
  Conditions: { UseA: { 'Fn::Equals': [{ Ref: 'Flag' }, 'yes'] } },
  Resources: rows,
});

/** How the parent hands the key to the child's SSM-typed parameter. */
const ROUTES: Record<string, (w: World) => Bag> = {
  'a literal key': (w) => flagged('yes', { C: w.nested(child(), { P: KEY }) }),
  'a Ref to a parent parameter': (w) => flagged('yes', { C: w.nested(child(), { P: { Ref: 'K' } }) }),
  'a whole-block Fn::If': (w) =>
    flagged('yes', {
      C: {
        ...w.nested(child()),
        Properties: {
          ...(w.nested(child())['Properties'] as Bag),
          Parameters: { 'Fn::If': ['UseA', { P: KEY }, { Ref: 'AWS::NoValue' }] },
        },
      },
    }),
  'a per-name Fn::If': (w) =>
    flagged('yes', {
      C: w.nested(child(), { P: { 'Fn::If': ['UseA', KEY, { Ref: 'AWS::NoValue' }] } }),
    }),
  'a NoEcho SSM-typed parameter': (w) => flagged('yes', { C: w.nested(child(true), { P: KEY }) }),
  'a grandchild': (w) =>
    flagged('yes', {
      C: w.nested(
        {
          Parameters: { M: { Type: 'String' } },
          Resources: { D: w.nested(child(), { P: { Ref: 'M' } }) },
        },
        { M: KEY }
      ),
    }),
};
const stackOf = (route: string): string => (route === 'a grandchild' ? 'R~C~D' : 'R~C');
const display = (w: World): unknown => w.live.get('T')?.['DisplayName'];

describe.each(Object.keys(ROUTES))('%s', (route) => {
  it('a record an earlier cdkd bound to the key text is corrected by one deploy', async () => {
    const w = new World();
    const template = ROUTES[route]!(w);
    expect(await w.deploy(template)).toBeUndefined();
    expect(display(w)).toBe('stored-one');
    const record = w.states.get(stackOf(route))!.resources['T']!;
    record.properties = { DisplayName: KEY };
    w.live.set('T', { DisplayName: KEY });

    const preview = await w.diff(template);
    expect(preview.changed).toContain('R/C');
    expect(preview.changed).toContain(`${stackOf(route)}/T`);
    expect(preview.text).toContain('it passes a key to an SSM-typed parameter');
    expect(await w.deploy(template)).toBeUndefined();
    expect(display(w)).toBe('stored-one');
    const noEcho = route === 'a NoEcho SSM-typed parameter';
    expect(w.states.get(stackOf(route))!.resources['T']!.properties).toEqual({
      DisplayName: noEcho ? '***' : 'stored-one',
    });
    expect(warnings()).toEqual([]);
    if (noEcho) w.expectHidden('stored-one');
  });

  it('a value Parameter Store changed since the last deploy is sent by the next one', async () => {
    const w = new World();
    const template = ROUTES[route]!(w);
    expect(await w.deploy(template)).toBeUndefined();
    store.set(KEY, 'stored-two');
    expect(await w.deploy(template)).toBeUndefined();
    expect(display(w)).toBe('stored-two');
    expect(w.sent.filter(({ id }) => id === 'T')).toHaveLength(1);
    reads = [];
    expect(await w.deploy(template)).toBeUndefined();
    expect(w.sent.filter(({ id }) => id === 'T')).toEqual([]);
    expect(reads).toContain(KEY);
  });
});

describe('a row that passes no SSM-typed key', () => {
  const ORDINARY: Record<string, (w: World) => Bag> = {
    'a String parameter': (w) =>
      flagged('yes', {
        C: w.nested(
          {
            Parameters: { S: { Type: 'String' } },
            Resources: { T: { Type: 'AWS::SNS::Topic', Properties: { DisplayName: { Ref: 'S' } } } },
          },
          { S: KEY }
        ),
      }),
    'a whole-block Fn::If whose taken branch passes nothing': (w) =>
      flagged('no', {
        C: {
          ...w.nested(child()),
          Properties: {
            ...(w.nested(child())['Properties'] as Bag),
            Parameters: { 'Fn::If': ['UseA', { P: KEY }, { Ref: 'AWS::NoValue' }] },
          },
        },
      }),
  };

  it.each(Object.keys(ORDINARY))('%s: its child does not run again', async (shape) => {
    const w = new World();
    const template = ORDINARY[shape]!(w);
    expect(await w.deploy(template)).toBeUndefined();
    const runs = w.states.get('R~C')!.lastModified;
    reads = [];
    const calls = aws.calls;
    expect(await w.deploy(template)).toBeUndefined();
    expect(w.states.get('R~C')!.lastModified).toBe(runs);
    expect(reads).toEqual([]);
    expect(aws.calls).toBe(calls);
    expect((await w.diff(template)).changed).toEqual([]);
  });
});
