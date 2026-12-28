/**
 * `Fn::Join` / `Fn::Sub` write a Number parameter as the text it was given (#9493). Over a record an
 * earlier cdkd wrote with the number's own text (`1.5` for `1.50`), a mutable property takes the
 * given text and a create-only one is refused, never replaced, in `cdkd deploy` and `cdkd diff`.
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

import { resetDoubles } from './_held-reference-doubles.js';
import type { Bag } from './_held-reference-harness.js';
import { World } from './_held-reference-world.js';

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
/** [given text, its type, what the earlier cdkd wrote for it]. */
const SPELLINGS: ReadonlyArray<readonly [string, string, string]> = [
  ['1.50', 'Number', '1.5'],
  ['007', 'Number', '7'],
  ['+1', 'Number', '1'],
  ['1e3', 'Number', '1000'],
  ['1.50,007', 'List<Number>', '1.5,7'],
];
/** How the property reads the parameter P: Number sources, then the List<Number> one. */
const SOURCES: Record<string, { node: unknown; as: (text: string) => string; list: boolean }> = {
  Sub: { node: { 'Fn::Sub': 'y-${P}' }, as: (t) => `y-${t}`, list: false },
  Join: { node: { 'Fn::Join': ['', [{ Ref: 'P' }, '-z']] }, as: (t) => `${t}-z`, list: false },
  // A number beside other digits: `q2` + `007` reads as one number.
  'Sub beside digits': { node: { 'Fn::Sub': 'q2${P}' }, as: (t) => `q2${t}`, list: false },
  'Join list': { node: { 'Fn::Join': [',', { Ref: 'P' }] }, as: (t) => t, list: true },
};
const LEVELS = ['the stack', 'a child given the joined text'] as const;

function templateOf(
  w: World,
  level: (typeof LEVELS)[number],
  kind: string,
  source: string,
  type: string,
  given: string
): Bag {
  const { node } = SOURCES[source]!;
  const parameters = { P: { Type: type, Default: given } };
  if (level === 'the stack') {
    return { Parameters: parameters, Resources: { F: { Type: KINDS[kind]!.type, Properties: KINDS[kind]!.put(node) } } };
  }
  return {
    Parameters: parameters,
    Resources: {
      C: w.nested(
        {
          Parameters: { T: { Type: 'String' } },
          Resources: { F: { Type: KINDS[kind]!.type, Properties: KINDS[kind]!.put({ Ref: 'T' }) } },
        },
        { T: node }
      ),
    },
  };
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

function recordOf(w: World, id: string): unknown {
  for (const state of w.states.values()) {
    if (Object.hasOwn(state.resources, id)) return state.resources[id]!.properties;
  }
  return undefined;
}

const rows = SPELLINGS.flatMap(([given, type, written]) =>
  Object.keys(SOURCES)
    .filter((source) => SOURCES[source]!.list === (type === 'List<Number>'))
    .flatMap((source) =>
      Object.keys(KINDS).flatMap((kind) =>
        LEVELS.map((level) => ({ given, type, written, source, kind, level }))
      )
    )
);

function messagesOf(error: unknown): string {
  const out: string[] = [];
  for (let e = error as Error | undefined; e; e = e.cause as Error | undefined) out.push(e.message);
  return out.join('\n');
}

describe.each(rows.map((row) => [`${row.level}, ${row.kind}, ${row.source}, ${row.given}`, row] as const))(
  '%s',
  (_name, { given, type, written, source, kind, level }) => {
    const { as } = SOURCES[source]!;
    const get = (w: World): unknown => KINDS[kind]!.get(w.live.get('F')!);

    it('writes the given text on a fresh deploy', async () => {
      const w = new World();
      const template = templateOf(w, level, kind, source, type, given);
      expect(await w.deploy(template)).toBeUndefined();
      expect(get(w)).toBe(as(given));
      expect((await w.diff(template)).changed).toEqual([]);
    });

    it('over a record of the number, replaces nothing', async () => {
      const w = new World();
      const upgraded = templateOf(w, level, kind, source, type, given);
      expect(await w.deploy(upgraded)).toBeUndefined();
      // What a cdkd before #9493 recorded and sent: the number's own text.
      asAnEarlierCdkd(w, { [as(given)]: as(written) });
      const outcome = await w.deploy(upgraded);
      if (kind === 'create-only') {
        expect(messagesOf(outcome)).toMatch(/cdkd refuses to replace F: UserData differs/);
        expect(w.sent.filter((s) => s.id === 'F')).toEqual([]);
        expect(get(w)).toBe(as(written));
        // The remedy: the parameter in the form the resource holds.
        expect(await w.deploy(templateOf(w, level, kind, source, type, written))).toBeUndefined();
        expect(w.sent.filter((s) => s.id === 'F')).toEqual([]);
        expect(get(w)).toBe(as(written));
      } else {
        // A mutable property takes CloudFormation's value in place.
        expect(outcome).toBeUndefined();
        expect(w.sent.filter((s) => s.id === 'F').map((s) => s.op)).toEqual(['update']);
        expect(get(w)).toBe(as(given));
      }
    });
  }
);

describe('cdkd diff over a replacement only a Number spelling causes (#9493)', () => {
  it('shows the deploy refusing it', async () => {
    const w = new World();
    const template = templateOf(w, 'the stack', 'create-only', 'Sub', 'Number', '007');
    expect(await w.deploy(template)).toBeUndefined();
    asAnEarlierCdkd(w, { 'y-007': 'y-7' });
    const { json } = await w.diff(template);
    expect(json).toMatch(/cdkd refuses to replace F: UserData differs/);
  });

  it('warns of it in a nested stack, which runs only when its row changes', async () => {
    const w = new World();
    const template = templateOf(w, 'a child given the joined text', 'create-only', 'Sub', 'Number', '007');
    expect(await w.deploy(template)).toBeUndefined();
    asAnEarlierCdkd(w, { 'y-007': 'y-7' });
    const { json, text } = await w.diff(template);
    expect(json).not.toMatch(/cdkd refuses to replace/);
    expect(text).toMatch(/cdkd refuses to replace F: UserData differs/);
  });
});
