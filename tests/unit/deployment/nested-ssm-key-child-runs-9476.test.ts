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

import { nestedRowsPassingSsmKey } from '../../../src/deployment/nested-ssm-key-rows.js';
import { aws, resetDoubles } from './_held-reference-doubles.js';
import { PUBLIC, type Bag } from './_held-reference-harness.js';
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
    const value = store.get(name) ?? (name.startsWith('/app/public') ? 'public-text' : undefined);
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
    const row = (JSON.parse(preview.json) as { changes: Bag[] }).changes.find(
      (c) => c['logicalId'] === 'C'
    );
    expect(row?.['nestedChildSsmKey']).toBe(true);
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
    // The child's own Default names a value the deploy compares with what it was deployed with.
    expect(reads).toEqual(shape === 'a String parameter' ? [] : ['/app/default']);
    expect(aws.calls).toBe(calls);
    expect((await w.diff(template)).changed).toEqual([]);
  });
});

describe('a row passing an SSM-typed key, shown with another cause', () => {
  const rootChanges = (json: string): Array<Record<string, unknown>> =>
    (JSON.parse(json) as { changes: Array<Record<string, unknown>> }).changes;

  it('whose own properties change: still run, and labelled by its key', async () => {
    const w = new World();
    store.set('/app/other', 'stored-other');
    expect(await w.deploy(ROUTES['a literal key']!(w))).toBeUndefined();
    const changed = flagged('yes', { C: w.nested(child(), { P: '/app/other' }) });
    const { json, text } = await w.diff(changed);
    const row = rootChanges(json).find((c) => c['logicalId'] === 'C');
    expect(row?.['changeType']).toBe('UPDATE');
    expect(row?.['nestedChildSsmKey']).toBe(true);
    expect(text).not.toContain('correct a resource below it');
    expect(text).toContain('it passes a key to an SSM-typed parameter');
    expect(await w.deploy(changed)).toBeUndefined();
    expect(display(w)).toBe('stored-other');
  });

  it('whose child also holds reference text an earlier cdkd sent: named by that cause', async () => {
    const w = new World();
    const own = child();
    (own['Parameters'] as Bag)['Token'] = { Type: 'String', Default: PUBLIC };
    (own['Resources'] as Bag)['U'] = {
      Type: 'AWS::SNS::Topic',
      Properties: { DisplayName: { Ref: 'Token' } },
    };
    const template = flagged('yes', { C: w.nested(own, { P: KEY }) });
    expect(await w.deploy(template)).toBeUndefined();
    w.states.get('R~C')!.resources['U']!.properties = { DisplayName: PUBLIC };
    w.live.set('U', { DisplayName: PUBLIC });
    const { json, text } = await w.diff(template);
    const row = rootChanges(json).find((c) => c['logicalId'] === 'C');
    expect(row?.['nestedChildHeal']).toBe(true);
    expect(row).not.toHaveProperty('nestedChildSsmKey');
    expect(text).toContain('correct a resource below it');
    expect(text).not.toContain('it passes a key to an SSM-typed parameter');
  });
});

describe('nestedRowsPassingSsmKey', () => {
  const recorded = { C: { resourceType: 'AWS::CloudFormation::Stack', properties: {} } } as never;
  it.each([
    ['a block only the resolver can split', { 'Fn::Select': [0, [{ P: KEY }]] }, true],
    ['an AWS::NoValue block', { Ref: 'AWS::NoValue' }, false],
    ['no block', undefined, false],
  ])('%s', (_label, block, forced) => {
    const w = new World();
    const row = w.nested(child());
    const template = {
      Resources: {
        C: { ...row, Properties: { ...(row['Properties'] as Bag), Parameters: block } },
      },
    };
    const rows = nestedRowsPassingSsmKey({
      template: template as never,
      resources: recorded,
      nestedTemplates: w.filesOf(template),
      conditions: {},
    });
    expect(rows.forcedRows.has('C')).toBe(forced);
  });

  it('defers a row whose record holds a mask nothing explains', () => {
    const w = new World();
    const template = { Resources: { C: w.nested(child(), { P: KEY }) } };
    const rows = nestedRowsPassingSsmKey({
      template: template as never,
      resources: {
        C: { resourceType: 'AWS::CloudFormation::Stack', properties: { Parameters: { P: '***' } } },
      } as never,
      nestedTemplates: w.filesOf(template),
      conditions: {},
    });
    expect([...rows.forcedRows]).toEqual([]);
    expect([...rows.deferredRows]).toEqual(['C']);
  });
});
