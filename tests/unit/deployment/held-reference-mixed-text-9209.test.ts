/**
 * A text of a short secret beside a public reference: no mask finds the short value by itself, so
 * whatever is made of the text must be kept back whole. Each way to hold the text, each function
 * over it, and each reader of the result, down two nested stacks and back up through the outputs.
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

import { aws, logged, resetDoubles } from './_held-reference-doubles.js';
import { SHORT, type Bag } from './_held-reference-harness.js';
import { SHORT_VALUE } from './_held-reference-levels.js';
import { World } from './_held-reference-world.js';

const PUBLIC = '{{resolve:ssm:/app/public}}';
const MIX = `${PUBLIC}|${SHORT}`;
const own = {
  Parameters: {
    MIX: { Type: 'String', Default: MIX },
    PUB: { Type: 'String', Default: PUBLIC },
    SEC: { Type: 'String', Default: SHORT },
  },
  Mappings: { M: { a: { mix: MIX, pub: PUBLIC, sec: SHORT } } },
  Conditions: { Yes: { 'Fn::Equals': ['1', '1'] } },
};
const entry = (key: string): Bag => ({ 'Fn::FindInMap': ['M', 'a', key] });

const SOURCES: Record<string, unknown> = {
  'a parameter': { Ref: 'MIX' },
  'a mapping entry': entry('mix'),
  'inline text': MIX,
  'two parameters': { 'Fn::Join': ['|', [{ Ref: 'PUB' }, { Ref: 'SEC' }]] },
  'two mapping entries': { 'Fn::Join': ['|', [entry('pub'), entry('sec')]] },
  'a Sub of two parameters': { 'Fn::Sub': '${PUB}|${SEC}' },
  'an output of a child': { 'Fn::GetAtt': ['A', 'Outputs.YO'] },
  'an import': { 'Fn::ImportValue': 'exported' },
  'an output of a stack': { 'Fn::GetStackOutput': { StackName: 'P', OutputName: 'O' } },
  'a default value': { 'Fn::FindInMap': ['M', 'none', 'x', { DefaultValue: MIX }] },
};
const FUNCTIONS: Record<string, (of: unknown) => unknown> = {
  'as it is': (of) => of,
  'Fn::Base64': (of) => ({ 'Fn::Base64': of }),
  'Fn::Join': (of) => ({ 'Fn::Join': ['.', ['p', of]] }),
  'Fn::Sub': (of) => ({ 'Fn::Sub': ['p.${V}', { V: of }] }),
  'Fn::Select': (of) => ({ 'Fn::Select': [1, ['x', of]] }),
  'Fn::Split': (of) => ({ 'Fn::Select': [1, { 'Fn::Split': ['|', of] }] }),
  'Fn::If': (of) => ({ 'Fn::If': ['Yes', of, 'no'] }),
  'Fn::Base64 of a Join': (of) => ({ 'Fn::Base64': { 'Fn::Join': ['.', ['p', of]] } }),
  'Fn::Base64 of an If': (of) => ({ 'Fn::Base64': { 'Fn::If': ['Yes', of, 'no'] } }),
  'Fn::Join of a Base64': (of) => ({ 'Fn::Join': ['.', ['p', { 'Fn::Base64': of }]] }),
};
const DEPTHS = ['the stack', 'a child', 'a grandchild'] as const;

const fn = (text: unknown): Bag => ({
  Type: 'AWS::Lambda::Function',
  Properties: { Handler: 'i.h', Description: text },
});
const outputs = (text: unknown): Bag => ({
  O: { Value: text, Export: { Name: 'own' } },
});

/** Another stack, which exports the text. */
async function producer(w: World): Promise<void> {
  const failure = await w.deploy({
    Resources: { F: fn('p') },
    Outputs: { O: { Value: MIX, Export: { Name: 'exported' } } },
  });
  expect(failure).toBeUndefined();
  const state = w.states.get('R')!;
  w.states.clear();
  w.states.set('P', { ...state, stackName: 'P' });
}

function templateOf(w: World, text: unknown, depth: (typeof DEPTHS)[number], noEcho: boolean): Bag {
  const read = JSON.stringify(text);
  const A = read.includes('Outputs.YO') && {
    A: w.nested(
      {
        Parameters: { Y: { Type: 'String' } },
        Resources: { W: fn({ Ref: 'Y' }) },
        Outputs: { YO: { Value: { Ref: 'Y' } } },
      },
      { Y: { Ref: 'MIX' } }
    ),
  };
  if (depth === 'the stack') {
    return { ...own, Resources: { ...A, F: fn(text) }, Outputs: outputs(text) };
  }
  const Parameters = { Q: { Type: 'String', ...(noEcho && { NoEcho: true }) } };
  const Q = { Ref: 'Q' };
  const O = { 'Fn::GetAtt': ['C', 'Outputs.O'] };
  let child: Bag = { Parameters, Resources: { G: fn(Q) }, Outputs: { O: { Value: Q } } };
  if (depth === 'a grandchild') {
    child = {
      Parameters,
      Resources: { C: w.nested(child, { Q }), G: fn(Q) },
      Outputs: { O: { Value: O } },
    };
  }
  return {
    ...own,
    Resources: { ...A, C: w.nested(child, { Q: text }), F: fn(text), R: fn(O) },
    Outputs: outputs(O),
  };
}

/** Also inside encoded text, at each byte offset. */
const shows = (text: string): boolean =>
  [
    text,
    ...(text.match(/[A-Za-z0-9+/]{4,}={0,2}/g) ?? []).map((part) =>
      Buffer.from(part, 'base64').toString('latin1')
    ),
  ].some((part) => part.includes(SHORT_VALUE));

beforeEach(() => {
  resetDoubles();
  aws.secret.short = SHORT_VALUE;
});

const rows = Object.keys(SOURCES).flatMap((source) =>
  Object.keys(FUNCTIONS).flatMap((over) =>
    DEPTHS.flatMap((depth) =>
      (depth === 'the stack' ? [false] : [false, true]).map(
        (noEcho) => [source, over, depth, noEcho] as const
      )
    )
  )
);

describe('a short secret beside a public reference', () => {
  it.each(rows)('%s, %s, %s, NoEcho %s', async (source, over, depth, noEcho) => {
    const w = new World();
    if (/^an (import|output of a stack)/.test(source)) await producer(w);
    const template = templateOf(w, FUNCTIONS[over]!(SOURCES[source]), depth, noEcho);
    const leaks = new Set<string>();
    const look = (by: string): void => {
      for (const [name, state] of w.states) {
        for (const [id, record] of Object.entries(state.resources)) {
          for (const [field, value] of Object.entries(record)) {
            if (shows(JSON.stringify(value) ?? '')) leaks.add(`${by}: ${name}/${id}.${field}`);
          }
        }
        if (shows(JSON.stringify(state.outputs))) leaks.add(`${by}: ${name} outputs`);
      }
      if (shows(JSON.stringify(w.written))) leaks.add(`${by}: a written file`);
      for (const line of logged.all) if (shows(line)) leaks.add(`${by}: ${line}`);
    };
    for (const by of ['first', 'second']) {
      let failure = (await w.deploy(template)) as Error | undefined;
      while (failure?.cause) failure = failure.cause as Error;
      expect(`${failure?.message ?? ''}`).toBe('');
      if (by === 'first') expect(shows(JSON.stringify(w.sent))).toBe(true);
      look(`${by} deploy`);
      const { json, text } = await w.diff(template);
      if (shows(json) || shows(text)) leaks.add(`${by} diff`);
    }
    expect([...leaks].join('; ')).toBe('');
  });
});
