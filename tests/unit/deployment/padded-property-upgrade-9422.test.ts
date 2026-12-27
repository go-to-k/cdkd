/**
 * A property built from a parameter text with surrounding whitespace receives it trimmed, as
 * CloudFormation binds it (#9422). A record an earlier cdkd wrote holds the untrimmed value: an
 * unchanged template sends and replaces nothing, in `cdkd deploy` and `cdkd diff`, and a real
 * change of the value converges on the trimmed one.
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
import { tokenValueForComparison } from '../../../src/cli/commands/diff-recursive/parameters-conditions.js';

const PADDINGS: Record<string, (text: string) => string> = {
  lead: (t) => ` ${t}`,
  trail: (t) => `${t}\n`,
  both: (t) => `\t${t}\r\n`,
  wide: (t) => ` \t\n ${t} \t\n `,
};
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
/** How the property reads the parameter, and what an untrimmed binding gave it. */
const SOURCES: Record<string, { node: unknown; as: (text: string) => string }> = {
  Ref: { node: { Ref: 'P' }, as: (t) => t },
  Sub: { node: { 'Fn::Sub': 'y-${P}' }, as: (t) => `y-${t}` },
  Join: { node: { 'Fn::Join': ['', [{ Ref: 'P' }, '-z']] }, as: (t) => `${t}-z` },
};
const LEVELS = ['the stack', 'a child given it'] as const;

function templateOf(
  w: World,
  level: (typeof LEVELS)[number],
  kind: string,
  property: unknown,
  given?: string
): Bag {
  const { type, put } = KINDS[kind]!;
  const resources = { F: { Type: type, Properties: put(property) } };
  const parameters = given === undefined ? {} : { P: { Type: 'String', Default: given } };
  if (level === 'the stack') return { Parameters: parameters, Resources: resources };
  return {
    Parameters: parameters,
    Resources: {
      C: w.nested(
        { Parameters: given === undefined ? {} : { P: { Type: 'String' } }, Resources: resources },
        given === undefined ? {} : { P: { Ref: 'P' } }
      ),
    },
  };
}

/** Rewrites every record and what AWS holds as an earlier cdkd left them: each text `to` names padded. */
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

const rows = Object.keys(PADDINGS).flatMap((padding) =>
  Object.keys(KINDS).flatMap((kind) =>
    Object.keys(SOURCES).flatMap((source) => LEVELS.map((level) => ({ padding, kind, source, level })))
  )
);

describe.each(rows.map((row) => [`${row.level}, ${row.kind}, ${row.source}, ${row.padding}`, row] as const))(
  '%s',
  (_name, { padding, kind, source, level }) => {
    const pad = PADDINGS[padding]!;
    const { node, as } = SOURCES[source]!;

    it('binds the trimmed text on a fresh deploy', async () => {
      const w = new World();
      expect(await w.deploy(templateOf(w, level, kind, node, pad('app-value')))).toBeUndefined();
      expect(KINDS[kind]!.get(w.live.get('F')!)).toBe(as('app-value'));
    });

    it('sends nothing over a record of the untrimmed value, and converges on a real change', async () => {
      const w = new World();
      const upgraded = templateOf(w, level, kind, node, pad('app-value'));
      expect(await w.deploy(upgraded)).toBeUndefined();
      // What a cdkd before #9422 recorded and sent: the values the untrimmed binding gave.
      asAnEarlierCdkd(w, { 'app-value': pad('app-value'), [as('app-value')]: as(pad('app-value')) });
      expect((await w.diff(upgraded)).changed).toEqual([]);
      w.sent = [];
      expect(await w.deploy(upgraded)).toBeUndefined();
      expect(w.sent.filter((s) => s.id === 'F')).toEqual([]);
      expect(KINDS[kind]!.get(w.live.get('F')!)).toBe(as(pad('app-value')));
      w.sent = [];
      expect(await w.deploy(upgraded)).toBeUndefined();
      expect(w.sent.filter((s) => s.id === 'F')).toEqual([]);
      expect((await w.diff(upgraded)).changed).toEqual([]);

      const changed = templateOf(w, level, kind, node, pad('other-value'));
      w.sent = [];
      expect(await w.deploy(changed)).toBeUndefined();
      expect(w.sent.filter((s) => s.id === 'F').map((s) => s.op)).toEqual(
        kind === 'create-only' ? ['create'] : ['update']
      );
      expect(KINDS[kind]!.get(w.live.get('F')!)).toBe(as('other-value'));
    });
  }
);

describe('cdkd diff over a nested stack given a padded dynamic reference (#9412)', () => {
  it.each(Object.keys(PADDINGS))('%s: shows no change after the deploy', async (padding) => {
    const w = new World();
    const template = {
      Resources: {
        C: w.nested(
          {
            Parameters: { Q: { Type: 'String' } },
            Resources: { F: { Type: 'AWS::Lambda::Function', Properties: KINDS['mutable']!.put({ Ref: 'Q' }) } },
          },
          { Q: PADDINGS[padding]!('{{resolve:ssm:/app/public:1}}') }
        ),
      },
    };
    expect(await w.deploy(template)).toBeUndefined();
    expect((await w.diff(template)).changed).toEqual([]);
  });
});

describe('the token a nested stack is given, compared as its child binds it (#9412)', () => {
  it.each(Object.keys(PADDINGS))('%s: a String parameter compares the trimmed token', (padding) => {
    const token = '{{resolve:secretsmanager:app:SecretString:long::}}';
    expect(tokenValueForComparison(PADDINGS[padding]!(token), 'String')).toBe(token);
    expect(tokenValueForComparison(PADDINGS[padding]!(token), 'CommaDelimitedList')).toEqual([token]);
  });
});

describe('a Number parameter with surrounding whitespace (#9422)', () => {
  it('reaches a text property as its trimmed text', async () => {
    const w = new World();
    const template = {
      Parameters: { N: { Type: 'Number', Default: ' 5 ' } },
      Resources: {
        F: { Type: 'AWS::Lambda::Function', Properties: KINDS['mutable']!.put({ 'Fn::Sub': 'n-${N}' }) },
      },
    };
    expect(await w.deploy(template)).toBeUndefined();
    expect(KINDS['mutable']!.get(w.live.get('F')!)).toBe('n-5');
  });
});

describe('an export alias two outputs publish (#9422)', () => {
  it("stays a change when the output that publishes it last really changed, beside a kept one", async () => {
    const w = new World();
    const template = (b: string): Bag => ({
      Parameters: { P: { Type: 'String', Default: ' x ' } },
      Resources: {
        F: { Type: 'AWS::Lambda::Function', Properties: KINDS['mutable']!.put({ Ref: 'P' }) },
      },
      Outputs: {
        A: { Value: { Ref: 'P' }, Export: { Name: 'shared' } },
        B: { Value: b, Export: { Name: 'shared' } },
      },
    });
    expect(await w.deploy(template(' x '))).toBeUndefined();
    // What a cdkd before #9422 recorded: A and its alias untrimmed.
    for (const [name, state] of w.states) {
      const outputs = { ...state.outputs, A: ' x ' };
      w.states.set(name, { ...state, outputs });
    }
    asAnEarlierCdkd(w, { x: ' x ' });
    const { outputChanges } = JSON.parse((await w.diff(template('other'))).json) as {
      outputChanges: Array<{ name: string; newValue: unknown }>;
    };
    // A is kept as recorded; B and the alias it publishes last really changed.
    expect(outputChanges.map(({ name, newValue }) => [name, newValue])).toEqual([
      ['B', 'other'],
      ['shared', 'other'],
    ]);
  });
});

describe('a padded NoEcho value an earlier cdkd recorded the MAC of (#9422)', () => {
  it.each(
    Object.keys(KINDS).flatMap((kind) => [
      [kind, true],
      [kind, false],
    ])
  )('%s, reported %s: reads as unchanged, sends nothing and replaces nothing', async (kind, reported) => {
    const { createHmac } = await import('node:crypto');
    const { formatNoEchoMac, noEchoMacBinding, noEchoMacMessage, parseNoEchoMac } = await import(
      '../../../src/deployment/noecho-value-macs.js'
    );
    // Unreported, only the MAC tells the value unchanged.
    const w = new World(reported ? [] : [kind === 'mutable' ? 'Environment' : 'UserData']);
    const template = {
      Parameters: { P: { Type: 'String', NoEcho: true, Default: ' pw-text-9422\n' } },
      Resources: { F: { Type: KINDS[kind]!.type, Properties: KINDS[kind]!.put({ Ref: 'P' }) } },
    };
    expect(await w.deploy(template)).toBeUndefined();
    // What a cdkd before #9422 sent and recorded: the value untrimmed, and its MAC.
    const state = w.states.get('R')!;
    const binding = noEchoMacBinding(state.stackInstanceId, 'R', 'us-east-1');
    const padded = (mac: unknown): unknown => {
      const parsed = parseNoEchoMac(mac);
      if (parsed === undefined) return mac;
      const message = noEchoMacMessage(binding, 'P', ' pw-text-9422\n')!;
      return formatNoEchoMac({ keyArn: parsed.keyArn, mac: createHmac('sha256', 'key').update(message).digest() });
    };
    const record = state.resources['F']!;
    const macs = Object.fromEntries(
      Object.entries((record.noEchoValueMacs ?? {}) as Record<string, Record<string, unknown>>).map(
        ([key, byName]) => [key, { ...byName, ...(Object.hasOwn(byName, 'P') && { P: padded(byName['P']) }) }]
      )
    );
    expect(JSON.stringify(macs)).not.toEqual(JSON.stringify(record.noEchoValueMacs));
    w.states.set('R', {
      ...state,
      resources: { ...state.resources, F: { ...record, noEchoValueMacs: macs as never } },
    });
    asAnEarlierCdkd(w, { 'pw-text-9422': ' pw-text-9422\n' });
    w.sent = [];
    expect(await w.deploy(template)).toBeUndefined();
    expect(w.sent.filter((s) => s.id === 'F')).toEqual([]);
    expect(KINDS[kind]!.get(w.live.get('F')!)).toBe(' pw-text-9422\n');
  });
});
