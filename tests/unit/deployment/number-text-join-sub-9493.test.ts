/**
 * `Fn::Join` and `Fn::Sub` write a Number / List<Number> parameter as the text it was given, as
 * CloudFormation does (#9493; measured in us-east-1: a Default `1.50` gives `v-1.50` through
 * `Fn::Sub`, `Fn::Join` and a variable map, a List<Number> `1.50, 007` joins as `1.50|007`).
 * Generated over spellings × functions × property kinds × stack levels, through `cdkd deploy`
 * and `cdkd diff`. A record an earlier cdkd wrote holds `String(number)`: as for #9422, an upgrade
 * never updates or replaces a resource whose template did not change, and a real change converges.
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
import { World } from './_held-reference-world.js';

/** Texts CloudFormation keeps that `String(Number(text))` does not. */
const SPELLINGS = ['1.50', '007', '+1', '1e3', '1.0'] as const;
const old = (text: string): string => String(Number(text));

const KINDS: Record<string, { type: string; put: (value: unknown) => Bag; get: (live: Bag) => unknown }> = {
  'create-only': {
    type: 'AWS::AutoScaling::LaunchConfiguration',
    put: (value) => ({ UserData: value, ImageId: 'ami-1' }),
    get: (live) => live['UserData'],
  },
  mutable: {
    type: 'AWS::Lambda::Function',
    put: (value) => ({ Environment: { Variables: { B: value } } }),
    get: (live) => (live['Environment'] as { Variables: Bag }).Variables['B'],
  },
};

/** How the property builds text from the parameter, and what that gives for a spelling. */
const SOURCES: Record<string, { node: unknown; as: (text: string) => string }> = {
  'Join part': { node: { 'Fn::Join': ['', ['v-', { Ref: 'N' }]] }, as: (t) => `v-${t}` },
  'Join list': { node: { 'Fn::Join': ['|', { Ref: 'L' }] }, as: (t) => `${t}|2` },
  Sub: { node: { 'Fn::Sub': 'v-${N}' }, as: (t) => `v-${t}` },
  'Sub map': { node: { 'Fn::Sub': ['v-${X}', { X: { Ref: 'N' } }] }, as: (t) => `v-${t}` },
};
const LEVELS = ['the stack', 'a nested stack'] as const;

function templateOf(
  w: World,
  level: (typeof LEVELS)[number],
  kind: string,
  property: unknown,
  given: string
): Bag {
  const own = {
    Parameters: {
      N: { Type: 'Number', Default: given },
      L: { Type: 'List<Number>', Default: `${given}, 2` },
    },
    Resources: { F: { Type: KINDS[kind]!.type, Properties: KINDS[kind]!.put(property) } },
  };
  return level === 'the stack' ? own : { Resources: { C: w.nested(own) } };
}

/** Rewrites every record and what AWS holds as an earlier cdkd left them. */
function asAnEarlierCdkd(w: World, to: Record<string, string>): void {
  const walk = (node: unknown): unknown => {
    if (typeof node === 'string') return Object.hasOwn(to, node) ? to[node] : node;
    if (Array.isArray(node)) return node.map(walk);
    if (node === null || typeof node !== 'object') return node;
    return Object.fromEntries(Object.entries(node).map(([key, child]) => [key, walk(child)]));
  };
  for (const [name, state] of w.states) {
    const resources = Object.fromEntries(
      Object.entries(state.resources).map(([id, record]) => [
        id,
        {
          ...record,
          properties: walk(record.properties) as Bag,
          ...(record.observedProperties !== undefined && {
            observedProperties: walk(record.observedProperties) as Bag,
          }),
        },
      ])
    );
    w.states.set(name, { ...state, resources });
  }
  for (const [id, live] of w.live) w.live.set(id, walk(live) as Bag);
}

beforeEach(resetDoubles);

const rows = SPELLINGS.flatMap((spelling) =>
  Object.keys(KINDS).flatMap((kind) =>
    Object.keys(SOURCES).flatMap((source) => LEVELS.map((level) => ({ spelling, kind, source, level })))
  )
);

describe.each(rows.map((row) => [`${row.level}, ${row.kind}, ${row.source}, ${row.spelling}`, row] as const))(
  '%s',
  (_name, { spelling, kind, source, level }) => {
    const { node, as } = SOURCES[source]!;
    const { get } = KINDS[kind]!;

    it('writes the text on a fresh deploy, and diffs as unchanged after it', async () => {
      const w = new World();
      const template = templateOf(w, level, kind, node, spelling);
      expect(await w.deploy(template)).toBeUndefined();
      expect(get(w.live.get('F')!)).toBe(as(spelling));
      expect((await w.diff(template)).changed).toEqual([]);
      w.sent = [];
      expect(await w.deploy(template)).toBeUndefined();
      expect(w.sent.filter((s) => s.id === 'F')).toEqual([]);
    });

    it('over a record of the number sends, updates and replaces nothing', async () => {
      const w = new World();
      const template = templateOf(w, level, kind, node, spelling);
      expect(await w.deploy(template)).toBeUndefined();
      // What a cdkd before #9493 recorded and sent.
      asAnEarlierCdkd(w, { [as(spelling)]: as(old(spelling)) });
      expect((await w.diff(template)).changed).toEqual([]);
      for (let run = 0; run < 2; run++) {
        w.sent = [];
        expect(await w.deploy(template)).toBeUndefined();
        expect(w.sent.filter((s) => s.id === 'F')).toEqual([]);
        expect(get(w.live.get('F')!)).toBe(as(old(spelling)));
        expect((await w.diff(template)).changed).toEqual([]);
      }
    });

    it('converges on a real change of the value', async () => {
      const w = new World();
      expect(await w.deploy(templateOf(w, level, kind, node, spelling))).toBeUndefined();
      asAnEarlierCdkd(w, { [as(spelling)]: as(old(spelling)) });
      w.sent = [];
      expect(await w.deploy(templateOf(w, level, kind, node, '9.50'))).toBeUndefined();
      expect(w.sent.filter((s) => s.id === 'F').map((s) => s.op)).toEqual(
        kind === 'create-only' ? ['create'] : ['update']
      );
      expect(get(w.live.get('F')!)).toBe(as('9.50'));
    });
  }
);

describe('a NoEcho Number parameter written as its text (#9493)', () => {
  it.each(Object.keys(SOURCES))('%s: masked in state and logs, sent as the text', async (source) => {
    const w = new World();
    const { node, as } = SOURCES[source]!;
    const template = {
      Parameters: {
        N: { Type: 'Number', NoEcho: true, Default: '4821.50' },
        L: { Type: 'List<Number>', NoEcho: true, Default: '4821.50, 2' },
      },
      Resources: { F: { Type: KINDS['mutable']!.type, Properties: KINDS['mutable']!.put(node) } },
    };
    expect(await w.deploy(template)).toBeUndefined();
    expect(KINDS['mutable']!.get(w.live.get('F')!)).toBe(as('4821.50'));
    w.expectHidden('4821.50', '4821.5');
    const diff = await w.diff(template);
    expect(diff.changed).toEqual([]);
    expect(diff.text).not.toContain('4821.5');
    expect(logged.all.join('\n')).not.toContain('4821.5');
  });
});

describe('a List<Number> joined into a nested stack parameter, as a CDK NestedStack passes it (#9493)', () => {
  it.each(SPELLINGS)('%s: the child receives and keeps the text', async (spelling) => {
    const w = new World();
    const template = {
      Parameters: { L: { Type: 'List<Number>', Default: `${spelling},2` } },
      Resources: {
        C: w.nested(
          {
            Parameters: { P: { Type: 'String' } },
            Resources: { F: { Type: KINDS['mutable']!.type, Properties: KINDS['mutable']!.put({ Ref: 'P' }) } },
          },
          { P: { 'Fn::Join': [',', { Ref: 'L' }] } }
        ),
      },
    };
    expect(await w.deploy(template)).toBeUndefined();
    expect(KINDS['mutable']!.get(w.live.get('F')!)).toBe(`${spelling},2`);
    expect((await w.diff(template)).changed).toEqual([]);
    // What a cdkd before #9493 handed the child and recorded: nothing is sent or replaced.
    asAnEarlierCdkd(w, { [`${spelling},2`]: `${old(spelling)},2` });
    expect((await w.diff(template)).changed).toEqual([]);
    w.sent = [];
    expect(await w.deploy(template)).toBeUndefined();
    expect(w.sent.filter((s) => s.id === 'F')).toEqual([]);
  });
});
