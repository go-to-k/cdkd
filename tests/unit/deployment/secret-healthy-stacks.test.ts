/**
 * Healthy apps that pass a connection string with a secret in it: an unchanged deploy lists, sends,
 * saves and reads nothing, and an edit or a rotation leaves what a fresh deploy gives. Every way to
 * cut the string is generated; a sample runs, and `CDKD_ALL_HEALTHY_STACKS=1` runs them all. Then run
 * each part in a process of its own (`-t 'part 1 '`): one worker does not hold the memory of all.
 */
import { createHash } from 'node:crypto';
import { beforeEach, describe, expect, it, vi } from 'vite-plus/test';

const STORE = vi.hoisted(() => ({ current: 1, reads: 0 }));
vi.mock('../../../src/utils/logger.js', () => {
  const fns: Record<string, unknown> = {
    ...Object.fromEntries(
      ['setLevel', 'debug', 'info', 'warn', 'error'].map((name) => [name, vi.fn()])
    ),
    child: () => fns,
  };
  return { getLogger: () => fns };
});
vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({
    sts: { send: async () => ({ Account: '123456789012' }) },
    secretsManager: {
      send: async ({ input }: { input: { SecretId: string; VersionId?: string } }) => {
        STORE.reads++;
        const version = input.VersionId ? Number(input.VersionId.slice(-1)) : STORE.current;
        return {
          SecretString: ['alphaalpha-alphaone', 'deltadelta-deltaone'][version - 1],
          ARN: `arn:${input.SecretId}`,
          VersionId: `00000000-0000-4000-8000-00000000000${version}`,
        };
      },
    },
  }),
}));
vi.mock('@aws-sdk/client-kms', async (actual) =>
  (await import('./_held-reference-doubles.js')).kmsModule(await actual<object>())
);

import { getLogger } from '../../../src/utils/logger.js';
import { loadProviderClasses } from '../../../src/provisioning/register-providers.js';
import { secretSplitHarness, type Harness } from './_secret-split-harness.js';

await loadProviderClasses();

const REF = '{{resolve:secretsmanager:db}}';
const cut = (index: number, delimiter: string, value: unknown) => ({
  'Fn::Select': [index, { 'Fn::Split': [delimiter, value] }],
});
const join = (...items: unknown[]) => ({ 'Fn::Join': ['', items] });
const read = (id: string, attribute: string) => ({ 'Fn::GetAtt': [id, attribute] });
const parameter = (Value: unknown, more: object = {}) => ({
  Type: 'AWS::SSM::Parameter',
  Properties: { Type: 'String', Value, Description: 'a', ...more },
});
const nested = (child: object) => ({
  Type: 'AWS::CloudFormation::Stack',
  Properties: { TemplateURL: createHash('sha256').update(JSON.stringify(child)).digest('hex') },
});
type Template = { Resources: Record<string, unknown>; Outputs?: Record<string, unknown> };

const warn = vi.mocked(getLogger().warn);
beforeEach(() => {
  STORE.current = 1;
  warn.mockClear();
});
function harness(): Harness {
  const h = secretSplitHarness();
  h.readsBack = true;
  h.noEchoData = () => undefined;
  h.echo = (sent) => ({ ...sent, Url: sent['Value'] });
  return h;
}
const valueOf = (h: Harness, id: string): string => (h.live.get(id) as { Value: string }).Value;

/** What the deploy refused, or an empty text. */
async function deploy(h: Harness, stack: string, template: Template, child?: Template) {
  h.stack = stack;
  h.sent.length = 0;
  h.saves = 0;
  STORE.reads = 0;
  try {
    await h.deploy(structuredClone(template) as never, {}, child as never);
    return '';
  } catch (thrown) {
    let text = '';
    for (let at = thrown as Error | undefined; at; at = at.cause as Error | undefined) {
      text += `${at.message}\n`;
    }
    return text;
  }
}
/** The resources and outputs `cdkd diff` lists. */
async function listed(h: Harness, stack: string, template: Template, child?: Template) {
  h.stack = stack;
  const { changes, outputs } = await h.diff(structuredClone(template) as never, child as never);
  const changed = [...changes].filter(([, change]) => change.changeType !== 'NO_CHANGE');
  return [...changed.map(([id]) => id), ...outputs];
}
const lambda = (Variables: object) => ({
  Type: 'AWS::Lambda::Function',
  Properties: { Handler: 'i.h', Runtime: 'nodejs22.x', Environment: { Variables } },
});

type Node = (value: unknown) => unknown;
const SECRETS = { whole: REF, piece: cut(0, '-', REF), encoded: { 'Fn::Base64': REF } };
/** Each order of the parts, and the cut that takes each one. */
const STRINGS: Record<string, { of: (secret: unknown, host: string) => unknown; cuts: Record<string, Node> }> = {
  url: {
    of: (secret, host) => join('pg://user:', secret, `@${host}:80/dbname`),
    cuts: {
      all: (v) => v,
      user: (v) => cut(0, ':', cut(1, '//', v)),
      secret: (v) => cut(0, '@', cut(2, ':', v)),
      head: (v) => cut(0, '@', v),
      tail: (v) => cut(1, '@', v),
      host: (v) => cut(0, ':', cut(1, '@', v)),
      port: (v) => cut(0, '/', cut(3, ':', v)),
      db: (v) => cut(3, '/', v),
    },
  },
  first: {
    of: (secret, host) => join(secret, `|user|${host}|80|dbname`),
    cuts: {
      all: (v) => v,
      secret: (v) => cut(0, '|', v),
      user: (v) => cut(1, '|', v),
      host: (v) => cut(2, '|', v),
      port: (v) => cut(3, '|', v),
      db: (v) => cut(4, '|', v),
    },
  },
  last: {
    of: (secret, host) => join(`host=${host};port=80;db=dbname;user=user;password=`, secret),
    cuts: {
      all: (v) => v,
      host: (v) => cut(1, 'host=', cut(0, ';', v)),
      port: (v) => cut(1, 'port=', cut(1, ';', v)),
      db: (v) => cut(1, 'db=', cut(2, ';', v)),
      user: (v) => cut(1, 'user=', cut(3, ';', v)),
      secret: (v) => cut(1, 'password=', v),
    },
  },
};
const ONE: Record<string, Node> = {
  value: (a) => parameter(a),
  join: (a) => parameter(join('x', a)),
  sub: (a) => parameter({ 'Fn::Sub': ['x${a}', { a }] }),
  base64: (a) => parameter({ 'Fn::Base64': a }),
};
const TWO: Record<string, (a: unknown, b: unknown) => unknown> = {
  properties: (a, b) => parameter(a, { Description: b }),
  map: (a, b) => lambda({ P: a, H: b }),
  join: (a, b) => parameter(join(a, '+', b)),
  sub: (a, b) => parameter({ 'Fn::Sub': ['h=${a};p=${b}', { a, b }] }),
  base64: (a, b) => parameter({ 'Fn::Base64': join(a, '+', b) }),
};

interface Row {
  name: string;
  string: string;
  secret: keyof typeof SECRETS;
  route: string;
  attribute: string;
  through: boolean;
  reader: Node;
}
const ROWS: Row[] = Object.entries(STRINGS).flatMap(([string, { cuts }]) => {
  const names = Object.keys(cuts);
  const readers: Array<[string, Node]> = names.flatMap((a) => [
    ...Object.entries(ONE).map(([p, of]): [string, Node] => [`${p}(${a})`, (v) => of(cuts[a]!(v))]),
    ...names.flatMap((b) =>
      a === b
        ? []
        : Object.entries(TWO).map(([p, of]): [string, Node] => [
            `${p}(${a}, ${b})`,
            (v) => of(cuts[a]!(v), cuts[b]!(v)),
          ])
    ),
  ]);
  return readers.flatMap(([reader, of]) =>
    (Object.keys(SECRETS) as Array<keyof typeof SECRETS>).flatMap((secret) =>
      ['same', 'output', 'import', 'nested'].flatMap((route) =>
        ['Value', 'Url'].flatMap((attribute) =>
          [false, true].map((through) => ({
            name: `${string} ${reader} of a ${secret} secret, ${route}, ${attribute}${through ? ', through another resource' : ''}`,
            ...{ string, secret, route, attribute, through, reader: of },
          }))
        )
      )
    )
  );
});

type Stacks = [string, Template, Template?][];
function stacks(row: Row, host: string, Description = 'a'): Stacks {
  const P = parameter(STRINGS[row.string]!.of(SECRETS[row.secret], host), { Description });
  const at = read('P', row.attribute);
  const between = row.through ? { M: parameter(at) } : {};
  const value = row.through ? read('M', row.attribute) : at;
  const Resources = { P, ...between };
  if (row.route === 'same') return [['q', { Resources: { ...Resources, R: row.reader(value) } }]];
  if (row.route === 'nested') {
    const child = { Resources, Outputs: { O: { Value: value } } };
    const R = row.reader(read('Child', 'Outputs.O'));
    return [['q', { Resources: { Child: nested(child), R } }, child]];
  }
  const imports = row.route === 'import';
  const O = { Value: value, ...(imports && { Export: { Name: 'dsn' } }) };
  const from = imports
    ? { 'Fn::ImportValue': 'dsn' }
    : { 'Fn::GetStackOutput': { StackName: 'q', OutputName: 'O' } };
  return [
    ['q', { Resources, Outputs: { O } }],
    ['c', { Resources: { R: row.reader(from) } }],
  ];
}
const liveOf = (h: Harness) => ['P', 'M', 'R'].map((id) => h.live.get(id));

async function deployAll(h: Harness, all: Stacks): Promise<string[]> {
  const sent: string[] = [];
  for (const [stack, template, child] of all) {
    expect(await deploy(h, stack, template, child)).toBe('');
    sent.push(...h.sent);
  }
  return sent;
}
async function expectQuiet(h: Harness, row: Row, all: Stacks): Promise<void> {
  warn.mockClear();
  for (const [stack, template, child] of all) {
    expect(await listed(h, stack, template, child)).toEqual([]);
    expect(await deploy(h, stack, template, child)).toBe('');
    expect({ sent: h.sent, saves: h.saves }).toEqual({ sent: [], saves: 0 });
    // An output that shows the reference itself is resolved on each deploy.
    const resolves = row.secret === 'whole' && template.Outputs !== undefined;
    expect(STORE.reads).toBeLessThanOrEqual(resolves ? 1 : 0);
  }
  expect(warn).not.toHaveBeenCalled();
}
async function check(row: Row): Promise<void> {
  // The log of thousands of rows does not fit in the memory of a worker.
  vi.clearAllMocks();
  STORE.current = 1;
  const h = harness();
  await deployAll(h, stacks(row, 'host-1'));
  for (let run = 0; run < 3; run++) await expectQuiet(h, row, stacks(row, 'host-1'));
  expect(JSON.stringify([...h.states])).not.toMatch(/alphaalpha|alphaone|YWxwaGFhbHBo/);
  // An export in use does not move.
  if (row.route === 'import') return;
  for (const [host, description, version] of [
    ['host-2', 'a', 1],
    ['host-2', 'b', 2],
  ] as const) {
    STORE.current = version;
    const all = stacks(row, host, description);
    const held = JSON.stringify(h.live.get('R'));
    const sent = await deployAll(h, all);
    // A reader of public text that did not move is sent nothing.
    if (!/[( ](all|secret|head|tail)[,)].* of a /.test(row.name)) {
      expect(sent.includes('update R')).toBe(JSON.stringify(h.live.get('R')) !== held);
    }
    const fresh = harness();
    await deployAll(fresh, all);
    expect(liveOf(h)).toEqual(liveOf(fresh));
    await expectQuiet(h, row, all);
  }
}

describe('healthy stacks around a connection string', () => {
  const PARTS = 8;
  const all = process.env['CDKD_ALL_HEALTHY_STACKS'] === '1';
  const step = all ? PARTS : 1009;
  for (let part = 0; part < PARTS; part++) {
    const rows = ROWS.filter((_, index) => (all ? index % step === part : (index * 7919) % step === part));
    it(`part ${part + 1} of ${PARTS}`, { timeout: all ? 3_600_000 : 60_000 }, async () => {
      expect(rows.length).toBeGreaterThan(10);
      for (const row of rows) {
        await check(row).catch((error: Error) => {
          throw new Error(`${row.name}: ${error.message}`);
        });
      }
    });
  }
});
