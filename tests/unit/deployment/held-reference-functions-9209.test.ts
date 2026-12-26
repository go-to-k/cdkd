/**
 * A reference a parameter or a mapping holds, read through every function the resolver dispatches
 * and every pair of them: pointed at another secret it is sent once, and neither an unchanged
 * template nor a rotation sends anything. `cdkd drift` names what it cannot compare, and reports no
 * change.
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
import { SECRET, SHORT as OTHER, type Bag } from './_held-reference-harness.js';
import { World } from './_held-reference-world.js';
import {
  parameterInputsFor,
  inputFingerprinter,
  maskedPropertyFingerprint,
  maskedSpelledFingerprintsFor,
  passedParameterTextsFor,
  provesSameReferences,
} from '../../../src/deployment/masked-property-fingerprints.js';

const RESOLVER = new URL('../../../src/deployment/intrinsic-function-resolver.ts', import.meta.url);
const DISPATCHED = [
  ...new Set(
    [...readFileSync(RESOLVER, 'utf8').matchAll(/if \(\s*(?:[\w.]+ &&\s*)?'([\w:]+)' in obj/g)].map(
      (match) => match[1]!
    )
  ),
].sort();

/** Each builds a string around the read of the reference. */
const SHAPES: Record<string, (read: unknown) => unknown> = {
  'Fn::Base64': (read) => ({ 'Fn::Base64': read }),
  'Fn::Join': (read) => ({ 'Fn::Join': ['-', ['z', read]] }),
  'Fn::Sub': (read) => ({ 'Fn::Sub': ['z${V}', { V: read }] }),
  'Fn::Select': (read) => ({ 'Fn::Select': [1, ['x', read]] }),
  'Fn::Split': (read) => ({
    'Fn::Select': [1, { 'Fn::Split': ['|', { 'Fn::Join': ['|', ['x', read]] }] }],
  }),
  'Fn::If': (read) => ({ 'Fn::If': ['Yes', read, 'no'] }),
  'Fn::FindInMap': (read) => ({ 'Fn::FindInMap': ['M', 'a', 'none', { DefaultValue: read }] }),
  'Fn::Cidr': (read) => ({ 'Fn::Select': [0, { 'Fn::Cidr': [read, 1, 8] }] }),
};

/** Why a dispatched key builds no string around a reference it is given. */
const NO_SHAPE: Record<string, string> = {
  Ref: 'a source below',
  'Fn::GetAtt': 'takes names',
  'Fn::ImportValue': 'takes a name',
  'Fn::GetStackOutput': 'takes names',
  'Fn::GetAZs': 'takes a Region',
  Condition: 'gives a verdict',
  'Fn::Equals': 'gives a verdict',
  'Fn::And': 'gives a verdict',
  'Fn::Or': 'gives a verdict',
  'Fn::Not': 'gives a verdict',
};

const SOURCES: Record<string, (text: string) => unknown> = {
  Ref: () => ({ Ref: 'P' }),
  placeholder: () => ({ 'Fn::Sub': 'y${P}' }),
  mapping: () => ({ 'Fn::FindInMap': ['M', 'a', 'b'] }),
  inline: (text) => text,
  'inline placeholder': (text) => ({ 'Fn::Sub': `y${text}` }),
};

const FUNCTION = 'AWS::Lambda::Function';

interface Setting {
  source: string;
  /** Beside a NoEcho value, which only the KMS key can compare. */
  beside: boolean;
}

const of = (value: unknown, beside: boolean): Bag => ({
  F: {
    Type: FUNCTION,
    Properties: { Environment: { Variables: { B: value, ...(beside && { N: { Ref: 'N' } }) } } },
  },
});

const held = (text: string): Bag => ({
  Parameters: {
    P: { Type: 'String', Default: text },
    N: { Type: 'String', NoEcho: true, Default: 'hidden-literal-x' },
  },
  Mappings: { M: { a: { b: text } } },
  Conditions: { Yes: { 'Fn::Equals': ['a', 'a'] } },
});

type Level = (world: World, wrap: (read: unknown) => unknown, text: string, s: Setting) => Bag;
const LEVELS: Record<string, Level> = {
  'the stack': (_w, wrap, text, s) => ({
    ...held(text),
    Resources: of(wrap(SOURCES[s.source]!(text)), s.beside),
  }),
  "a child's own": (w, wrap, text, s) => ({
    Resources: {
      C: w.nested({ ...held(text), Resources: of(wrap(SOURCES[s.source]!(text)), s.beside) }),
    },
  }),
  'a child given it': (w, wrap, text, s) => ({
    ...held(text),
    Resources: {
      C: w.nested(
        {
          ...held('unused'),
          Parameters: { Q: { Type: 'String' }, N: { Type: 'String', NoEcho: true } },
          Resources: of(wrap({ Ref: 'Q' }), s.beside),
        },
        { Q: SOURCES[s.source]!(text), N: { Ref: 'N' } }
      ),
    },
  }),
  'a child given the string': (w, wrap, text, s) => ({
    ...held(text),
    Resources: {
      C: w.nested(
        {
          Parameters: { Q: { Type: 'String' }, N: { Type: 'String', NoEcho: true } },
          Resources: of({ Ref: 'Q' }, s.beside),
        },
        { Q: wrap(SOURCES[s.source]!(text)), N: { Ref: 'N' } }
      ),
    },
  }),
};

type Wrap = (read: unknown) => unknown;
const single = Object.entries(SHAPES);
const pairs: Array<[string, Wrap]> = single.flatMap(([outer, wrap]) =>
  single
    // An address range is read from an address only.
    .filter(([inner]) => outer !== 'Fn::Cidr' || !['Fn::Base64', 'Fn::Join', 'Fn::Sub'].includes(inner))
    .map(([inner, within]) => [`${outer}(${inner})`, (read) => wrap(within(read))] as [string, Wrap])
);
const readBy = (chain: string): string[] =>
  Object.keys(SOURCES).filter((s) => !(chain.includes('Cidr') && s.includes('placeholder')));

const SETTINGS = [true, false].flatMap((usable) =>
  [true, false].flatMap((reported) => [false, true].map((beside) => ({ usable, reported, beside })))
);
type Kms = (typeof SETTINGS)[number];

interface Row extends Setting, Kms {
  chain: string;
  wrap: Wrap;
}
const ROWS: Row[] = [
  ...single.flatMap(([chain, wrap]) =>
    readBy(chain).flatMap((source) => SETTINGS.map((s) => ({ chain, wrap, source, ...s })))
  ),
  // Without the key and with the property reported, only the recorded texts show a move.
  ...pairs.flatMap(([chain, wrap], at) => {
    const sources = readBy(chain);
    const source = sources[at % sources.length]!;
    return [{ chain, wrap, source, usable: false, reported: true, beside: at % 2 === 0 }];
  }),
];

beforeEach(resetDoubles);

it('covers every function the resolver dispatches', () => {
  expect(DISPATCHED.length).toBeGreaterThan(15);
  expect([...Object.keys(SHAPES), ...Object.keys(NO_SHAPE)].sort()).toEqual(DISPATCHED);
});

const valuesFor = (chain: string): { long: string; short: string } =>
  chain.includes('Cidr')
    ? { long: '10.20.0.0/16', short: '10.30.0.0/16' }
    : { long: 'firstly-a-secret', short: 'another-b-secret' };
const live = (w: World): unknown => (w.live.get('F')!['Environment'] as Bag)['Variables'];

/** Deploys the template with `text`, and gives what was sent and what the diff announced. */
async function over(level: string, row: Row) {
  kms.usable = row.usable;
  aws.secret = valuesFor(row.chain);
  const world = (): World => new World(row.reported ? [] : ['Environment']);
  const w = world();
  const run = async (text: string, target = w): Promise<{ sent: number; changed: string[] }> => {
    const template = LEVELS[level]!(target, row.wrap, text, row);
    const { changed } = target.states.size === 0 ? { changed: [] } : await target.diff(template);
    expect(await target.deploy(template)).toBeUndefined();
    const written = JSON.stringify(target.written);
    for (const secret of [...Object.values(aws.secret), 'hidden-literal-x']) {
      expect(written).not.toContain(secret);
      expect(written).not.toContain(Buffer.from(secret).toString('base64'));
    }
    return { sent: target.sent.length, changed };
  };
  expect(await run(SECRET)).toMatchObject({ sent: 1 });
  return {
    w,
    run,
    rightValue: async (text: string): Promise<unknown> => {
      const fresh = world();
      await run(text, fresh);
      return live(fresh);
    },
  };
}

/** Beside a NoEcho value AWS does not report, nothing shows that the property is unchanged. */
const isUnproven = (row: Row): boolean => row.beside && !row.reported;

describe.each(Object.keys(LEVELS))('%s', (level) => {
  const label = (row: Row): string =>
    `${row.chain} over ${row.source}, key ${row.usable}, reported ${row.reported}, beside NoEcho ${row.beside}`;

  it.each(ROWS.map((row) => [label(row), row] as const))('%s', async (_label, row) => {
    const { w, run, rightValue } = await over(level, row);
    if (!isUnproven(row)) expect((await run(SECRET)).sent).toBe(0);

    if (row.reported) {
      const [outcome] = await w.drift();
      const masked = /"B":"[^"]*\*\*\*/.test(JSON.stringify([...w.states]));
      expect(outcome).toMatchObject(
        masked || row.beside ? { kind: 'notCompared' } : { kind: 'clean' }
      );
      if (masked && !row.beside) expect(outcome!.cause).toBe('derivedSecret');
    }

    const moved = await run(OTHER);
    expect(moved.sent).toBe(1);
    expect(moved.changed).not.toEqual([]);
    expect(live(w)).toEqual(await rightValue(OTHER));
    if (isUnproven(row)) return;
    expect((await run(OTHER)).sent).toBe(0);

    // A nested stack that is given a value sends a newer version of it, however it is spelled.
    if (level.includes('given')) return;
    const { long, short } = valuesFor(row.chain);
    aws.secret = { long, short: short.replace('30', '40').replace('b', 'c') };
    expect((await run(OTHER)).sent).toBe(0);
  });

  const older = ROWS.filter((row) => !row.beside && !row.chain.includes('('));
  it.each(older.map((row) => [label(row), row] as const))(
    'a record without the texts, %s',
    async (_label, row) => {
      const { w, run, rightValue } = await over(level, row);
      for (const { resources } of w.states.values()) {
        for (const record of Object.values(resources)) {
          delete record.maskedPropertySpelledFingerprints;
          delete record.maskedSources;
        }
      }
      const warned = (): number =>
        logged.warn.filter((line) => /did not record which secret|passed as a secret/.test(line))
          .length;
      const first = await run(OTHER);
      // A record that does not show what was sent is never a reason to send, or to replace.
      if (first.sent === 0) expect(warned()).toBeGreaterThan(0);
      else expect(live(w)).toEqual(await rightValue(OTHER));
      expect((await run(OTHER)).sent).toBe(0);
      expect((await run(SECRET)).sent).toBe(1);
      expect(live(w)).toEqual(await rightValue(SECRET));
    }
  );
});

it.each(['Fn::Base64', 'Fn::Join', 'Fn::Cidr'])(
  'an unchanged record without the texts of %s is warned of once',
  async (chain) => {
    const row: Row = {
      chain,
      wrap: SHAPES[chain]!,
      source: 'Ref',
      usable: true,
      reported: true,
      beside: false,
    };
    const { w, run } = await over('the stack', row);
    const warned = (): string[] =>
      logged.warn.filter((line) => line.includes('did not record which secret'));
    const record = w.states.get('R')!.resources['F']!;
    const isMasked = JSON.stringify(record.properties).includes('***');
    delete record.maskedPropertySpelledFingerprints;
    delete record.maskedSources;
    expect((await run(SECRET)).sent).toBe(0);
    expect(warned()).toHaveLength(isMasked ? 1 : 0);
    expect((await run(SECRET)).sent).toBe(0);
    expect(warned()).toEqual([]);
    expect((await run(OTHER)).sent).toBe(1);
  }
);

it('gives a nested stack the texts of references, and no value', async () => {
  const template = held(SECRET);
  const { parameterInput } = parameterInputsFor({
    template: template as never,
    values: { P: SECRET, N: 'hidden-literal-x' },
  });
  const texts = await passedParameterTextsFor(
    {
      whole: { Ref: 'P' },
      mapped: SOURCES['mapping']!(SECRET),
      joined: { 'Fn::Join': ['-', [{ Ref: 'N' }, { Ref: 'P' }]] },
      hidden: { Ref: 'N' },
      plain: 'x',
    },
    {
      template: template as never,
      parameterInput,
      resolve: async (node) => {
        if (JSON.stringify(node) !== JSON.stringify(SOURCES['mapping']!(SECRET))) throw new Error();
        return { value: SECRET };
      },
    }
  );
  expect(Object.fromEntries(texts)).toEqual({
    whole: SECRET,
    mapped: SECRET,
    joined: { 'Fn::Join': ['-', [{ Ref: 'N' }, SECRET]] },
  });
});

it('gives the text of a mapping entry as written, with its public references', async () => {
  const entry = `a ${SECRET} b {{resolve:ssm:/app/public:1}}`;
  const template = held(entry);
  const { parameterInput } = parameterInputsFor({ template: template as never, values: {} });
  const texts = await passedParameterTextsFor(
    { mapped: SOURCES['mapping']!(entry) },
    {
      template: template as never,
      parameterInput,
      resolve: () => Promise.resolve({ value: `a ${SECRET} b public-text` }),
    }
  );
  expect(texts.get('mapped')).toBe(entry);
});

it('takes a reference it could not name for no proof that it is the same one', async () => {
  const properties = { V: { 'Fn::Base64': { Ref: 'P' } } };
  const proofOf = async (spelled?: string): Promise<boolean> => {
    const fingerprinter = inputFingerprinter(properties, {
      template: { Parameters: { P: { Type: 'String' } }, Resources: {} },
      parameterInput: () => ({
        kind: 'secret',
        passed: true,
        ...(spelled !== undefined && { spelled }),
      }),
      resolve: () => Promise.reject(new Error('unused')),
    });
    const entries = await maskedSpelledFingerprintsFor(['V'], fingerprinter);
    expect(entries['V']).toBeDefined();
    const record = {
      properties: { V: '***' },
      maskedPropertyFingerprints: { V: maskedPropertyFingerprint(properties.V) },
      maskedPropertyInputFingerprints: { V: await fingerprinter('V') },
      maskedPropertySpelledFingerprints: entries,
    };
    return provesSameReferences(record, 'V', entries['V']);
  };
  expect(await proofOf(SECRET)).toBe(true);
  expect(await proofOf()).toBe(false);
});
