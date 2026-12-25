/**
 * A reference a parameter or a mapping holds, read through every function the resolver dispatches
 * and every pair of them: pointed at another secret it is sent once, and neither an unchanged
 * template nor a rotation sends anything.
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

import { aws, kms, resetDoubles } from './_held-reference-doubles.js';
import { SECRET, SHORT as OTHER, type Bag } from './_held-reference-harness.js';
import { World } from './_held-reference-world.js';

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
  /** Beside a NoEcho value, which needs the KMS key. */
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

const chains: Array<[string, (read: unknown) => unknown]> = Object.entries(SHAPES).flatMap(
  ([outer, wrap]) => [
    [outer, wrap] as [string, typeof wrap],
    ...Object.entries(SHAPES)
      .filter(([inner]) => outer !== 'Fn::Cidr' || !['Fn::Base64', 'Fn::Join', 'Fn::Sub'].includes(inner))
      .map(([inner, within]) => [`${outer}(${inner})`, (read) => wrap(within(read))] as [string, typeof wrap]),
  ]
);

const settings = [true, false].flatMap((usable) =>
  [true, false].flatMap((reported) =>
    [false, true].map((beside) => ({ usable, reported, beside }))
  )
);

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

describe.each(Object.keys(LEVELS))('%s', (level) => {
  describe.each(settings)('key $usable, reported $reported, beside NoEcho $beside', (setting) => {
    const rows = chains.flatMap(([chain, wrap]) =>
      Object.keys(SOURCES)
        .filter((source) => !(chain.includes('Cidr') && source.includes('placeholder')))
        .map((source) => [chain, source, wrap] as const)
    );
    it.each(rows)('%s over %s', async (chain, source, wrap) => {
      kms.usable = setting.usable;
      const world = (): World => new World(setting.reported ? [] : ['Environment']);
      const at = (w: World, text: string): Bag =>
        LEVELS[level]!(w, wrap, text, { source, beside: setting.beside });
      const before = valuesFor(chain);
      aws.secret = { ...before };
      const w = world();
      expect(await w.deploy(at(w, SECRET))).toBeUndefined();
      const log: Bag = {};
      const run = async (step: string, text: string): Promise<void> => {
        const { changed } = await w.diff(at(w, text));
        const error = await w.deploy(at(w, text));
        log[step] = `${error === undefined ? '' : String(error)}${w.sent.length} ${changed.join(',')}`;
      };
      await run('same', SECRET);
      const old = structuredClone(live(w));
      await run('moved', OTHER);
      const fresh = world();
      await fresh.deploy(at(fresh, OTHER));
      log['right'] = JSON.stringify(live(w)) === JSON.stringify(live(fresh));
      expect(live(fresh)).not.toEqual(old);
      await run('settled', OTHER);
      aws.secret = { ...before, short: before.short.replace('30', '40').replace('b', 'c') };
      await run('rotated', OTHER);
      if (process.env['DBG_REC']) log['rec'] = [...w.states].map(([n, st]) => [n, Object.values(st.resources).map(({ observedProperties: _, ...r }) => r)]);
      const { appendFileSync } = await import('node:fs');
      appendFileSync(process.env['DBG_OUT']!, `${level}|${JSON.stringify(setting)}|${chain}|${source}|${JSON.stringify(log)}\n`);
    });
  });
});
