/**
 * A property that reads the output of a nested stack, where state holds the output only as `***`:
 * an edit of what it stands for cannot be told, so a deploy that leaves AWS with the value of the
 * one before says so, and one that has nothing to send says nothing.
 */
import { SPELLED_FINGERPRINT_PREFIX } from '../../../src/deployment/masked-property-fingerprints/core.js';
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
  EVERY,
  keyOf,
  levelTemplate,
  SHORT_VALUE,
  type Move,
  type Row,
} from './_held-reference-levels.js';
import { World } from './_held-reference-world.js';

const rows = EVERY.filter(({ level }) => level === 'outread').flatMap((row) =>
  [true, false].flatMap((reported) =>
    [true, false].map((usable): Row => ({ ...row, reported, usable }))
  )
);
const nameOf = (row: Row): string =>
  `${row.form} ${row.text}, reported ${row.reported}, key ${row.usable}`;
const named = (lines: readonly string[]): string[] =>
  lines.filter((line) => /(?:^|\W)F(?:\W|$)/.test(line));

async function deploy(w: World, row: Row, move: Move): Promise<unknown> {
  const failure = await w.deploy(levelTemplate(w.nested.bind(w), row, move), {
    forceStatefulRecreation: true,
  });
  expect(failure).toBeUndefined();
  return w.live.get('F');
}
const worldOf = (row: Row): World => new World(row.reported ? [] : [keyOf(row)]);

beforeEach(resetDoubles);

let stale = 0;
describe.each(['y', 'yval', 'twin'] as const)('edit %s', (move) => {
  it.each(rows.map((row) => [nameOf(row), row] as const))('%s', async (_name, row) => {
    kms.usable = row.usable;
    if (row.text.startsWith('short')) aws.secret.short = SHORT_VALUE;
    Object.assign(aws.secret, { twin: aws.secret.long, shorttwin: aws.secret.short });
    const right = await deploy(worldOf(row), row, move);
    const w = worldOf(row);
    await deploy(w, row, 'same');
    if (JSON.stringify(await deploy(w, row, move)) === JSON.stringify(right)) return;
    stale++;
    expect(named(logged.warn)).not.toEqual([]);
    expect(logged.printed.join('\n')).not.toMatch(/plain-secret-value|plain-secure-value|q~7/);
  });
});

it('met edits that are not sent', () => expect(stale).toBeGreaterThan(100));

describe('edit the text around the secret', () => {
  const SECRET = (field: string): string => `{{resolve:secretsmanager:app:SecretString:${field}::}}`;
  const PASSED: Record<string, string> = {
    'the reference': SECRET('long'),
    'text around it': `u:${SECRET('long')}`,
    'two references': `${SECRET('long')}/${SECRET('short')}`,
  };
  const OUT = { 'Fn::GetAtt': ['C', 'Outputs.Out'] };
  const READS: Record<string, unknown> = {
    'Fn::GetAtt': OUT,
    'Fn::Sub': { 'Fn::Sub': 'x-${C.Outputs.Out}' },
    'Fn::Join': { 'Fn::Join': ['|', ['x', OUT]] },
    'Fn::Base64': { 'Fn::Base64': OUT },
    'Fn::Select': { 'Fn::Select': [1, ['x', OUT]] },
    'Fn::Split': { 'Fn::Select': [0, { 'Fn::Split': ['@', OUT] }] },
    'Fn::If': { 'Fn::If': ['Yes', OUT, 'none'] },
  };
  const P = { P: { Type: 'String' } };
  const holding = (value: unknown, more: Bag = {}): Bag => ({
    Type: 'AWS::Lambda::Function',
    Properties: { Environment: { Variables: { A: value } } },
    ...more,
  });
  const stackOf = (w: World, depth: number, passed: string, read: unknown, text: string, failing = false): Bag => {
    const stack = (level: number): Bag => ({
      Parameters: P,
      Resources: level === 1 ? { G: holding('x') } : { G: w.nested(stack(level - 1), { P: { Ref: 'P' } }) },
      Outputs: {
        Out: { Value: { 'Fn::Sub': level === 1 ? `${text}://${'${P}'}@h` : `${text}-${'${G.Outputs.Out}'}` } },
      },
    });
    const after = failing ? { DependsOn: ['Broken'] } : {};
    return {
      Conditions: { Yes: { 'Fn::Equals': ['a', 'a'] } },
      Resources: {
        C: w.nested(stack(depth), { P: passed }),
        ...(failing && { Broken: holding({ 'Fn::GetAtt': ['Gone', 'Arn'] }, { DependsOn: ['C'] }) }),
        F: holding(read, after),
        // Reads it as a parameter of its own.
        N: { ...w.nested({ Parameters: P, Resources: { L: holding({ Ref: 'P' }) } }, { P: read }), ...after },
      },
    };
  };
  const cases = [1, 2].flatMap((depth) =>
    Object.keys(PASSED).flatMap((passed) =>
      Object.keys(READS).flatMap((read) =>
        [false, true].map((failsFirst) => [read, passed, depth, failsFirst] as const)
      )
    )
  );

  it.each(cases)('%s over %s, %i nested, a failed deploy before %s', async (read, passed, depth, failsFirst) => {
    const at = (w: World, text: string, failing = false): Bag =>
      stackOf(w, depth, PASSED[passed]!, READS[read], text, failing);
    const right = new World();
    expect(await right.deploy(at(right, 'new'))).toBeUndefined();
    const w = new World();
    for (const pass of ['first', 'unchanged']) {
      expect([pass, await w.deploy(at(w, 'db'))]).toEqual([pass, undefined]);
    }
    expect(w.sent).toEqual([]);
    expect((await w.diff(at(w, 'db'))).changed.filter((id) => id === 'R/F')).toEqual([]);
    if (failsFirst) {
      expect(await w.deploy(at(w, 'new', true), { noRollback: true })).toBeInstanceOf(Error);
      expect(w.live.get('F')).not.toEqual(right.live.get('F'));
    }
    expect(await w.deploy(at(w, 'new'))).toBeUndefined();
    for (const id of ['F', 'L']) {
      expect(right.live.get(id)).toBeDefined();
      expect([id, w.live.get(id)]).toEqual([id, right.live.get(id)]);
    }
    expect(await w.deploy(at(w, 'new'))).toBeUndefined();
    expect(w.sent).toEqual([]);
  });
});

describe('a value beside the output a nested stack is passed', () => {
  const SECRET = (field: string): string => `{{resolve:secretsmanager:app:SecretString:${field}::}}`;
  const OUT = { 'Fn::GetAtt': ['C', 'Outputs.Out'] };
  const READS: Record<string, { value: unknown; reads: boolean }> = {
    'beside a reference': { value: { 'Fn::Join': ['/', [OUT, SECRET('short')]] }, reads: true },
    'beside a reference, Fn::Sub': {
      value: { 'Fn::Sub': [`${SECRET('short')}/${'${V}'}`, { V: OUT }] },
      reads: true,
    },
    alone: { value: OUT, reads: true },
    'beside an output that cannot be told': {
      value: { 'Fn::Join': ['/', [OUT, { 'Fn::GetAtt': ['D', 'Outputs.Out'] }]] },
      reads: true,
    },
    'not selected': {
      value: { 'Fn::Select': [0, [{ 'Fn::Join': ['', ['x-', SECRET('short')]] }, OUT]] },
      reads: false,
    },
    'not chosen': { value: { 'Fn::If': ['No', OUT, `x-${SECRET('short')}`] }, reads: false },
  };
  const holding = (value: unknown): Bag => ({
    Type: 'AWS::Lambda::Function',
    Properties: { Environment: { Variables: { A: value } } },
  });
  const at = (w: World, read: string, text: string, other: string, named: boolean, inner = 'x'): Bag => ({
    Conditions: { No: { 'Fn::Equals': ['a', 'b'] } },
    Resources: {
      C: w.nested(
        {
          Parameters: { P: { Type: 'String' } },
          Resources: { G: holding('x') },
          Outputs: { Out: { Value: { 'Fn::Sub': `${text}://${'${P}'}@${named ? '${G}' : 'h'}` } } },
        },
        { P: SECRET('long') }
      ),
      D: w.nested(
        {
          Parameters: { P: { Type: 'String' } },
          Resources: { G2: holding(inner) },
          Outputs: { Out: { Value: { 'Fn::Sub': 'd://${P}@${G2}' } } },
        },
        { P: SECRET('short') }
      ),
      N: w.nested(
        {
          Parameters: { P: { Type: 'String' }, Q: { Type: 'String' } },
          Resources: { L: holding({ Ref: 'P' }), O: holding({ Ref: 'Q' }) },
        },
        { P: READS[read]!.value, Q: other }
      ),
    },
  });
  /** As a cdkd wrote it that told no text of an output. */
  const older = (w: World): void => {
    for (const state of w.states.values()) {
      for (const row of Object.values((state as { resources: Record<string, Bag> }).resources)) {
        const kept = row['maskedPropertySpelledFingerprints'] as Record<string, string> | undefined;
        for (const [key, entry] of Object.entries(kept ?? {})) {
          const digests = entry.slice(SPELLED_FINGERPRINT_PREFIX.length).split(',');
          const told = digests.filter((digest) => !digest.startsWith('@'));
          if (told.length === 0) delete kept![key];
          else kept![key] = `${SPELLED_FINGERPRINT_PREFIX}${told.join(',')}`;
        }
      }
    }
  };

  it.each(
    Object.keys(READS).flatMap((read) =>
      [false, true].flatMap((upgraded) =>
        [false, true].map((named) => [read, upgraded, named] as const)
      )
    )
  )('%s, upgraded %s, a resource in the text %s: sent only with a change', async (read, upgraded, named) => {
    const w = new World();
    expect(await w.deploy(at(w, read, 'a', '1', named))).toBeUndefined();
    if (upgraded) older(w);
    // Told again once its nested stack is deployed.
    const { D } = w.states.get('R')!.resources;
    if (read === 'beside an output that cannot be told') delete D!.wholeReferenceOutputs;
    const sent = (): string[] => w.sent.map(({ id }) => id).sort();
    for (const other of ['2', '3']) {
      expect(await w.deploy(at(w, read, 'a', other, named))).toBeUndefined();
      expect([other, sent()]).toEqual([other, ['O']]);
    }
    expect(await w.deploy(at(w, read, 'b', '4', named))).toBeUndefined();
    expect(sent()).toEqual(READS[read]!.reads ? ['L', 'O'] : ['O']);
    for (const other of ['5', '6']) {
      expect(await w.deploy(at(w, read, 'b', other, named, 'y'))).toBeUndefined();
      expect([other, sent()]).toEqual([other, other === '5' ? ['G2', 'O'] : ['O']]);
    }
    expect(await w.deploy(at(w, read, 'c', '7', named, 'y'))).toBeUndefined();
    expect(sent()).toEqual(READS[read]!.reads ? ['L', 'O'] : ['O']);
  });
});

describe('unchanged', () => {
  it.each(rows.map((row) => [nameOf(row), row] as const))('%s', async (_name, row) => {
    kms.usable = row.usable;
    if (row.text.startsWith('short')) aws.secret.short = SHORT_VALUE;
    const w = worldOf(row);
    await deploy(w, row, 'same');
    for (let i = 0; i < 2; i++) {
      await deploy(w, row, 'same');
      expect(logged.warn.filter((line) => line.includes('output of a nested stack'))).toEqual([]);
    }
  });
});

describe('the stack whose output is read takes', () => {
  const SECRET = (field: string): string => `{{resolve:secretsmanager:app:SecretString:${field}::}}`;
  const mixed = (field: string): string => `a ${SECRET(field)} b {{resolve:ssm:/app/public:1}}`;
  const echo = (w: World, given: unknown, more: Bag = {}, declared: Bag = {}): Bag =>
    w.nested(
      {
        Parameters: { Y: { Type: 'String' }, ...declared },
        Resources: { W: { Type: 'AWS::CloudFormation::WaitConditionHandle', Properties: {} } },
        Outputs: { YO: { Value: { Ref: 'Y' } } },
      },
      { Y: given, ...more }
    );
  const outputOf = (id: string): Bag => ({ 'Fn::GetAtt': [id, 'Outputs.YO'] });
  const X = { Type: 'String', NoEcho: true };
  const CASES: Record<string, (w: World) => Bag> = {
    'the reference': (w) => ({ A: echo(w, { Ref: 'Y' }) }),
    'a hidden output itself': (w) => ({ B: echo(w, { Ref: 'Y' }), A: echo(w, outputOf('B')) }),
    'a `NoEcho` value beside it': (w) => ({
      A: echo(w, { Ref: 'Y' }, { X: { Ref: 'X' } }, { X }),
    }),
  };
  const notes = (): string[] => logged.warn.filter((l) => l.includes('output of a nested stack'));

  it.each(
    Object.keys(CASES).flatMap((name) => [true, false].map((usable) => [name, usable] as const))
  )('%s, key %s: a note for an edit only', async (name, usable) => {
    kms.usable = usable;
    const w = new World();
    const template = (field: string): Bag => ({
      Parameters: { Y: { Type: 'String', Default: mixed(field) }, X: { ...X, Default: 'hidden' } },
      Resources: {
        ...CASES[name]!(w),
        F: {
          Type: 'AWS::RDS::DBInstance',
          Properties: { MasterUsername: outputOf('A') },
        },
      },
    });
    for (let i = 0; i < 4; i++) {
      expect(await w.deploy(template('long'))).toBeUndefined();
      expect(notes()).toEqual([]);
    }
    expect(await w.deploy(template('short'))).toBeUndefined();
    expect(notes()).toHaveLength(1);
    for (let i = 0; i < 2; i++) {
      expect(await w.deploy(template('short'))).toBeUndefined();
      expect(notes()).toEqual([]);
    }
  });
});
