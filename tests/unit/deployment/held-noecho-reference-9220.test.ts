/**
 * A `{{resolve:...}}` reference held by a NoEcho parameter: generated over how the text is given,
 * how a property reads it, the service, and what an earlier cdkd left behind.
 */
import { createHmac } from 'node:crypto';
import { beforeEach, describe, expect, it, vi } from 'vite-plus/test';

const logged = vi.hoisted(() => ({ warn: [] as string[], all: [] as string[] }));
vi.mock('../../../src/utils/logger.js', () => {
  const line = (sink?: string[]) =>
    vi.fn((...a: unknown[]) => {
      logged.all.push(a.map(String).join(' '));
      sink?.push(a.map(String).join(' '));
    });
  const fns: Record<string, unknown> = {
    setLevel: vi.fn(),
    debug: line(),
    info: line(),
    warn: line(logged.warn),
    error: line(),
    child: () => fns,
  };
  return { getLogger: () => fns };
});
const aws = vi.hoisted(() => ({
  calls: 0,
  secret: { long: 'plain-secret-value', short: 'q7' },
  missing: false,
  sm: async (): Promise<unknown> => {
    aws.calls++;
    if (aws.missing) {
      throw Object.assign(new Error("can't find the specified secret: app"), {
        name: 'ResourceNotFoundException',
      });
    }
    return {
      SecretString: JSON.stringify(aws.secret),
      VersionId: '11111111-2222-3333-4444-555555555555',
    };
  },
  ssm: async (command: { input?: { Name?: string } }): Promise<unknown> => {
    aws.calls++;
    const secure = command.input?.Name?.startsWith('/app/secure');
    return {
      Parameter: secure
        ? { Value: 'plain-secure-value', Type: 'SecureString', Version: 1 }
        : { Value: 'public-text', Type: 'String', Version: 1 },
    };
  },
}));
const config = { region: () => Promise.resolve('us-east-1') };
vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({
    sts: { send: vi.fn().mockResolvedValue({ Account: '123456789012' }) },
    secretsManager: { send: aws.sm, config },
    ssm: { send: aws.ssm, config },
  }),
}));
vi.mock('@aws-sdk/client-cloudformation', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  CloudFormationClient: vi.fn(() => ({
    send: () => Promise.reject(new Error('DescribeType unavailable in this test')),
  })),
}));
vi.mock('@aws-sdk/client-secrets-manager', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  SecretsManagerClient: class {
    config = config;
    send = aws.sm;
    destroy(): void {}
  },
}));
vi.mock('@aws-sdk/client-ssm', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  SSMClient: class {
    config = config;
    send = aws.ssm;
    destroy(): void {}
  },
}));
vi.mock('p-limit', () => ({ default: vi.fn(() => <T>(fn: () => T) => fn()) }));

const kms = vi.hoisted(() => ({ usable: true, calls: 0 }));
const KEY_ARN = 'arn:aws:kms:us-east-1:123456789012:key/11111111-2222-3333-4444-555555555555';
vi.mock('@aws-sdk/client-kms', async (importOriginal) => {
  const { createHmac: hmac } = await import('node:crypto');
  return {
    ...(await importOriginal<object>()),
    KMSClient: class {
      async send(command: { input: { Message: Uint8Array } }): Promise<unknown> {
        kms.calls++;
        if (!kms.usable) throw Object.assign(new Error('no'), { name: 'AccessDeniedException' });
        return {
          KeyId: KEY_ARN,
          Mac: new Uint8Array(hmac('sha256', 'key').update(command.input.Message).digest()),
        };
      }
      destroy(): void {}
    },
  };
});
vi.mock('../../../src/provisioning/create-only-properties.js', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  getCreateOnlyPropertyPaths: async () => [['FunctionName']],
}));

import {
  formatNoEchoMac,
  noEchoMacBinding,
  noEchoMacMessage,
} from '../../../src/deployment/noecho-value-macs.js';
import { unreadableNoEchoError } from '../../../src/deployment/held-noecho-references.js';
import { TemplateNoEchoReresolver } from '../../../src/deployment/noecho-delete-reresolution.js';
import { clearRecordedSecretExpressions } from '../../../src/deployment/secret-redaction.js';
import type { StackState } from '../../../src/types/state.js';
import {
  deployOnce,
  PUBLIC,
  SECRET,
  SECURE,
  SHORT,
  SSM_SECURE,
  VALUE_OF,
  type Bag,
} from './_held-reference-harness.js';

const TOKENS = {
  secret: SECRET,
  short: SHORT,
  secure: SECURE,
  'ssm-secure': SSM_SECURE,
  public: PUBLIC,
};
type Service = keyof typeof TOKENS;

const WRITERS: Record<string, (text: string, type: string) => { template: Bag; options?: Bag }> = {
  default: (text, type) => ({
    template: { Parameters: { P: { Type: type, NoEcho: true, Default: text } } },
  }),
  given: (text, type) => ({
    template: { Parameters: { P: { Type: type, NoEcho: true } } },
    options: { parameters: { P: text } },
  }),
};

interface Shape {
  properties: Bag;
  /** What the parameter holds, given the token. */
  text?: (token: string) => string;
  type?: string;
  /** What AWS is sent, given what the reference stands for. */
  sent: (value: string) => Bag;
  /** Built by Fn::Sub or Fn::Join: an earlier cdkd refused a secret there, and resolved the rest. */
  built?: true;
  /** What an earlier cdkd recorded, where it is not the mask. */
  recorded?: (token: string) => Bag;
}
const variables = (X: unknown): Bag => ({ Environment: { Variables: { X, Y: 'plain' } } });
const SHAPES: Record<string, Shape> = {
  whole: { properties: { Description: { Ref: 'P' } }, sent: (v) => ({ Description: v }) },
  member: { properties: variables({ Ref: 'P' }), sent: (v) => variables(v) },
  list: { properties: { Layers: ['first', { Ref: 'P' }] }, sent: (v) => ({ Layers: ['first', v] }) },
  sub: { properties: variables({ 'Fn::Sub': 'a-${P}-b' }), built: true,
    sent: (v) => variables(`a-${v}-b`) },
  'sub map': {
    properties: variables({ 'Fn::Sub': ['a-${L}', { L: { Ref: 'P' } }] }),
    built: true,
    sent: (v) => variables(`a-${v}`),
  },
  join: {
    properties: variables({ 'Fn::Join': ['-', ['a', { Ref: 'P' }]] }),
    built: true,
    sent: (v) => variables(`a-${v}`),
  },
  'join of a list': {
    properties: variables({ 'Fn::Join': ['-', { Ref: 'P' }] }),
    type: 'CommaDelimitedList',
    text: (token) => `x,${token}`,
    built: true,
    sent: (v) => variables(`x-${v}`),
  },
  'join of a split': {
    properties: variables({ 'Fn::Join': ['-', { 'Fn::Split': ['|', { Ref: 'P' }] }] }),
    text: (token) => `x|${token}`,
    built: true,
    sent: (v) => variables(`x-${v}`),
  },
  'select of a list': {
    properties: variables({ 'Fn::Select': [1, { Ref: 'P' }] }),
    type: 'CommaDelimitedList',
    text: (token) => `x,${token}`,
    sent: (v) => variables(v),
  },
  'select of a split': {
    properties: variables({ 'Fn::Select': [1, { 'Fn::Split': ['|', { Ref: 'P' }] }] }),
    text: (token) => `x|${token}`,
    recorded: (token) => variables(token),
    sent: (v) => variables(v),
  },
  split: {
    properties: { Layers: { 'Fn::Split': ['|', { Ref: 'P' }] } },
    text: (token) => `x|${token}`,
    recorded: (token) => ({ Layers: ['***', token] }),
    sent: (v) => ({ Layers: ['x', v] }),
  },
  'part of the text': {
    properties: variables({ Ref: 'P' }),
    text: (token) => `pre-${token}-post`,
    sent: (v) => variables(`pre-${v}-post`),
  },
  base64: {
    properties: variables({ 'Fn::Base64': { Ref: 'P' } }),
    sent: (v) => variables(Buffer.from(v).toString('base64')),
  },
  if: {
    properties: variables({ 'Fn::If': ['Always', { Ref: 'P' }, 'no'] }),
    sent: (v) => variables(v),
  },
};

const FUNCTION = 'AWS::Lambda::Function';
const resource = (properties: Bag, type = FUNCTION): Bag => ({
  Conditions: { Always: { 'Fn::Equals': ['a', 'a'] } },
  Resources: { R: { Type: type, Properties: { Role: 'r', ...properties } } },
});

/** AWS over several deploys: what each resource was last sent, less what it does not report. */
class World {
  state: StackState | undefined;
  readonly live = new Map<string, Bag>();
  readonly runs: Array<Awaited<ReturnType<typeof deployOnce>>> = [];
  constructor(readonly unreported: readonly string[] = []) {}

  async deploy(template: Bag, options?: Bag) {
    logged.all.length = 0;
    logged.warn.length = 0;
    clearRecordedSecretExpressions();
    const run = await deployOnce({
      template,
      ...(this.state !== undefined && { resources: this.state.resources, outputs: this.state.outputs }),
      ...(options !== undefined && { options }),
      readBack: (id, sent) => {
        const held = sent ?? this.live.get(id);
        if (held === undefined) return undefined;
        return Object.fromEntries(Object.entries(held).filter(([k]) => !this.unreported.includes(k)));
      },
    });
    for (const { op, id, props } of run.sent) if (op !== 'delete') this.live.set(id, props);
    this.state = run.after;
    this.runs.push(run);
    return run;
  }

  /** As an earlier cdkd left it: AWS holds the text, and the MAC, where it wrote one, is of it. */
  sentTheText(text: unknown, properties: Bag, mac: boolean, recorded?: Bag): void {
    this.live.set('R', properties);
    const record = this.state!.resources['R']! as unknown as Bag;
    if (recorded !== undefined) {
      record['properties'] = { ...(record['properties'] as Bag), ...recorded };
      const token = /\{\{resolve:[^}]+\}\}/.exec(String(text))![0];
      record['referenceProvenance'] = { [token]: {} };
    }
    if (!mac) {
      delete record['noEchoValueMacs'];
      return;
    }
    const binding = noEchoMacBinding(this.state!.stackInstanceId, 's', 'us-east-1');
    const digest = createHmac('sha256', 'key')
      .update(noEchoMacMessage(binding, 'P', text)!)
      .digest();
    const key = Object.keys(properties).find((k) => k !== 'Role')!;
    record['noEchoValueMacs'] = { [key]: { P: formatNoEchoMac({ keyArn: KEY_ARN, mac: digest }) } };
  }
}

/** Without the harness's own: its backend keeps no create-token ledger. */
const warnings = (): string[] => logged.warn.filter((l) => !l.includes('create-token ledger'));

const updates = (run: { sent: Array<{ op: string; props: Bag }> }) =>
  run.sent.filter(({ op }) => op === 'update').map(({ props }) => props);

/** Nothing written or printed shows the value; a text given on the command line is hidden too. */
function expectHidden(run: { saved: unknown; journal: unknown }, value: string, text?: string): void {
  for (const surface of [run.saved, run.journal, logged.all]) {
    const shown = JSON.stringify(surface);
    const needles = [value, Buffer.from(value).toString('base64')];
    for (const needle of needles) {
      expect(shown).not.toMatch(new RegExp(`(?<![A-Za-z0-9])${needle}(?![A-Za-z0-9])`));
    }
    if (text !== undefined) expect(shown).not.toContain('{{resolve:');
  }
}

beforeEach(() => {
  aws.calls = 0;
  aws.secret = { long: 'plain-secret-value', short: 'q7' };
  aws.missing = false;
  kms.usable = true;
  kms.calls = 0;
});

const cases = Object.keys(WRITERS).flatMap((writer) =>
  Object.keys(SHAPES).flatMap((shape) =>
    (Object.keys(TOKENS) as Service[]).map((service) => ({ writer, shape, service }))
  )
);

function caseOf({ writer, shape, service }: (typeof cases)[number]) {
  const token = TOKENS[service];
  const { properties, text = (t: string) => t, type = 'String', sent, ...rest } = SHAPES[shape]!;
  const held = WRITERS[writer]!(text(token), type);
  return {
    token,
    type,
    built: rest.built === true,
    recorded: rest.recorded?.(token),
    value: VALUE_OF[token]!,
    text: text(token),
    template: { ...resource(properties), ...held.template },
    options: held.options,
    sentWith: (value: string): Bag => ({ Role: 'r', ...sent(value) }),
    sentText: (): Bag => ({ Role: 'r', ...sent(token) }),
  };
}

describe('a NoEcho parameter that holds a reference', () => {
  it.each(cases)('$shape of $service ($writer): sends the value once and shows it nowhere', async (c) => {
    const { template, options, value, text, sentWith } = caseOf(c);
    const world = new World();
    const first = await world.deploy(template, options);
    expect(first.thrown).toBeUndefined();
    expect(first.sent.map(({ props }) => props)).toEqual([sentWith(value)]);
    expectHidden(first, value, c.writer === 'given' ? text : undefined);
    expect(JSON.stringify(first.saved)).not.toContain('{{resolve:');

    const second = await world.deploy(template, options);
    expect(second.thrown).toBeUndefined();
    expect(second.sent).toEqual([]);
    expect(warnings()).toEqual([]);
    expectHidden(second, value, c.writer === 'given' ? text : undefined);
  });

  it.each(
    cases.flatMap((c) =>
      [true, false].flatMap((reported) => [true, false].map((mac) => ({ ...c, reported, mac })))
    )
  )(
    '$shape of $service ($writer): a text an earlier cdkd sent is corrected once (reported $reported, MAC $mac)',
    async (c) => {
      const { template, options, value, text, type, sentWith, sentText, built, recorded } = caseOf(c);
      if (built && c.service !== 'public') return;
      const world = new World(c.reported ? [] : ['Description', 'Environment', 'Layers']);
      await world.deploy(template, options);
      world.sentTheText(type === 'String' ? text : text.split(','), built ? sentWith(value) : sentText(), c.mac, recorded);
      const healed = await world.deploy(template, options);
      expect(healed.thrown).toBeUndefined();
      const wasRight = built && (c.reported || c.mac);
      expect(updates(healed)).toEqual(wasRight ? [] : [sentWith(value)]);
      expect(JSON.stringify(healed.after)).not.toContain('{{resolve:');
      expectHidden(healed, value, c.writer === 'given' ? text : undefined);
      const again = await world.deploy(template, options);
      expect(again.sent).toEqual([]);
    }
  );

  it.each([true, false])('a rotated secret is not sent (reported %s)', async (reported) => {
    const { template } = caseOf({ writer: 'default', shape: 'member', service: 'secret' });
    const world = new World(reported ? [] : ['Environment']);
    await world.deploy(template);
    aws.secret = { long: 'rotated-secret-value', short: 'z9' };
    const run = await world.deploy(template);
    expect(run.thrown).toBeUndefined();
    expect(run.sent).toEqual([]);
    expect(logged.all.some((l) => l.includes('was rotated'))).toBe(reported);
    expectHidden(run, 'rotated-secret-value');
    expectHidden(run, 'plain-secret-value');
  });

  it.each([true, false])('another reference in the parameter is sent (reported %s)', async (reported) => {
    const world = new World(reported ? [] : ['Environment']);
    await world.deploy(caseOf({ writer: 'default', shape: 'sub', service: 'secret' }).template);
    const next = caseOf({ writer: 'default', shape: 'sub', service: 'secure' });
    const run = await world.deploy(next.template);
    expect(updates(run)).toEqual([next.sentWith(next.value)]);
    expect((await world.deploy(next.template)).sent).toEqual([]);
  });
});

describe('without a usable KMS key', () => {
  it('sends a property AWS does not report on every deploy, and says so in one line', async () => {
    const { template } = caseOf({ writer: 'default', shape: 'member', service: 'secret' });
    const both = structuredClone(template) as { Resources: Record<string, unknown> };
    both.Resources['S'] = structuredClone(both.Resources['R']);
    const world = new World(['Environment']);
    kms.usable = false;
    const first = await world.deploy(both);
    expect(first.sent).toHaveLength(2);
    for (let i = 0; i < 2; i++) {
      const run = await world.deploy(both);
      expect(updates(run)).toHaveLength(2);
      expect(warnings()).toHaveLength(1);
      expect(warnings()[0]).toMatch(/R\.Environment, S\.Environment.*kms:GenerateMac/);
    }
    kms.usable = true;
    expect(updates(await world.deploy(both))).toHaveLength(2);
    const settled = await world.deploy(both);
    expect(settled.sent).toEqual([]);
    expect(warnings()).toEqual([]);
  });

  it.each([
    ['another reference', SECURE, 'plain-secure-value'],
    ['a literal', 'literal-value-two', 'literal-value-two'],
  ])('applies a change of the parameter to %s, and compares again once the key is back', async (_label, next, value) => {
    const template = (text: string): Bag => ({
      ...resource({ Environment: { Variables: { X: { Ref: 'P' } } } }),
      Parameters: { P: { Type: 'String', NoEcho: true, Default: text } },
    });
    const world = new World(['Environment']);
    await world.deploy(template(SECRET));
    kms.usable = false;
    const run = await world.deploy(template(next));
    expect(updates(run)).toEqual([{ Role: 'r', Environment: { Variables: { X: value } } }]);
    kms.usable = true;
    // A MAC of the earlier value must not pass for the one just sent.
    expect(updates(await world.deploy(template(SECRET)))).toEqual([
      { Role: 'r', Environment: { Variables: { X: 'plain-secret-value' } } },
    ]);
    expect((await world.deploy(template(SECRET))).sent).toEqual([]);
  });

  it('still corrects a text AWS reports', async () => {
    const c = caseOf({ writer: 'default', shape: 'member', service: 'secret' });
    const world = new World();
    await world.deploy(c.template);
    world.sentTheText(c.text, c.sentText(), true);
    kms.usable = false;
    expect(updates(await world.deploy(c.template))).toEqual([c.sentWith(c.value)]);
    expect((await world.deploy(c.template)).sent).toEqual([]);
  });
});

describe('a create-only property', () => {
  const named = (token: string): Bag => ({
    ...resource({ FunctionName: { Ref: 'P' } }),
    Parameters: { P: { Type: 'String', NoEcho: true, Default: token } },
  });
  const cell = [true, false].flatMap((reported) => [true, false].map((mac) => ({ reported, mac })));

  it.each(cell)('is not replaced over a text it was sent (reported $reported, MAC $mac)', async (c) => {
    const world = new World(c.reported ? [] : ['FunctionName']);
    await world.deploy(named(SECRET));
    world.sentTheText(SECRET, { Role: 'r', FunctionName: SECRET }, c.mac);
    const run = await world.deploy(named(SECRET));
    expect(run.thrown).toBeUndefined();
    expect(run.sent).toEqual([]);
    expect(warnings()).toHaveLength(1);
    expect(warnings()[0]).toContain('--recreate-via-sdk-provider R');
  });

  it.each(cell)('is not replaced where the record holds the text (reported $reported, MAC $mac)', async (c) => {
    const template = {
      ...resource({ FunctionName: { 'Fn::Select': [1, { 'Fn::Split': ['|', { Ref: 'P' }] }] } }),
      Parameters: { P: { Type: 'String', NoEcho: true, Default: `x|${SECRET}` } },
    };
    const world = new World(c.reported ? [] : ['FunctionName']);
    await world.deploy(template);
    world.sentTheText(`x|${SECRET}`, { Role: 'r', FunctionName: SECRET }, c.mac, { FunctionName: SECRET });
    const run = await world.deploy(template);
    expect(run.thrown).toBeUndefined();
    expect(run.sent).toEqual([]);
    expect(warnings()).toHaveLength(1);
  });

  it.each([true, false])('is not replaced or warned about after a rotation (reported %s)', async (reported) => {
    const world = new World(reported ? [] : ['FunctionName']);
    await world.deploy(named(SECRET));
    aws.secret = { long: 'rotated-secret-value', short: 'z9' };
    const run = await world.deploy(named(SECRET));
    expect(run.sent).toEqual([]);
    expect(warnings()).toEqual([]);
  });

  it.each([true, false])('is replaced, or warned about, when another parameter it reads changes (reported %s)', async (reported) => {
    const joined = (q: string): Bag => ({
      ...resource({ FunctionName: { 'Fn::Join': ['-', [{ Ref: 'P' }, { Ref: 'Q' }]] } }),
      Parameters: {
        P: { Type: 'String', NoEcho: true, Default: PUBLIC },
        Q: { Type: 'String', NoEcho: true, Default: q },
      },
    });
    const world = new World(reported ? [] : ['FunctionName']);
    await world.deploy(joined('first-value'));
    const macs = (): Bag => (world.state!.resources['R'] as unknown as { noEchoValueMacs: Bag }).noEchoValueMacs;
    const q = (macs()['FunctionName'] as Bag)['Q'];
    world.sentTheText(PUBLIC, { Role: 'r', FunctionName: 'public-text-first-value' }, true);
    (macs()['FunctionName'] as Bag)['Q'] = q;
    const run = await world.deploy(joined('second-value'));
    if (reported) {
      // The harness gives each create the same physical id, which stops the run after it.
      expect(run.sent.find(({ op }) => op === 'create')?.props['FunctionName']).toBe('public-text-second-value');
    } else {
      expect(run.thrown).toBeUndefined();
      expect(warnings().filter((l) => l.includes('is not applied'))).toHaveLength(1);
    }
  });
});

describe('a custom resource', () => {
  const custom = (token: string, extra: Bag = {}): Bag => ({
    ...resource({ ServiceToken: 'arn:aws:lambda:us-east-1:123456789012:function:f', Secret: { Ref: 'P' }, ...extra }, 'Custom::Thing'),
    Parameters: { P: { Type: 'String', NoEcho: true, Default: token } },
  });
  const deployed = async (token: string): Promise<World> => {
    const world = new World();
    await world.deploy(custom('literal-noecho-value'));
    world.sentTheText(token, { Role: 'r', Secret: token }, true);
    return world;
  };

  it.each([SECRET, SHORT, SECURE, SSM_SECURE])('is refused before anything changes (%s)', async (token) => {
    const run = await new World().deploy(custom(token));
    expect(String(run.thrown)).toContain('does not support secure dynamic references');
    expect(run.sent).toEqual([]);
  });

  it.each([
    ['true', 0],
    ['false', 1],
  ])('that reads the secret only where a condition is %s', async (secretIf, sends) => {
    const template = custom(SECRET);
    const { R } = template['Resources'] as { R: { Properties: Bag } };
    R.Properties['Secret'] = { 'Fn::If': ['Never', { Ref: 'P' }, 'open'] };
    template['Conditions'] = { Never: { 'Fn::Equals': [secretIf, 'true'] } };
    const run = await new World().deploy(template);
    expect(run.sent).toHaveLength(sends);
    expect(run.thrown === undefined).toBe(sends === 1);
  });

  it('is given the value of a plain reference', async () => {
    const run = await new World().deploy(custom(PUBLIC));
    expect(run.thrown).toBeUndefined();
    expect(run.sent[0]?.props['Secret']).toBe('public-text');
  });

  it.each([SECRET, SECURE])('is left as it is when an earlier cdkd gave it the text %s, and named once', async (token) => {
    const world = await deployed(token);
    const run = await world.deploy(custom(token));
    expect(run.thrown).toBeUndefined();
    expect(run.sent).toEqual([]);
    expect(logged.warn.filter((l) => l.includes('gave this custom resource the text'))).toHaveLength(1);
    const again = await world.deploy(custom(token));
    expect(again.sent).toEqual([]);
    expect(warnings()).toEqual([]);
  });

  it('is refused when it changes', async () => {
    const world = await deployed(SECRET);
    const run = await world.deploy(custom(SECRET, { Other: 'new' }));
    expect(run.thrown).toBeDefined();
    expect(run.sent).toEqual([]);
  });

  it('is refused when the parameter names another secret', async () => {
    const world = await deployed(SECRET);
    await world.deploy(custom(SECRET));
    const run = await world.deploy(custom(SHORT));
    expect(run.thrown).toBeDefined();
    expect(run.sent).toEqual([]);
  });
});

describe('a reference that cannot be read', () => {
  it('is hidden in any message about it', () => {
    const token = '{{resolve:secretsmanager:app/db:SecretString:long::}}';
    for (const detail of [`cannot read ${token}`, `x|${token}`, 'no secret named app/db']) {
      const { message } = unreadableNoEchoError('P', `x|${token}`, new Error(detail));
      expect(message).toContain('The NoEcho parameter P');
      expect(message).not.toMatch(/app\/db|:long:/);
    }
  });

  it.each([
    ['the secret does not exist', () => (aws.missing = true)],
    ['the secret has no such key', () => (aws.secret = {} as never)],
  ])('fails the resource that needs it without printing the reference: %s', async (_label, make) => {
    make();
    const { template, options } = caseOf({ writer: 'given', shape: 'member', service: 'secret' });
    const run = await new World().deploy(template, options);
    expect(run.sent).toEqual([]);
    expect(run.thrown).toBeDefined();
    expect(logged.all.join('\n') + String(run.thrown)).not.toMatch(/:app:|:long:/);
    expect(logged.all.join('\n') + String(run.thrown)).toContain('The NoEcho parameter P');
  });

  const reads: Record<string, unknown> = {
    Ref: { Ref: 'P' },
    Sub: { 'Fn::Sub': 'x-${P}' },
    'Sub with a map beside it': { 'Fn::Sub': ['${A}-${P}', { A: 'a' }] },
    'Sub map': { 'Fn::Sub': ['x-${A}', { A: { Ref: 'P' } }] },
    'Sub in a Sub': { 'Fn::Sub': ['x-${A}', { A: { 'Fn::Sub': 'y-${P}' } }] },
    'Sub in an If': { 'Fn::If': ['Always', { 'Fn::Sub': 'x-${P}' }, 'no'] },
    'Sub in a Join': { 'Fn::Join': ['-', ['a', { 'Fn::Sub': 'x-${P}' }]] },
    'Sub in Base64': { 'Fn::Base64': { 'Fn::Sub': 'x-${P}' } },
    Join: { 'Fn::Join': ['-', ['x', { Ref: 'P' }]] },
  };
  const readsP = (Description: unknown, noEcho: boolean, Outputs?: Bag): Bag => ({
    ...resource({ Description }),
    Parameters: { P: { Type: 'String', ...(noEcho && { NoEcho: true }), Default: SECRET } },
    ...(Outputs !== undefined && { Outputs }),
  });
  const forms = Object.entries(reads).flatMap(([form, node]) =>
    [true, false].map((noEcho) => ({ form, node, noEcho }))
  );

  it.each(forms)('stops a create that reads it with $form (NoEcho $noEcho)', async ({ node, noEcho }) => {
    aws.missing = true;
    const world = new World();
    const run = await world.deploy(readsP(node, noEcho));
    expect(run.sent).toEqual([]);
    expect(run.thrown).toBeDefined();
    aws.missing = false;
    const fixed = await world.deploy(readsP(node, noEcho));
    expect(fixed.thrown).toBeUndefined();
    expect(fixed.sent).toHaveLength(1);
    expect(JSON.stringify(fixed.sent)).not.toContain('${P}');
  });

  it.each(forms)('stops an update that comes to read it with $form (NoEcho $noEcho)', async ({ node, noEcho }) => {
    const world = new World();
    await world.deploy(readsP('plain', noEcho));
    aws.missing = true;
    const run = await world.deploy(readsP(node, noEcho));
    expect(run.sent).toEqual([]);
    expect(run.thrown).toBeDefined();
  });

  it.each(forms)('never becomes a placeholder in an output that reads it with $form (NoEcho $noEcho)', async ({ node, noEcho }) => {
    aws.missing = true;
    const run = await new World().deploy(
      readsP('plain', noEcho, { O: { Value: node, Export: { Name: 'exported' } } })
    );
    const asRef = await new World().deploy(
      readsP('plain', noEcho, { O: { Value: { Ref: 'P' }, Export: { Name: 'exported' } } })
    );
    expect(JSON.stringify(run.saved)).not.toContain('${P}');
    expect(Object.keys(run.after.outputs ?? {})).toEqual(Object.keys(asRef.after.outputs ?? {}));
    expect(run.thrown === undefined).toBe(asRef.thrown === undefined);
  });

  it('does not stop a deploy whose resource already has the value', async () => {
    const { template } = caseOf({ writer: 'default', shape: 'member', service: 'secret' });
    const world = new World();
    await world.deploy(template);
    aws.missing = true;
    const run = await world.deploy(template);
    expect(run.thrown).toBeUndefined();
    expect(run.sent).toEqual([]);
    expect(logged.all.some((l) => l.includes('was rotated'))).toBe(false);
  });

  it('stops one that would send the text beside another change', async () => {
    const c = caseOf({ writer: 'default', shape: 'member', service: 'secret' });
    const world = new World();
    await world.deploy(c.template);
    aws.missing = true;
    const changed = structuredClone(c.template) as { Resources: { R: { Properties: Bag } } };
    changed.Resources.R.Properties['Description'] = 'new';
    const run = await world.deploy(changed);
    expect(run.thrown).toBeDefined();
    expect(run.sent).toEqual([]);
  });
});

describe('what reads the text', () => {
  it('a condition compares the text, and a parameter only it reads is not looked up', async () => {
    const run = await new World().deploy({
      Parameters: { P: { Type: 'String', NoEcho: true, Default: SECRET } },
      Conditions: { IsText: {
          'Fn::Equals': [{ 'Fn::Select': [1, { 'Fn::Split': [':', { Ref: 'P' }] }] }, 'secretsmanager'],
        } },
      Resources: {
        R: { Type: FUNCTION, Properties: { Description: { 'Fn::If': ['IsText', 'text', 'value'] } } },
      },
    });
    expect(run.sent[0]?.props).toEqual({ Description: 'text' });
    expect(aws.calls).toBe(0);
  });

  it('a condition compares the padded text trimmed, as CloudFormation does (#9406)', async () => {
    const run = await new World().deploy({
      Parameters: { P: { Type: 'String', NoEcho: true, Default: ` prod|${SECRET} ` } },
      Conditions: { IsProd: {
          'Fn::Equals': [{ 'Fn::Select': [0, { 'Fn::Split': ['|', { Ref: 'P' }] }] }, 'prod'],
        } },
      Resources: {
        R: { Type: FUNCTION, Properties: { Description: { 'Fn::If': ['IsProd', 'prod', 'other'] } } },
      },
    });
    expect(run.sent[0]?.props).toEqual({ Description: 'prod' });
  });

  it('a stack whose NoEcho parameter holds no reference reads no secret and makes one MAC', async () => {
    await new World().deploy({
      ...resource({ Description: { Ref: 'P' } }),
      Parameters: { P: { Type: 'String', NoEcho: true, Default: 'literal-noecho' } },
    });
    expect(aws.calls).toBe(0);
    expect(kms.calls).toBe(1);
  });
});

describe('an output', () => {
  const token = SECRET;
  it.each([
    ['Ref', { Ref: 'P' }],
    ['Sub', { 'Fn::Sub': 'a-${P}' }],
    ['Join', { 'Fn::Join': ['-', ['a', { Ref: 'P' }]] }],
    ['Select of a Split', { 'Fn::Select': [0, { 'Fn::Split': ['|', { Ref: 'P' }] }] }],
  ])('%s shows neither the value nor a text given on the command line', async (_label, Value) => {
    const template = {
      ...resource({ Description: { Ref: 'P' } }),
      Parameters: { P: { Type: 'String', NoEcho: true } },
      Outputs: { O: { Value, Export: { Name: 'exported' } } },
    };
    const world = new World();
    const run = await world.deploy(template, { parameters: { P: token } });
    expect(run.thrown).toBeUndefined();
    expectHidden(run, 'plain-secret-value', token);
    expect((await world.deploy(template, { parameters: { P: token } })).sent).toEqual([]);
  });
});

describe('the Delete event of a custom resource', () => {
  const valuesFor = async (token: string, node: unknown) => {
    const arn = 'arn:aws:lambda:us-east-1:123456789012:function:f';
    const reresolver = new TemplateNoEchoReresolver({
      template: {
        Parameters: { P: { Type: 'String', NoEcho: true, Default: token } },
        Resources: {
          R: { Type: 'Custom::Thing', Properties: { ServiceToken: arn, Secret: node } },
        },
      } as never,
      stackName: 's',
      region: 'us-east-1',
    });
    return reresolver.valuesFor('R', {
      physicalId: 'p',
      resourceType: 'Custom::Thing',
      properties: { ServiceToken: arn, Secret: '***' },
      attributes: {},
      noEchoLeaves: [['Secret']],
    } as never);
  };

  it.each([SECRET, SHORT, SECURE])('carries the text of %s, never the value', async (token) => {
    logged.all.length = 0;
    const values = await valuesFor(token, { Ref: 'P' });
    expect(values?.leaves).toEqual([{ coordinate: ['Secret'], value: token }]);
    // Only the answer tells a SecureString from a plain parameter.
    expect(aws.calls).toBe(token === SECURE ? 1 : 0);
    expect(JSON.stringify(logged.all)).not.toMatch(/plain-secret-value|plain-secure-value/);
  });

  it.each([SECRET, SHORT, SECURE])('carries the text of %s inside another one', async (token) => {
    const values = await valuesFor(token, { 'Fn::Sub': 'a-${P}' });
    expect(values?.leaves).toEqual([{ coordinate: ['Secret'], value: `a-${token}` }]);
  });

  it.each([
    ['Ref', { Ref: 'P' }, 'public-text'],
    ['Sub', { 'Fn::Sub': 'a-${P}' }, 'a-public-text'],
  ])('carries the value of a plain parameter through %s', async (_label, node, value) => {
    expect((await valuesFor(PUBLIC, node))?.leaves).toEqual([{ coordinate: ['Secret'], value }]);
    expect(JSON.stringify(logged.all)).not.toContain('public-text');
  });
});

describe('an update that sends nothing is journaled as one', () => {
  /** The journaled op of R in a deploy that fails on another resource, after R is done. */
  const journaled = async (world: World, template: Bag) => {
    const update = vi.fn(async (_id: string, physicalId: string) => ({
      physicalId,
      wasReplaced: false,
      attributes: {},
    }));
    const failing = structuredClone(template);
    (failing['Resources'] as Bag)['Fails'] = { Type: FUNCTION, Properties: { Role: 'r' } };
    const run = await deployOnce({
      template: failing,
      resources: world.state!.resources,
      options: { noRollback: true },
      provider: {
        create: async () => {
          await new Promise((done) => setTimeout(done, 100));
          throw new Error('refused by AWS');
        },
        update,
        readCurrentState: async () => world.live.get('R'),
      },
    });
    expect(String(run.thrown)).toContain('Fails');
    const ops = run.journal
      .flat()
      .flatMap((arg) => ((arg as { operations?: Bag[] } | undefined)?.operations ?? []) as Bag[])
      .filter((op) => op['logicalId'] === 'R');
    expect(ops).toHaveLength(1);
    return { op: ops[0]!, sends: update.mock.calls.length };
  };
  const held = (token: string, extra: Bag = {}): Bag => ({
    ...resource({ Description: { Ref: 'P' }, ...extra }),
    Parameters: { P: { Type: 'String', NoEcho: true, Default: token } },
  });

  it('a custom resource an earlier cdkd gave the text', async () => {
    const custom = (token: string): Bag => ({
      ...resource({ ServiceToken: 'arn:aws:lambda:us-east-1:123456789012:function:f', Secret: { Ref: 'P' } }, 'Custom::Thing'),
      Parameters: { P: { Type: 'String', NoEcho: true, Default: token } },
    });
    const world = new World();
    await world.deploy(custom('literal-noecho-value'));
    world.sentTheText(SECRET, { Role: 'r', Secret: SECRET }, true);
    const { op, sends } = await journaled(world, custom(SECRET));
    expect(sends).toBe(0);
    expect(op['nothingSent']).toBe(true);
  });

  it('a value AWS already holds', async () => {
    const world = new World();
    await world.deploy(held(SECRET));
    aws.secret = { long: 'rotated-secret-value', short: 'z9' };
    const { op, sends } = await journaled(world, held(SECRET));
    expect(sends).toBe(0);
    expect(op['nothingSent']).toBe(true);
  });

  it('only a template policy', async () => {
    const plain = resource({ Description: 'd' });
    const world = new World();
    await world.deploy(plain);
    const retained = structuredClone(plain);
    ((retained['Resources'] as Bag)['R'] as Bag)['DeletionPolicy'] = 'Retain';
    const { op, sends } = await journaled(world, retained);
    expect(sends).toBe(0);
    expect(op['nothingSent']).toBe(true);
  });

  it('but not one that sends', async () => {
    const world = new World();
    await world.deploy(held(SECRET));
    const { op, sends } = await journaled(world, held(SECRET, { Role: 'other' }));
    expect(sends).toBe(1);
    expect(op).not.toHaveProperty('nothingSent');
  });
});
