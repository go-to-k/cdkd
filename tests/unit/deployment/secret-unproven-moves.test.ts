/**
 * Two masks look alike. Where nothing tells whether the value under them moved, it is sent, marked
 * or named, never left behind in silence; and where the records do tell that it did not move, an
 * unchanged deploy lists, sends and reads nothing.
 */
import { createHash } from 'node:crypto';
import { describe, expect, it, vi } from 'vite-plus/test';

const STORE = vi.hoisted(() => ({ current: 1, gone: false, reads: 0, joiner: '-' }));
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
        STORE.reads += 1;
        if (STORE.gone && input.VersionId?.endsWith('1')) {
          throw Object.assign(new Error('gone'), { name: 'ResourceNotFoundException' });
        }
        const version = input.VersionId ? Number(input.VersionId.slice(-1)) : STORE.current;
        return {
          SecretString: ['alphaalpha-alphaone', 'deltadelta-deltaone'][version - 1]!.replace(
            '-',
            STORE.joiner
          ),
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

import { rewriteResourceReferences } from '../../../src/analyzer/orphan-rewriter/rewrite.js';
import { getLogger } from '../../../src/utils/logger.js';
import { secretSplitHarness, type Harness } from './_secret-split-harness.js';
import MAIN from './_secret-main-moves.json' with { type: 'json' };

const REF = '{{resolve:secretsmanager:db}}';
const SECRET_TEXT = /alphaalpha|alphaone|deltadelta|deltaone|YWxwaGFhbHBoY|ZGVsdGFkZWx0Y/;

type Shape = (value: unknown) => unknown;
type Stack = [name: string, template: object, child?: object];
const bare: Shape = (value) => value;
const base64: Shape = (value) => ({ 'Fn::Base64': value });
const cut =
  (delimiter: string, index: number): Shape =>
  (value) => ({ 'Fn::Select': [index, { 'Fn::Split': [delimiter, value] }] });
const join =
  (before: string, after: string): Shape =>
  (value) => ({ 'Fn::Join': ['', [before, value, after]] });
const sub: Shape = (value) => ({ 'Fn::Sub': ['y:${V}/', { V: value }] });
/** Only the resolver knows what the `Ref` gives. */
const region: Shape = (value) => ({ 'Fn::Join': ['.', [{ Ref: 'AWS::Region' }, value]] });

/** What the shapes above give for `text`. */
function textOf(node: unknown, read: (attribute: string) => string): string {
  if (typeof node === 'string') return node;
  const [[name, operand]] = Object.entries(node as object) as [[string, any]];
  if (name === 'Ref') return 'us-east-1';
  if (name === 'Fn::GetAtt') return read(operand[1]);
  if (name === 'Fn::Base64') return Buffer.from(textOf(operand, read)).toString('base64');
  if (name === 'Fn::Sub') return operand[0].replace('${V}', textOf(operand[1].V, read));
  if (name === 'Fn::Join') {
    return operand[1].map((item: unknown) => textOf(item, read)).join(operand[0]);
  }
  const [delimiter, value] = operand[1]['Fn::Split'];
  return textOf(value, read).split(delimiter)[operand[0]]!;
}

const parameter = (Value: unknown, Description = 'a') => ({
  Type: 'AWS::SSM::Parameter',
  Properties: { Type: 'String', Value, Description },
});
const read = (id: string, attribute: string) => ({ 'Fn::GetAtt': [id, attribute] });
const reader = (prop: string, value: unknown) => ({
  Type: 'AWS::SSM::Parameter',
  Properties: {
    Type: 'String',
    ...(prop === 'Name' ? { Name: value, Value: 'plain' } : { Value: value }),
    Description: 'a',
  },
});
const nested = (child: object) => ({
  Type: 'AWS::CloudFormation::Stack',
  Properties: {
    TemplateURL: createHash('sha256').update(JSON.stringify(child)).digest('hex'),
    Parameters: {},
  },
});
function placed(
  route: string,
  prop: string,
  producers: object,
  value: unknown,
  shape: Shape
): Stack[] {
  if (route === 'flat') {
    return [['q', { Resources: { ...producers, R: reader(prop, shape(value)) } }]];
  }
  if (route === 'nested') {
    const child = { Resources: producers, Outputs: { O: { Value: value } } };
    const R = reader(prop, shape(read('Child', 'Outputs.O')));
    return [['q', { Resources: { Child: nested(child), R } }, child]];
  }
  const source =
    route === 'import'
      ? { 'Fn::ImportValue': 'shared' }
      : { 'Fn::GetStackOutput': { StackName: 'q', OutputName: 'O' } };
  const Outputs = { O: { Value: value, Export: { Name: 'shared' } } };
  return [
    ['q', { Resources: producers, Outputs }],
    ['c', { Resources: { R: reader(prop, shape(source)) } }],
  ];
}

function harness(): Harness {
  Object.assign(STORE, { current: 1, gone: false, reads: 0, joiner: '-' });
  vi.mocked(getLogger().warn).mockClear();
  const h = secretSplitHarness();
  h.readsBack = true;
  h.echo = (sent) => ({
    ...sent,
    ...(typeof sent['Value'] === 'string' && { Url: `https://${sent['Value']}@h` }),
  });
  return h;
}
function seeded(seed: object): Harness {
  const h = harness();
  for (const [field, entries] of Object.entries(structuredClone(seed))) {
    for (const [key, value] of entries as Array<[string, never]>) {
      (h[field as keyof Harness] as unknown as Map<string, unknown>).set(key, value);
    }
  }
  return h;
}
const messageOf = (thrown: unknown): string => {
  let text = '';
  for (let at = thrown as Error | undefined; at; at = at.cause as Error | undefined) {
    text += `${at.message}\n`;
  }
  return text;
};
async function run(h: Harness, all: Stack[]) {
  const [shown, sent]: [string[], string[]] = [[], []];
  let refused = '';
  for (const [name, template, child] of all) {
    h.stack = name;
    const { changes } = await h.diff(template as never, child as never);
    shown.push(...[...changes].filter(([, c]) => c.changeType !== 'NO_CHANGE').map(([id]) => id));
    await h.deploy(template as never, {}, child as never).catch((thrown: unknown) => {
      refused += messageOf(thrown);
    });
    sent.push(...h.sent);
  }
  return { shown, sent, refused };
}
const NOTHING = { shown: [], sent: [], refused: '' };
const stateText = (h: Harness): string => JSON.stringify([...h.states]);
const warned = (): string => vi.mocked(getLogger().warn).mock.calls.map(String).join('\n');
const held = (h: Harness, prop = 'Value'): unknown => (h.live.get('R') as never)[prop];
const ROUTES = ['flat', 'output', 'import', 'nested'];
const PROPS = ['Value', 'Name'];

describe('a stack that this cdkd deployed settles, whatever its reader cuts', () => {
  const READS: Record<string, Shape> = {
    'the secret and text around it': bare,
    'the secret alone': (value) => cut('@', 0)(cut('//', 1)(value)),
    'the secret and the text after it': cut('//', 1),
    'public text': cut('@', 1),
    'public text from beside a Ref': (value) => cut('@', 1)(region(value)),
    'the secret beside a Ref': region,
    'a cut beside a Ref': (value) => cut('//', 1)(region(value)),
    'a substitution': sub,
    'a base64': base64,
  };
  const rows = Object.keys(READS).flatMap((what) =>
    ROUTES.flatMap((route) => PROPS.map((prop) => ({ what, route, prop })))
  );
  it.each(rows)('$what, $route, $prop', async ({ what, route, prop }) => {
    const h = harness();
    const all = placed(route, prop, { P: parameter(cut('-', 0)(REF)) }, read('P', 'Url'), READS[what]!);
    await run(h, all);
    for (const settle of [{}, {}, { current: 2 }, { gone: true }]) {
      Object.assign(STORE, settle, { reads: 0 });
      expect(await run(h, all)).toEqual(NOTHING);
      // The template reads the published text of another stack, reference included.
      if (route === 'flat' || route === 'nested') expect(STORE.reads).toBe(0);
    }
    expect(stateText(h)).not.toMatch(SECRET_TEXT);
  });
});

describe('a handler that returns other text around the same secret', () => {
  const READS: Record<string, Shape> = {
    bare,
    cut: cut('://', 1),
    'public cut': cut('?t=', 1),
    substitution: sub,
    'beside a Ref': region,
    'cut beside a Ref': (value) => cut('://', 1)(region(value)),
    base64,
  };
  const rows = Object.keys(READS).flatMap((what) =>
    ['flat', 'output', 'nested'].flatMap((route) => PROPS.map((prop) => ({ what, route, prop })))
  );
  it.each(rows)('its reader is sent or named: $what, $route, $prop', async ({ what, route, prop }) => {
    const h = harness();
    let calls = 0;
    h.echo = (sent) => (sent['Pw'] ? { CS: `pg://${String(sent['Pw'])}@h?t=token${++calls}` } : sent);
    const all = (Rev: string): Stack[] => {
      const C = { Type: 'AWS::SQS::Queue', Properties: { Pw: cut('-', 0)(REF), Rev } };
      return placed(route, prop, { C }, read('C', 'CS'), READS[what]!);
    };
    await run(h, all('1'));
    for (const stack of all('2')) {
      const { refused } = await run(h, [stack]);
      if (prop === 'Name' && refused) {
        expect(refused).toMatch(/requires replacement .*immutable property changed: Name/);
        return;
      }
      expect(refused).toBe('');
    }
    expect(calls).toBe(2);
    const node = READS[what]!(read('C', 'CS'));
    expect(held(h, prop)).toBe(textOf(node, () => 'pg://alphaalpha@h?t=token2'));
    expect(await run(h, all('2'))).toEqual(NOTHING);
  });
});

describe('records of an older cdkd', () => {
  interface Row {
    secret: Shape;
    attribute: string;
    output: Shape;
    shape: Shape;
    /** Through a parameter of its own, or straight from `P`. */
    through?: true;
    /** That cdkd deploys an edit of `P` that leaves its value alone. */
    edits?: true;
  }
  const whole = bare;
  const zero = cut('-', 0);
  const eqzero: Shape = (value) => join('db=', ';')(zero(value));
  const ROWS: Record<keyof typeof MAIN.unedited, Row> = {
    'whole.none.Url.bare.sl.flat.Name': { secret: whole, attribute: 'Url', output: bare, shape: cut('//', 1), edits: true },
    'zero.param.Url.sl.bare.import.Name': { secret: zero, attribute: 'Url', output: cut('//', 1), shape: bare, through: true, edits: true },
    'zero.none.Url.bare.bare.import.Value': { secret: zero, attribute: 'Url', output: bare, shape: bare, edits: true },
    'b64.none.Url.sl.b64.import.Value': { secret: base64, attribute: 'Url', output: cut('//', 1), shape: base64 },
    'one.none.Value.join.join.output.Value': { secret: cut('-', 1), attribute: 'Value', output: join('j', ''), shape: join('x', 'y'), edits: true },
    'whole.none.Value.bare.b64.output.Value': { secret: whole, attribute: 'Value', output: bare, shape: base64, edits: true },
    'eqzero.none.Value.eq.bare.output.Value': { secret: eqzero, attribute: 'Value', output: cut('=', 1), shape: bare, edits: true },
    'whole.param.Url.bare.sl.import.Value': { secret: whole, attribute: 'Url', output: bare, shape: cut('//', 1), through: true, edits: true },
    'whole.none.Url.join.b64.import.Value': { secret: whole, attribute: 'Url', output: join('j', ''), shape: base64, edits: true },
  };
  const ids = Object.keys(ROWS) as Array<keyof typeof ROWS>;
  const stacksOf = (id: keyof typeof ROWS, description = 'a'): Stack[] => {
    const { secret, attribute, output, shape, through } = ROWS[id];
    const [route, prop] = id.split('.').slice(-2);
    const P = parameter(secret(REF), description);
    const K = through && { K: { Type: P.Type, Properties: { Description: 'a', Value: read('P', 'Value') } } };
    const value = output(read(through ? 'K' : 'P', attribute));
    return placed(route!, prop!, { P, ...K }, value, shape);
  };

  // That cdkd recorded neither the version nor what the mask hides, and refuses the first as well.
  const REFUSED: Partial<Record<string, RegExp>> = {
    'zero.param.Url.sl.bare.import.Name': /Cannot resolve P\.Value for K: .*change a property of P in the same deploy as K/,
  };
  const REFUSED_GONE = {
    ...REFUSED,
    'whole.none.Url.bare.sl.flat.Name': /Cannot resolve P\.Url for R: .*deploy a change to P in the same run as R/,
  } as typeof REFUSED;

  it.each(
    ids.flatMap((id) => ([{}, { current: 2 }, { current: 2, gone: true }] as Array<Partial<typeof STORE>>).map((store) => ({ id, store })))
  )('an unedited reader is neither sent nor refused: $id, $store', async ({ id, store }) => {
    const h = seeded(MAIN.unedited[id]);
    const before = held(h, id.split('.').at(-1));
    Object.assign(STORE, store);
    const refusal = store.current && (store.gone ? REFUSED_GONE : REFUSED)[id];
    for (let again = 0; again < 3; again++) {
      const { sent, refused } = await run(h, stacksOf(id));
      expect(sent).toEqual([]);
      expect(refused).toMatch(refusal || /^$/);
    }
    expect(held(h, id.split('.').at(-1))).toBe(before);
  });

  it.each(ids.filter((id) => ROWS[id].edits))('an edit that keeps the value moves no export: %s', async (id) => {
    const h = seeded(MAIN.unedited[id]);
    expect(await run(h, stacksOf(id, 'b'))).toMatchObject({ sent: ['update P'], refused: '' });
    expect(await run(h, stacksOf(id, 'b'))).toMatchObject({ sent: [], refused: '' });
  });

  it.each(
    ids
      .filter((id) => id.includes('.import.'))
      .flatMap((id) => [cut('-', 1), join('t', ''), base64].map((other, at) => ({ id, other, at })))
  )('an export is not moved in silence by another piece or text: $id, $at', async ({ id, other }) => {
    const h = seeded(MAIN.unedited[id]);
    const secret = ROWS[id].secret === base64 && other === base64 ? bare : other;
    const { secret: before, ...row } = ROWS[id];
    ROWS[id] = { ...row, secret };
    const all = stacksOf(id);
    ROWS[id] = { ...row, secret: before };
    const { sent, refused } = await run(h, all);
    // An export of a piece under another attribute name is not compared, as in that cdkd.
    if (refused === '') expect(sent).toEqual(['update P', 'update R']);
    else expect(refused).toMatch(/change or remove exports|requires replacement/);
  });

  it('names the way out that works for a reader whose producer names no source', async () => {
    const id = 'one.none.Value.join.join.output.Value';
    const h = seeded(MAIN.unedited[id]);
    STORE.current = 2;
    await run(h, stacksOf(id));
    expect(warned()).toMatch(/not sent\. To send the value of today, change a property of the resource that its stack reads it from/);
    expect((await run(h, stacksOf(id, 'b'))).sent).toEqual(['update P', 'update R']);
    expect(held(h)).toBe('xjdeltaoney');
  });

  const FORMS: Record<string, Shape> = { zero, b64: base64 };
  const SHAPES: Record<string, Shape> = { bare, b64: base64 };
  it.each(
    (Object.keys(MAIN.failedDeploys) as Array<keyof typeof MAIN.failedDeploys>).flatMap((id) =>
      [false, true].map((revertFailed) => ({ id, revertFailed }))
    )
  )('a rollback of its failed deploy leaves no reader behind: $id, $revertFailed', async ({ id, revertFailed }) => {
    const [form, attribute, shape, place] = id.split('.') as [string, string, string, string];
    const h = seeded(MAIN.failedDeploys[id]);
    h.stack = 's';
    STORE.current = 2;
    const P = parameter(FORMS[form]!(REF));
    const over = SHAPES[shape]!;
    const W = (on: string) => ({ ...parameter('w'), DependsOn: [on] });
    let template: object = { Resources: { P, R: parameter(over(read('P', attribute))), W: W('R') } };
    let child: object | undefined;
    if (place === 'nested') {
      child = { Resources: { P }, Outputs: { O: { Value: read('P', attribute) } } };
      const R = parameter(over(read('Child', 'Outputs.O')));
      template = { Resources: { Child: nested(child), R, W: W('R') } };
    } else if (place === 'inside') {
      child = { Resources: { P, R: parameter(over(read('P', attribute))) } };
      template = { Resources: { Child: nested(child), W: W('Child') } };
    }
    await h.rollback({ revertFailed }).catch(() => undefined);
    await h.deploy(template as never, {}, child as never);
    const given = String((h.live.get('P') as { Value: string }).Value);
    expect(held(h)).toBe(textOf(over(read('P', attribute)), () => given));
    await h.deploy(template as never, {}, child as never);
    expect(h.sent).toEqual([]);
  });
});

describe('a reader of a resource that `cdkd orphan` took out of the state', () => {
  const FORMS: Record<string, Shape> = {
    whole: bare,
    piece: cut('-', 0),
    base64,
    joined: join('db=', ';'),
    plain: () => 'nothing',
  };
  const names = Object.keys(FORMS);
  const rows = names.flatMap((from) =>
    names.filter((to) => to !== from).flatMap((to) =>
      ['Url', 'Value'].map((attribute) => ({ from, to, attribute }))
    )
  );
  it.each(rows)('is listed and follows it: $from to $to, $attribute', async ({ from, to, attribute }) => {
    const h = harness();
    const template = (form: string) => ({
      Resources: {
        P: parameter(FORMS[form]!(REF)),
        R: parameter(join('x', 'y')(read('P', 'Value'))),
        Z: parameter(read('R', attribute)),
      },
    });
    await h.deploy(template(from) as never);
    const value = String(held(h));
    const [[key, state]] = [...h.states] as [[string, never]];
    const getAttribute = async (_: string, __: string, name: string): Promise<string> =>
      name === 'Url' ? `https://${value}@h` : value;
    const registry = { getProvider: () => ({ getAttribute }) };
    const done = await rewriteResourceReferences(state, ['R'], registry as never, { force: true });
    h.states.set(key, done.state as never);
    const { changes } = await h.diff(template(to) as never);
    expect(changes.get('Z')?.changeType).toBe('UPDATE');
    await h.deploy(template(to) as never);
    const z = (h.live.get('Z') as { Value: string }).Value;
    expect(z).toBe(attribute === 'Url' ? `https://${held(h)}@h` : held(h));
    expect(stateText(h)).not.toMatch(SECRET_TEXT);
  });
});

describe('an output that cuts a secret by a delimiter', () => {
  const SECRETS: Record<string, Shape> = { whole: bare, piece: cut('-', 0), base64 };
  const rows = Object.keys(SECRETS).flatMap((secret) =>
    ['-', ''].flatMap((joiner) =>
      ['Url', 'Value'].flatMap((attribute) =>
        ROUTES.map((route) => ({ secret, joiner, attribute, route }))
      )
    )
  );
  const all = ({ secret, attribute, route }: (typeof rows)[number], output: Shape): Stack[] =>
    placed(route, 'Value', { P: parameter(SECRETS[secret]!(REF)) }, output(read('P', attribute)), bare);

  it.each(rows)('settles, found or not: $secret, "$joiner", $attribute, $route', async (row) => {
    const h = harness();
    STORE.joiner = row.joiner;
    await run(h, all(row, cut('-', 0)));
    const { saves } = h;
    expect(await run(h, all(row, cut('-', 0)))).toEqual(NOTHING);
    expect(await run(h, all(row, cut('-', 0)))).toEqual(NOTHING);
    expect(h.saves).toBe(saves);
  });

  it.each(rows.filter(({ route }) => route === 'import'))(
    'is refused where the cut gained moves it, and deployed where it does not: $secret, "$joiner", $attribute',
    async (row) => {
      const h = harness();
      STORE.joiner = row.joiner;
      await run(h, all(row, bare));
      const { refused } = await run(h, all(row, cut('-', 0)));
      const moves = row.secret === 'whole' && row.joiner === '-';
      expect(refused).toMatch(moves ? /change or remove exports/ : /^$/);
    }
  );

  it('names an export whose secret version cannot be read, and deploys it', async () => {
    const h = harness();
    STORE.joiner = '';
    const row = { secret: 'whole', joiner: '', attribute: 'Url', route: 'import' };
    await run(h, all(row, cut('-', 0)));
    Object.assign(STORE, { current: 2, gone: true });
    const module = await import('../../../src/deployment/secret-redaction/masked-sources.js');
    module.clearMaskedSources();
    expect(await run(h, all(row, cut('-', 0)))).toEqual(NOTHING);
    expect(warned()).toMatch(/Export shared is a piece of a secret, and the secret version/);
  });
});
