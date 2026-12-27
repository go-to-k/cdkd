/**
 * Every way a text can hold a secret or the user's own asterisks, through every route to a reader,
 * over the life of a stack: AWS holds what the template gives, and no healthy deploy sends anything.
 */
import { createHash } from 'node:crypto';
import { describe, expect, it, vi } from 'vite-plus/test';
const O = vi.hoisted(() => ({ version: 1 }));
vi.mock('../../../src/utils/logger.js', () => {
  const fns: Record<string, unknown> = {
    ...Object.fromEntries(['setLevel', 'debug', 'info', 'warn', 'error'].map((n) => [n, vi.fn()])),
    child: () => fns,
  };
  return { getLogger: () => fns };
});
vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({
    sts: { send: async () => ({ Account: '123456789012' }) },
    secretsManager: {
      send: async ({ input }: { input: { SecretId: string; VersionId?: string } }) => {
        const v = input.VersionId ? Number(input.VersionId.slice(-1)) : O.version;
        return {
          SecretString: ['alphaalpha-alphaone-n1', 'deltadelta-deltaone-n2'][v - 1],
          ARN: `arn:${input.SecretId}`,
          VersionId: `00000000-0000-4000-8000-00000000000${v}`,
        };
      },
    },
  }),
}));
vi.mock('@aws-sdk/client-kms', async (actual) =>
  (await import('./_held-reference-doubles.js')).kmsModule(await actual<object>())
);

import { loadProviderClasses } from '../../../src/provisioning/register-providers.js';
import { secretSplitHarness, type Harness } from './_secret-split-harness.js';
import EARLIER_RECORDS from './_secret-form-main-records.json' with { type: 'json' };
await loadProviderClasses();
const REF = '{{resolve:secretsmanager:db}}';
const cut = (i: number, d: string, v: unknown) => ({ 'Fn::Select': [i, { 'Fn::Split': [d, v] }] });
const get = (id: string, a: string) => ({ 'Fn::GetAtt': [id, a] });
const join = (...v: unknown[]) => ({ 'Fn::Join': ['', v] });
const nested = (child: object, Parameters?: object) => ({
  Type: 'AWS::CloudFormation::Stack',
  Properties: { TemplateURL: createHash('sha256').update(JSON.stringify(child)).digest('hex'), ...(Parameters && { Parameters }) },
});

const nn = { Ref: 'Pw' };
const VALUES: Record<string, (t: string) => unknown> = {
  whole: () => REF,
  piece: () => cut(0, '-', REF),
  short: (t) => join(`${t}-`, cut(2, '-', REF), '-x'),
  joined: (t) => join('user:', REF, `@${t}-host`),
  joinedPiece: (t) => join('user:', cut(1, '-', REF), `@${t}-host`),
  b64: () => ({ 'Fn::Base64': REF }),
  b64joined: (t) => join(`${t}-`, { 'Fn::Base64': join('u:', REF) }),
  noecho: (t) => join(`${t}-`, nn, '-x'),
  sub: (t) => ({ 'Fn::Sub': `${t}-{{resolve:secretsmanager:db}}-x` }),
  ...Object.fromEntries(
    ['*', '***', '****', '******'].flatMap((a) => [
      [`own${a.length}`, (t: string) => `pw ${a}-${t}-tail`],
      [`own${a.length}whole`, (t: string) => join(`${a} ${t}-`, REF)],
      [`own${a.length}beside`, (t: string) => join(`${t}-user:${a}@`, REF, `-${a}`)],
      [`own${a.length}piece`, (t: string) => join(`${a}-${t}-`, cut(1, '-', REF))],
      [`own${a.length}b64`, (t: string) => join(`${a}-${t}-`, { 'Fn::Base64': REF })],
      [`own${a.length}noecho`, (t: string) => join(`${a}-${t}-`, nn)],
    ])
  ),
};
type N = (v: unknown) => unknown;
const lambda = (Variables: object, d: string) => ({ Type: 'AWS::Lambda::Function', Properties: { Handler: 'i.h', Runtime: 'nodejs22.x', Description: d, Environment: { Variables } } });
const ssm = (Value: unknown, d: string) => ({ Type: 'AWS::SSM::Parameter', Properties: { Type: 'String', Value, Description: d } });
const READERS: Record<string, (v: unknown, d: string) => object> = {
  all: (v, d) => ssm(v, d),
  cut0: (v, d) => ssm(cut(0, '-', v), d),
  cut1: (v, d) => ssm(cut(1, '-', v), d),
  join: (v, d) => ssm(join('x-', v), d),
  joinCut: (v, d) => ssm(join('x-', cut(1, '-', v), '/'), d),
  b64: (v, d) => ssm({ 'Fn::Base64': v }, d),
  map: (v, d) => lambda({ A: v, B: 'x', C: cut(1, '-', v) }, d),
  direct: (v, d) => ssm(join(v, '|', REF), d),
  directMap: (v, d) => lambda({ A: v, B: cut(1, '-', REF) }, d),
};
const SECRET = ['alphaalpha-alphaone-n1', 'deltadelta-deltaone-n2'];
/** What a node gives, worked out apart from cdkd. */
function calc(node: unknown, ver: number): unknown {
  if (typeof node === 'string') return node.replaceAll(REF, SECRET[ver - 1]!);
  if (Array.isArray(node)) return node.map((n) => calc(n, ver));
  if (node === null || typeof node !== 'object') return node;
  const [[k, a]] = Object.entries(node) as [[string, never]];
  if (k === 'Ref') return 'pwpwpwpw-pwone';
  if (k === 'Fn::Join') return (calc(a[1], ver) as string[]).join(a[0]);
  if (k === 'Fn::Split') return (calc(a[1], ver) as string).split(a[0]);
  if (k === 'Fn::Select') return (calc(a[1], ver) as string[])[a[0] as number];
  if (k === 'Fn::Base64') return Buffer.from(calc(a, ver) as string).toString('base64');
  if (k === 'Fn::Sub') return calc(a, ver);
  return Object.fromEntries(Object.entries(node).map(([x, y]) => [x, calc(y, ver)]));
}

const F = {
  F: { Type: 'AWS::SSM::Parameter', DependsOn: 'R', Properties: { Type: 'String', Value: 'f' } },
};
const ROUTES = ['same', 'nested', 'output', 'import'] as const;
type Stacks = Array<[string, object, object?]>;
interface Row {
  value: string;
  reader: string;
  route: (typeof ROUTES)[number];
}

function stacks({ value, reader, route }: Row, text: string, d: string, more: object = {}): Stacks {
  const Parameters = { Pw: { Type: 'String', NoEcho: true, Default: 'pwpwpwpw-pwone' } };
  const top = value.includes('noecho') ? { Parameters } : {};
  const P = ssm(VALUES[value]!(text), 'a');
  const R = (from: unknown) => ({ R: READERS[reader]!(from, d), ...more });
  const node = get('P', 'Value');
  if (route === 'same') return [['q', { ...top, Resources: { P, ...R(node) } }]];
  if (route === 'nested') {
    const child = { ...top, Resources: { P }, Outputs: { O: { Value: node } } };
    return [['q', { Resources: { Child: nested(child), ...R(get('Child', 'Outputs.O')) } }, child]];
  }
  const O = { Value: node, ...(route === 'import' && { Export: { Name: 'o' } }) };
  const from =
    route === 'import'
      ? { 'Fn::ImportValue': 'o' }
      : { 'Fn::GetStackOutput': { StackName: 'q', OutputName: 'O' } };
  return [
    ['q', { ...top, Resources: { P }, Outputs: { O } }],
    ['c', { Resources: R(from) }],
  ];
}

function harness(created = 0): Harness {
  const h = secretSplitHarness(created);
  h.readsBack = true;
  h.echo = (sent) => ('Value' in sent ? { Value: sent['Value'], Type: sent['Type'] } : {});
  return h;
}

let reason = '';
/** What each deploy sent, or `refused`. */
async function deploy(h: Harness, all: Stacks, options = {}): Promise<string[]> {
  const sent: string[] = [];
  for (const [stack, template, child] of all) {
    h.stack = stack;
    try {
      await h.deploy(structuredClone(template) as never, options, child as never);
    } catch (thrown) {
      sent.push('refused');
      for (let at = thrown as Error | undefined; at; at = at.cause as Error | undefined) reason = at.message;
    }
    sent.push(...h.sent);
  }
  return sent;
}

/** The properties the reader must hold, at the version of the secret it was sent. */
const wanted = (row: Row, text: string, d: string, version: number): unknown =>
  calc(
    (READERS[row.reader]!(VALUES[row.value]!(text), d) as { Properties: object }).Properties,
    version
  );

const eitherVersion = ({ value, reader }: Row, text: string, d: string): unknown[] =>
  [1, 2].flatMap((sent) =>
    [1, 2].map((now) => {
      const held = calc(VALUES[value]!(text), sent);
      return calc((READERS[reader]!(held, d) as { Properties: object }).Properties, now);
    })
  );

interface Saved {
  states: Array<[string, never]>;
  live: Array<[string, never]>;
  copies: Array<[string, never]>;
}
/** What the cdkd before this change wrote for the same rows, by `value reader route`. */
const EARLIER = EARLIER_RECORDS as unknown as Record<string, Saved>;

async function check(row: Row, earlier?: Saved): Promise<void> {
  const at = (text: string, d: string, more = {}) => stacks(row, text, d, more);
  const start = async (): Promise<Harness> => {
    O.version = 1;
    if (earlier !== undefined) {
      const loaded = harness(100);
      const { states, live, copies } = structuredClone(earlier);
      for (const [stack, state] of states) loaded.states.set(stack, state);
      for (const [id, sent] of live) loaded.live.set(id, sent);
      for (const [id, sent] of copies) loaded.copies.set(id, sent);
      return loaded;
    }
    const h = harness();
    expect(await deploy(h, at('n1', 'a'))).not.toContain('refused');
    return h;
  };
  const settled = async (h: Harness, text: string, d: string, step: string): Promise<void> => {
    expect(await deploy(h, at(text, d)), `${step}: sent`).not.toContain('refused');
    expect(h.live.get('R'), step).toEqual(wanted(row, text, d, O.version));
    expect(await deploy(h, at(text, d)), `${step}: again`).toEqual([]);
  };

  const healthy = await start();
  expect(await deploy(healthy, at('n1', 'a')), 'healthy').toEqual([]);
  await settled(healthy, 'n1', 'b', 'the reader edited');
  // An export in use is not moved.
  if (row.route !== 'import') await settled(healthy, 'n2', 'b', 'the public text edited');

  const rotated = await start();
  O.version = 2;
  expect(await deploy(rotated, at('n1', 'b')), 'edited after a rotation').not.toContain('refused');
  // Its producer is not deployed again, and may hold the version from before.
  expect(eitherVersion(row, 'n1', 'b')).toContainEqual(rotated.live.get('R'));
  await deploy(rotated, at('n1', 'b'));
  expect(await deploy(rotated, at('n1', 'b')), 'settled after a rotation').toEqual([]);

  for (const noRollback of [false, true]) {
    const failed = await start();
    failed.refused.add('F');
    // Another stack deploys its reader after the producer, and a `NoEcho` value is not kept.
    const text = /same|nested/.test(row.route) && !row.value.includes('noecho') ? 'n2' : 'n1';
    expect(await deploy(failed, at(text, 'b', F), { noRollback })).toContain('refused');
    failed.refused.clear();
    if (noRollback) {
      failed.stack = row.route === 'output' || row.route === 'import' ? 'c' : 'q';
      await failed.rollback({ force: true });
    }
    expect(failed.live.get('R'), 'rolled back').toEqual(wanted(row, 'n1', 'a', 1));
    await settled(failed, 'n1', 'a', 'after a rollback');
  }

  if (earlier !== undefined) return;
  const first = harness();
  O.version = 1;
  first.refused.add('F');
  await deploy(first, at('n1', 'a', F));
  first.refused.clear();
  await settled(first, 'n1', 'a', 'after a first deploy that failed');
}

/** Rows that cannot deploy, or whose limit the documentation states. */
function isLeftOut({ value, reader, route }: Row): boolean {
  // No such part, which CloudFormation refuses too.
  if (/^(b64|piece)$/.test(value) && /^(cut1|joinCut|map)$/.test(reader)) return true;
  // The record of another stack cannot supply a `NoEcho` value.
  if (value.includes('noecho') && route !== 'same') return true;
  // Asterisks alone are the mask itself, where the text they are cut from hides a value.
  return /^own([36](piece|b64)|[346]noecho)$/.test(value) && reader === 'cut0';
}

const readers = Object.keys(READERS);
describe('a value, its route and its reader', () => {
  Object.keys(VALUES).forEach((value, index) => {
    // Each value meets four readers, and each reader every route.
    const rows: Row[] = value.includes('noecho')
      ? readers.map((reader) => ({ value, reader, route: 'same' }))
      : ROUTES.map((route, turn) => ({
          value,
          reader: readers[(index + turn * 2) % readers.length]!,
          route,
        }));
    it(value, { timeout: 60_000 }, async () => {
      for (const row of rows.filter((candidate) => !isLeftOut(candidate))) {
        await check(row).catch((error: Error) => {
          throw new Error(`${row.reader} through ${row.route}: ${error.message} ${reason}`);
        });
      }
    });
  });
});

describe('a value beside the same secret read directly', () => {
  it.each(ROUTES.flatMap((route) => ['direct', 'directMap'].map((reader) => ({ reader, route }))))(
    '$reader, $route',
    ({ reader, route }) => check({ value: 'whole', reader, route })
  );
});

/** The earlier cdkd cannot edit these readers itself: only the named step is compared. */
const PARTIAL = {
  'own3piece join output': 'edit',
  'own3piece join same': 'rollback',
  'own3beside map output': 'rollback',
  'own4b64 direct import': 'rollback',
  'own3beside cut0 nested': 'never the mask',
} as const;
describe('one step on a record of an earlier cdkd', () => {
  it.each(Object.entries(PARTIAL))('%s: %s', async (name, step) => {
    const [value, reader, route] = name.split(' ') as [string, string, Row['route']];
    const row = { value, reader, route };
    const h = harness(100);
    O.version = 1;
    const { states, live, copies } = structuredClone(EARLIER[name]!);
    for (const [stack, state] of states) h.states.set(stack, state);
    for (const [id, sent] of live) h.live.set(id, sent);
    for (const [id, sent] of copies) h.copies.set(id, sent);
    if (step === 'edit') {
      await deploy(h, stacks(row, 'n2', 'a'));
      expect(h.live.get('R')).toEqual(wanted(row, 'n2', 'a', 1));
      return;
    }
    h.refused.add('F');
    await deploy(h, stacks(row, 'n2', 'b', F), { noRollback: step === 'rollback' });
    h.refused.clear();
    if (step === 'rollback') {
      h.stack = route === 'same' ? 'q' : 'c';
      await h.rollback({ force: true });
    }
    expect(h.live.get('R')).toEqual(wanted(row, 'n1', 'a', 1));
    if (step === 'rollback') return;
    await deploy(h, stacks(row, 'n1', 'c'));
    expect(JSON.stringify(h.live.get('R'))).not.toContain('***');
  });
});

describe('the same on a record of an earlier cdkd', () => {
  for (const [name, saved] of Object.entries(EARLIER)) {
    if (name in PARTIAL) continue;
    it(name, async () => {
      const [value, reader, route] = name.split(' ') as [string, string, Row['route']];
      await check({ value, reader, route }, saved);
    });
  }
});
