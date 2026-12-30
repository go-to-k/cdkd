/**
 * An output of a nested stack that state holds only as `***`: a change of what it is built from
 * reaches every reader, a reader sent on its own gets the value, and nothing is sent without one.
 */
import { readFileSync } from 'node:fs';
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

import { aws, kms, logged, resetDoubles } from './_held-reference-doubles.js';
import type { Bag } from './_held-reference-harness.js';
import { World } from './_held-reference-world.js';

const TOKEN = '{{resolve:secretsmanager:app:SecretString:long::}}';
const PLAIN = 'plain-secret-value';
const base64 = (text: string): string => Buffer.from(text).toString('base64');
const holding = (variables: Bag): Bag => ({
  Type: 'AWS::Lambda::Function',
  Properties: { Environment: { Variables: variables } },
});
const text = (scheme: string): Bag => ({ 'Fn::Sub': `${scheme}://${'${P}'}@h` });

/** The child's `Value`, whether its parameter is `NoEcho`, and the text a reader gets. */
interface Shape {
  noEcho?: true;
  passed?: unknown;
  out: (scheme: string) => unknown;
  sent: (scheme: string) => string;
}
const SHAPES: Record<string, Shape> = {
  'text around a NoEcho parameter': {
    noEcho: true,
    out: text,
    sent: (s) => `${s}://${PLAIN}@h`,
  },
  'text around a NoEcho parameter given a literal': {
    noEcho: true,
    passed: 'literal-secret',
    out: text,
    sent: (s) => `${s}://literal-secret@h`,
  },
  'Fn::Base64 over the secret': {
    out: (s) => ({ 'Fn::Base64': text(s) }),
    sent: (s) => base64(`${s}://${PLAIN}@h`),
  },
  'Fn::If over the secret': {
    out: (s) => ({ 'Fn::If': ['Yes', text(s), 'none'] }),
    sent: (s) => `${s}://${PLAIN}@h`,
  },
  'Fn::Select over the secret': {
    out: (s) => ({ 'Fn::Select': [1, ['none', text(s)]] }),
    sent: (s) => `${s}://${PLAIN}@h`,
  },
  'a name of the child beside a NoEcho parameter': {
    noEcho: true,
    // The child's queue is named after the scheme.
    out: () => ({ 'Fn::Sub': '${Q.QueueName}://${P}@h' }),
    sent: (s) => `${s}://${PLAIN}@h`,
  },
};

const READERS: Record<string, { on: unknown; sent: (text: string) => string }> = {
  'the output': { on: { 'Fn::GetAtt': ['C', 'Outputs.Out'] }, sent: (t) => t },
  'text around the output': { on: { 'Fn::Sub': 'x-${C.Outputs.Out}' }, sent: (t) => `x-${t}` },
};

interface Edit {
  scheme?: string;
  /** Another variable of the reader. */
  own?: string;
  /** Another resource of the child. */
  inside?: string;
  added?: boolean;
  /** A resource that fails before the readers. */
  broken?: boolean;
}

/** What cdkd 0.388.7 wrote for each shape read as `the output`, before the digests. */
const RECORDS = readFileSync(new URL('./_nested-output-unchecked-records.jsonl', import.meta.url), 'utf8')
  .trim()
  .split('\n')
  .map((line) => JSON.parse(line) as { shape: string; levels: number; states: Bag; live: Record<string, Bag> });

const cases = Object.keys(SHAPES).flatMap((shape) =>
  Object.keys(READERS).flatMap((reader) =>
    [1, 2].flatMap((levels) => [true, false].map((usable) => [shape, reader, levels, usable] as const))
  )
);

describe.each(cases)('%s, read through %s, %i nested, KMS usable: %s', (shape, reader, levels, usable) => {
  const { noEcho, passed = TOKEN, out, sent } = SHAPES[shape]!;
  const { on, sent: framed } = READERS[reader]!;
  const at = (scheme: string): string => framed(sent(scheme));

  const templateOf = (
    w: World,
    { scheme = 'db', own = 'k', inside = 'x', added = false, broken = false }: Edit = {}
  ): Bag => {
    const P = { P: { Type: 'String', ...(noEcho && { NoEcho: true }) } };
    const leaf = {
      Parameters: P,
      Conditions: { Yes: { 'Fn::Equals': [{ Ref: 'AWS::Region' }, 'us-east-1'] } },
      Resources: {
        F: holding({ A: inside }),
        Q: { Type: 'AWS::SQS::Queue', Properties: { QueueName: scheme } },
      },
      Outputs: { Out: { Value: out(scheme) } },
    };
    const middle = {
      Parameters: P,
      Resources: { G: w.nested(leaf, { P: { Ref: 'P' } }) },
      Outputs: { Out: { Value: { 'Fn::GetAtt': ['G', 'Outputs.Out'] } } },
    };
    return {
      Resources: {
        C: w.nested(levels === 2 ? middle : leaf, { P: passed }),
        ...(broken && {
          Broken: { ...holding({ B: { 'Fn::GetAtt': ['Gone', 'Arn'] } }), DependsOn: ['C'] },
        }),
        K: { ...holding({ B: on, Own: own }), ...(broken && { DependsOn: ['Broken'] }) },
        ...(added && { K2: holding({ B: on }) }),
        N: w.nested(
          { Parameters: { P: { Type: 'String' } }, Resources: { L: holding({ B: { Ref: 'P' } }) } },
          { P: on }
        ),
      },
    };
  };
  const live = (w: World, id: string): unknown =>
    (w.live.get(id)!['Environment'] as { Variables: Bag }).Variables['B'];
  const ids = (w: World): string[] => w.sent.map(({ id }) => id).sort();

  const deployed = async (): Promise<World> => {
    kms.usable = usable;
    const w = new World();
    expect(await w.deploy(templateOf(w))).toBeUndefined();
    expect([live(w, 'K'), live(w, 'L')]).toEqual([at('db'), at('db')]);
    expect(await w.deploy(templateOf(w))).toBeUndefined();
    return w;
  };
  const storesNoSecret = (w: World): void => {
    const stored = JSON.stringify([...w.states]);
    // The template spells the literal itself.
    for (const secret of [PLAIN, sent('db'), sent('pg')]) expect(stored).not.toContain(secret);
  };

  it('a changed text reaches the readers, once', async () => {
    const w = await deployed();
    expect(await w.deploy(templateOf(w, { scheme: 'pg' }))).toBeUndefined();
    expect([live(w, 'K'), live(w, 'L')]).toEqual([at('pg'), at('pg')]);
    expect(logged.warn.join()).not.toContain('is treated as unchanged');
    storesNoSecret(w);
    expect(await w.deploy(templateOf(w, { scheme: 'pg' }))).toBeUndefined();
    expect(ids(w)).toEqual([]);
  });

  it('the retry of a deploy that failed before the readers sends it', async () => {
    const w = await deployed();
    const failed = templateOf(w, { scheme: 'pg', broken: true });
    expect(await w.deploy(failed, { noRollback: true })).toBeInstanceOf(Error);
    expect(live(w, 'K')).toBe(at('db'));
    expect(await w.deploy(templateOf(w, { scheme: 'pg' }))).toBeUndefined();
    expect([live(w, 'K'), live(w, 'L')]).toEqual([at('pg'), at('pg')]);
    storesNoSecret(w);
    expect(await w.deploy(templateOf(w, { scheme: 'pg' }))).toBeUndefined();
    expect(ids(w)).toEqual([]);
  });

  it('a reader edited or added on its own gets the value', async () => {
    const w = await deployed();
    expect(await w.deploy(templateOf(w, { own: 'other', added: true }))).toBeUndefined();
    expect([live(w, 'K'), live(w, 'K2')]).toEqual([at('db'), at('db')]);
    expect(ids(w)).toEqual(['K', 'K2']);
    storesNoSecret(w);
  });

  it('the diff shows what the deploy changes, and nothing for an unchanged app', async () => {
    const w = await deployed();
    const shown = async (edit: Edit): Promise<string[]> =>
      (await w.diff(templateOf(w, edit))).changed.map((id) => id.split('/')[1]!);
    expect(await shown({})).toEqual([]);
    expect(await shown({ scheme: 'pg' })).toEqual(expect.arrayContaining(['C', 'K', 'L', 'N']));
    const own = await shown({ own: 'other', added: true });
    // Only a run of the nested stack gives a value that state holds as `***`.
    const runs = [['C', 'R'], ['G', 'R~C']].flatMap(([id, stack]) =>
      String(w.states.get(stack!)?.resources[id!]?.attributes?.['Outputs.Out'] ?? '').includes('***')
        ? [id]
        : []
    );
    expect(own.sort()).toEqual([...runs, 'K', 'K2']);
    const failed = templateOf(w, { scheme: 'pg', broken: true });
    expect(await w.deploy(failed, { noRollback: true })).toBeInstanceOf(Error);
    expect(await shown({ scheme: 'pg' })).toEqual(expect.arrayContaining(['C', 'K', 'L', 'N']));
  });

  it.runIf(reader === 'the output')('a record of an earlier cdkd is brought up once', async () => {
    kms.usable = usable;
    const w = new World();
    const { states, live: held } = RECORDS.find((r) => r.shape === shape && r.levels === levels)!;
    for (const [name, state] of Object.entries(states)) w.states.set(name, structuredClone(state) as never);
    for (const [id, props] of Object.entries(held)) w.live.set(id, structuredClone(props));
    expect(await w.deploy(templateOf(w))).toBeUndefined();
    expect(ids(w)).toEqual([]);
    // The nested stack runs, so its outputs are told from here on.
    expect(await w.deploy(templateOf(w, { inside: 'y' }))).toBeUndefined();
    expect([live(w, 'K'), live(w, 'L')]).toEqual([at('db'), at('db')]);
    expect(await w.deploy(templateOf(w, { inside: 'y', scheme: 'pg' }))).toBeUndefined();
    expect([live(w, 'K'), live(w, 'L')]).toEqual([at('pg'), at('pg')]);
    storesNoSecret(w);
    expect(await w.deploy(templateOf(w, { inside: 'y', scheme: 'pg' }))).toBeUndefined();
    expect(ids(w)).toEqual([]);
  });

  it('an edit elsewhere in the nested stack changes no reader and warns of none', async () => {
    const w = await deployed();
    expect(await w.deploy(templateOf(w, { inside: 'y' }))).toBeUndefined();
    expect(ids(w)).toContain('F');
    expect([live(w, 'K'), live(w, 'L')]).toEqual([at('db'), at('db')]);
    expect(logged.warn.join()).not.toContain('is treated as unchanged');
  });
});

describe('an output built from the answer of a custom resource', () => {
  const templateOf = (w: World, answer: string, scheme: string, own: string): Bag => {
    const child = {
      Parameters: { P: { Type: 'String', NoEcho: true } },
      Resources: {
        Source: { Type: 'Custom::Source', Properties: { ServiceToken: 'arn:fn', Secret: { Ref: 'P' } } },
      },
      Outputs: { Out: { Value: { 'Fn::Sub': `${scheme}://${'${Source.Secret}'}@h` } } },
    };
    const on = { 'Fn::GetAtt': ['C', 'Outputs.Out'] };
    return { Resources: { C: w.nested(child, { P: answer }), K: holding({ B: on, Own: own }) } };
  };
  const sent = (w: World): Bag => (w.live.get('K')!['Environment'] as { Variables: Bag }).Variables;

  it('that stands for a reference is sent again, on its own too', async () => {
    const w = new World();
    expect(await w.deploy(templateOf(w, TOKEN, 'db', 'k'))).toBeUndefined();
    expect((await w.diff(templateOf(w, TOKEN, 'pg', 'k'))).changed).toContain('R/K');
    expect(await w.deploy(templateOf(w, TOKEN, 'pg', 'k'))).toBeUndefined();
    expect(sent(w)).toEqual({ B: `pg://${PLAIN}@h`, Own: 'k' });
    expect(await w.deploy(templateOf(w, TOKEN, 'pg', 'other'))).toBeUndefined();
    expect(sent(w)).toEqual({ B: `pg://${PLAIN}@h`, Own: 'other' });
  });

  it('that only the handler gives is never sent as its mask, and the readers are named', async () => {
    const w = new World();
    expect(await w.deploy(templateOf(w, 'own-answer', 'db', 'k'))).toBeUndefined();
    expect(await w.deploy(templateOf(w, 'own-answer', 'pg', 'k'))).toBeUndefined();
    expect(logged.warn.join()).toContain('is treated as unchanged');
    expect(sent(w)).toEqual({ B: 'db://own-answer@h', Own: 'k' });
    const refused = (await w.deploy(templateOf(w, 'own-answer', 'pg', 'other'))) as Error;
    expect(String(refused.cause)).toContain('nothing this deploy runs in the nested stack supplies');
    expect(sent(w)).toEqual({ B: 'db://own-answer@h', Own: 'k' });
    // The handler runs again.
    expect(await w.deploy(templateOf(w, 'new-answer', 'pg', 'other'))).toBeUndefined();
    expect(sent(w)).toEqual({ B: 'pg://new-answer@h', Own: 'other' });
  });
});

beforeEach(() => {
  resetDoubles();
  aws.secret = { ...aws.secret, long: PLAIN };
});
