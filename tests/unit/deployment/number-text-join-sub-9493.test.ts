/**
 * `Fn::Join` and `Fn::Sub` write a Number / List<Number> parameter as the text it was given, as
 * CloudFormation does (#9493; measured in us-east-1: a Default `1.50` gives `v-1.50` through
 * `Fn::Sub`, `Fn::Join` and a variable map, a List<Number> `1.50, 007` joins as `1.50|007`).
 * Generated over spellings × functions × property kinds × stack levels, through `cdkd deploy`
 * and `cdkd diff`. A record an earlier cdkd wrote holds `String(number)`: a mutable property is
 * updated to the text in place, and a replacement or a nested stack's output change only that
 * causes is refused before anything changes.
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
import { getCurrentResourceSecrets } from '../../../src/deployment/resource-secrets-scope.js';
import { createSecretMasker } from '../../../src/deployment/secret-redaction/mask-errors.js';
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
  given: string,
  /** An unrelated resource, so a nested stack's row changes and its deploy runs. */
  other = false
): Bag {
  const own = {
    Parameters: {
      N: { Type: 'Number', Default: given },
      L: { Type: 'List<Number>', Default: `${given}, 2` },
    },
    Resources: {
      F: { Type: KINDS[kind]!.type, Properties: KINDS[kind]!.put(property) },
      ...(other && { Z: { Type: KINDS['mutable']!.type, Properties: KINDS['mutable']!.put('z') } }),
    },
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

    it('over a record of the number: updates a mutable property in place, refuses a replacement', async () => {
      const w = new World();
      const template = templateOf(w, level, kind, node, spelling);
      expect(await w.deploy(template)).toBeUndefined();
      // What a cdkd before #9493 recorded and sent.
      asAnEarlierCdkd(w, { [as(spelling)]: as(old(spelling)) });
      // A nested stack runs only when its row changes.
      const upgraded = templateOf(w, level, kind, node, spelling, level !== 'the stack');
      const diff = await w.diff(upgraded);
      w.sent = [];
      const error = await w.deploy(upgraded);
      if (kind === 'mutable') {
        expect(diff.changed.filter((id) => id.endsWith('/F'))).toHaveLength(1);
        expect(error).toBeUndefined();
        expect(w.sent.filter((s) => s.id === 'F').map((s) => s.op)).toEqual(['update']);
        expect(get(w.live.get('F')!)).toBe(as(spelling));
        expect((await w.diff(upgraded)).changed).toEqual([]);
        return;
      }
      expect(diff.json).toContain('would be replaced only because UserData now reads Number parameter');
      expect(chain(error)).toContain('would be replaced only because UserData now reads Number parameter');
      expect(w.sent.filter((s) => s.id === 'F')).toEqual([]);
      expect(get(w.live.get('F')!)).toBe(as(old(spelling)));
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
        N: { Type: 'Number', NoEcho: true, Default: '48215e-1' },
        L: { Type: 'List<Number>', NoEcho: true, Default: '48215e-1, 2' },
      },
      Resources: { F: { Type: KINDS['mutable']!.type, Properties: KINDS['mutable']!.put(node) } },
    };
    expect(await w.deploy(template)).toBeUndefined();
    expect(KINDS['mutable']!.get(w.live.get('F')!)).toBe(as('48215e-1'));
    w.expectHidden('48215e-1', '4821.5');
    const diff = await w.diff(template);
    expect(diff.changed).toEqual([]);
    for (const shown of [diff.text, logged.all.join('\n')]) {
      expect(shown).not.toContain('48215e');
      expect(shown).not.toContain('4821.5');
    }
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
    // What a cdkd before #9493 handed the child and recorded: refused, as the child could replace.
    const upgraded = new World();
    expect(await upgraded.deploy(template)).toBeUndefined();
    asAnEarlierCdkd(upgraded, { [`${spelling},2`]: `${old(spelling)},2` });
    upgraded.sent = [];
    expect(chain(await upgraded.deploy(template))).toContain('would be handed new Parameters only because');
    expect(upgraded.sent.filter((s) => s.id === 'F')).toEqual([]);
    // Pending the #9494 line in diff-recursive/child-parameters.ts.
    expect((await w.diff(template)).changed).toEqual([]);
    expect((await upgraded.diff(template)).json).toContain('would be handed new Parameters only because');
  });
});

describe('the replacement the respelling causes, accepted (#9493)', () => {
  it('replaces with --replace-resource', async () => {
    const w = new World();
    const template = templateOf(w, 'the stack', 'create-only', SOURCES['Sub']!.node, '1.50');
    expect(await w.deploy(template)).toBeUndefined();
    asAnEarlierCdkd(w, { 'v-1.50': 'v-1.5' });
    w.sent = [];
    expect(
      await w.deploy(template, { replaceResources: { stackName: 'R', logicalIds: new Set(['F']) } })
    ).toBeUndefined();
    expect(w.sent.filter((s) => s.id === 'F').map((s) => s.op)).toEqual(['create']);
    expect(w.live.get('F')!['UserData']).toBe('v-1.50');
  });
});

/** The messages of an error and its causes. */
function chain(error: unknown): string {
  const out: string[] = [];
  for (let e = error as { message?: unknown; cause?: unknown } | undefined; e; e = e.cause as typeof e) {
    out.push(String(e.message));
  }
  return out.join('\n');
}


describe("a nested stack's output only the respelling changes (#9493)", () => {
  it('refuses it when the child runs, naming the output, so a parent create-only reader is not replaced', async () => {
    const w = new World();
    const child = (extra: boolean): Bag => ({
      Parameters: { N: { Type: 'Number', Default: '1.50' } },
      Resources: {
        Q: { Type: KINDS['mutable']!.type, Properties: KINDS['mutable']!.put(extra ? 'b' : 'a') },
      },
      Outputs: { V: { Value: { 'Fn::Sub': 'v-${N}' } } },
    });
    const template = (extra: boolean): Bag => ({
      Resources: {
        C: w.nested(child(extra)),
        F: {
          Type: KINDS['create-only']!.type,
          Properties: KINDS['create-only']!.put({ 'Fn::GetAtt': ['C', 'Outputs.V'] }),
        },
      },
    });
    expect(await w.deploy(template(false))).toBeUndefined();
    asAnEarlierCdkd(w, { 'v-1.50': 'v-1.5' });
    for (const [name, state] of w.states) {
      if (name === 'R~C') w.states.set(name, { ...state, outputs: { V: 'v-1.5' } });
    }
    expect((await w.diff(template(true))).json).toContain('Output V of this nested stack would change only');
    w.sent = [];
    const error = await w.deploy(template(true));
    expect(chain(error)).toContain('Output V of this nested stack would change only');
    expect(w.sent.filter((s) => s.id === 'F' || s.id === 'Q')).toEqual([]);
  });
});

describe('a Number a parent passes to a nested stack (#9493)', () => {
  it.each(SPELLINGS)('%s: the child writes the text the parent was given', async (spelling) => {
    const w = new World();
    const template = {
      Parameters: { N: { Type: 'Number', Default: spelling } },
      Resources: {
        C: w.nested(
          {
            Parameters: { P: { Type: 'Number' } },
            Resources: {
              F: {
                Type: KINDS['mutable']!.type,
                Properties: KINDS['mutable']!.put({ 'Fn::Sub': 'v-${P}' }),
              },
            },
          },
          { P: { Ref: 'N' } }
        ),
      },
    };
    expect(await w.deploy(template)).toBeUndefined();
    expect(KINDS['mutable']!.get(w.live.get('F')!)).toBe(`v-${spelling}`);
  });

  it('masks a hidden one wherever a provider masks the secrets it was handed', async () => {
    const w = new World();
    const masked: string[] = [];
    w.observe = (_id, props) => {
      masked.push(createSecretMasker(getCurrentResourceSecrets() ?? new Map())(JSON.stringify(props)));
    };
    const template = {
      Parameters: { H: { Type: 'Number', NoEcho: true, Default: '48215e-1' } },
      Resources: {
        C: w.nested(
          {
            Parameters: { P: { Type: 'Number' } },
            Resources: {
              F: {
                Type: KINDS['mutable']!.type,
                Properties: KINDS['mutable']!.put({ 'Fn::Sub': 'v-${P}' }),
              },
            },
          },
          { P: { Ref: 'H' } }
        ),
      },
    };
    expect(await w.deploy(template)).toBeUndefined();
    expect(KINDS['mutable']!.get(w.live.get('F')!)).toBe('v-48215e-1');
    expect(masked.length).toBeGreaterThan(0);
    for (const line of masked) {
      expect(line).not.toContain('48215e');
      expect(line).not.toContain('4821.5');
    }
  });
});

describe('an output built from a Number parameter (#9493)', () => {
  it('records the text', async () => {
    const w = new World();
    const template = {
      Parameters: { N: { Type: 'Number', Default: '1.50' } },
      Resources: { F: { Type: KINDS['mutable']!.type, Properties: KINDS['mutable']!.put('x') } },
      Outputs: { V: { Value: { 'Fn::Sub': 'v-${N}' } }, J: { Value: { 'Fn::Join': ['', ['v-', { Ref: 'N' }]] } } },
    };
    expect(await w.deploy(template)).toBeUndefined();
    expect(w.states.get('R')!.outputs).toMatchObject({ V: 'v-1.50', J: 'v-1.50' });
  });
});

describe('the respelling refusal stays out of a real change (#9493)', () => {
  it('replaces a resource another property really changes', async () => {
    const w = new World();
    const put = (image: string): Bag => ({ UserData: { 'Fn::Sub': 'v-${N}' }, ImageId: image });
    const template = (image: string): Bag => ({
      Parameters: { N: { Type: 'Number', Default: '1.50' } },
      Resources: { F: { Type: KINDS['create-only']!.type, Properties: put(image) } },
    });
    expect(await w.deploy(template('ami-1'))).toBeUndefined();
    asAnEarlierCdkd(w, { 'v-1.50': 'v-1.5' });
    w.sent = [];
    expect(await w.deploy(template('ami-2'))).toBeUndefined();
    expect(w.sent.filter((s) => s.id === 'F').map((s) => s.op)).toEqual(['create']);
  });

  it('replaces a resource whose literal changes beside an unread respelled parameter', async () => {
    const w = new World();
    const template = (literal: string): Bag => ({
      Parameters: { N: { Type: 'Number', Default: '1.50' } },
      Resources: { F: { Type: KINDS['create-only']!.type, Properties: KINDS['create-only']!.put(literal) } },
    });
    expect(await w.deploy(template('v-1.5'))).toBeUndefined();
    w.sent = [];
    expect(await w.deploy(template('v-1.50'))).toBeUndefined();
    expect(w.sent.filter((s) => s.id === 'F').map((s) => s.op)).toEqual(['create']);
  });

  it("updates a stack's own output, on deploy and diff alike", async () => {
    const w = new World();
    const template = {
      Parameters: { N: { Type: 'Number', Default: '1.50' } },
      Resources: { F: { Type: KINDS['mutable']!.type, Properties: KINDS['mutable']!.put('x') } },
      Outputs: { V: { Value: { 'Fn::Sub': 'v-${N}' } } },
    };
    expect(await w.deploy(template)).toBeUndefined();
    w.states.set('R', { ...w.states.get('R')!, outputs: { V: 'v-1.5' } });
    expect((await w.diff(template)).json).not.toContain('would change only');
    expect(await w.deploy(template)).toBeUndefined();
    expect(w.states.get('R')!.outputs).toMatchObject({ V: 'v-1.50' });
  });

  it("shows no output refusal for a nested stack the deploy does not run", async () => {
    const w = new World();
    const template = {
      Resources: {
        C: w.nested({
          Parameters: { N: { Type: 'Number', Default: '1.50' } },
          Resources: { Q: { Type: KINDS['mutable']!.type, Properties: KINDS['mutable']!.put('a') } },
          Outputs: { V: { Value: { 'Fn::Sub': 'v-${N}' } } },
        }),
      },
    };
    expect(await w.deploy(template)).toBeUndefined();
    w.states.set('R~C', { ...w.states.get('R~C')!, outputs: { V: 'v-1.5' } });
    expect((await w.diff(template)).json).not.toContain('would change only');
    expect(await w.deploy(template)).toBeUndefined();
  });
});

describe("a nested stack's unchanged output (#9493)", () => {
  it('lets the nested stack run for another change', async () => {
    const w = new World();
    const child = (value: string): Bag => ({
      Parameters: { N: { Type: 'Number', Default: '1.50' } },
      Resources: { Q: { Type: KINDS['mutable']!.type, Properties: KINDS['mutable']!.put(value) } },
      Outputs: { V: { Value: { 'Fn::Sub': 'v-${N}' } } },
    });
    expect(await w.deploy({ Resources: { C: w.nested(child('a')) } })).toBeUndefined();
    w.sent = [];
    expect(await w.deploy({ Resources: { C: w.nested(child('b')) } })).toBeUndefined();
    expect(w.sent.filter((s) => s.id === 'Q').map((s) => s.op)).toEqual(['update']);
  });
});

describe('a NoEcho Number in a create-only property (#9493)', () => {
  const template = (value: string): Bag => ({
    Parameters: { N: { Type: 'Number', NoEcho: true, Default: value } },
    Resources: {
      F: { Type: KINDS['create-only']!.type, Properties: KINDS['create-only']!.put({ 'Fn::Sub': 'v-${N}' }) },
    },
  });

  it('redeploys unchanged, and replaces on a real change', async () => {
    const w = new World();
    expect(await w.deploy(template('48215e-1'))).toBeUndefined();
    w.sent = [];
    expect(await w.deploy(template('48215e-1'))).toBeUndefined();
    expect(w.sent.filter((s) => s.id === 'F')).toEqual([]);
    expect(await w.deploy(template('48216e-1'))).toBeUndefined();
    expect(w.sent.filter((s) => s.id === 'F').map((s) => s.op)).toEqual(['create']);
  });
});
