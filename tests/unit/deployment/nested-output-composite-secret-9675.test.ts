/**
 * An output of the parent that forwards a nested child's text around a secret is recorded as the
 * text with the secret's reference, so another stack can read it. Rows an older cdkd wrote stay as they were:
 * no update on the first deploy, no plaintext kept (#9675).
 */
import { carriesWholeSecrets, outputTextChanged } from '../../../src/deployment/nested-output-spelling.js';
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
import { REGION, World } from './_held-reference-world.js';
import { IntrinsicFunctionResolver } from '../../../src/deployment/intrinsic-function-resolver.js';

const TOKEN = '{{resolve:secretsmanager:app:SecretString:long::}}';
const PLAIN = 'plain-secret-value';
const holding = (variables: Bag): Bag => ({
  Type: 'AWS::Lambda::Function',
  Properties: { Environment: { Variables: variables } },
});
const P = { P: { Type: 'String' } };
const OUT = { 'Fn::GetAtt': ['C', 'Outputs.Out'] };

const MASKED = { B: '***', Framed: '***', List: ['x', '***'] };

/** What the child exports, what the parent passes it, and the text every consumer must read. */
const SHAPES: Record<string, { passed: string; out: unknown; spelled: string }> = {
  'text around the reference': { passed: TOKEN, out: { 'Fn::Sub': 'db://u:${P}@h' }, spelled: `db://u:${TOKEN}@h` },
  'the passed text itself': { passed: `u:${TOKEN}`, out: { Ref: 'P' }, spelled: `u:${TOKEN}` },
  'text around a passed text': { passed: `u:${TOKEN}`, out: { 'Fn::Sub': 'db://${P}@h' }, spelled: `db://u:${TOKEN}@h` },
  'the secret twice': { passed: `u:${TOKEN}`, out: { 'Fn::Join': ['|', [{ Ref: 'P' }, { Ref: 'P' }]] }, spelled: `u:${TOKEN}|u:${TOKEN}` },
};

function templateOf(w: World, shape: string, other = 'plain'): Bag {
  const { passed, out } = SHAPES[shape]!;
  // Read by nothing; the recorded stacks have it.
  const grandchild = {
    Parameters: P,
    Resources: { H: holding({ A: 'plain' }) },
    Outputs: { Deep: { Value: { 'Fn::Sub': 'deep-${P}' } } },
  };
  const child = {
    Parameters: P,
    Resources: { F: holding({ A: other }), G: w.nested(grandchild, { P: { Ref: 'P' } }) },
    Outputs: { Out: { Value: out } },
  };
  const reader = { Parameters: P, Resources: { L: holding({ B: { Ref: 'P' } }) } };
  return {
    Resources: {
      C: w.nested(child, { P: passed }),
      K: holding({ B: OUT, Framed: { 'Fn::Sub': 'a-${C.Outputs.Out}-z' }, List: ['x', OUT] }),
      N: w.nested(reader, { P: OUT }),
    },
    Outputs: { Root: { Value: OUT, Export: { Name: 'conn' } } },
  };
}

const variablesOf = (w: World): Bag =>
  (w.states.get('R')!.resources['K']!.properties['Environment'] as { Variables: Bag }).Variables;
const sentTo = (w: World, id: string): Bag =>
  (w.live.get(id)!['Environment'] as { Variables: Bag }).Variables;
const readRoot = (w: World): Promise<unknown> =>
  new IntrinsicFunctionResolver(REGION).resolve(
    { 'Fn::GetStackOutput': { StackName: 'R', Region: REGION, OutputName: 'Root' } },
    {
      template: { Resources: {} },
      resources: {},
      stateBackend: w.backend,
      stackName: 'Consumer',
      recordedSecretValues: new Map(),
      recordedImports: [],
      recordedOutputReads: [],
    } as never
  );

/** What cdkd 0.388.6 wrote for the shape: the parent's reader and its outputs hold the mask. */
const RECORDS = readFileSync(new URL('./_nested-output-masked-records.jsonl', import.meta.url), 'utf8')
  .trim()
  .split('\n')
  .map((line) => JSON.parse(line) as { shape: string; states: Bag; live: Record<string, Bag> });
function older(shape: string): World {
  const w = new World();
  const { states, live } = RECORDS.find((record) => record.shape === shape)!;
  for (const [name, state] of Object.entries(states)) w.states.set(name, structuredClone(state) as never);
  for (const [id, props] of Object.entries(live)) w.live.set(id, structuredClone(props));
  return w;
}

/** The template with `added` before the child's output. */
function prefixed(w: World, shape: string, added: string): Bag {
  const { out } = SHAPES[shape]!;
  SHAPES[shape]!.out = { 'Fn::Join': ['', [added, out]] };
  try {
    return templateOf(w, shape);
  } finally {
    SHAPES[shape]!.out = out;
  }
}
const deployWith = (w: World, shape: string, added: string): Promise<unknown> =>
  w.deploy(prefixed(w, shape, added));

beforeEach(() => {
  resetDoubles();
  aws.secret = { ...aws.secret, long: PLAIN };
});

describe.each(Object.keys(SHAPES))('a nested output holding %s', (shape) => {
  const { spelled } = SHAPES[shape]!;
  const text = spelled.replaceAll(TOKEN, PLAIN);

  it('is recorded as its reference, and another stack reads the text', async () => {
    const w = new World();
    const template = templateOf(w, shape);
    expect(await w.deploy(template)).toBeUndefined();
    for (const pass of ['first', 'unchanged', 'unchanged again']) {
      const reads = (value: string): Bag => ({ B: value, Framed: `a-${value}-z`, List: ['x', value] });
      expect([pass, sentTo(w, 'K')]).toEqual([pass, reads(text)]);
      expect([pass, variablesOf(w)]).toEqual([pass, MASKED]);
      expect([pass, sentTo(w, 'L')]).toEqual([pass, { B: text }]);
      expect([pass, w.states.get('R')!.outputs]).toEqual([pass, { Root: spelled, conn: spelled }]);
      expect(await readRoot(w)).toBe(text);
      expect(JSON.stringify([...w.states.values()])).not.toContain(PLAIN);
      expect(await w.deploy(template)).toBeUndefined();
      expect(w.sent).toEqual([]);
    }
  });

  it('is sent to nothing on the first deploys over the masked record of an older cdkd', async () => {
    const w = older(shape);
    const template = templateOf(w, shape);
    expect(variablesOf(w)).toEqual(MASKED);
    for (const pass of ['first', 'second']) {
      expect([pass, await w.deploy(template)]).toEqual([pass, undefined]);
      expect([pass, w.sent]).toEqual([pass, []]);
      expect(JSON.stringify([...w.states.values()])).not.toContain(PLAIN);
    }
    // The outputs are resolved by every deploy, so another stack can read them from now on.
    expect(w.states.get('R')!.outputs).toEqual({ Root: spelled, conn: spelled });
    expect(await readRoot(w)).toBe(text);
  });

  // A parameter that is the reference alone: main does not look at the row either.
  it.skipIf(SHAPES[shape]!.passed === TOKEN)('keeps no plaintext an older cdkd recorded in the row', async () => {
    const w = older(shape);
    w.states.get('R')!.resources['C']!.attributes = { 'Outputs.Out': text };
    const refused = (await w.deploy(templateOf(w, shape))) as Error;
    expect((refused.cause as Error).message).toContain('holds only the redaction mask');
    expect(w.sent).toEqual([]);
    expect(JSON.stringify(w.states.get('R'))).not.toContain(PLAIN);
  });

  it.each([
    ['a fresh record', false],
    ['the masked record of an older cdkd', true],
  ])('is exported as it is now when only the text around the secret changes, over %s', async (_from, old) => {
    const w = old ? older(shape) : new World();
    if (!old) expect(await w.deploy(templateOf(w, shape))).toBeUndefined();
    for (const added of ['new-', 'newer-']) {
      expect(await deployWith(w, shape, added)).toBeUndefined();
      expect(await readRoot(w)).toBe(`${added}${text}`);
      // Nothing tells what an older record was sent: the readers follow from the next change on.
      if (!old || added === 'newer-') {
        expect(sentTo(w, 'K')['B']).toBe(`${added}${text}`);
        expect(sentTo(w, 'L')['B']).toBe(`${added}${text}`);
      }
      expect(JSON.stringify([...w.states.values()])).not.toContain(PLAIN);
    }
  });
});

describe("an older cdkd's row that holds the output as the mask", () => {
  it.each(Object.keys(SHAPES))('sends the readers of %s nothing when another part of the nested stack changes', async (shape) => {
    const w = older(shape);
    expect(await w.deploy(templateOf(w, shape, 'changed'))).toBeUndefined();
    expect(w.sent.filter(({ id }) => ['K', 'L'].includes(id))).toEqual([]);
    expect(variablesOf(w)).toEqual(MASKED);
    expect(JSON.stringify([...w.states.values()])).not.toContain(PLAIN);
  });
});

describe('a deploy that fails before it changes the nested stack', () => {
  it('leaves the outputs of the row readable for the template it replaced', async () => {
    const shape = 'text around a passed text';
    const w = new World();
    const template = templateOf(w, shape);
    expect(await w.deploy(template)).toBeUndefined();
    const changed = prefixed(w, shape, 'new-') as { Resources: Record<string, Bag> };
    changed.Resources['Broken'] = holding({ B: { 'Fn::GetAtt': ['Gone', 'Arn'] } });
    changed.Resources['C']!['DependsOn'] = ['Broken'];
    expect(await w.deploy(changed)).toBeInstanceOf(Error);
    w.sent.length = 0;
    expect(await w.deploy(template)).toBeUndefined();
    expect(w.sent).toEqual([]);
    expect(w.states.get('R')!.outputs).toEqual({ Root: SHAPES[shape]!.spelled, conn: SHAPES[shape]!.spelled });
  });
});

describe('a nested output holding a piece cut out of the secret', () => {
  const PIECE = 'cutPiece';
  const cutOf = (from: unknown): Bag => ({ 'Fn::Select': [1, { 'Fn::Split': ['-', from] }] });
  const ref = { Ref: 'P' };
  const both = (from: unknown): Bag => ({ 'Fn::Join': ['|', [from, cutOf(from)]] });
  const inSub = { 'Fn::Sub': ['${P}|${C}', { C: cutOf(ref) }] };
  const parentCut = { 'Fn::Join': ['', [cutOf(TOKEN), ':', TOKEN]] };

  it.each<[string, unknown, unknown, boolean, boolean?]>([
    ['beside the whole one', TOKEN, both(ref), false],
    ['beside the whole one, in Fn::Sub', TOKEN, inSub, false],
    ['out of a text around it', `u:${TOKEN}`, both(ref), false],
    ['by the parent', parentCut, { 'Fn::Sub': 'x${P}' }, false],
    ['by a grandchild', TOKEN, { 'Fn::GetAtt': ['G', 'Outputs.Deep'] }, false],
    ['by the stack above the parent', parentCut, { 'Fn::Sub': 'x${P}' }, true],
    ['by the parent, beside the output it reads', TOKEN, { 'Fn::Sub': 'x${P}' }, false, true],
  ])('%s is not copied to its readers', async (_label, passed, out, deeper, beside) => {
    aws.secret = { ...aws.secret, long: `plainFirst-${PIECE}-plainLast` };
    const w = new World();
    const grandchild = {
      Parameters: P,
      Resources: { H: holding({ A: 'plain' }) },
      Outputs: { Deep: { Value: both(ref) } },
    };
    const child = {
      Parameters: P,
      Resources: { F: holding({ A: 'plain' }), G: w.nested(grandchild, { P: ref }) },
      Outputs: { Out: { Value: out } },
    };
    const parent = (given: unknown): Bag => ({
      Resources: { C: w.nested(child, { P: given }), K: holding({ B: OUT }) },
      Outputs: { Root: { Value: beside ? { 'Fn::Join': ['|', [OUT, cutOf(TOKEN)]] } : OUT } },
    });
    const template = deeper
      ? { Resources: { M: w.nested({ Parameters: P, ...parent(ref) }, { P: passed }) } }
      : parent(passed);
    for (const pass of ['first', 'second']) {
      expect([pass, await w.deploy(template)]).toEqual([pass, undefined]);
      const readers = w.states.get(deeper ? 'R~M' : 'R')!;
      expect(readers.resources['K']!.properties).toEqual({ Environment: { Variables: { B: '***' } } });
      expect(readers.outputs).toEqual({ Root: '***' });
      expect(readers.resources['C']!.wholeReferenceOutputs).toEqual(beside ? ['Outputs.Out'] : undefined);
    }
  });
});

describe('an output of the parent', () => {
  const stackOf = (w: World, passed: string, out: string, root: unknown, own: Bag = { A: 'plain' }): Bag => {
    const child = {
      Parameters: P,
      Resources: { F: holding({ A: 'plain' }) },
      Outputs: { Out: { Value: { 'Fn::Sub': out } } },
    };
    return {
      Resources: { C: w.nested(child, { P: passed }), K: holding(own) },
      Outputs: { Root: { Value: root } },
    };
  };

  it('spells an output read inside the text of Fn::Sub', async () => {
    const w = new World();
    const template = stackOf(w, TOKEN, 'db://${P}@h', { 'Fn::Sub': 'a-${C.Outputs.Out}-z' });
    expect(await w.deploy(template)).toBeUndefined();
    expect(w.states.get('R')!.outputs).toEqual({ Root: `a-db://${TOKEN}@h-z` });
    expect(await readRoot(w)).toBe(`a-db://${PLAIN}@h-z`);
  });

  it('keeps a text that names a resource through deploys that leave the nested stack unchanged', async () => {
    const w = new World();
    const at = (own?: Bag): Bag => stackOf(w, `u:${TOKEN}`, 'db://${P}@${F}', OUT, own);
    expect(await w.deploy(at())).toBeUndefined();
    const { outputs } = w.states.get('R')!;
    expect(outputs!['Root']).toMatch(/^db:\/\/u:\{\{resolve:[^{}]*\}\}@.+/);
    expect(await w.deploy(at())).toBeUndefined();
    expect(w.states.get('R')!.outputs).toEqual(outputs);
    expect(await w.deploy(at({ A: 'plain', B: OUT }))).toBeUndefined();
    expect(sentTo(w, 'K')['B']).toBe((outputs!['Root'] as string).replace(TOKEN, PLAIN));
    expect(w.states.get('R')!.outputs).toEqual(outputs);
  });

  it('stays masked where the recorded row holds a text the nested stack does not give', async () => {
    const w = new World();
    const template = stackOf(w, TOKEN, 'db://${P}@h', OUT);
    expect(await w.deploy(template)).toBeUndefined();
    const row = w.states.get('R')!.resources['C']!;
    delete row.wholeReferenceOutputs;
    row.attributes = { ...row.attributes, 'Outputs.Out': `db://${TOKEN}|cutPiece@h` };
    expect(await w.deploy(template)).toBeUndefined();
    expect(w.states.get('R')!.outputs).toEqual({ Root: '***' });
  });
});

describe('a text recorded before the deploy', () => {
  const OTHER = '{{resolve:secretsmanager:app:SecretString:short::}}';
  it.each<[string, unknown, string, boolean]>([
    ['other text', `db://${TOKEN}@h`, `new://${TOKEN}@h`, true],
    ['another reference', `db://${TOKEN}`, `db://${OTHER}`, true],
    ['the same', `db://${TOKEN}@h`, `db://${TOKEN}@h`, false],
    ['other whitespace beside the reference', `u: ${TOKEN}`, `u:${TOKEN}`, false],
    ['a value an older cdkd kept', `plain|${TOKEN}`, `${OTHER}|${TOKEN}`, false],
    ['the mask', '***', `db://${TOKEN}`, false],
    ['no reference', 'db://plain', `db://${TOKEN}`, false],
    ['nothing', undefined, `db://${TOKEN}`, false],
  ])('%s: changed', (_label, before, now, expected) => {
    expect(outputTextChanged(before, now)).toBe(expected);
  });
});

describe('a value picked from a mapping', () => {
  it.each([
    ['plain', true],
    [TOKEN, false],
  ])('of %s is a text no secret reaches: %s', (entry, expected) => {
    const own = {
      template: { Resources: {}, Mappings: { M: { a: { b: entry } } } },
      childTemplate: () => undefined,
      inherited: undefined,
      parameters: undefined,
    };
    const picked = { 'Fn::Base64': { 'Fn::FindInMap': ['M', 'a', 'b'] } };
    expect(carriesWholeSecrets(own, { 'Fn::Join': ['', ['x-', picked]] })).toBe(expected);
  });
});

describe('a reader of a nested output whose text changed', () => {
  const shape = 'text around a passed text';
  const text = SHAPES[shape]!.spelled.replaceAll(TOKEN, PLAIN);

  it('is sent by the next deploy when the one that changed the text failed before it', async () => {
    const w = new World();
    expect(await w.deploy(templateOf(w, shape))).toBeUndefined();
    const changed = prefixed(w, shape, 'new-') as { Resources: Record<string, Bag> };
    changed.Resources['Broken'] = { ...holding({ B: { 'Fn::GetAtt': ['Gone', 'Arn'] } }), DependsOn: ['C'] };
    changed.Resources['K']!['DependsOn'] = ['Broken'];
    expect(await w.deploy(changed, { noRollback: true } as never)).toBeInstanceOf(Error);
    expect(sentTo(w, 'K')['B']).toBe(text);
    expect(await deployWith(w, shape, 'new-')).toBeUndefined();
    expect(sentTo(w, 'K')['B']).toBe(`new-${text}`);
    w.sent.length = 0;
    expect(await deployWith(w, shape, 'new-')).toBeUndefined();
    expect(w.sent).toEqual([]);
  });
});

describe('what a reader was sent', () => {
  const OTHER = '{{resolve:secretsmanager:app:SecretString:short::}}';
  /** `K` reads the output beside a mapping's secret, and `S` selects the element before it. */
  const stackOf = (w: World, { text = 'db', mapped = TOKEN, own = 'k', name = false, late = false } = {}): Bag => {
    const child = {
      Parameters: P,
      Resources: { F: holding({ A: 'plain' }) },
      Outputs: { Out: { Value: { 'Fn::Sub': `${text}://${'${P}'}@${name ? '${F}' : 'h'}` } } },
    };
    const beside = { 'Fn::Join': ['|', [OUT, { 'Fn::FindInMap': ['M', 'a', 'b'] }]] };
    return {
      Mappings: { M: { a: { b: mapped } } },
      Resources: {
        C: w.nested(child, { P: TOKEN }),
        K: holding({ B: beside, Own: own }),
        S: holding({
          B: { 'Fn::Select': [0, [{ 'Fn::Join': ['', ['x-', { 'Fn::FindInMap': ['M', 'a', 'b'] }]] }, OUT]] },
        }),
        ...(late && { N: holding({ B: OUT }) }),
      },
    };
  };
  const ids = (w: World): string[] => w.sent.map(({ id }) => id).filter((id) => 'KSN'.includes(id));
  const asWrittenBefore = (w: World): void => {
    const { resources } = w.states.get('R')!;
    delete resources['C']!.wholeReferenceOutputs;
    for (const id of ['K', 'S']) {
      const entry = resources[id]!.maskedPropertySpelledFingerprints ?? {};
      for (const [key, value] of Object.entries(entry)) {
        const [digests, input] = [value.slice(0, value.indexOf('+')), value.slice(value.indexOf('+'))];
        const kept = digests.slice('spelled-sha256:'.length).split(',').filter((d) => !d.startsWith('@'));
        entry[key] = `spelled-sha256:${kept.join(',')}${input}`;
      }
    }
  };

  it('sends nothing where an older record names only the secret beside the output', async () => {
    const w = new World();
    expect(await w.deploy(stackOf(w))).toBeUndefined();
    asWrittenBefore(w);
    expect(await w.deploy(stackOf(w))).toBeUndefined();
    expect(ids(w)).toEqual([]);
    expect(logged.warn.filter((line) => line.startsWith('K: '))).toHaveLength(1);
    expect(await w.deploy(stackOf(w))).toBeUndefined();
    expect(logged.warn.filter((line) => line.startsWith('K: '))).toEqual([]);
  });

  it('sends the other secret of a property whose output is not recorded', async () => {
    const w = new World();
    expect(await w.deploy(stackOf(w))).toBeUndefined();
    asWrittenBefore(w);
    expect(await w.deploy(stackOf(w, { mapped: OTHER }))).toBeUndefined();
    expect(sentTo(w, 'K')['B']).toBe(`db://${PLAIN}@h|${aws.secret.short}`);
  });

  it('warns where only the update can tell that the record does not name the output', async () => {
    const w = new World();
    const at = (inner: string, description: string): Bag => {
      const child = {
        Parameters: P,
        Resources: { F: holding({ A: inner }) },
        Outputs: { Out: { Value: { 'Fn::Sub': 'db://${P}@${F}' } } },
      };
      const reader = holding({ B: OUT });
      Object.assign(reader['Properties'] as Bag, { Description: description });
      return { Resources: { C: w.nested(child, { P: TOKEN }), K: reader } };
    };
    expect(await w.deploy(at('one', 'one'))).toBeUndefined();
    const { resources } = w.states.get('R')!;
    delete resources['C']!.wholeReferenceOutputs;
    delete resources['K']!.maskedPropertySpelledFingerprints;
    expect(await w.deploy(at('two', 'two'))).toBeUndefined();
    expect(logged.warn.filter((line) => line.startsWith('K: '))).toHaveLength(1);
  });

  it('leaves alone a property that selects another element', async () => {
    const w = new World();
    expect(await w.deploy(stackOf(w))).toBeUndefined();
    expect(await w.deploy(stackOf(w, { text: 'new' }))).toBeUndefined();
    expect(ids(w)).toEqual(['K']);
  });

  it.each([false, true])('sends the first change after an upgrade (names a resource: %s)', async (name) => {
    for (const between of [undefined, { own: 'edited', late: true }]) {
      const w = new World();
      expect(await w.deploy(stackOf(w, { name }))).toBeUndefined();
      asWrittenBefore(w);
      if (between) expect(await w.deploy(stackOf(w, { name, ...between }))).toBeUndefined();
      expect(await w.deploy(stackOf(w, { name, ...between, text: 'new' }))).toBeUndefined();
      expect(ids(w).sort()).toEqual(between ? ['K', 'N'] : ['K']);
      expect(sentTo(w, 'K')['B']).toMatch(/^new:/);
      expect(await w.deploy(stackOf(w, { name, ...between, text: 'new' }))).toBeUndefined();
      expect(ids(w)).toEqual([]);
    }
  });

  it('reaches a reader inside a nested stack, over a secret its parent passed', async () => {
    const w = new World();
    const at = (text: string): Bag => {
      const inner = {
        Parameters: P,
        Resources: { F: holding({ A: 'plain' }) },
        Outputs: { Out: { Value: { 'Fn::Sub': `${text}://${'${P}'}@h` } } },
      };
      const read = { 'Fn::If': ['Yes', { 'Fn::GetAtt': ['G', 'Outputs.Out'] }, 'none'] };
      const middle = {
        Parameters: P,
        Conditions: { Yes: { 'Fn::Equals': ['a', 'a'] } },
        Resources: { G: w.nested(inner, { P: { Ref: 'P' } }), K: holding({ B: read }) },
      };
      return { Resources: { M: w.nested(middle, { P: `u:${TOKEN}` }) } };
    };
    expect(await w.deploy(at('db'))).toBeUndefined();
    expect(await w.deploy(at('db'))).toBeUndefined();
    expect(ids(w)).toEqual([]);
    expect(await w.deploy(at('new'))).toBeUndefined();
    expect(sentTo(w, 'K')['B']).toBe(`new://u:${PLAIN}@h`);
  });

  it('is what the diff compares: nothing while unchanged, the reader while it waits', async () => {
    const w = new World();
    expect(await w.deploy(stackOf(w))).toBeUndefined();
    expect((await w.diff(stackOf(w))).changed).toEqual([]);
    const changed = stackOf(w, { text: 'new' }) as { Resources: Record<string, Bag> };
    changed.Resources['Broken'] = { ...holding({ B: { 'Fn::GetAtt': ['Gone', 'Arn'] } }), DependsOn: ['C'] };
    changed.Resources['K']!['DependsOn'] = ['Broken'];
    expect(await w.deploy(changed, { noRollback: true } as never)).toBeInstanceOf(Error);
    expect((await w.diff(stackOf(w, { text: 'new' }))).changed).toEqual(['R/K']);
  });
});

describe('readers of a nested output, deploy after deploy', () => {
  /** `queue` names a resource whose name the output holds; `other` is a resource nothing reads. */
  const stackOf = (w: World, { queue = 'q-one', other = 'x', passed = `u:${TOKEN}`, deep = false } = {}): Bag => {
    const leaf = {
      Parameters: P,
      Resources: {
        Q: { Type: 'AWS::SQS::Queue', Properties: { QueueName: queue } },
        F: holding({ A: other }),
      },
      Outputs: { Out: { Value: { 'Fn::Sub': 'db://${P}@${Q.QueueName}' } } },
    };
    const middle = {
      Parameters: P,
      Resources: { G: w.nested(leaf, { P: { Ref: 'P' } }) },
      Outputs: { Out: { Value: { 'Fn::Sub': 'm-${G.Outputs.Out}' } } },
    };
    return {
      Resources: {
        C: w.nested(deep ? middle : leaf, { P: passed }),
        K: holding({ B: { 'Fn::Sub': 'x-${C.Outputs.Out}' }, Own: 'k' }),
      },
      Outputs: { Root: { Value: OUT } },
    };
  };
  const sentK = (w: World): unknown[] => w.sent.filter(({ id }) => id === 'K');

  it.each([false, true])('sends only what changed (two nested stacks: %s)', async (deep) => {
    const w = new World();
    const at = (name: string): string => `x-${deep ? 'm-' : ''}db://u:${PLAIN}@${name}`;
    expect(await w.deploy(stackOf(w, { deep }))).toBeUndefined();
    expect(sentTo(w, 'K')['B']).toBe(at('q-one'));
    expect((await w.diff(stackOf(w, { deep }))).changed).toEqual([]);
    for (const options of [{}, { other: 'y' }, { other: 'y' }]) {
      expect(await w.deploy(stackOf(w, { deep, ...options }))).toBeUndefined();
      expect(sentK(w)).toEqual([]);
    }
    expect(await w.deploy(stackOf(w, { deep, other: 'y', queue: 'q-two' }))).toBeUndefined();
    expect(sentTo(w, 'K')['B']).toBe(at('q-two'));
    expect(await w.deploy(stackOf(w, { deep, other: 'y', queue: 'q-two' }))).toBeUndefined();
    expect(sentK(w)).toEqual([]);
    expect(JSON.stringify([...w.states.values()])).not.toContain(PLAIN);
  });

  it('sends nothing over a record that does not tell what was sent, then the next change', async () => {
    const w = new World();
    expect(await w.deploy(stackOf(w))).toBeUndefined();
    const record = w.states.get('R')!.resources['K']!;
    delete record.maskedPropertySpelledFingerprints;
    expect(await w.deploy(stackOf(w))).toBeUndefined();
    expect(sentK(w)).toEqual([]);
    expect(await w.deploy(stackOf(w, { queue: 'q-two' }))).toBeUndefined();
    expect(sentTo(w, 'K')['B']).toBe(`x-db://u:${PLAIN}@q-two`);
  });
});

describe('a reader in a nested stack beside the one that exports', () => {
  interface Recorded { two: boolean; passed: 'bare' | 'mixed'; states: Bag; live: Record<string, Bag> }
  /** What cdkd wrote before it compared the text of a nested stack's output. */
  const recorded = readFileSync(new URL('./_nested-output-sibling-records.jsonl', import.meta.url), 'utf8')
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line) as Recorded);
  const stackOf = (w: World, { two, passed }: Recorded, text: string): Bag => {
    const out = (value: string): Bag => ({ Out: { Value: { 'Fn::Sub': value } } });
    const leaf = {
      Parameters: P,
      Resources: { F: holding({ A: 'p' }) },
      Outputs: out(`${two ? 'd' : text}://${'${P}'}@h`),
    };
    const middle = {
      Parameters: P,
      Resources: { G: w.nested(leaf, { P: { Ref: 'P' } }) },
      Outputs: out(`${text}-${'${G.Outputs.Out}'}`),
    };
    const reader = { Parameters: P, Resources: { L: holding({ B: { Ref: 'P' } }) } };
    return {
      Resources: {
        C: w.nested(two ? middle : leaf, { P: passed === 'bare' ? TOKEN : `u:${TOKEN}` }),
        K: holding({ B: OUT }),
        N: w.nested(reader, { P: OUT }),
      },
    };
  };
  const cases = recorded.flatMap((record) =>
    [true, false].flatMap((usable) =>
      [['b', 'c'], ['a', 'b', 'c']].map((texts) => [record.passed, record.two, texts, usable, record] as const)
    )
  );

  it.each(cases)('is sent each change after an upgrade: %s, two stacks %s, %j, key %s', async (_p, _t, texts, usable, record) => {
    kms.usable = usable;
    const w = new World();
    for (const [name, state] of Object.entries(record.states)) w.states.set(name, structuredClone(state) as never);
    for (const [id, props] of Object.entries(record.live)) w.live.set(id, structuredClone(props));
    const readers = (): string[] => w.sent.map(({ id }) => id).filter((id) => id === 'K' || id === 'L').sort();
    for (const text of texts) {
      expect(await w.deploy(stackOf(w, record, text))).toBeUndefined();
      expect([text, readers()]).toEqual([text, text === 'a' ? [] : ['K', 'L']]);
      if (text !== 'a') {
        expect(logged.warn.filter((line) => line.includes('is treated as unchanged'))).toEqual([]);
      }
      const value = `${text}${record.two ? '-d' : ''}://${record.passed === 'bare' ? '' : 'u:'}${PLAIN}@h`;
      if (text !== 'a') for (const id of ['K', 'L']) expect(sentTo(w, id)['B']).toBe(value);
    }
    expect(await w.deploy(stackOf(w, record, 'c'))).toBeUndefined();
    expect(readers()).toEqual([]);
  });
});

describe('an output read through two nested stacks', () => {
  it.each([
    ['the innermost stack', (added: string) => ({ deep: `${added}${'${P}'}`, out: '${G.Outputs.Deep}' })],
    ['the middle stack', (added: string) => ({ deep: 'd-${P}', out: `${added}${'${G.Outputs.Deep}'}` })],
  ])('is sent to its reader when %s changes the text around the secret', async (_label, textsOf) => {
    const w = new World();
    const template = (added: string): Bag => {
      const { deep, out } = textsOf(added);
      const inner = {
        Parameters: P,
        Resources: { H: holding({ A: added }) },
        Outputs: { Deep: { Value: { 'Fn::Sub': deep } } },
      };
      const middle = {
        Parameters: P,
        Resources: { G: w.nested(inner, { P: { Ref: 'P' } }) },
        Outputs: { Out: { Value: { 'Fn::Sub': out } } },
      };
      return { Resources: { C: w.nested(middle, { P: TOKEN }), K: holding({ B: OUT }) } };
    };
    for (const added of ['a-', 'b-', 'c-']) {
      expect(await w.deploy(template(added))).toBeUndefined();
      const { deep, out } = textsOf(added);
      expect(sentTo(w, 'K')['B']).toBe(
        out.replace('${G.Outputs.Deep}', deep.replace('${P}', PLAIN))
      );
    }
  });
});

describe('a piece cut out of a secret in the nested stack that reads a grandchild', () => {
  const PIECE = 'cutPiece';
  const ref = { Ref: 'P' };
  const cut = { 'Fn::Select': [1, { 'Fn::Split': ['-', ref] }] };
  const deep = { 'Fn::GetAtt': ['G', 'Outputs.Deep'] };

  it.each<[string, unknown, unknown]>([
    ['passed to the grandchild in Fn::Join', { 'Fn::Join': ['|', [ref, cut]] }, deep],
    ['passed to the grandchild in Fn::Sub', { 'Fn::Sub': ['${P}|${C}', { C: cut }] }, deep],
    ['beside the output it reads', ref, { 'Fn::Join': ['|', [deep, cut]] }],
    ['beside the output it reads, in Fn::Sub', ref, { 'Fn::Sub': ['${G.Outputs.Deep}|${C}', { C: cut }] }],
  ])('%s reaches no other record', async (_label, given, out) => {
    aws.secret = { ...aws.secret, long: `plainFirst-${PIECE}-plainLast` };
    for (const passed of [TOKEN, `u:${TOKEN}`]) {
      const w = new World();
      const grandchild = {
        Parameters: P,
        Resources: { H: holding({ A: 'plain' }) },
        Outputs: { Deep: { Value: { 'Fn::Sub': 'x-${P}' } } },
      };
      const child = {
        Parameters: P,
        Resources: { G: w.nested(grandchild, { P: given }), K2: holding({ B: deep }) },
        Outputs: { Out: { Value: out } },
      };
      const template = {
        Resources: { C: w.nested(child, { P: passed }), K: holding({ B: OUT }) },
        Outputs: { Root: { Value: OUT } },
      };
      expect(await w.deploy(template)).toBeUndefined();
      await w.deploy(template);
      expect(JSON.stringify(w.states.get('R'))).not.toContain(PIECE);
      const { outputs, resources } = w.states.get('R~C')!;
      expect(JSON.stringify([outputs, resources['K2']])).not.toContain(PIECE);
      expect(resources['G']!.wholeReferenceOutputs?.length ?? 0).toBe(given === ref ? 1 : 0);
    }
  });
});

describe('an output of a secret bound without its edge whitespace, saved while another output fails', () => {
  it.each(['Ref', 'Fn::Sub'])('keeps the record of how it was read, by %s', async (by) => {
    aws.secret = { ...aws.secret, long: '  padded-secret-text\n' };
    const w = new World();
    const out = by === 'Ref' ? { Ref: 'P' } : { 'Fn::Sub': 'x${P}' };
    const child = {
      Parameters: P,
      Resources: { F: holding({ A: 'plain' }) },
      Outputs: { Out: { Value: out } },
    };
    const deployed = async (outputs: Bag): Promise<unknown> => {
      const Resources = { C: w.nested(child, { P: TOKEN }), K: holding({ B: 'plain' }) };
      expect(await w.deploy({ Resources, Outputs: outputs })).toBeUndefined();
      const { outputReferenceProvenance: field } = w.states.get('R')!;
      return Object.fromEntries(
        Object.entries(field ?? {}).map(([key, entries]) => [key, entries[TOKEN]?.trimmedAt])
      );
    };
    const broken = { Value: { 'Fn::GetAtt': ['K', 'Nope.Nope'] } };
    const both = { '': 'both' };
    await deployed({ Z: { Value: 'z' } });
    expect(await deployed({ Root: { Value: OUT }, Bad: broken })).toEqual({ Root: both });
    expect(await deployed({ Root: broken, New: { Value: OUT } })).toEqual({ Root: both, New: both });
  });
});
