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
import {
  clearRecoverableMaskedOutputs,
  nestedOutputDigestsOfRun,
  recordNestedOutputDigests,
} from '../../../src/deployment/secret-redaction/fresh-noecho.js';
import { World } from './_held-reference-world.js';
import { maskedPropertySpelledFingerprintsOf, revertedPropertiesOf, withRevertedOutputs } from '../../../src/deployment/masked-property-fingerprints/spelled-references.js';
import { maskedValueMoved } from '../../../src/deployment/rollback-executor/plan/masked-value-moved.js';
import { recordHoldsUnsentWork, withChildRecordChanged } from '../../../src/state/nested-child-record.js';
import type { ResourceState, StackState } from '../../../src/types/state.js';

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

/** Lets a failed deploy roll its nested stacks back. */
let runs = 0;
const recorded = (): Bag => ({ eventRecorder: { runId: `run-${++runs}`, record: () => undefined } });

interface Edit {
  scheme?: string;
  /** Another variable of the reader. */
  own?: string;
  /** Another resource of the child. */
  inside?: string;
  /** Another output of the child. */
  other?: string;
  added?: boolean;
  /** A resource that fails before the readers. */
  broken?: boolean;
  /** A resource that fails after the readers. */
  late?: boolean;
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

describe.each([1, 2])('an edit of another output, %i nested', (levels) => {
  it.each([
    ['NoEcho', { 'Fn::Sub': 'db://${P}@h' }, true],
    ['a reference', { 'Fn::Base64': { Ref: 'P' } }, false],
  ] as const)('sends no reader of %s', async (_, value, noEcho) => {
    const w = new World();
    const templateOf = (other: string): Bag => {
      const P = { P: { Type: 'String', ...(noEcho && { NoEcho: true }) } };
      const leaf = {
        Parameters: P,
        Resources: { F: holding({ A: 'x' }) },
        Outputs: { Out: { Value: value }, Other: { Value: other } },
      };
      const middle = {
        Parameters: P,
        Resources: { G: w.nested(leaf, { P: { Ref: 'P' } }) },
        Outputs: { Out: { Value: { 'Fn::GetAtt': ['G', 'Outputs.Out'] } } },
      };
      return {
        Conditions: { Yes: { 'Fn::Equals': ['a', 'a'] } },
        Resources: {
          C: w.nested(levels === 2 ? middle : leaf, { P: TOKEN }),
          K: holding({ A: { 'Fn::GetAtt': ['C', 'Outputs.Out'] }, B: { 'Fn::GetAtt': ['Q', 'Arn'] } }),
          Q: { Type: 'AWS::SQS::Queue', Properties: { QueueName: 'q' } },
          N: w.nested(
            { Parameters: { In: { Type: 'String' } }, Resources: { L: holding({ B: { Ref: 'In' } }) } },
            { In: { 'Fn::If': ['Yes', { 'Fn::GetAtt': ['C', 'Outputs.Out'] }, 'no'] } }
          ),
        },
      };
    };
    expect(await w.deploy(templateOf('one'))).toBeUndefined();
    expect(await w.deploy(templateOf('two'))).toBeUndefined();
    expect(w.sent).toEqual([]);
  });
});

/** `Source` answers what the template does not say. */
function answering(w: World, answer: string | number): void {
  const registry = w.providerRegistry.bind(w);
  w.providerRegistry = () => {
    const made = registry();
    const provider = made.getProvider('Custom::Source');
    const create = provider.create.bind(provider);
    provider.create = async (id: string, type: string, props: Bag) => {
      const made = await create(id, type, props);
      return id === 'Source' ? { ...made, attributes: { Secret: answer } } : made;
    };
    const update = provider.update.bind(provider);
    provider.update = async (id: string, physicalId: string, type: string, props: Bag, previous?: Bag, context?: object) => {
      const made = await update(id, physicalId, type, props, previous as Bag, context as never);
      return id === 'Source' ? { ...made, attributes: { Secret: answer } } : made;
    };
    return made;
  };
}

describe.each([true, false])('KMS usable: %s', (usable) => {
  const reader = (type: string, name: string): Bag => ({
    Type: type,
    Properties: { [name]: { 'Fn::GetAtt': ['C', 'Outputs.Out'] } },
  });
  const secret = (value: string): Bag => ({ Type: 'String', NoEcho: true, Default: value });

  beforeEach(() => {
    kms.usable = usable;
  });

  const sentIds = (w: World): string[] => w.sent.map(({ id }) => id);

  it('a rotated secret reaches the reader when a resource of the nested stack changes', async () => {
    const w = new World();
    const templateOf = (inside: string): Bag => {
      const child = {
        Parameters: { P: { Type: 'String' } },
        Resources: { F: holding({ A: inside }) },
        Outputs: { Out: { Value: { 'Fn::Base64': { Ref: 'P' } } } },
      };
      return { Resources: { C: w.nested(child, { P: TOKEN }), K: holding({ A: { 'Fn::GetAtt': ['C', 'Outputs.Out'] } }) } };
    };
    expect(await w.deploy(templateOf('x'))).toBeUndefined();
    aws.secret = { ...aws.secret, long: 'rotated-secret-value' };
    expect(await w.deploy(templateOf('y'))).toBeUndefined();
    expect(w.live.get('K')).toEqual({ Environment: { Variables: { A: base64('rotated-secret-value') } } });
  });

  it('a change that was rolled back is taken back by the next deploy', async () => {
    const w = new World();
    const templateOf = (scheme: string, broken = false): Bag => {
      const child = {
        Parameters: SECRET_P,
        Resources: { F: holding({ A: 'x' }) },
        Outputs: { Out: { Value: text(scheme) } },
      };
      const sibling = { Parameters: { Q: { Type: 'String' } }, Resources: { L: holding({ B: { Ref: 'Q' } }) } };
      return {
        Resources: {
          C: w.nested(child, { P: 'literal-secret' }),
          K: holding({ A: { 'Fn::GetAtt': ['C', 'Outputs.Out'] } }),
          N: w.nested(sibling, { Q: { 'Fn::GetAtt': ['C', 'Outputs.Out'] } }),
          ...(broken && { Z: { ...holding({ A: 'z' }), DependsOn: ['K', 'N'] } }),
        },
      };
    };
    const live = (): unknown[] => ['K', 'L'].map((id) => (w.live.get(id)!['Environment'] as Bag)['Variables']);
    expect(await w.deploy(templateOf('db'))).toBeUndefined();
    w.failing.add('Z');
    expect(await w.deploy(templateOf('pg', true), recorded())).toBeInstanceOf(Error);
    expect(await w.deploy(templateOf('db'))).toBeUndefined();
    expect(live()).toEqual([{ A: 'db://literal-secret@h' }, { B: 'db://literal-secret@h' }]);
    expect(await w.deploy(templateOf('db'))).toBeUndefined();
    expect(w.sent).toEqual([]);
  });

  describe.each([
    { type: 'AWS::RDS::DBInstance', name: 'MasterUsername', other: 'AllocatedStorage' },
    { type: 'AWS::SQS::Queue', name: 'QueueName', other: 'VisibilityTimeout' },
    { type: 'AWS::EC2::Instance', name: 'UserData', other: 'InstanceType' },
  ])('$name of $type reads the output', ({ type, name, other }) => {
    const templateOf = (edited: string, scheme = 'db', broken = false): Bag => {
      const child = {
        Parameters: SECRET_P,
        Resources: { F: holding({ A: 'x' }) },
        Outputs: { Out: { Value: text(scheme) } },
      };
      return {
        Resources: {
          C: nestedIn(child, { P: 'literal-secret' }),
          K: { Type: type, Properties: { [name]: { 'Fn::GetAtt': ['C', 'Outputs.Out'] }, [other]: edited } },
          ...(broken && { Z: { ...holding({ A: 'z' }), DependsOn: ['K'] } }),
        },
      };
    };
    let nestedIn: World['nested'];

    it('a rolled back edit of a record of an earlier cdkd fails no later deploy', async () => {
      const w = new World();
      nestedIn = w.nested.bind(w);
      expect(await w.deploy(templateOf('1'))).toBeUndefined();
      for (const state of w.states.values() as Iterable<StackState>) {
        for (const row of Object.values(state.resources) as unknown as Bag[]) {
          delete row['nestedOutputDigests'];
          delete row['maskedPropertySpelledFingerprints'];
        }
      }
      w.failing.add('Z');
      expect(await w.deploy(templateOf('2', 'db', true), recorded())).toBeInstanceOf(Error);
      const sent: string[][] = [];
      for (const _ of [1, 2, 3]) {
        expect(await w.deploy(templateOf('1'))).toBeUndefined();
        sent.push(w.sent.map(({ id }) => id));
      }
      expect(sent.slice(1).flat()).not.toContain('K');
    });

    it.each(['completed', 'failed'])('a rolled back edit beside it, %s, sends the output no more', async (how) => {
      const w = new World();
      nestedIn = w.nested.bind(w);
      expect(await w.deploy(templateOf('1'))).toBeUndefined();
      if (how === 'completed') w.failing.add('Z');
      else w.acceptedThenFailing.add('K');
      expect(await w.deploy(templateOf('2', 'db', how === 'completed'), recorded())).toBeInstanceOf(Error);
      for (const _ of [1, 2]) {
        expect(await w.deploy(templateOf('1'))).toBeUndefined();
        expect(w.sent.map(({ id }) => id)).not.toContain('K');
      }
    });
  });

  it('an update that AWS took before it failed is taken back by the next deploy', async () => {
    const w = new World();
    const templateOf = (scheme: string): Bag => {
      const child = {
        Parameters: SECRET_P,
        Resources: { F: holding({ A: 'x' }) },
        Outputs: { Out: { Value: text(scheme) } },
      };
      return { Resources: { C: w.nested(child, { P: 'literal-secret' }), K: holding({ A: { 'Fn::GetAtt': ['C', 'Outputs.Out'] } }) } };
    };
    expect(await w.deploy(templateOf('db'))).toBeUndefined();
    w.acceptedThenFailing.add('K');
    expect(await w.deploy(templateOf('pg'), recorded())).toBeInstanceOf(Error);
    expect(await w.deploy(templateOf('db'))).toBeUndefined();
    expect(w.live.get('K')).toEqual({ Environment: { Variables: { A: 'db://literal-secret@h' } } });
  });

  it.each([0, 1])('a value no run gives again is named once after a rollback, %i nested stacks down', async (levels) => {
    const w = new World();
    const templateOf = (around: string, broken = false): Bag => {
      const child = {
        Resources: {
          Source: { Type: 'Custom::Source', Properties: { ServiceToken: 'arn:fn', Ask: around } },
        },
        Outputs: { Out: { Value: { 'Fn::Sub': `${around}-${'${Source.Secret}'}` } } },
      };
      const both = {
        C: w.nested(child),
        K: holding({ A: { 'Fn::GetAtt': ['C', 'Outputs.Out'] } }),
      };
      const Z = { ...holding({ A: 'z' }), DependsOn: [levels === 0 ? 'K' : 'W'] };
      return { Resources: { ...(levels === 0 ? both : { W: w.nested({ Resources: both }) }), ...(broken && { Z }) } };
    };
    const row = (): ResourceState => (w.states.get(levels === 0 ? 'R' : 'R~W') as StackState).resources['K']!;
    answering(w, 'answer-one');
    expect(await w.deploy(templateOf('one'))).toBeUndefined();
    answering(w, 'answer-two');
    w.failing.add('Z');
    expect(await w.deploy(templateOf('two', true), recorded())).toBeInstanceOf(Error);
    expect(revertedPropertiesOf(row())).toEqual(['Environment']);

    // A deploy that changes the source gives the value.
    const later = structuredClone([w.states, w.live]) as [World['states'], World['live']];
    answering(w, 'answer-four');
    expect(await w.deploy(templateOf('four'))).toBeUndefined();
    expect(w.live.get('K')).toEqual({ Environment: { Variables: { A: 'four-answer-four' } } });
    expect(logged.warn.filter((line) => line.includes('may still hold'))).toEqual([]);
    for (const [name, state] of later[0]) w.states.set(name, state);
    for (const [id, props] of later[1]) w.live.set(id, props);

    const seen: unknown[] = [];
    for (const _ of [1, 2, 3]) {
      expect(await w.deploy(templateOf('one'))).toBeUndefined();
      seen.push([
        w.sent.length,
        logged.warn.filter((line) => line.startsWith('K: Environment may still hold')).length,
        logged.all.some((line) => line.startsWith('Updating nested stack')),
      ]);
    }
    expect(seen).toEqual([[0, 1, levels === 1], [0, 0, false], [0, 0, false]]);
    expect(revertedPropertiesOf(row())).toEqual([]);
    expect((await w.diff(templateOf('one'))).changed).toEqual([]);

    answering(w, 'answer-three');
    expect(await w.deploy(templateOf('three'))).toBeUndefined();
    expect(w.live.get('K')).toEqual({ Environment: { Variables: { A: 'three-answer-three' } } });
  });

  it.each([
    ['a branch that the output does not take', { 'Fn::If': ['Always', { 'Fn::GetAtt': ['Source', 'Secret'] }, { Ref: 'P' }] }, 0],
    ['a variable named as an attribute', { 'Fn::Sub': ['${Source.Secret}', { 'Source.Secret': { Ref: 'P' } }] }, 1],
  ])('after a rollback, %s does not decide what is sent', async (_name, value, sends) => {
    const w = new World();
    const templateOf = (around: string, broken = false): Bag => {
      const child = {
        Parameters: SECRET_P,
        Conditions: { Always: { 'Fn::Equals': ['a', 'a'] } },
        Resources: { Source: { Type: 'Custom::Source', Properties: { ServiceToken: 'arn:fn', Ask: around } } },
        Outputs: { Out: { Value: { 'Fn::Join': ['-', [around, value]] } } },
      };
      return {
        Resources: {
          C: w.nested(child, { P: 'literal-secret' }),
          K: holding({ A: { 'Fn::GetAtt': ['C', 'Outputs.Out'] } }),
          ...(broken && { Z: { ...holding({ A: 'z' }), DependsOn: ['K'] } }),
        },
      };
    };
    answering(w, 'answer-one');
    expect(await w.deploy(templateOf('one'))).toBeUndefined();
    answering(w, 'answer-two');
    w.failing.add('Z');
    expect(await w.deploy(templateOf('two', true), recorded())).toBeInstanceOf(Error);
    expect(await w.deploy(templateOf('one'))).toBeUndefined();
    expect(w.sent.map(({ id }) => id)).toEqual(sends === 1 ? ['K'] : []);
    expect(logged.warn.filter((line) => line.includes('may still hold'))).toHaveLength(1 - sends);
    if (sends === 1) expect(w.live.get('K')).toEqual({ Environment: { Variables: { A: 'one-literal-secret' } } });
  });

  it('a resumed rollback does not count a property it could not put back as moved', async () => {
    const w = new World();
    const templateOf = (scheme: string): Bag => {
      const child = {
        Parameters: SECRET_P,
        Resources: { F: holding({ A: 'x' }) },
        Outputs: { Out: { Value: text(scheme) } },
      };
      return { Resources: { C: w.nested(child, { P: 'literal-secret' }), K: holding({ A: { 'Fn::GetAtt': ['C', 'Outputs.Out'] } }) } };
    };
    const rowOf = async (scheme: string): Promise<ResourceState> => {
      expect(await w.deploy(templateOf(scheme))).toBeUndefined();
      return structuredClone((w.states.get('R') as StackState).resources['K']!);
    };
    const before = await rowOf('db');
    const after = await rowOf('pg');
    expect(maskedValueMoved(after, before)).toBe(true);
    const reverted = withRevertedOutputs(before, maskedPropertySpelledFingerprintsOf(after));
    expect(reverted).not.toEqual(before);
    expect(maskedValueMoved(reverted, before)).toBe(false);
    expect(withRevertedOutputs(before, maskedPropertySpelledFingerprintsOf(before))).toEqual(before);
  });

  it.each([1, { Ref: 'I' }])('an item that a hidden condition can remove moves the selected one, index %j', async (index) => {
    const w = new World();
    const templateOf = (text: string): Bag => {
      const child = {
        Parameters: { P: secret('own-secret'), H: secret('off'), I: { Type: 'Number', Default: 1 } },
        Conditions: { Hit: { 'Fn::Equals': [{ Ref: 'H' }, 'on'] } },
        Resources: { F: holding({ A: 'x' }) },
        Outputs: {
          Out: {
            Value: {
              'Fn::Select': [
                index,
                [
                  { 'Fn::If': ['Hit', 'first', { Ref: 'AWS::NoValue' }] },
                  { Ref: 'P' },
                  { 'Fn::Sub': `${text}-${'${P}'}` },
                ],
              ],
            },
          },
        },
      };
      return { Resources: { C: w.nested(child), K: holding({ A: { 'Fn::GetAtt': ['C', 'Outputs.Out'] } }) } };
    };
    expect(await w.deploy(templateOf('one'))).toBeUndefined();
    expect(await w.deploy(templateOf('two'))).toBeUndefined();
    expect(w.live.get('K')).toEqual({ Environment: { Variables: { A: 'two-own-secret' } } });
  });

  it('a reader that an earlier cdkd recorded beside a newer nested stack is taken back, too', async () => {
    const w = new World();
    const templateOf = (scheme: string, broken = false): Bag => {
      const child = {
        Parameters: SECRET_P,
        Resources: { F: holding({ A: 'x' }) },
        Outputs: { Out: { Value: text(scheme) } },
      };
      return {
        Resources: {
          C: w.nested(child, { P: 'literal-secret' }),
          K: holding({ A: { 'Fn::GetAtt': ['C', 'Outputs.Out'] } }),
          ...(broken && { Z: { ...holding({ A: 'z' }), DependsOn: ['K'] } }),
        },
      };
    };
    const row = (): ResourceState => (w.states.get('R') as StackState).resources['K']!;
    expect(await w.deploy(templateOf('db'))).toBeUndefined();
    delete (row() as { maskedPropertySpelledFingerprints?: unknown }).maskedPropertySpelledFingerprints;
    w.failing.add('Z');
    expect(await w.deploy(templateOf('pg', true), recorded())).toBeInstanceOf(Error);
    expect(await w.deploy(templateOf('db'))).toBeUndefined();
    expect(w.live.get('K')).toEqual({ Environment: { Variables: { A: 'db://literal-secret@h' } } });
    expect(revertedPropertiesOf(row())).toEqual([]);
    expect(await w.deploy(templateOf('db'))).toBeUndefined();
    expect(w.sent).toEqual([]);
  });

  describe.each([1, 2])('a reader %i nested stacks down that AWS updated before it failed', (levels) => {
    const readerIn = (w: World): Bag => {
      const Parameters = { Q: { Type: 'String' } };
      const leaf = { Parameters, Resources: { L: holding({ B: { Ref: 'Q' } }) } };
      return levels === 1 ? leaf : { Parameters, Resources: { M: w.nested(leaf, { Q: { Ref: 'Q' } }) } };
    };
    const templateOf = (w: World, source: Bag, parameters: Bag): Bag => ({
      Resources: {
        C: w.nested(source, parameters),
        N: w.nested(readerIn(w), { Q: { 'Fn::GetAtt': ['C', 'Outputs.Out'] } }),
      },
    });
    const L = levels === 1 ? 'R~N/L' : 'R~N~M/L';

    it('is taken back by the next deploy, and the diff lists it', async () => {
      const w = new World();
      const of = (scheme: string): Bag =>
        templateOf(
          w,
          { Parameters: SECRET_P, Resources: { F: holding({ A: 'x' }) }, Outputs: { Out: { Value: text(scheme) } } },
          { P: 'literal-secret' }
        );
      expect(await w.deploy(of('db'), recorded())).toBeUndefined();
      w.acceptedThenFailing.add('L');
      expect(await w.deploy(of('pg'), recorded())).toBeInstanceOf(Error);
      expect((await w.diff(of('db'))).changed).toContain(L);
      expect(await w.deploy(of('db'))).toBeUndefined();
      expect(w.live.get('L')).toEqual({ Environment: { Variables: { B: 'db://literal-secret@h' } } });
      expect((await w.diff(of('db'))).changed).toEqual([]);
      expect(await w.deploy(of('db'))).toBeUndefined();
      expect(w.sent).toEqual([]);
    });

    it('is named by a warning where no run gives the value again', async () => {
      const w = new World();
      const of = (around: string): Bag =>
        templateOf(
          w,
          {
            Resources: { Source: { Type: 'Custom::Source', Properties: { ServiceToken: 'arn:fn', Ask: around } } },
            Outputs: { Out: { Value: { 'Fn::Sub': `${around}-${'${Source.Secret}'}` } } },
          },
          {}
        );
      answering(w, 'answer-one');
      expect(await w.deploy(of('one'), recorded())).toBeUndefined();
      answering(w, 'answer-two');
      w.acceptedThenFailing.add('L');
      expect(await w.deploy(of('two'), recorded())).toBeInstanceOf(Error);
      expect(await w.deploy(of('one'))).toBeUndefined();
      expect(w.sent).toEqual([]);
      expect(logged.warn.filter((line) => line.startsWith('N: its resources may still hold a value'))).toHaveLength(1);
      expect((await w.diff(of('one'))).changed).toContain('R/N');
    });
  });

  it.each([
    ['another resource fails', 1],
    ['the reader itself fails', 1],
    ['another resource fails', 2],
  ])('text around an output given to a nested stack is put back after a rollback: %s, %i down', async (how, levels) => {
    const w = new World();
    const templateOf = (lead: string, broken = false): Bag => {
      const P = { P: { Type: 'String', NoEcho: true } };
      const producer = {
        Parameters: SECRET_P,
        Resources: { F: holding({ A: 'x' }) },
        Outputs: { Out: { Value: { Ref: 'P' } } },
      };
      const taker = { Parameters: P, Resources: { L: holding({ B: { 'Fn::Sub': `${lead}-${'${P}'}` } }) } };
      const middle = { Parameters: P, Resources: { M: w.nested(taker, { P: { Ref: 'P' } }) } };
      return {
        Resources: {
          C: w.nested(producer, { P: 'literal-secret' }),
          N: w.nested(levels === 1 ? taker : middle, { P: { 'Fn::GetAtt': ['C', 'Outputs.Out'] } }),
          ...(broken && { Z: { ...holding({ A: 'z' }), DependsOn: ['N'] } }),
        },
      };
    };
    const own = how === 'the reader itself fails';
    expect(await w.deploy(templateOf('one'))).toBeUndefined();
    if (own) w.acceptedThenFailing.add('L');
    else w.failing.add('Z');
    expect(await w.deploy(templateOf('two', !own), recorded())).toBeInstanceOf(Error);
    const sent: number[] = [];
    for (const _ of [1, 2, 3]) {
      expect(await w.deploy(templateOf('one'))).toBeUndefined();
      expect(w.live.get('L')).toEqual({ Environment: { Variables: { B: 'one-literal-secret' } } });
      sent.push(w.sent.length);
    }
    expect(sent).toEqual([1, 0, 0]);
  });

  it.each([false, true])('a value put back by no deploy names the other read that keeps it, once (in the same nested stack: %s)', async (below) => {
    const w = new World();
    const templateOf = (scheme: string, broken = false): Bag => {
      const Source = { Type: 'Custom::Source', Properties: { ServiceToken: 'arn:fn', Ask: scheme } };
      const child = {
        Parameters: SECRET_P,
        Resources: { F: holding({ A: 'x' }), ...(below && { Source }) },
        Outputs: {
          Out: { Value: text(scheme) },
          ...(below && { Answer: { Value: { 'Fn::GetAtt': ['Source', 'Secret'] } } }),
        },
      };
      const K = holding({ A: { 'Fn::GetAtt': below ? ['C', 'Outputs.Answer'] : ['Source', 'Secret'] } });
      return {
        Resources: {
          C: w.nested(child, { P: 'literal-secret' }),
          ...(!below && { Source }),
          K: { ...K, Properties: { ...(K['Properties'] as Bag), Description: { 'Fn::GetAtt': ['C', 'Outputs.Out'] } } },
          ...(broken && { Z: { ...holding({ A: 'z' }), DependsOn: ['K'] } }),
        },
      };
    };
    answering(w, 'the-answer');
    expect(await w.deploy(templateOf('db'))).toBeUndefined();
    w.failing.add('Z');
    expect(await w.deploy(templateOf('pg', true), recorded())).toBeInstanceOf(Error);
    const notes: string[][] = [];
    for (const _ of [1, 2]) {
      expect(await w.deploy(templateOf('db'))).toBeUndefined();
      expect(w.sent).toEqual([]);
      notes.push(logged.warn.filter((line) => line.includes('may still hold')));
    }
    expect(notes[0]!.find((line) => line.startsWith('K: Description'))).toContain(
      `because K also reads a value of ${below ? 'C' : 'Source'} that`
    );
    expect(notes[1]).toEqual([]);
  });

  it('its own secret beside an attribute that only a handler gives needs no nested stack to be left as it is', async () => {
    const w = new World();
    answering(w, 'answer-one');
    const template: Bag = {
      Parameters: { T: { Type: 'String', NoEcho: true } },
      Resources: {
        Source: { Type: 'Custom::Source', Properties: { ServiceToken: 'arn:fn', Ask: 'a' } },
        K: holding({ A: { Ref: 'T' }, B: { 'Fn::GetAtt': ['Source', 'Secret'] } }),
      },
    };
    const options = { parameters: { T: 'own-secret-value' } };
    expect(await w.deploy(template, options)).toBeUndefined();
    for (const _ of [1, 2]) {
      const outcome = await w.deploy(template, options);
      // Without the key nothing proves the parameter unchanged.
      if (usable) expect(outcome).toBeUndefined();
      expect(w.sent).toEqual([]);
    }
  });

  it('text around an output that only a handler gives, given to a nested stack, stops no later deploy', async () => {
    const w = new World();
    const templateOf = (lead: string, broken = false): Bag => {
      const producer = {
        Resources: { Source: { Type: 'Custom::Source', Properties: { ServiceToken: 'arn:fn', Ask: lead } } },
        Outputs: { Out: { Value: { 'Fn::GetAtt': ['Source', 'Secret'] } } },
      };
      const taker = {
        Parameters: { P: { Type: 'String', NoEcho: true } },
        Resources: { L: holding({ B: { 'Fn::Sub': `${lead}-${'${P}'}` } }) },
      };
      return {
        Resources: {
          C: w.nested(producer),
          N: w.nested(taker, { P: { 'Fn::GetAtt': ['C', 'Outputs.Out'] } }),
          ...(broken && { Z: { ...holding({ A: 'z' }), DependsOn: ['N'] } }),
        },
      };
    };
    answering(w, 'answer-one');
    expect(await w.deploy(templateOf('one'))).toBeUndefined();
    answering(w, 'answer-two');
    w.failing.add('Z');
    expect(await w.deploy(templateOf('two', true), recorded())).toBeInstanceOf(Error);
    for (const _ of [1, 2, 3]) {
      expect(await w.deploy(templateOf('one'))).toBeUndefined();
      expect(JSON.stringify(w.sent)).not.toContain('***');
    }
    answering(w, 'answer-three');
    expect(await w.deploy(templateOf('three'))).toBeUndefined();
    expect(w.live.get('L')).toEqual({ Environment: { Variables: { B: 'three-answer-three' } } });
  });

  it.each(['deploy', 'cdkd rollback'])('a nested reader of its own secret is not run again after a rollback by %s', async (by) => {
    const w = new World();
    const templateOf = (memory: number, broken = false): Bag => {
      const L = {
        Type: 'AWS::Lambda::Function',
        Properties: { Environment: { Variables: { B: { Ref: 'P' } } }, MemorySize: memory },
      };
      return {
        Resources: {
          N: w.nested({ Parameters: { P: { Type: 'String', NoEcho: true } }, Resources: { L } }, { P: 'literal-secret' }),
          ...(broken && { Z: { ...holding({ A: 'z' }), DependsOn: ['N'] } }),
        },
      };
    };
    expect(await w.deploy(templateOf(128), recorded())).toBeUndefined();
    if (by === 'deploy') w.failing.add('Z');
    else w.acceptedThenFailing.add('L');
    expect(await w.deploy(templateOf(256, by === 'deploy'), recorded())).toBeInstanceOf(Error);
    const child = (): StackState => w.states.get('R~N') as StackState;
    if (by !== 'deploy') {
      // A rollback in a process of its own does not know what the update was sent.
      child().resources['L'] = withRevertedOutputs(child().resources['L']!, undefined);
      const row = (w.states.get('R') as StackState).resources['N']!;
      (w.states.get('R') as StackState).resources['N'] = withChildRecordChanged(row, 'unsettled');
    }
    const sent: number[] = [];
    for (const _ of [1, 2, 3]) {
      expect(await w.deploy(templateOf(128))).toBeUndefined();
      sent.push(w.sent.length);
    }
    expect(sent).toEqual([by === 'deploy' ? 0 : 1, 0, 0]);
    expect(recordHoldsUnsentWork(child())).toBe(false);
    expect(logged.all.filter((line) => line.startsWith('Updating nested stack'))).toEqual([]);
    expect(w.live.get('L')).toEqual({ Environment: { Variables: { B: 'literal-secret' } }, MemorySize: 128 });
  });

  it('a flipped hidden condition is sent when another output changes', async () => {
    const w = new World();
    const templateOf = (hidden: string, other: string): Bag => {
      const child = {
        Parameters: SECRET_P,
        Resources: { F: holding({ A: 'x' }) },
        Outputs: { Out: { Value: text('a') }, Out2: { Value: text('b') }, Other: { Value: other } },
      };
      return {
        Parameters: { H: secret(hidden) },
        Conditions: { Hid: { 'Fn::Equals': [{ Ref: 'H' }, 'yes-secret'] } },
        Resources: {
          C: w.nested(child, { P: 'literal-secret' }),
          K: holding({
            A: { 'Fn::If': ['Hid', { 'Fn::GetAtt': ['C', 'Outputs.Out'] }, { 'Fn::GetAtt': ['C', 'Outputs.Out2'] }] },
          }),
        },
      };
    };
    expect(await w.deploy(templateOf('yes-secret', 'o'))).toBeUndefined();
    expect(await w.deploy(templateOf('no-secret', 'p'))).toBeUndefined();
    expect(w.live.get('K')).toEqual({ Environment: { Variables: { A: 'b://literal-secret@h' } } });
  });

  it.each([1, 2])('a secret that an unfinished run changed reaches the reader, %i nested', async (levels) => {
    const w = new World();
    const templateOf = (inside: string, failing: string): Bag => {
      const P = { P: { Type: 'String' } };
      const child = {
        Parameters: P,
        Resources: { F: holding({ A: inside }), G: { ...holding({ A: failing }), DependsOn: 'F' } },
        Outputs: { Out: { Value: { 'Fn::Base64': { Ref: 'P' } } } },
      };
      const middle = {
        Parameters: P,
        Resources: { M: w.nested(child, { P: { Ref: 'P' } }) },
        Outputs: { Out: { Value: { 'Fn::GetAtt': ['M', 'Outputs.Out'] } } },
      };
      return {
        Resources: {
          C: w.nested(levels === 2 ? middle : child, { P: TOKEN }),
          K: holding({ A: { 'Fn::GetAtt': ['C', 'Outputs.Out'] } }),
        },
      };
    };
    expect(await w.deploy(templateOf('x', 'x'))).toBeUndefined();
    aws.secret = { ...aws.secret, long: 'changed-by-F' };
    w.failing.add('G');
    expect(await w.deploy(templateOf('y', 'y'), { noRollback: true })).toBeInstanceOf(Error);
    expect(sentIds(w)).toEqual(['F']);
    expect(await w.deploy(templateOf('y', 'x'))).toBeUndefined();
    expect(w.live.get('K')).toEqual({ Environment: { Variables: { A: base64('changed-by-F') } } });
  });

  it('a new answer read beside an output that did not move is sent', async () => {
    const w = new World();
    const templateOf = (answer: string, other: string): Bag => {
      const child = {
        Parameters: SECRET_P,
        Resources: { F: holding({ A: 'x' }) },
        Outputs: { Out: { Value: { 'Fn::Sub': 'x-${P}' } }, Other: { Value: other } },
      };
      return {
        Resources: {
          C: w.nested(child, { P: 'literal-secret' }),
          Source: { Type: 'Custom::Source', Properties: { ServiceToken: 'arn:fn', Secret: answer } },
          K: holding({ A: { 'Fn::Sub': '${C.Outputs.Out}/${Source.Secret}' } }),
        },
      };
    };
    expect(await w.deploy(templateOf('answer-one', 'o'))).toBeUndefined();
    expect(await w.deploy(templateOf('answer-two', 'p'))).toBeUndefined();
    expect(w.live.get('K')).toEqual({ Environment: { Variables: { A: 'x-literal-secret/answer-two' } } });
  });

  it('a nested stack fed by the masked output of another runs both for an edited reader', async () => {
    const w = new World();
    const templateOf = (own: string): Bag => {
      const stack = {
        Parameters: SECRET_P,
        Resources: { F: holding({ A: 'x' }) },
        Outputs: { Out: { Value: { 'Fn::Sub': 'x-${P}' } } },
      };
      return {
        Resources: {
          B: w.nested(stack, { P: 'literal-secret' }),
          C: w.nested(stack, { P: { 'Fn::GetAtt': ['B', 'Outputs.Out'] } }),
          K: holding({ A: { 'Fn::GetAtt': ['C', 'Outputs.Out'] }, OWN: own }),
        },
      };
    };
    expect(await w.deploy(templateOf('one'))).toBeUndefined();
    expect(await w.deploy(templateOf('two'))).toBeUndefined();
    expect(sentIds(w)).toEqual(['K']);
    expect(w.live.get('K')).toEqual({ Environment: { Variables: { A: 'x-x-literal-secret', OWN: 'two' } } });
  });

  it('a nested stack fed by an answer no run gives again is not run', async () => {
    const w = new World();
    answering(w, 'answer-one');
    const templateOf = (own: string): Bag => {
      const child = {
        Parameters: SECRET_P,
        Resources: { F: holding({ A: 'x' }) },
        Outputs: { Out: { Value: { 'Fn::Sub': 'x-${P}' } } },
      };
      return {
        Resources: {
          Source: { Type: 'Custom::Source', Properties: { ServiceToken: 'arn:fn' } },
          C: w.nested(child, { P: { 'Fn::GetAtt': ['Source', 'Secret'] } }),
          K: holding({ A: { 'Fn::GetAtt': ['C', 'Outputs.Out'] }, OWN: own }),
        },
      };
    };
    expect(await w.deploy(templateOf('one'))).toBeUndefined();
    expect(await w.deploy(templateOf('two'))).toBeInstanceOf(Error);
    expect(sentIds(w)).toEqual([]);
    expect(logged.all.join()).not.toContain('runs the nested stack to have its value');
  });

  it.runIf(!usable)('the text around a reference that a NoEcho parameter hides is in no hash', async () => {
    const digests = async (around: string): Promise<unknown> => {
      const w = new World();
      const child = {
        Parameters: SECRET_P,
        Resources: { F: holding({ A: 'x' }) },
        Outputs: { Out: { Value: { 'Fn::Sub': 'x-${P}' } } },
      };
      const K = holding({ A: { 'Fn::GetAtt': ['C', 'Outputs.Out'] } });
      expect(await w.deploy({ Resources: { C: w.nested(child, { P: `${around}-${TOKEN}` }), K } })).toBeUndefined();
      const row = (w.states.get('R') as unknown as { resources: Record<string, Bag> }).resources['C']!;
      expect(row['nestedOutputDigests']).toBeDefined();
      return row['nestedOutputDigests'];
    };
    expect(await digests('one')).toEqual(await digests('two'));
  });

  it.runIf(usable)('a secret in an item the output does not select moves no reader', async () => {
    const w = new World();
    const templateOf = (other: string): Bag => {
      const child = {
        Parameters: { I: { Type: 'Number', Default: 0 }, P: secret('own-secret'), X: secret(other) },
        Resources: { F: holding({ A: 'x' }) },
        Outputs: { Out: { Value: { 'Fn::Select': [{ Ref: 'I' }, [{ Ref: 'P' }, { Ref: 'X' }]] } } },
      };
      return { Resources: { C: w.nested(child, {}), D: reader('AWS::RDS::DBInstance', 'MasterUsername') } };
    };
    expect(await w.deploy(templateOf('one-secret'))).toBeUndefined();
    expect(await w.deploy(templateOf('two-secret'))).toBeUndefined();
  });

  it('a reference in an item the output does not select moves no reader', async () => {
    const w = new World();
    const templateOf = (other: string): Bag => {
      const child = {
        Parameters: { I: { Type: 'Number', Default: 0 }, P: secret('own-secret'), X: { Type: 'String' } },
        Resources: { F: holding({ A: 'x' }) },
        Outputs: { Out: { Value: { 'Fn::Select': [{ Ref: 'I' }, [{ Ref: 'P' }, { Ref: 'X' }]] } } },
      };
      const X = `{{resolve:secretsmanager:app:SecretString:${other}::}}`;
      return { Resources: { C: w.nested(child, { X }), D: reader('AWS::RDS::DBInstance', 'MasterUsername') } };
    };
    expect(await w.deploy(templateOf('long'))).toBeUndefined();
    const done = await w.deploy(templateOf('short'));
    // Without the key no digest proves a `NoEcho` value unmoved.
    if (usable) expect(done).toBeUndefined();
  });

  it('a masked attribute in a branch the output does not take stops no reader', async () => {
    const w = new World();
    const templateOf = (own: string): Bag => {
      const child = {
        Parameters: SECRET_P,
        Conditions: { Never: { 'Fn::Equals': ['a', 'b'] } },
        Resources: { F: holding({ A: 'x' }), Source: { Type: 'Custom::Source', Properties: { ServiceToken: 'arn:t' } } },
        Outputs: {
          Out: { Value: { 'Fn::If': ['Never', { 'Fn::GetAtt': ['Source', 'Secret'] }, { 'Fn::Sub': 'hey-${P}' }] } },
        },
      };
      const K = holding({ A: { 'Fn::GetAtt': ['C', 'Outputs.Out'] }, OWN: own });
      return { Resources: { C: w.nested(child, { P: 'literal-secret' }), K } };
    };
    expect(await w.deploy(templateOf('one'))).toBeUndefined();
    const child = w.states.get('R~C') as unknown as { resources: Record<string, { attributes?: Bag }> };
    child.resources['Source']!.attributes = { Secret: '***' };
    expect(await w.deploy(templateOf('two'))).toBeUndefined();
    expect(w.live.get('K')).toEqual({ Environment: { Variables: { A: 'hey-literal-secret', OWN: 'two' } } });
  });

  it('a template that spells the secret has no hash without a key of it', async () => {
    const digestOf = async (spelled: string, names: Bag = {}): Promise<unknown> => {
      const w = new World();
      const child = {
        Parameters: SECRET_P,
        Resources: { F: holding({ A: 'x' }) },
        Outputs: { Out: { Value: { 'Fn::Sub': [`${spelled}-${'${P}'}`, names] } } },
      };
      const K = holding({ A: { 'Fn::GetAtt': ['C', 'Outputs.Out'] } });
      expect(await w.deploy({ Resources: { C: w.nested(child, { P: 'demo-secret' }), K } })).toBeUndefined();
      const row = (w.states.get('R') as unknown as { resources: Record<string, Bag> }).resources['C']!;
      return row['nestedOutputDigests'];
    };
    expect(await digestOf('public')).toBeDefined();
    expect(await digestOf('demo-secret')).toBeUndefined();
    expect(await digestOf("${E}", { E: { 'Fn::Base64': 'demo-secret' } })).toBeUndefined();
    const joined = { 'Fn::Join': ['', ['demo-', 'secret']] };
    const dropping = { 'Fn::Join': ['-', ['demo', { Ref: 'AWS::NoValue' }, 'secret']] };
    const picked = {
      'Fn::Join': ['-', [{ 'Fn::Select': [0, [{ Ref: 'AWS::NoValue' }, 'demo']] }, 'secret']],
    };
    for (const E of [picked, dropping, { 'Fn::Base64': dropping }, { 'Fn::Base64': joined }, { 'Fn::Base64': { 'Fn::Base64': joined } }]) {
      expect(await digestOf("${E}", { E })).toBeUndefined();
    }
  });

  it('the diff lists a sibling reader of a secret whose default changed', async () => {
    const w = new World();
    const templateOf = (value: string): Bag => {
      const child = {
        Parameters: { P: secret(value) },
        Resources: { F: holding({ A: 'x' }) },
        Outputs: { Out: { Value: { 'Fn::Sub': 'prefix-${P}' } } },
      };
      const sibling = { Parameters: { Q: { Type: 'String' } }, Resources: { L: holding({ B: { Ref: 'Q' } }) } };
      return {
        Resources: { C: w.nested(child, {}), N: w.nested(sibling, { Q: { 'Fn::GetAtt': ['C', 'Outputs.Out'] } }) },
      };
    };
    expect(await w.deploy(templateOf('one-secret'))).toBeUndefined();
    expect((await w.diff(templateOf('two-secret'))).changed).toContain('R~N/L');
    expect(await w.deploy(templateOf('two-secret'))).toBeUndefined();
    expect(w.live.get('L')).toEqual({ Environment: { Variables: { B: 'prefix-two-secret' } } });
  });
});

const SECRET_P = { P: { Type: 'String', NoEcho: true } };

it.each([true, false])('no hash without a key tells the verdict of a hidden condition, KMS usable: %s', async (usable) => {
  const written = async (hidden: string): Promise<unknown> => {
    resetDoubles();
    clearRecoverableMaskedOutputs();
    kms.usable = usable;
    const w = new World();
    const child = {
      Parameters: { P: { Type: 'String', NoEcho: true }, H: { Type: 'String', NoEcho: true } },
      Conditions: { Hid: { 'Fn::Equals': [{ Ref: 'H' }, 'yes-secret'] } },
      Resources: { F: holding({ A: 'x' }) },
      Outputs: { Out: { Value: { 'Fn::If': ['Hid', { 'Fn::Sub': 'a://${P}' }, { 'Fn::Sub': 'b://${P}' }] } } },
    };
    const K = holding({ A: { 'Fn::GetAtt': ['C', 'Outputs.Out'] } });
    const template = { Resources: { C: w.nested(child, { P: 'literal-secret', H: hidden }), K } };
    expect(await w.deploy(template)).toBeUndefined();
    const digest = (JSON.stringify([...w.states]).match(/opaque:[0-9a-f]{64}/g) ?? []).join();
    expect(digest).not.toBe('');
    return digest;
  };
  expect(await written('yes-secret')).toBe(await written('no-secret'));
});

describe.each(cases)('%s, read through %s, %i nested, KMS usable: %s', (shape, reader, levels, usable) => {
  const { noEcho, passed = TOKEN, out, sent } = SHAPES[shape]!;
  const { on, sent: framed } = READERS[reader]!;
  const at = (scheme: string): string => framed(sent(scheme));

  const templateOf = (
    w: World,
    { scheme = 'db', own = 'k', inside = 'x', other, added = false, broken = false, late = false }: Edit = {}
  ): Bag => {
    const P = { P: { Type: 'String', ...(noEcho && { NoEcho: true }) } };
    const leaf = {
      Parameters: P,
      Conditions: { Yes: { 'Fn::Equals': [{ Ref: 'AWS::Region' }, 'us-east-1'] } },
      Resources: {
        F: holding({ A: inside }),
        Q: { Type: 'AWS::SQS::Queue', Properties: { QueueName: scheme } },
      },
      Outputs: { Out: { Value: out(scheme) }, ...(other !== undefined && { Other: { Value: other } }) },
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
        ...(late && { Z: { ...holding({ A: 'z' }), DependsOn: ['K', 'N'] } }),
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

  it('the diff lists every resource that the deploy sends', async () => {
    const written = RECORDS.find((r) => r.shape === shape && r.levels === levels)!;
    const upgraded = (): World => {
      kms.usable = usable;
      const w = new World();
      for (const [name, state] of Object.entries(written.states)) w.states.set(name, structuredClone(state) as never);
      for (const [id, props] of Object.entries(written.live)) w.live.set(id, structuredClone(props));
      return w;
    };
    const starts = [deployed, ...(reader === 'the output' ? [async () => upgraded()] : [])];
    for (const start of starts) {
      for (const edit of [{ inside: 'y' }, { scheme: 'pg' }, { own: 'other' }, { other: 'o2' }]) {
        const w = await start();
        const listed = (await w.diff(templateOf(w, edit))).changed.map((id) => id.split('/')[1]);
        expect(await w.deploy(templateOf(w, edit))).toBeUndefined();
        if (!('other' in edit)) expect(ids(w)).not.toEqual([]);
        expect([edit, ids(w).filter((id) => !listed.includes(id))]).toEqual([edit, []]);
      }
    }
  });

  it.runIf(reader === 'the output')('a first update that was rolled back is taken back by the next deploy', async () => {
    const written = RECORDS.find((r) => r.shape === shape && r.levels === levels)!;
    const w = new World();
    for (const [name, state] of Object.entries(written.states)) w.states.set(name, structuredClone(state) as never);
    for (const [id, props] of Object.entries(written.live)) w.live.set(id, structuredClone(props));
    w.failing.add('Z');
    expect(await w.deploy(templateOf(w, { scheme: 'pg', late: true }), recorded())).toBeInstanceOf(Error);
    expect(await w.deploy(templateOf(w))).toBeUndefined();
    expect([live(w, 'K'), live(w, 'L')]).toEqual([at('db'), at('db')]);
    expect(await w.deploy(templateOf(w))).toBeUndefined();
    expect(w.sent).toEqual([]);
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

  it('an edit elsewhere in the nested stack leaves the readers their value and warns of none', async () => {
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

describe('a nested stack is run for a masked output only where the run gives it', () => {
  const OUT = { 'Fn::GetAtt': ['C', 'Outputs.Out'] };
  const SECRET = { Type: 'String', NoEcho: true };
  const childOf = (answer: boolean): Bag => ({
    Parameters: { P: SECRET },
    Resources: {
      Source: { Type: 'Custom::Source', Properties: { ServiceToken: 'arn:fn', Secret: { Ref: 'P' } } },
      F: holding({ A: 'x' }),
    },
    Outputs: { Out: { Value: { 'Fn::Sub': answer ? 'a-${Source.Secret}' : 'a-${P}' } } },
  });
  const app = (w: World, { answer = false, more = {} as Bag, own = 'k', extra = {} as Bag } = {}): Bag => ({
    Parameters: { Attr: { Type: 'String', Default: 'Outputs.Out' } },
    Conditions: { Never: { 'Fn::Equals': ['a', 'b'] } },
    Resources: {
      A0: holding({ Own: own }),
      C: w.nested(childOf(answer), { P: 'own-answer' }),
      K: holding({ B: OUT }),
      ...more,
    },
    ...extra,
  });
  const ids = (w: World): string[] => w.sent.map(({ id }) => id).sort();

  it.each([true, false])('a reader added to an output only a handler gives, nested twice: %s', async (twice) => {
    const w = new World();
    const templateOf = (more: Bag, own: string): Bag => {
      const template = app(w, { answer: true, more, own }) as { Resources: Record<string, Bag> };
      if (twice) {
        const leaf = childOf(true);
        template.Resources['C'] = w.nested(
          {
            Parameters: { P: SECRET },
            Resources: { G: w.nested(leaf, { P: { Ref: 'P' } }) },
            Outputs: { Out: { Value: { 'Fn::GetAtt': ['G', 'Outputs.Out'] } } },
          },
          { P: 'own-answer' }
        );
      }
      return template;
    };
    expect(await w.deploy(templateOf({}, 'k'))).toBeUndefined();
    const added = templateOf({ K2: holding({ B: OUT }) }, 'other');
    await w.diff(added, { refusals: true });
    expect([...logged.warn, ...logged.printed].join('\n')).toContain('K2');
    expect((await w.diff(added)).changed.sort()).toEqual(['R/A0', 'R/K2']);
    expect(await w.deploy(added)).toBeInstanceOf(Error);
    expect(w.sent).toEqual([]);
  });

  it('a reader added to an output the run gives is refused by neither deploy nor diff', async () => {
    const w = new World();
    expect(await w.deploy(app(w))).toBeUndefined();
    const added = app(w, { more: { K2: holding({ B: OUT }) } });
    await w.diff(added, { refusals: true });
    expect(logged.all.join('\n')).not.toContain('refuses this unless the same run');
    expect(await w.deploy(added)).toBeUndefined();
    expect(ids(w)).toEqual(['K2']);
  });

  it('an attribute named by a parameter is read, a branch not taken is not', async () => {
    const w = new World();
    expect(await w.deploy(app(w))).toBeUndefined();
    const named = app(w, { more: { K2: holding({ B: { 'Fn::GetAtt': ['C', { Ref: 'Attr' }] } }) } });
    expect(await w.deploy(named)).toBeUndefined();
    expect(w.live.get('K2')).toEqual({ Environment: { Variables: { B: 'a-own-answer' } } });
    const other = app(w, { more: { K3: holding({ B: { 'Fn::If': ['Never', OUT, 'public'] } }) } });
    expect((await w.diff(other)).changed).not.toContain('R/C');
    expect(await w.deploy(other)).toBeUndefined();
    expect(ids(w)).toContain('K3');
    expect(logged.all.join('\n')).not.toContain('runs the nested stack');
  });
});

describe('an edit of what a nested output is made of', () => {
  const reader = { K: holding({ B: { 'Fn::GetAtt': ['C', 'Outputs.Out'] } }) };
  const P = { P: { Type: 'String', NoEcho: true } };

  const SECRET_TEXT = { 'Fn::Sub': 'db://${P}@h' };
  const same: Record<string, [before: unknown, after: unknown]> = {
    'an item not selected': [
      { 'Fn::Select': [1, ['one', SECRET_TEXT]] },
      { 'Fn::Select': [1, ['two', SECRET_TEXT]] },
    ],
    'a branch not taken': [{ 'Fn::If': ['No', 'one', SECRET_TEXT] }, { 'Fn::If': ['No', 'two', SECRET_TEXT] }],
    'a selection': [SECRET_TEXT, { 'Fn::Select': ['1', ['two', SECRET_TEXT]] }],
    'a condition': [SECRET_TEXT, { 'Fn::If': ['No', 'two', SECRET_TEXT] }],
    'a name for a part of the text': [SECRET_TEXT, { 'Fn::Sub': 'db://${P}@${V}' }],
    'a variable of the text': [SECRET_TEXT, { 'Fn::Sub': ['${A}${P}@h', { A: 'db://' }] }],
    'a mapping entry': [SECRET_TEXT, { 'Fn::Sub': ['db://${P}@${A}', { A: { 'Fn::FindInMap': ['M', 'a', 'b'] } }] }],
    'a join': [SECRET_TEXT, { 'Fn::Join': ['', ['db:', '//', { Ref: 'P' }, '@h']] }],
    'a join with a delimiter': [SECRET_TEXT, { 'Fn::Join': ['@', [{ 'Fn::Sub': 'db://${P}' }, { Ref: 'V' }]] }],
    'an escaped name': [{ 'Fn::Sub': '${!x}${P}' }, { 'Fn::Join': ['', ['${x}', { Ref: 'P' }]] }],
    'a list made by a split': [
      { 'Fn::Join': ['', ['db://', { Ref: 'P' }, { 'Fn::Join': ['', { 'Fn::Split': ['-', { Ref: 'P' }] }] }]] },
      { 'Fn::Sub': ['db://${P}${A}', { A: { 'Fn::Join': ['', { 'Fn::Split': ['-', { Ref: 'P' }] }] } }] },
    ],
    'the parameter alone': [{ Ref: 'P' }, { 'Fn::Sub': '${P}' }],
  };
  it.each(Object.keys(same).flatMap((name) => [true, false].map((usable) => [name, usable] as const)))(
    'to another spelling of its value replaces no reader: %s, KMS usable: %s',
    async (name, usable) => {
      kms.usable = usable;
      const w = new World();
      const templateOf = (value: unknown): Bag => {
        const child = {
          Parameters: { ...P, V: { Type: 'String', Default: 'h' } },
          Mappings: { M: { a: { b: 'h' } } },
          Conditions: { No: { 'Fn::Equals': ['a', 'b'] } },
          Resources: { F: holding({ A: 'x' }) },
          Outputs: { Out: { Value: value } },
        };
        const D = {
          Type: 'AWS::RDS::DBInstance',
          Properties: { MasterUsername: { 'Fn::GetAtt': ['C', 'Outputs.Out'] } },
        };
        return { Resources: { C: w.nested(child, { P: 'x-secret' }), D } };
      };
      const [before, after] = same[name]!;
      expect(await w.deploy(templateOf(before))).toBeUndefined();
      expect(await w.deploy(templateOf(after))).toBeUndefined();
      expect(await w.deploy(templateOf({ 'Fn::Sub': 'other-${P}' }))).toBeInstanceOf(Error);
    }
  );

  it.each([true, false])('that is a `NoEcho` literal is shown to a sibling stack, KMS usable: %s', async (usable) => {
    kms.usable = usable;
    const w = new World();
    const templateOf = (secret: string): Bag => {
      const child = { Parameters: P, Resources: { F: holding({ A: 'x' }) }, Outputs: { Out: { Value: { 'Fn::Sub': 'u-${P}' } } } };
      const sibling = { Parameters: { Q: { Type: 'String' } }, Resources: { L: holding({ B: { Ref: 'Q' } }) } };
      return { Resources: { C: w.nested(child, { P: secret }), N: w.nested(sibling, { Q: { 'Fn::GetAtt': ['C', 'Outputs.Out'] } }) } };
    };
    expect(await w.deploy(templateOf('secret-one'))).toBeUndefined();
    expect((await w.diff(templateOf('secret-two'))).changed).toContain('R~N/L');
    expect(await w.deploy(templateOf('secret-two'))).toBeUndefined();
    expect(w.live.get('L')).toEqual({ Environment: { Variables: { B: 'u-secret-two' } } });
  });
});

const MAPPED = { 'Fn::FindInMap': ['Map', 'prod', 'Prefix'] };
const ANSWER = { 'Fn::GetAtt': ['Source', 'Secret'] };
const PASSED: Record<string, unknown> = {
  join: { 'Fn::Join': ['', [MAPPED, ANSWER]] },
  sub: { 'Fn::Sub': ['${M}${Source.Secret}', { M: MAPPED }] },
  select: { 'Fn::Select': [1, { 'Fn::Split': ['|', { 'Fn::Join': ['|', [MAPPED, ANSWER]] }] }] },
  base64: { 'Fn::Base64': { 'Fn::Join': ['', [MAPPED, ANSWER]] } },
};
const ANSWERS: Array<[string | number, string | number]> = [['answer-one', 'answer-two'], ['abc', 'xyz'], [7, 8]];
it.each(
  Object.keys(PASSED).flatMap((shape) => ANSWERS.map(([a, b]) => [shape, a, b] as const))
)('no hash in state depends on what a handler answers: %s, %s or %s', async (shape, one, two) => {
  const stored = async (answer: string | number): Promise<string> => {
    resetDoubles();
    kms.usable = false;
    const w = new World();
    answering(w, answer);
    const child = {
      Parameters: { P: { Type: 'String' } },
      Resources: { F: holding({ A: { Ref: 'P' } }) },
      Outputs: { Out: { Value: { Ref: 'P' } } },
    };
    const template = {
      Mappings: { Map: { prod: { Prefix: 'public-' } } },
      Resources: {
        Source: { Type: 'Custom::Source', Properties: { ServiceToken: 'arn:fn', Secret: 'same' } },
        C: w.nested(child, { P: PASSED[shape] }),
      },
    };
    expect(await w.deploy(template)).toBeUndefined();
    const records = [...w.states].map(([name, { resources }]) => [
      name,
      Object.values(resources).map((r) => [r.nestedOutputDigests, r.maskedPropertySpelledFingerprints]),
    ]);
    expect(JSON.stringify(records)).toMatch(/sha256|opaque/);
    return JSON.stringify(records);
  };
  expect(await stored(one)).toBe(await stored(two));
});

beforeEach(() => {
  resetDoubles();
  aws.secret = { ...aws.secret, long: PLAIN };
});

it('keeps the digests of a stack of the same name in another account apart', () => {
  recordNestedOutputDigests('account-a', 'R~C', 'us-east-1', { Out: 'k:a:1' });
  recordNestedOutputDigests('account-b', 'R~C', 'us-east-1', { Out: 'k:b:1' });
  expect(nestedOutputDigestsOfRun('account-a', 'R~C', 'us-east-1')).toEqual({ Out: 'k:a:1' });
  expect(nestedOutputDigestsOfRun('account-c', 'R~C', 'us-east-1')).toBeUndefined();
  clearRecoverableMaskedOutputs();
  expect(nestedOutputDigestsOfRun('account-a', 'R~C', 'us-east-1')).toBeUndefined();
});
