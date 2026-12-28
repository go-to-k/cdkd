import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';

/**
 * go-to-k/cdkd#9626: a tag-only deploy leaves what `cdkd drift` says of a property it did not send
 * as it was, and no form of the command puts an old value back.
 */

const secret = vi.hoisted(() => ({ pw: '', pin: '' }));
const world = vi.hoisted(() => ({ current: undefined as unknown }));
vi.mock('../../../src/utils/logger.js', () => {
  const fns: Record<string, unknown> = {
    ...Object.fromEntries(
      ['setLevel', 'debug', 'info', 'warn', 'error'].map((name) => [name, () => undefined])
    ),
    getLevel: () => 'info',
    child: () => fns,
  };
  return { getLogger: () => fns, reserveStdoutForPayload: () => undefined };
});
vi.mock('../../../src/cli/config-loader.js', () => ({
  resolveStateBucketWithDefault: async () => 'b',
}));
vi.mock('../../../src/utils/aws-clients.js', () => {
  const clients = {
    sts: { send: async () => ({ Account: '123456789012' }) },
    secretsManager: {
      config: { region: async () => 'us-east-1' },
      send: async () => ({ SecretString: JSON.stringify(secret), VersionId: secret.pw }),
    },
    destroy: () => undefined,
  };
  return {
    AwsClients: vi.fn(() => clients),
    setAwsClients: () => undefined,
    runWithStackAwsClients: (_clients: unknown, fn: () => unknown) => fn(),
    getAwsClients: () => clients,
  };
});
vi.mock('@aws-sdk/client-secrets-manager', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  SecretsManagerClient: class {
    config = { region: async () => 'us-east-1' };
    async send(): Promise<unknown> {
      return { SecretString: JSON.stringify(secret), VersionId: secret.pw };
    }
    destroy(): void {}
  },
}));
vi.mock('../../../src/state/s3-state-backend.js', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  S3StateBackend: vi.fn(() => ({
    destroyClient: () => undefined,
    verifyBucketExists: async () => undefined,
    listStacks: async () => [{ stackName: 'unsent-secret', region: 'us-east-1' }],
    getState: async () => ({
      state: structuredClone((world.current as UnsentSecretWorld).state),
      etag: 'e',
    }),
    saveState: async (_stack: string, _region: string, state: UnsentSecretWorld['state']) => {
      const current = world.current as UnsentSecretWorld;
      current.state = structuredClone(state);
      current.saved.push(current.state);
      return 'e';
    },
  })),
}));
vi.mock('../../../src/state/lock-manager.js', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  LockManager: vi.fn(() => ({
    acquireLock: async () => true,
    releaseLock: async () => undefined,
  })),
}));
vi.mock('../../../src/provisioning/provider-registry.js', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  ProviderRegistry: vi.fn(() => {
    const { provider } = world.current as UnsentSecretWorld;
    return {
      getProvider: () => provider,
      getProviderFor: () => ({ provider, provisionedBy: 'sdk' }),
      shouldSkipResource: () => false,
      setCustomResourceResponseBucket: () => undefined,
    };
  }),
}));
vi.mock('../../../src/provisioning/register-providers.js', () => ({
  loadProviderClasses: async () => ({}),
  registerAllProviders: () => undefined,
}));

import { createDriftCommand } from '../../../src/cli/commands/drift.js';
import { clearRecordedSecretExpressions } from '../../../src/deployment/secret-redaction/mask-only.js';
import { type Bag, UnsentSecretWorld } from './_unsent-secret-harness-9626.js';

const PW = '{{resolve:secretsmanager:s:SecretString:pw}}';
const PIN = '{{resolve:secretsmanager:s:SecretString:pin}}';
const FIRST = { pw: 'first-password-1', pin: 'q7~' };
const SECOND = { pw: 'second-password-2', pin: 'z9~' };

type Edit = (value: any) => unknown;
const DOCUMENT = ['AWS::SSM::Document', 'Content'] as const;

/** By what holds the secret: the value, and the changes someone can make to it outside cdkd. */
const SHAPES: Readonly<Record<string, { value: unknown; edits: Record<string, Edit> }>> = {
  'a document': {
    value: { description: 'd', steps: [{ run: [`app --db ${PW}@h`, 'ls'], name: 'run' }] },
    edits: {
      'another member': (v) => ({ ...v, description: 'changed' }),
      'another item': (v) => ((v.steps[0].run[1] = 'ls -l'), v),
      'an item more': (v) => (v.steps[0].run.push('more'), v),
      'an item more, with the new secret': (v) => (
        v.steps[0].run.push(`app --db ${secret.pw}@h`), v
      ),
      'an item more before it, with the new secret': (v) => (
        v.steps[0].run.unshift(`app --db ${secret.pw}@h`), v
      ),
      'the items swapped': (v) => (v.steps[0].run.reverse(), v),
      'a member more, with the new secret': (v) => ({ ...v, more: `x ${secret.pw}` }),
    },
  },
  'a list with an item like the secret one': {
    value: { run: [`app --db ${PW}@h`, 'app --db public@h'] },
    edits: {
      'the items swapped': (v) => (v.run.reverse(), v),
      'the public item': (v) => ((v.run[1] = 'app --db other@h'), v),
      'an item more, with the new secret': (v) => (v.run.push(`x ${secret.pw}`), v),
    },
  },
  'a list with an item that is the secret': {
    value: { run: [PW, 'k'] },
    edits: {
      'the items swapped': (v) => (v.run.reverse(), v),
      'the public item is the new secret': (v) => ((v.run[1] = secret.pw), v),
    },
  },
  'two items with it': {
    value: { run: [`a ${PW}`, `b ${PW}`] },
    edits: {
      'the items swapped': (v) => (v.run.reverse(), v),
      'one item with the new secret': (v) => ((v.run[1] = `c ${secret.pw}`), v),
      'one item removed': (v) => (v.run.pop(), v),
    },
  },
  'a list of texts and objects': {
    value: { steps: [{ run: `app ${PW}@h` }, 'plain'] },
    edits: {
      'the items swapped': (v) => (v.steps.reverse(), v),
      'an item more': (v) => (v.steps.push('more'), v),
      'the old secret in another item': (v) => (
        (v.steps = [{ run: `app ${secret.pw}@h` }, `app ${FIRST.pw}@h`]), v
      ),
    },
  },
  variables: {
    value: { Variables: { DB: PW, PIN: `p${PIN}`, MODE: 'a' } },
    edits: {
      'another variable': (v) => ((v.Variables.MODE = 'b'), v),
      'a variable more': (v) => ((v.Variables.NEW = 'n'), v),
      'a variable more, with the new secret': (v) => ((v.Variables.NEW = secret.pw), v),
    },
  },
  'a list of named items': {
    value: [
      { Name: 'c', Image: 'i', Environment: [{ Name: 'DB', Value: PW }, { Name: 'M', Value: 'a' }] },
    ],
    edits: {
      'another member': (v) => ((v[0].Image = 'j'), v),
      'another variable': (v) => ((v[0].Environment[1].Value = 'b'), v),
      'the variables swapped': (v) => (v[0].Environment.reverse(), v),
      'a variable more': (v) => (v[0].Environment.push({ Name: 'N', Value: 'n' }), v),
    },
  },
  'one text': {
    value: `a ${PW} b`,
    edits: {
      'text beside it': (v) => v.replace('a ', 'c '),
      'the old secret beside the new one': () => `a ${secret.pw} b ${FIRST.pw}`,
    },
  },
};

const templateOf = ([type, key]: readonly [string, string], value: unknown, tag: string) => ({
  Resources: { R: { Type: type, Properties: { [key]: value, Tags: [{ Key: 'k', Value: tag }] } } },
});

let exit: ReturnType<typeof vi.spyOn>;
beforeEach(() => {
  Object.assign(secret, FIRST);
  exit = vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never);
});
afterEach(() => vi.restoreAllMocks());

async function drift(current: UnsentSecretWorld, ...mode: string[]): Promise<string> {
  world.current = current;
  clearRecordedSecretExpressions();
  exit.mockClear();
  const output: string[] = [];
  const write = vi
    .spyOn(process.stdout, 'write')
    .mockImplementation(((chunk: string) => (output.push(String(chunk)), true)) as never);
  const command = createDriftCommand();
  command.exitOverride();
  await command.parseAsync(['unsent-secret', ...mode], { from: 'user' }).catch(() => undefined);
  write.mockRestore();
  return output.join('');
}

/** `clean`, or how drift names the resource. */
async function verdictOf(current: UnsentSecretWorld, key: string): Promise<string> {
  const [report] = [JSON.parse(await drift(current, '--json'))].flat() as [Record<string, Bag[]>];
  const own = report['drifted']?.find(({ logicalId }) => logicalId === 'R');
  const paths = ((own?.['changes'] ?? []) as { path: string }[]).map(({ path }) => path);
  if (paths.some((path) => path.startsWith(key))) return 'drifted';
  const isListed = report['notCompared']?.some(({ logicalId }) => logicalId === 'R') === true;
  return isListed ? 'not compared' : 'clean';
}

const CELLS = Object.entries(SHAPES).flatMap(([shape, { edits }]) =>
  ['none', ...Object.keys(edits)].flatMap((edit) =>
    ['unchanged', 'rotated'].map((rotation) => [shape, edit, rotation] as const)
  )
);
const resolved = (value: unknown): unknown =>
  JSON.parse(JSON.stringify(value).replaceAll(PW, secret.pw).replaceAll(PIN, secret.pin));

async function tagUpdate(
  [shape, edit, rotation]: (typeof CELLS)[number],
  hasBaseline: boolean,
  target: readonly [string, string] = DOCUMENT,
  reportsLeftOut = true
) {
  const { value, edits } = SHAPES[shape]!;
  const current = new UnsentSecretWorld(target[0]);
  current.comparesValues = target !== DOCUMENT;
  current.reportsLeftOut = reportsLeftOut;
  expect(await current.deploy(templateOf(target, value, '1'))).toBeUndefined();
  if (rotation === 'rotated') Object.assign(secret, SECOND);
  if (edit !== 'none') current.live[target[1]] = edits[edit]!(current.live[target[1]]);
  const before = await verdictOf(current, target[1]);
  if (!hasBaseline) delete current.state.resources['R']!.observedProperties;
  expect(await current.deploy(templateOf(target, value, '2'))).toBeUndefined();
  return { current, value, key: target[1], before, after: await verdictOf(current, target[1]) };
}

const textsOf = (value: unknown): unknown[] =>
  value !== null && typeof value === 'object' ? Object.values(value).flatMap(textsOf) : [value];

const shownIn = (value: unknown): string[] =>
  [FIRST, SECOND]
    .flatMap((values) => Object.values(values))
    .filter((text) => JSON.stringify(value).includes(text));

describe('a property the update left out, with an earlier baseline', () => {
  it.each(CELLS)('%s, changed outside: %s, the secret %s', async (...cell) => {
    const { current, value, key, before, after } = await tagUpdate(cell, true);
    expect(current.sent).toEqual([['Tags']]);
    expect(shownIn(current.saved)).toEqual([]);
    if (cell[1] !== 'none') expect(before).not.toBe('clean');
    expect(after).toBe(before);
    if (after !== 'drifted') return;
    await drift(current, '--revert', '--yes');
    expect(current.live[key]).toEqual(resolved(value));
    expect(shownIn(current.saved)).toEqual([]);
    expect(await verdictOf(current, key)).toBe('clean');
  });
});

describe('a property the update left out, without an earlier baseline', () => {
  it.each(CELLS)('%s, changed outside: %s, the secret %s', async (...cell) => {
    const { current, value, key, after } = await tagUpdate(cell, false);
    expect(current.sent).toEqual([['Tags']]);
    expect(shownIn(current.saved)).toEqual([]);
    // Nothing tells such a member from one AWS adds.
    if (/^a (member|variable) more/.test(cell[1]) && !Array.isArray(value)) return;
    if (cell[1] !== 'none') expect(after).not.toBe('clean');
    const held = structuredClone(current.live[key]);
    await drift(current, '--revert', '--yes');
    const now = current.live[key];
    if (JSON.stringify(now) !== JSON.stringify(held)) expect(now).toEqual(resolved(value));
  });
});

/** As on main: each text is known, so the new order becomes the baseline of such a provider. */
const MOVED = [
  'a document: an item more, with the new secret',
  'a document: an item more before it, with the new secret',
  'a document: the items swapped',
  'a list with an item like the secret one: the items swapped',
  'a list with an item that is the secret: the items swapped',
  'a list with an item that is the secret: the public item is the new secret',
  'two items with it: the items swapped',
  'a list of texts and objects: the items swapped',
  'a list of named items: the variables swapped',
];

describe('a property the update left out, where the provider does not say so', () => {
  for (const hasBaseline of [true, false]) {
    it.each(CELLS)(`${hasBaseline ? 'an' : 'no'} earlier baseline: %s, changed outside: %s, the secret %s`, async (...cell) => {
      const { current, value, key, before, after } = await tagUpdate(cell, hasBaseline, DOCUMENT, false);
      expect(current.sent).toEqual([['Tags']]);
      expect(shownIn(current.saved)).toEqual([]);
      if (hasBaseline) expect(after).toBe(MOVED.includes(`${cell[0]}: ${cell[1]}`) && cell[2] === 'unchanged' ? 'clean' : before);
      // What was not compared stays: no text comes back that neither AWS nor the template has.
      const known = [...textsOf(current.live[key]), ...textsOf(resolved(value))];
      await drift(current, '--revert', '--yes');
      expect(textsOf(current.live[key]).filter((text) => !known.includes(text))).toEqual([]);
      // Nothing stays reported but the old secret itself, in a list with an item no revert can send.
      const isLeft = JSON.stringify(current.live[key]).includes(FIRST.pw) && cell[2] === 'rotated';
      if (!isLeft) expect(await verdictOf(current, key)).not.toBe('drifted');
    });
  }
});

describe('a property the update left out, and a rollback of that update', () => {
  it.each(CELLS)('%s, changed outside: %s, the secret %s', async (...cell) => {
    const { value, edits } = SHAPES[cell[0]]!;
    const current = new UnsentSecretWorld(DOCUMENT[0]);
    const withLater = (tag: string) => {
      const { Resources } = templateOf(DOCUMENT, value, tag);
      const Later = { Type: 'AWS::SNS::Topic', Properties: { DisplayName: tag }, DependsOn: 'R' };
      return { Resources: { ...Resources, Later } };
    };
    expect(await current.deploy(withLater('1'))).toBeUndefined();
    if (cell[2] === 'rotated') Object.assign(secret, SECOND);
    if (cell[1] !== 'none') current.live['Content'] = edits[cell[1]]!(current.live['Content']);
    const before = await verdictOf(current, 'Content');
    current.failsLater = true;
    expect(await current.deploy(withLater('2'))).toBeInstanceOf(Error);
    expect(shownIn(current.saved)).toEqual([]);
    const after = await verdictOf(current, 'Content');
    expect(after).toBe(before);
  });
});

describe('a property the provider sends again whole', () => {
  it.each(CELLS)('%s, changed outside: %s, the secret %s', async (...cell) => {
    const target = ['AWS::Lambda::Function', 'Environment'] as const;
    const { current, value, key, after } = await tagUpdate(cell, true, target);
    expect(current.sent).toEqual([['Environment', 'Tags']]);
    expect(current.live[key]).toEqual(resolved(value));
    expect(shownIn(current.saved)).toEqual([]);
    expect(after).toBe('clean');
    expect(current.state.resources['R']!.observedProperties![key]).toEqual(value);
  });

  it.each(CELLS.filter(([, edit]) => edit !== 'none'))(
    'an accepted baseline is not kept: %s, %s, the secret %s',
    async (shape, edit, rotation) => {
      const target = ['AWS::Lambda::Function', 'Environment'] as const;
      const { value, edits } = SHAPES[shape]!;
      const current = new UnsentSecretWorld(target[0]);
      current.comparesValues = true;
      await current.deploy(templateOf(target, value, '1'));
      // As `drift --accept` stores it, where the secret is not among the edits.
      const { observedProperties } = current.state.resources['R']!;
      observedProperties!['Environment'] = edits[edit]!(observedProperties!['Environment']);
      if (JSON.stringify(observedProperties).includes(FIRST.pw)) return;
      if (rotation === 'rotated') Object.assign(secret, SECOND);
      expect(await current.deploy(templateOf(target, value, '2'))).toBeUndefined();
      expect(await verdictOf(current, 'Environment')).toBe('clean');
    }
  );
});
