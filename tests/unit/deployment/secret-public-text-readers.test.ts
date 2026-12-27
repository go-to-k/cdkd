/**
 * Text beside a secret is public, but the value it is cut from is hidden: a reader of such text in
 * another resource or stack follows it, an export of it is not taken as moved, and a mask that
 * stands inside longer text never reaches AWS.
 */
import { createHash } from 'node:crypto';
import { describe, expect, it, vi } from 'vite-plus/test';

const STORE = vi.hoisted(() => ({ current: 1, gone: false }));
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
        if (STORE.gone && input.VersionId?.endsWith('1')) {
          throw Object.assign(new Error('gone'), { name: 'ResourceNotFoundException' });
        }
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
import { partsMove } from '../../../src/deployment/moved-source-reads.js';
import { refuseMaskedReplayBaseline } from '../../../src/deployment/rollback-executor/replay-props.js';
import { secretSplitHarness, type Harness } from './_secret-split-harness.js';

const REF = '{{resolve:secretsmanager:db}}';
const SECRET_TEXT = /alphaalpha|alphaone|deltadelta|deltaone|YWxwaGFhbHBoY|ZGVsdGFkZWx0Y/;
const cut = (index: number, delimiter: string, value: unknown) => ({
  'Fn::Select': [index, { 'Fn::Split': [delimiter, value] }],
});
const join = (...items: unknown[]) => ({ 'Fn::Join': ['', items] });
const read = (id: string, attribute: string) => ({ 'Fn::GetAtt': [id, attribute] });
const parameter = (Value: unknown, Description = 'a') => ({
  Type: 'AWS::SSM::Parameter',
  Properties: { Type: 'String', Value, Description },
});
const nested = (child: object) => ({
  Type: 'AWS::CloudFormation::Stack',
  Properties: { TemplateURL: createHash('sha256').update(JSON.stringify(child)).digest('hex') },
});
type Template = { Resources: Record<string, unknown>; Outputs?: Record<string, unknown> };

const warn = vi.mocked(getLogger().warn);
function harness(): Harness {
  STORE.current = 1;
  STORE.gone = false;
  warn.mockClear();
  const h = secretSplitHarness();
  h.readsBack = true;
  h.noEchoData = () => undefined;
  h.echo = (sent) => ({ ...sent, Url: sent['Value'] });
  return h;
}
/** The attribute repeats the value in longer text, so nothing proves what an older record holds. */
const wrapped = (h: Harness): Harness => {
  h.readsBack = false;
  h.echo = (sent) => ({ ...sent, Url: urlOf(String(sent['Value'])) });
  return h;
};
const urlOf = (value: string): string => `https://${value}@h`;
const valueOf = (h: Harness, id: string): string => (h.live.get(id) as { Value: string }).Value;

/** What the deploy refused, or an empty text. */
async function deploy(h: Harness, stack: string, template: Template, child?: Template, extra = {}) {
  h.stack = stack;
  try {
    await h.deploy(template as never, extra, child as never);
    return '';
  } catch (thrown) {
    let text = '';
    for (let at = thrown as Error | undefined; at; at = at.cause as Error | undefined) {
      text += `${at.message}\n`;
    }
    return text;
  }
}

const SHAPES: Record<string, { of: (value: unknown) => unknown; text: (host: string) => string }> = {
  cut: { of: (v) => cut(1, '@', v), text: (host) => `${host}/db` },
  'a cut of the cut': { of: (v) => cut(0, '/', cut(1, '@', v)), text: (host) => host },
  Join: { of: (v) => join('h:', cut(1, '@', v)), text: (host) => `h:${host}/db` },
  Sub: { of: (v) => ({ 'Fn::Sub': ['h:${X}', { X: cut(1, '@', v) }] }), text: (host) => `h:${host}/db` },
  Base64: { of: (v) => ({ 'Fn::Base64': cut(1, '@', v) }), text: (host) => Buffer.from(`${host}/db`).toString('base64') },
};

describe('a reader of the public text beside a secret', () => {
  const address = (host: string) => parameter(join('postgres://user:', cut(0, '-', REF), `@${host}/db`));
  const stacks = (route: string, attribute: string, shape: string, host: string): [string, Template, Template?][] => {
    const P = address(host);
    const O = { Value: read('P', attribute) };
    const R = (value: unknown) => ({ R: parameter(SHAPES[shape]!.of(value)) });
    if (route === 'the same stack') return [['q', { Resources: { P, ...R(O.Value) } }]];
    if (route === 'a nested stack') {
      const child = { Resources: { P }, Outputs: { O } };
      return [['q', { Resources: { Child: nested(child), ...R(read('Child', 'Outputs.O')) } }, child]];
    }
    const out = { 'Fn::GetStackOutput': { StackName: 'q', OutputName: 'O' } };
    return [['q', { Resources: { P }, Outputs: { O } }], ['c', { Resources: R(out) }]];
  };
  const run = async (h: Harness, all: [string, Template, Template?][]) => {
    const shown: string[] = [];
    const sent: string[] = [];
    for (const [stack, template, child] of all) {
      h.stack = stack;
      const diff = await h.diff(template as never, child as never);
      shown.push(...[...diff.changes].filter(([, c]) => c.changeType !== 'NO_CHANGE').map(([id]) => id));
      expect(await deploy(h, stack, template, child)).toBe('');
      sent.push(...h.sent);
    }
    return { shown, sent };
  };
  const rows = Object.keys(SHAPES).flatMap((shape) =>
    ['Value', 'Url'].flatMap((attribute) =>
      ['the same stack', 'another stack', 'a nested stack'].map((route) => ({ shape, attribute, route }))
    )
  );

  it.each(rows)('follows it, and is quiet otherwise: $shape of $attribute, $route', async ({ shape, attribute, route }) => {
    const h = harness();
    await run(h, stacks(route, attribute, shape, 'host-1'));
    expect(await run(h, stacks(route, attribute, shape, 'host-1'))).toEqual({ shown: [], sent: [] });
    const moved = await run(h, stacks(route, attribute, shape, 'host-2'));
    expect(moved.shown).toContain('R');
    expect(moved.sent).toContain('update R');
    expect(valueOf(h, 'R')).toBe(SHAPES[shape]!.text('host-2'));
    expect(await run(h, stacks(route, attribute, shape, 'host-2'))).toEqual({ shown: [], sent: [] });
    expect(warn.mock.calls.map(String).join('\n')).not.toContain('cannot be proven unchanged');
    expect(JSON.stringify([...h.states])).not.toMatch(SECRET_TEXT);
  });

  it.each(Object.keys(SHAPES))('follows it where an older cdkd recorded the text itself: %s', async (shape) => {
    const h = harness();
    const at = (host: string) => stacks('another stack', 'Value', shape, host);
    await run(h, at('host-1'));
    const R = h.states.get('c')!.resources['R']!;
    const text = SHAPES[shape]!.text('host-1');
    for (const field of ['maskedSources', 'derivedSecretLeaves', 'maskedPropertyFingerprints', 'maskedPropertyInputFingerprints']) {
      delete (R as unknown as Record<string, unknown>)[field];
    }
    R.properties = { ...R.properties, Value: text };
    R.attributes = { ...R.attributes, Value: text, Url: text };
    expect((await run(h, at('host-1'))).sent).toEqual([]);
    expect(await run(h, at('host-1'))).toEqual({ shown: [], sent: [] });
    expect((await run(h, at('host-2'))).sent).toEqual(['update P', 'update R']);
    expect(valueOf(h, 'R')).toBe(SHAPES[shape]!.text('host-2'));
  });
});

describe('an export of the public text beside a secret', () => {
  const consumer = { Resources: { R: parameter({ 'Fn::ImportValue': 'dsn' }) } };
  const PIECES = { 'a piece': (ref: string) => cut(0, '-', ref), 'the whole secret': (ref: string) => ref };
  const producer = (
    secret: (ref: string) => unknown,
    custom: boolean,
    value: (address: unknown) => unknown,
    { description = 'a', id = 'db' } = {}
  ): Template => ({
    Resources: {
      P: parameter(secret(`{{resolve:secretsmanager:${id}}}`), description),
      K: custom
        ? { Type: 'Custom::Dsn', Properties: { ServiceToken: 'arn:aws:lambda:us-east-1:123456789012:function:f', Text: read('P', 'Value') } }
        : parameter(read('P', 'Value')),
    },
    Outputs: { O: { Value: value(read('K', 'Address')), Export: { Name: 'dsn' } } },
  });
  const VALUES: Record<string, (address: unknown) => unknown> = {
    cut: (address) => cut(1, '@', address),
    'text around the cut': (address) => join('x.', cut(1, '@', address)),
  };
  const rows = Object.keys(PIECES).flatMap((secret) =>
    [false, true].flatMap((custom) => Object.keys(VALUES).map((value) => ({ secret, custom, value })))
  );
  it.each(rows)('stands while the text does: $secret, a custom resource: $custom, $value', async (row) => {
    const h = harness();
    let host = 'db.example';
    h.echo = (sent) => ({ ...sent, Address: `pg://${String(sent['Text'] ?? sent['Value'])}@${host}` });
    const at = (edit = {}) =>
      producer(PIECES[row.secret as keyof typeof PIECES], row.custom, VALUES[row.value]!, edit);
    expect(await deploy(h, 'q', at())).toBe('');
    expect(await deploy(h, 'c', consumer)).toBe('');
    expect(valueOf(h, 'R')).toBe(row.value === 'cut' ? 'db.example' : 'x.db.example');
    expect(await deploy(h, 'q', at({ description: 'b' }))).toBe('');
    expect(await deploy(h, 'q', at({ description: 'b', id: 'other' }))).toBe('');
    if (row.custom) {
      host = 'db2.example';
      STORE.current = 2;
      expect(await deploy(h, 'q', at({ description: 'c', id: 'other' }))).toMatch(/would change or remove exports/);
    }
  });
});

describe('a mask inside longer text', () => {
  const producer = (description = 'a', other = 'a'): Template => ({
    Resources: { P: parameter({ 'Fn::Base64': REF }, description), X: parameter('x', other) },
    Outputs: { O: { Value: join('x/', read('P', 'Url')), Export: { Name: 'shared' } } },
  });
  const readers: Record<string, unknown> = {
    import: { 'Fn::ImportValue': 'shared' },
    output: { 'Fn::GetStackOutput': { StackName: 'q', OutputName: 'O' } },
  };
  const consumer = (value: unknown, description = 'a') => ({ Resources: { R: parameter(value, description) } });

  /** As a cdkd that kept no source left the records: the outputs and the reader in the clear. */
  async function older(reads: unknown): Promise<Harness> {
    const h = wrapped(harness());
    expect(await deploy(h, 'q', producer())).toBe('');
    expect(await deploy(h, 'c', consumer(reads))).toBe('');
    const q = h.states.get('q')! as unknown as Record<string, unknown>;
    const text = `x/${urlOf(valueOf(h, 'P'))}`;
    delete q['outputMaskedSources'];
    q['outputs'] = { O: text, shared: text };
    const { P } = h.states.get('q')!.resources;
    delete (P as unknown as Record<string, unknown>)['maskedSources'];
    const { R } = h.states.get('c')!.resources;
    for (const field of ['maskedSources', 'derivedSecretLeaves']) delete (R as unknown as Record<string, unknown>)[field];
    R!.properties = { ...R!.properties, Value: text };
    return h;
  }

  it('is not published over an export that showed its text', async () => {
    const h = await older(readers['import']);
    expect(await deploy(h, 'q', producer('a', 'b'))).toMatch(/would change or remove exports/);
    expect(h.sent).toEqual([]);
    expect(await deploy(h, 'c', consumer(readers['import']))).toBe('');
    expect(valueOf(h, 'R')).toBe(`x/${urlOf(valueOf(h, 'P'))}`);
  });

  it('is never sent to a reader in another stack', async () => {
    const h = await older(readers['output']);
    expect(await deploy(h, 'q', producer('a', 'b'))).toBe('');
    expect(h.states.get('q')!.outputs['O']).toBe('x/***');
    expect(await deploy(h, 'c', consumer(readers['output'], 'b'))).toMatch(/holds only as \*\*\*/);
    await deploy(h, 'c', consumer(readers['output']));
    expect(valueOf(h, 'R')).toBe(`x/${urlOf(valueOf(h, 'P'))}`);
  });

  it('is never sent to a reader of a nested stack', async () => {
    const h = wrapped(harness());
    const { Outputs, Resources } = producer();
    const child = { Resources, Outputs: { O: { Value: (Outputs!['O'] as { Value: unknown }).Value } } };
    const parent = (description = 'a') => ({
      Resources: { Child: nested(child), R: parameter(read('Child', 'Outputs.O'), description) },
    });
    expect(await deploy(h, 'q', parent(), child)).toBe('');
    const Child = h.states.get('q')!.resources['Child']!;
    delete (Child as unknown as Record<string, unknown>)['maskedSources'];
    Child.attributes = { ...Child.attributes, 'Outputs.O': 'x/***' };
    expect(await deploy(h, 'q', parent('b'), child)).toMatch(/holds only the redaction mask/);
    expect(valueOf(h, 'R')).toBe(`x/${urlOf(valueOf(h, 'P'))}`);
  });

  it.each([
    ['with a source that rebuilds nothing', { maskedSources: [{ path: ['properties', 'Value'], source: ['x/', { withheld: true }] }] }],
    ['marked for another send', { secretResends: { Value: { move: 'unknown' } } }],
  ])('is not sent by a rollback: %s', (_, fields) => {
    const properties = { Value: 'x/***' };
    const record = { physicalId: 'p', resourceType: 'AWS::SSM::Parameter', properties, ...fields };
    expect(() => refuseMaskedReplayBaseline(properties, 'R', [], record as never)).toThrow(/redaction mask/);
    // The user's own text.
    const { physicalId, resourceType } = record;
    expect(() => refuseMaskedReplayBaseline(properties, 'R', [], { physicalId, resourceType, properties } as never)).not.toThrow();
  });
});

describe('an export of an older cdkd that no longer says what it holds', () => {
  const producer = (description = 'a'): Template => ({
    Resources: { P: parameter(REF, description) },
    Outputs: { O: { Value: read('P', 'Url'), Export: { Name: 'shared' } } },
  });
  const consumer = { Resources: { R: parameter(join('t', { 'Fn::ImportValue': 'shared' })) } };

  it('names the way out that works for the stack that imports it', async () => {
    const h = wrapped(harness());
    expect(await deploy(h, 'q', producer())).toBe('');
    expect(await deploy(h, 'c', consumer)).toBe('');
    const text = urlOf(valueOf(h, 'P'));
    const q = h.states.get('q')! as unknown as Record<string, unknown>;
    delete q['outputMaskedSources'];
    delete q['outputReferenceProvenance'];
    q['outputs'] = { O: text, shared: text };
    const { P } = h.states.get('q')!.resources;
    delete (P as unknown as Record<string, unknown>)['maskedSources'];
    P!.attributes = { ...P!.attributes, Url: '***' };
    const { R } = h.states.get('c')!.resources;
    for (const field of ['maskedSources', 'derivedSecretLeaves', 'referenceProvenance']) {
      delete (R as unknown as Record<string, unknown>)[field];
    }
    R!.properties = { ...R!.properties, Value: `t${text}` };
    STORE.current = 2;
    expect(await deploy(h, 'q', producer())).toBe('');
    expect(await deploy(h, 'c', consumer)).toBe('');
    const said = warn.mock.calls.map(String).join('\n');
    expect(said).toMatch(/change a property of the resource that the export reads, and deploy this stack and that stack in one command/);
    expect(said).toMatch(/its stack reads it from, and deploy that stack and this one in one command/);
    const together = { inRunConsumers: { exempts: () => true, has: () => true } };
    expect(await deploy(h, 'q', producer('b'), undefined, together)).toBe('');
    expect(await deploy(h, 'c', consumer)).toBe('');
    expect(valueOf(h, 'R')).toBe(`t${urlOf('deltadelta-deltaone')}`);
  });
});

describe('a piece after a secret that may hold the delimiter', () => {
  const secret = { ref: REF, version: '1' };
  const third = (first: string) => [{ cut: ['@', 2] as [string, number], of: [first, secret, '@host'] }];
  it('stands where the text before the secret moved, unless the count of the cuts may move', () => {
    expect(partsMove(third('a@'), third('a@'))).toBe('same');
    expect(partsMove(third('b@'), third('a@'))).toBe('same');
    expect(partsMove(third('a@b@'), third('a@'))).not.toBe('same');
    const second = (first: string) => [{ cut: ['ab', 1] as [string, number], of: [first, secret, 'abhost'] }];
    expect(partsMove(second('x'), second('x'))).toBe('same');
    expect(partsMove(second('xa'), second('x'))).toBe('unknown');
  });
});
