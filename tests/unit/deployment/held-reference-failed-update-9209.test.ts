/**
 * An update of a property that holds a secret, which AWS accepts and then fails. State and the
 * rollback journal hold `***` for both values, so the next deploy must not read them as the same:
 * it sends its own value once, `cdkd diff` lists it, and later deploys send nothing.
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
import type { Bag } from './_held-reference-harness.js';
import { World } from './_held-reference-world.js';

const SHAPES = {
  Base64: (v: unknown) => ({ UserData: { 'Fn::Base64': v } }),
  'Base64 of a Join': (v: unknown) => ({
    UserData: { 'Fn::Base64': { 'Fn::Join': ['', ['export PW=', v]] } },
  }),
  Join: (v: unknown) => ({ Description: { 'Fn::Join': ['-', ['a', v]] } }),
  whole: (v: unknown) => ({ Description: v }),
  'one env entry': (v: unknown) => ({ Environment: { Variables: { A: 'public', B: v } } }),
  'an encoded env entry': (v: unknown) => ({
    Environment: { Variables: { A: 'public', B: { 'Fn::Base64': v } } },
  }),
  'every env entry': (v: unknown) => ({ Environment: { Variables: { B: { 'Fn::Base64': v } } } }),
  'a custom resource': (v: unknown) => ({
    Value: { 'Fn::Base64': { 'Fn::Join': ['/', [v, v]] } },
  }),
} satisfies Record<string, (v: unknown) => Bag>;
type Shape = keyof typeof SHAPES;
type How = 'inline' | 'held' | 'NoEcho';
type Level = 'top' | 'nested';
type Value = 'old' | 'edit' | 'third';

const TEXT: Record<'reference' | 'literal', Record<Value, string>> = {
  reference: {
    old: '{{resolve:secretsmanager:app:SecretString:one::}}',
    edit: '{{resolve:secretsmanager:app:SecretString:two::}}',
    third: '{{resolve:secretsmanager:app:SecretString:three::}}',
  },
  literal: { old: 'hidden-value-one', edit: 'hidden-value-two', third: 'hidden-value-three' },
};
const SECRETS = { one: 'secret-value-one', two: 'secret-value-two', three: 'secret-value-three' };

interface Row {
  shape: Shape;
  how: How;
  level: Level;
  reported: boolean;
}
/** A custom resource that reads a secret reference is refused. */
const howsOf = (shape: Shape): readonly How[] =>
  shape === 'a custom resource' ? ['NoEcho'] : ['inline', 'held', 'NoEcho'];
const rows = (Object.keys(SHAPES) as Shape[]).flatMap((shape) =>
  howsOf(shape).flatMap((how) =>
    (['top', 'nested'] as const).flatMap((level) =>
      [true, false].map((reported): Row => ({ shape, how, level, reported }))
    )
  )
);
const nameOf = ({ shape, how, level, reported }: Row): string =>
  `${shape}, ${how}, ${level}, reported ${reported}`;
const keyOf = ({ shape }: Row): string => Object.keys(SHAPES[shape]('x'))[0]!;

function template(w: World, { shape, how, level }: Row, value: Value, timeout = 3): Bag {
  const text = TEXT[how === 'NoEcho' ? 'literal' : 'reference'][value];
  const hidden = how === 'NoEcho' && { NoEcho: true };
  const Resources = {
    F: {
      Type: shape === 'a custom resource' ? 'Custom::Thing' : 'AWS::Lambda::Function',
      Properties: {
        ...(shape === 'a custom resource'
          ? { ServiceToken: 'arn:aws:lambda:us-east-1:123456789012:function:handler' }
          : { Handler: 'i.h' }),
        Timeout: timeout,
        ...SHAPES[shape](how === 'inline' ? text : { Ref: 'P' }),
      },
    },
  };
  if (how === 'inline') {
    return level === 'top' ? { Resources } : { Resources: { C: w.nested({ Resources }) } };
  }
  const Parameters = { P: { Type: 'String', Default: text, ...hidden } };
  if (level === 'top') return { Parameters, Resources };
  const own = { Parameters: { P: { Type: 'String', ...hidden } }, Resources };
  return { Parameters, Resources: { C: w.nested(own, { P: { Ref: 'P' } }) } };
}

const worldOf = (row: Row): World => new World(row.reported ? [] : [keyOf(row)]);
const options = { captureObservedState: true, noRollback: true };
const opsOf = (w: World): string[] => w.sent.filter(({ id }) => id === 'F').map(({ op }) => op);
const listed = async (w: World, t: Bag): Promise<boolean> =>
  (await w.diff(t)).changed.some((id) => id.endsWith('/F'));

function expectHidden(w: World): void {
  const shown = JSON.stringify([w.written, logged.all]);
  for (const value of [...Object.values(SECRETS), ...Object.values(TEXT.literal)]) {
    expect(shown).not.toContain(value);
    expect(shown).not.toContain(Buffer.from(value).toString('base64'));
  }
}

async function deploy(w: World, row: Row, value: Value, timeout?: number): Promise<void> {
  expect(await w.deploy(template(w, row, value, timeout), options)).toBeUndefined();
  expectHidden(w);
}

async function fresh(row: Row, value: Value): Promise<unknown> {
  const w = worldOf(row);
  await deploy(w, row, value);
  return w.live.get('F');
}

/** AWS accepts the update to `value`, which then fails. */
async function fail(w: World, row: Row, value: Value, timeout?: number): Promise<void> {
  w.acceptedThenFailing.add('F');
  expect(await w.deploy(template(w, row, value, timeout), options)).toBeDefined();
  expect(w.acceptedThenFailing.size).toBe(0);
  expectHidden(w);
}

const failedOps = (w: World) =>
  [...w.journals.values()].flatMap(({ segments }) =>
    segments.flatMap(({ failedOperations }) =>
      (failedOperations ?? []).filter(({ logicalId }) => logicalId === 'F')
    )
  );

beforeEach(() => {
  resetDoubles();
  Object.assign(aws.secret, SECRETS);
});

describe.each(rows.map((row) => [nameOf(row), row] as const))('%s', (_name, row) => {
  it.each([
    ['the old value', 'old', false],
    ['a third value', 'third', false],
    ['the edit again', 'edit', false],
    ['the old value, from a journal with no list of what was sent', 'old', true],
  ] as const)('then %s: sent once', async (_then, next, olderJournal) => {
    const right = await fresh(row, next);
    const w = worldOf(row);
    await deploy(w, row, 'old');
    await fail(w, row, 'edit');
    expect(failedOps(w).map(({ sentAsChanged }) => sentAsChanged)).toEqual([[keyOf(row)]]);
    if (olderJournal) for (const op of failedOps(w)) delete op.sentAsChanged;

    expect(await listed(w, template(w, row, next))).toBe(true);
    expect(logged.printed.join('\n')).not.toMatch(/(secret|hidden)-value/);
    await deploy(w, row, next);
    expect(opsOf(w)).toEqual(['update']);
    expect(w.toldChanged.get('F')).toEqual([keyOf(row)]);
    expect(w.live.get('F')).toEqual(right);
    for (let i = 0; i < 2; i++) {
      expect(await listed(w, template(w, row, next))).toBe(false);
      await deploy(w, row, next);
      expect(opsOf(w)).toEqual([]);
    }
  });

  it('is not sent for a failed update of another property', async () => {
    const w = worldOf(row);
    await deploy(w, row, 'old');
    await fail(w, row, 'old', 9);
    // Without a reading that proves it unchanged, every update sends a `NoEcho` value.
    const told = row.how === 'NoEcho' ? w.toldChanged.get('F') : ['Timeout'];
    await deploy(w, row, 'old');
    expect(opsOf(w)).toEqual(['update']);
    expect(w.toldChanged.get('F')).toEqual(told);
    await deploy(w, row, 'old');
    expect(opsOf(w)).toEqual([]);
  });

  it('is still sent after a second deploy failed as well', async () => {
    const w = worldOf(row);
    await deploy(w, row, 'old');
    await fail(w, row, 'edit');
    await fail(w, row, 'old');
    // The second sent it too, although the template and the record agreed.
    expect(failedOps(w).map(({ sentAsChanged }) => sentAsChanged)).toEqual([[keyOf(row)], [keyOf(row)]]);
    await deploy(w, row, 'old');
    expect(opsOf(w)).toEqual(['update']);
    expect(w.live.get('F')).toEqual(await fresh(row, 'old'));
  });
});
