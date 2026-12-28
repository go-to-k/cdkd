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

import { ARRAY_ELEMENT_FILLED_DEFAULTS } from '../../../src/analyzer/drift-array-element-members.js';
import {
  EMPTY_OMITTED_PATHS,
  FILLED_ON_READ,
  ZERO_OMITTED_PATHS,
} from '../../../src/analyzer/drift-aws-spellings.js';
import { VPN_TUNNEL_DEFAULTS } from '../../../src/analyzer/drift-vpn-tunnels.js';
import { READ_ONLY_ELEMENT_PATHS } from '../../../src/provisioning/read-only-element-paths.generated.js';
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

describe('a member beside the secret that the template does not set, or that `--accept` took', () => {
  const value = { Env: { DB: PW }, Desc: 'd' };
  const BESIDE: Readonly<Record<string, readonly [string, unknown]>> = {
    'a member AWS fills in': ['Added', 'by AWS'],
    'a list AWS fills in': ['Items', ['a', 'b']],
    'an accepted value': ['Desc', 'accepted'],
  };
  const cells = Object.keys(BESIDE).flatMap((name) =>
    [true, false].flatMap((reports) =>
      ['unchanged', 'rotated'].map((rotation) => [name, reports, rotation] as const)
    )
  );
  it.each(cells)('%s, edited by hand: drift says so after a tag-only deploy (left out: %s, secret %s)', async (name, reports, rotation) => {
    const [member, held] = BESIDE[name]!;
    const current = new UnsentSecretWorld(DOCUMENT[0]);
    current.reportsLeftOut = reports;
    await current.deploy(templateOf(DOCUMENT, value, '1'));
    for (const bag of [current.live, current.state.resources['R']!.observedProperties!]) {
      (bag['Content'] as Bag)[member] = structuredClone(held);
    }
    expect(await verdictOf(current, 'Content')).toBe('clean');
    if (rotation === 'rotated') Object.assign(secret, SECOND);
    const untouched = await verdictOf(current, 'Content');
    (current.live['Content'] as Bag)[member] = 'edited by hand';
    expect(await verdictOf(current, 'Content')).toBe('drifted');
    await current.deploy(templateOf(DOCUMENT, value, '2'));
    expect(await verdictOf(current, 'Content')).toBe('drifted');
    expect((current.state.resources['R']!.observedProperties!['Content'] as Bag)[member]).toEqual(held);
    await drift(current, '--revert', '--yes');
    expect((current.live['Content'] as Bag)[member]).toEqual(held);
    expect(shownIn(current.saved)).toEqual([]);
    expect(untouched).toBe(rotation === 'rotated' ? 'drifted' : 'clean');
  });
});

describe('a mask cdkd placed for a value it was not certain of', () => {
  const PLACED: Readonly<Record<string, readonly [unknown, Edit]>> = {
    'a member the template lacks': [{ A: PW }, (v) => ({ ...v, More: 'n' })],
    'a member below one': [{ A: { B: PW } }, (v) => ((v.A.More = 'n'), v)],
    'a key with a dot': [{ A: PW }, (v) => ({ ...v, 'a.b': 'n' })],
    'a list item': [{ L: [`a ${PW}`, 'ls'] }, (v) => (v.L.push('n'), v)],
  };
  it.each(Object.keys(PLACED))('is not compared, with an exit code that says so: %s', async (name) => {
    const [value, edit] = PLACED[name]!;
    const current = new UnsentSecretWorld(DOCUMENT[0]);
    current.reportsLeftOut = name !== 'a list item';
    await current.deploy(templateOf(DOCUMENT, value, '1'));
    current.live['Content'] = edit(current.live['Content']);
    delete current.state.resources['R']!.observedProperties;
    await current.deploy(templateOf(DOCUMENT, value, '2'));
    const record = current.state.resources['R']!;
    expect(JSON.stringify(record.observedProperties)).toContain('"***"');
    expect(record.observedMaskedLeaves).toBeUndefined();
    const report = await drift(current, '--json');
    expect(report).toContain('uncertifiedBaseline');
    expect(report).not.toContain('maskedEcho');
    expect(exit.mock.calls.flat()).toEqual([2]);
    expect(await verdictOf(current, 'Content')).toBe('not compared');
    // A later save keeps the cause.
    await current.deploy(templateOf(DOCUMENT, value, '3'));
    expect(await drift(current, '--json')).toContain('uncertifiedBaseline');
  });

  it('a list an older cdkd left an old value in', async () => {
    const value = [{ N: 'A', V: PW }, { N: 'B', V: 'pub' }];
    const current = new UnsentSecretWorld(DOCUMENT[0]);
    await current.deploy(templateOf(DOCUMENT, value, '1'));
    const swapped = [{ N: 'B', V: 'pub' }, { N: 'A', V: FIRST.pw }];
    current.state.resources['R']!.observedProperties!['Content'] = swapped;
    current.live['Content'] = structuredClone(swapped);
    Object.assign(secret, SECOND);
    current.saved.length = 0;
    await current.deploy(templateOf(DOCUMENT, value, '2'));
    expect(shownIn(current.saved.at(-1))).toEqual([]);
    expect(current.state.resources['R']!.observedProperties!['Content']).toBe('***');
    expect(await drift(current, '--json')).toContain('uncertifiedBaseline');
    expect(exit.mock.calls.flat()).toEqual([2]);
  });


  it('is reported as drift where the template itself spells the mask under a key with a dot', async () => {
    const current = new UnsentSecretWorld(DOCUMENT[0]);
    await current.deploy(templateOf(DOCUMENT, { A: PW, '--app.redaction': '***' }, '1'));
    (current.live['Content'] as Bag)['--app.redaction'] = 'edited';
    expect(await verdictOf(current, 'Content')).toBe('drifted');
  });

  it('is reported as drift where the template itself spells the mask', async () => {
    const current = new UnsentSecretWorld(DOCUMENT[0]);
    await current.deploy(templateOf(DOCUMENT, { A: PW, B: '***' }, '1'));
    (current.live['Content'] as Bag)['B'] = 'edited';
    expect(await verdictOf(current, 'Content')).toBe('drifted');
  });
});

it.each([
  ['read as its item', true, true],
  ['read as its item, with no earlier baseline', true, false],
  ['declared as its item', false, true],
  ['declared as its item, with no earlier baseline', false, false],
])('a list of one secret is not masked by a tag-only deploy: %s', async (_, isDeclaredList, hasBaseline) => {
  const statement = (id: unknown) => [
    { Effect: 'Allow', Condition: { StringEquals: { 'sts:ExternalId': id } } },
    { Effect: 'Deny' },
  ];
  for (const reports of [true, false]) {
    const current = new UnsentSecretWorld(DOCUMENT[0]);
    current.reportsLeftOut = reports;
    current.render = (live) => {
      const [first] = live['Content'] as { Condition: { StringEquals: Bag } }[];
      const id = first!.Condition.StringEquals['sts:ExternalId'];
      return { ...live, Content: statement(Array.isArray(id) ? id[0] : [id]) };
    };
    const value = statement(isDeclaredList ? [PW] : PW);
    await current.deploy(templateOf(DOCUMENT, value, '1'));
    const before = await verdictOf(current, 'Content');
    if (!hasBaseline) delete current.state.resources['R']!.observedProperties;
    await current.deploy(templateOf(DOCUMENT, value, '2'));
    expect(JSON.stringify(current.state.resources['R']!.observedProperties)).not.toContain('***');
    expect(before).toBe('clean');
    // Without one the template's spelling is stored, as for a property without a secret.
    if (hasBaseline) expect(await verdictOf(current, 'Content')).toBe('clean');
  }
});

describe('a property with a secret that AWS keeps after the template drops it (go-to-k/cdkd#9652)', () => {
  const target = ['AWS::MWAA::Environment', 'AirflowConfigurationOptions'] as const;
  const key = target[1];
  const KEPT: Readonly<Record<string, unknown>> = {
    'a map': { A: PW, M: 'x', N: { Deep: `a ${PW}` }, L: [`a ${PW}`, 'y'] },
    'a map of keys with dots': { 'smtp.password': PW, 'core.x': 'x' },
    'a list': [`a ${PW}`, 'x'],
    'a list of objects': [{ Name: 'DB', Value: PW }, { Name: 'M', Value: 'x' }],
  };
  const dropped = (tag: string): unknown => {
    const { Resources } = templateOf(target, undefined, tag);
    delete (Resources.R.Properties as Bag)[key];
    return { Resources };
  };
  const reportOf = async (current: UnsentSecretWorld): Promise<Record<string, Bag[]>> =>
    ([JSON.parse(await drift(current, '--json'))].flat() as Record<string, Bag[]>[])[0]!;
  const isOnlyMasked = async (current: UnsentSecretWorld): Promise<void> => {
    const { drifted, notCompared } = await reportOf(current);
    expect(drifted).toEqual([]);
    expect(notCompared!.map(({ cause }) => cause)).toEqual(['maskedEcho']);
    expect(exit).not.toHaveBeenCalled();
    const record = current.state.resources['R']!;
    expect(record.observedMaskedLeaves).toEqual([[key]]);
    expect(shownIn(current.saved)).toEqual([]);
  };
  const cells = Object.keys(KEPT).flatMap((shape) =>
    ['unchanged', 'rotated'].map((rotation) => [shape, rotation] as const)
  );
  it.each(cells)('%s, the secret %s: not compared, and an edit of another property is drift', async (shape, rotation) => {
    const current = new UnsentSecretWorld(target[0]);
    current.keepsRemoved = true;
    expect(await current.deploy(templateOf(target, KEPT[shape], '1'))).toBeUndefined();
    if (rotation === 'rotated') Object.assign(secret, SECOND);
    expect(await current.deploy(dropped('2'))).toBeUndefined();
    const held = structuredClone(current.live[key]);
    expect(held).toBeDefined();
    await isOnlyMasked(current);
    for (const mode of ['--revert', '--accept']) {
      current.live['Tags'] = [{ Key: 'k', Value: 'edited' }];
      const { drifted } = await reportOf(current);
      expect((drifted![0]!['changes'] as { path: string }[]).map(({ path }) => path)).toEqual(['Tags']);
      expect(exit.mock.calls.flat()).toEqual([1]);
      const update = vi.spyOn(current.provider, 'update');
      await drift(current, mode, '--yes');
      // A provider may clear a key that only the previous bag holds.
      const bags = update.mock.calls.flatMap(([, , , next, previous]) => [next[key], previous[key]]);
      expect(bags).toEqual(mode === '--revert' ? [held, held] : []);
      update.mockRestore();
      expect(current.live).toEqual({
        [key]: held,
        Tags: [{ Key: 'k', Value: mode === '--revert' ? '2' : 'edited' }],
      });
      await isOnlyMasked(current);
    }
    expect(await current.deploy(dropped('3'))).toBeUndefined();
    expect(current.live[key]).toEqual(held);
    await isOnlyMasked(current);
  });

  const LISTED: Readonly<Record<string, readonly [unknown, (live: never) => unknown[]]>> = {
    'a list in a map': [{ Audience: [`a ${PW}`, 'x'], Issuer: 'i' }, (live: Bag) => live['Audience'] as unknown[]],
    'a list of objects in a map': [{ L: [{ V: PW }, { V: 'x' }], M: 'x' }, (live: Bag) => live['L'] as unknown[]],
    'a list in an item': [{ L: [{ V: [PW, 'x'] }] }, (live: { L: { V: unknown[] }[] }) => live.L[0]!.V],
    'the property itself, a list': [[`a ${PW}`, 'x'], (live: unknown[]) => live],
  };
  it.each(
    Object.keys(LISTED).flatMap((shape) => (['more', 'less'] as const).map((edit) => [shape, edit] as const))
  )('%s with one item %s is drift, and no secret is shown or lost', async (shape, edit) => {
    const [value, listOf] = LISTED[shape]!;
    const current = new UnsentSecretWorld(target[0]);
    current.keepsRemoved = true;
    await current.deploy(templateOf(target, value, '1'));
    await current.deploy(dropped('2'));
    await isOnlyMasked(current);
    const list = listOf(current.live[key] as never);
    if (edit === 'more') list.push(structuredClone(list[1]));
    else list.pop();
    const edited = structuredClone(current.live[key]);
    const { drifted } = await reportOf(current);
    expect(drifted).toHaveLength(1);
    expect(exit.mock.calls.flat()).toEqual([1]);
    for (const mode of ['--revert', '--accept']) {
      await drift(current, mode, '--yes');
      expect(current.live[key]).toEqual(edited);
      expect(shownIn(current.saved)).toEqual([]);
      expect(current.state.resources['R']!.observedMaskedLeaves).toEqual([[key]]);
    }
    exit.mockClear();
    expect(await current.deploy(dropped('3'))).toBeUndefined();
    expect(current.live[key]).toEqual(edited);
    await isOnlyMasked(current);
  });

  /** `value` at `path`, beside a secret. */
  const beside = (path: readonly string[], value: unknown): unknown => {
    const [head, ...rest] = path;
    if (head === undefined) return value;
    if (head === '*') return [beside(rest, value)];
    return { [head]: beside(rest, value), ...(rest.length === 0 && { Zz: `a ${PW}` }) };
  };
  const PLACES: (readonly [string, readonly string[], unknown])[] = [
    ...Object.entries(ARRAY_ELEMENT_FILLED_DEFAULTS).flatMap(([type, rows]) =>
      rows.flatMap(({ path, values }) => (values ?? []).map((value) => [type, path, value] as const))
    ),
    ...Object.entries(FILLED_ON_READ).flatMap(([type, rows]) =>
      rows.flatMap(({ path, members }) =>
        Object.keys(members).map((member) => [type, [...path, member], 'v'] as const)
      )
    ),
    ...Object.entries(EMPTY_OMITTED_PATHS).flatMap(([type, paths]) =>
      paths.map((path) => [type, path, {}] as const)
    ),
    ...Object.entries(ZERO_OMITTED_PATHS).flatMap(([type, paths]) =>
      paths.map((path) => [type, path, 0] as const)
    ),
    ...[...READ_ONLY_ELEMENT_PATHS].flatMap(([type, paths]) =>
      paths.map((path) => [type, path, 'v'] as const)
    ),
    ...Object.entries(VPN_TUNNEL_DEFAULTS).map(
      ([option, value]) =>
        ['AWS::EC2::VPNConnection', ['VpnTunnelOptionsSpecifications', '*', option], value] as const
    ),
  ].filter(([, path]) => path.length > 1 && path[0] !== 'Tags');
  const keptAndDrifted = async (
    type: string,
    kept: string,
    value: unknown,
    set: (current: UnsentSecretWorld) => void = () => undefined,
    route: 'sdk' | 'cc-api' = 'sdk'
  ): Promise<{ verdict: string; current: UnsentSecretWorld }> => {
    const current = new UnsentSecretWorld(type, route);
    current.keepsRemoved = true;
    set(current);
    const at = [type, kept] as const;
    await current.deploy(templateOf(at, value, '1'));
    // The SDK route does not send every property, and records only what it sent.
    if (route === 'sdk' && current.state.resources['R']?.properties[kept] === undefined) {
      return await keptAndDrifted(type, kept, value, set, 'cc-api');
    }
    const { Resources } = templateOf(at, undefined, '2');
    delete (Resources.R.Properties as Bag)[kept];
    const refused = await current.deploy({ Resources });
    // The drop of a create-only property replaces the resource, or is refused.
    if (refused !== undefined || current.live[kept] === undefined) return { verdict: 'replaced', current };
    expect(current.state.resources['R']!.observedMaskedLeaves).toEqual([[kept]]);
    const { drifted, notCompared } = await reportOf(current);
    const verdict = JSON.stringify([
      drifted!.flatMap(({ changes }) => (changes as { path: string }[]).map(({ path }) => path)),
      notCompared!.map(({ cause }) => cause),
    ]);
    return { verdict, current };
  };
  const UNCHANGED = '[[],["maskedEcho"]]';

  it('an unchanged value is not drift where a step before the comparison drops a member', async () => {
    const wrong: string[] = [];
    let notCompared = 0;
    for (const [type, path, value] of PLACES) {
      const kept = path[0]!;
      const { verdict } = await keptAndDrifted(type, kept, (beside(path, value) as Bag)[kept]);
      if (verdict === UNCHANGED) notCompared++;
      // A property the type never compares when undeclared has no cause.
      else if (verdict !== 'replaced' && verdict !== '[[],[]]') wrong.push(`${type} ${path.join('.')}: ${verdict}`);
    }
    expect(notCompared).toBeGreaterThan(200);
    expect(wrong).toEqual([]);
  });

  const withHook = (name: string, hook: unknown) => (current: UnsentSecretWorld) =>
    void Object.assign(current.provider, { [name]: hook });
  const without = (node: unknown): unknown =>
    Array.isArray(node)
      ? node.map(without)
      : node !== null && typeof node === 'object'
        ? Object.fromEntries(
            Object.entries(node).flatMap(([k, v]) => (v === 'by default' ? [] : [[k, without(v)]]))
          )
        : node;
  const FILLED = { P: 'by default', V: PW };
  const STEPS: Readonly<Record<string, readonly [string, string, unknown, ((c: UnsentSecretWorld) => void)?]>> = {
    ...Object.fromEntries(
      [
        ['canonicalizeDriftProperties', (_type: string, bag: Bag) => without(bag)],
        [
          'canonicalizeDriftPair',
          async (_type: string, baseline: Bag, aws: Bag) => ({ baseline, aws: without(aws) }),
        ],
        ['spellUnsetAsBaseline', (_type: string, _baseline: Bag, aws: Bag) => without(aws)],
      ].flatMap(([name, hook]) => [
        [`${name as string}, a map`, [...target, { M: FILLED, ...FILLED }, withHook(name as string, hook)]],
        [`${name as string}, a list`, [...target, [FILLED, FILLED], withHook(name as string, hook)]],
      ])
    ),
    'a derived default in a list item': [
      'AWS::ElasticLoadBalancingV2::Listener',
      'DefaultActions',
      [
        {
          Type: 'forward',
          TargetGroupArn: 'arn:t',
          ForwardConfig: {
            TargetGroups: [{ TargetGroupArn: 'arn:t', Weight: 1 }],
            TargetGroupStickinessConfig: { Enabled: false },
          },
          Zz: PW,
        },
      ],
    ],
    'an echo beside its source': [
      'AWS::SecretsManager::RotationSchedule',
      'RotationRules',
      { ScheduleExpression: 'rate(4 days)', AutomaticallyAfterDays: 4, Duration: PW },
    ],
    'a map AWS keys again': [
      'AWS::Cognito::IdentityPoolRoleAttachment',
      'RoleMappings',
      { a: { IdentityProvider: 'graph.facebook.com', Type: PW }, b: { IdentityProvider: 'x', Type: 'Token' } },
    ],
    'a security group rule': [
      'AWS::EC2::SecurityGroup',
      'SecurityGroupIngress',
      [{ IpProtocol: 'ICMPV6', FromPort: -1, ToPort: -1, CidrIp: '10.0.0.0/8', Description: PW }],
    ],
    'list elements a service fills in': [
      'AWS::GuardDuty::Detector',
      'Features',
      [
        { Name: 'EBS_MALWARE_PROTECTION', Status: 'ENABLED' },
        { Name: 'RDS_LOGIN_EVENTS', Status: PW },
      ],
    ],
    'a policy document as text': [
      'AWS::MWAA::Environment',
      'PolicyDocument',
      JSON.stringify({ Version: '2012-10-17', Statement: [{ Sid: PW, Action: ['a:B'] }] }),
    ],
    'a policy document': [
      'AWS::MWAA::Environment',
      'PolicyDocument',
      { Version: '2012-10-17', Statement: [{ Sid: PW, Effect: 'Allow', Action: ['s3:Get'], Principal: '*' }] },
    ],
  };
  it.each(Object.keys(STEPS))('%s: an unchanged value is not drift', async (step) => {
    const [type, kept, value, set] = STEPS[step]!;
    expect((await keptAndDrifted(type, kept, value, set)).verdict).toBe(UNCHANGED);
  });

  it('CodeBuild SecondaryArtifacts: not drift in another order, drift with one member or item more', async () => {
    const { verdict, current } = await keptAndDrifted('AWS::CodeBuild::Project', 'SecondaryArtifacts', [
      { ArtifactIdentifier: 'a', Name: PW, Packaging: 'NONE' },
      { ArtifactIdentifier: 'b', Name: 'n', Packaging: 'ZIP', Path: 'p' },
      { ArtifactIdentifier: 'c', Name: 'm' },
    ]);
    expect(verdict).toBe(UNCHANGED);
    const live = current.live['SecondaryArtifacts'] as Bag[];
    const pathsOf = async (list: Bag[]): Promise<unknown> => {
      current.live['SecondaryArtifacts'] = list;
      return (await reportOf(current))['drifted']!.length;
    };
    expect(await pathsOf([...live].reverse())).toBe(0);
    expect(await pathsOf([{ ...live[0], Path: 'edited' }, live[1]!, live[2]!])).toBe(1);
    expect(await pathsOf([...live, live[2]!])).toBe(1);
    expect(await pathsOf(live.slice(1))).toBe(1);
  });

  it('a masked member covers what is below it, and no other member', async () => {
    const current = new UnsentSecretWorld(target[0]);
    await current.deploy(dropped('1'));
    current.live['Echo'] = { A: { x: 'v', 'y.z': 'v' }, AB: 'v', 'A.B': 'v', C: 'edited' };
    Object.assign(current.state.resources['R']!, {
      observedMaskedLeaves: [['Echo', 'A']],
      observedProperties: {
        ...current.state.resources['R']!.observedProperties,
        Echo: { A: { x: '***', 'y.z': '***' }, AB: '***', 'A.B': '***', C: 'c' },
      },
    });
    const { drifted } = await reportOf(current);
    const paths = (drifted![0]!['changes'] as { path: string }[]).map(({ path }) => path);
    expect(paths.sort()).toEqual(['Echo.A.B', 'Echo.AB', 'Echo.C']);
  });

  it('a public value recorded beside a mask in a list item is still compared', async () => {
    const current = new UnsentSecretWorld(target[0]);
    await current.deploy(dropped('1'));
    current.live['Echo'] = { L: [{ K: 'v', P: 'p' }] };
    Object.assign(current.state.resources['R']!, {
      observedMaskedLeaves: [['Echo']],
      observedProperties: {
        ...current.state.resources['R']!.observedProperties,
        Echo: { L: [{ K: '***', P: 'p' }] },
      },
    });
    expect((await reportOf(current))['drifted']).toHaveLength(0);
    current.live['Echo'] = { L: [{ K: 'v', P: 'edited' }] };
    expect((await reportOf(current))['drifted']).toHaveLength(1);
  });

  it('a public value below a masked member that changed is drift', async () => {
    const current = new UnsentSecretWorld(target[0]);
    await current.deploy(dropped('1'));
    current.live['Echo'] = { A: { x: 'edited' } };
    Object.assign(current.state.resources['R']!, {
      observedMaskedLeaves: [['Echo', 'A']],
      observedProperties: { ...current.state.resources['R']!.observedProperties, Echo: { A: { x: 'v' } } },
    });
    expect((await reportOf(current))['drifted']).toHaveLength(1);
  });
});

describe('AWS returns the secret again under a member the template lacks', () => {
  const key = DOCUMENT[1];
  const ECHOES: Readonly<Record<string, string>> = {
    whole: PW,
    embedded: `app --db ${PW}@h`,
    'a short secret': `p${PIN}`,
    'two secrets': `a:${PW} b:${PIN}`,
  };
  const PLACES: Readonly<Record<string, (text: string) => unknown>> = {
    'a member': (text) => ({ Echo: text }),
    'a deeper member': (text) => ({ Echo: { In: { Deep: text } } }),
    'a list': (text) => ({ Echo: [text, text] }),
  };
  const LATER = {
    'a tag': (value: unknown, tag: string) => templateOf(DOCUMENT, value, tag),
    'another resource': (value: unknown, tag: string) => {
      const { Resources } = templateOf(DOCUMENT, value, '1');
      return { Resources: { ...Resources, Later: { Type: 'AWS::SNS::Topic', Properties: { DisplayName: tag } } } };
    },
  };
  const echoed = async (
    [form, place, later, provider, baseline]: readonly string[],
    text: (form: string) => string,
    between: () => void = () => undefined
  ) => {
    const current = new UnsentSecretWorld(DOCUMENT[0]);
    current.reportsLeftOut = provider === 'reports';
    const value = { Label: 'l', Secret: ECHOES[form!]! };
    const next = LATER[later as keyof typeof LATER];
    expect(await current.deploy(next(value, '1'))).toBeUndefined();
    between();
    const echo = PLACES[place!]!(text(ECHOES[form!]!));
    current.render = (live) => ({ ...live, [key]: { ...(live[key] as Bag), ...structuredClone(echo as Bag) } });
    if (baseline === 'none') delete current.state.resources['R']!.observedProperties;
    const verdicts: string[] = [];
    for (const tag of ['2', '3']) {
      expect(await current.deploy(next(value, tag))).toBeUndefined();
      verdicts.push(await verdictOf(current, key));
      expect(shownIn(current.saved)).toEqual([]);
    }
    return { verdicts, current, echo, value };
  };
  const cells = Object.keys(ECHOES).flatMap((form) =>
    Object.keys(PLACES).flatMap((place) =>
      Object.keys(LATER).flatMap((later) => ['reports', 'silent'].map((p) => [form, place, later, p] as const))
    )
  );

  it.each(cells)('%s, in %s, a deploy that changes %s, a provider that is %s, no baseline: clean, or masked where no reference stands', async (...cell) => {
    const { verdicts, current, value } = await echoed([...cell, 'none'], (text) => resolved(text) as string);
    // Redaction leaves a secret of 3 characters inside a text, so no reference proves it the current one.
    const isShort = value.Secret.includes(PIN);
    expect(verdicts).toEqual(Array(2).fill(isShort ? 'not compared' : 'clean'));
    const { observedProperties, observedMaskedLeaves } = current.state.resources['R']!;
    const stored = isShort ? '***' : value.Secret;
    expect(observedProperties![key]).toEqual({ ...value, ...(PLACES[cell[1]]!(stored) as Bag) });
    if (!isShort) expect(observedMaskedLeaves).toBeUndefined();
  });

  it.each(cells)('%s, in %s, a deploy that changes %s, a provider that is %s: a baseline keeps its verdict', async (...cell) => {
    const { verdicts } = await echoed([...cell, 'kept'], (text) => resolved(text) as string);
    const before = verdicts[0]!;
    expect(verdicts).toEqual([before, before]);
    expect(before).not.toBe('not compared');
  });

  it.each(cells)('%s, in %s, a deploy that changes %s, a provider that is %s, rotated: the old secret is not stored', async (...cell) => {
    for (const baseline of ['none', 'kept']) {
      Object.assign(secret, FIRST);
      const old = resolved(ECHOES[cell[0]]) as string;
      const { verdicts, current } = await echoed([...cell, baseline], () => old, () => void Object.assign(secret, SECOND));
      expect(shownIn(current.state)).toEqual([]);
      expect(verdicts).not.toContain('clean');
    }
  });

  it.each(cells)('%s, in %s, a deploy that changes %s, a provider that is %s: a text the template lacks stays unknown', async (...cell) => {
    for (const other of [(text: string) => `other ${text}`, () => 'public', () => 'l']) {
      const { verdicts, current } = await echoed([...cell, 'none'], (text) => other(resolved(text) as string));
      expect(verdicts).toEqual(['not compared', 'not compared']);
      expect(JSON.stringify(current.state.resources['R']!.observedProperties![key])).toContain('***');
    }
  });

  it.each(Object.keys(PLACES))('in %s, a failed deploy that is rolled back, no baseline: clean', async (place) => {
    const current = new UnsentSecretWorld(DOCUMENT[0]);
    const value = { Label: 'l', Secret: PW };
    const next = (tag: string) => {
      const { Resources } = templateOf(DOCUMENT, value, tag);
      const Later = { Type: 'AWS::SNS::Topic', Properties: { DisplayName: tag }, DependsOn: 'R' };
      return { Resources: { ...Resources, Later } };
    };
    expect(await current.deploy(next('1'))).toBeUndefined();
    const echo = PLACES[place]!(secret.pw) as Bag;
    current.render = (live) => ({ ...live, [key]: { ...(live[key] as Bag), ...structuredClone(echo) } });
    delete current.state.resources['R']!.observedProperties;
    current.failsLater = true;
    expect(await current.deploy(next('2'))).toBeInstanceOf(Error);
    expect(shownIn(current.saved)).toEqual([]);
    expect(await verdictOf(current, key)).toBe('clean');
  });

  it('the secret in the place of a public text is not taken for it', async () => {
    const current = new UnsentSecretWorld(DOCUMENT[0]);
    const value = { A: PW, B: 'plain' };
    await current.deploy(templateOf(DOCUMENT, value, '1'));
    current.live[key] = { A: secret.pw, B: secret.pw };
    delete current.state.resources['R']!.observedProperties;
    await current.deploy(templateOf(DOCUMENT, value, '2'));
    expect(await verdictOf(current, key)).not.toBe('clean');
  });

  it('a declared text in the place of another secret is not taken for it', async () => {
    const current = new UnsentSecretWorld(DOCUMENT[0]);
    const value = { A: PW, B: `p${PIN}` };
    await current.deploy(templateOf(DOCUMENT, value, '1'));
    current.live[key] = { A: secret.pw, B: secret.pw };
    delete current.state.resources['R']!.observedProperties;
    await current.deploy(templateOf(DOCUMENT, value, '2'));
    expect(current.state.resources['R']!.observedProperties![key]).toEqual(value);
    expect(await verdictOf(current, key)).toBe('drifted');
  });
});

describe('the template changes a secret to a public text, and the read after the write is late', () => {
  const tag = (Value: string, Key = 'db') => ({ Key, Value });
  const CHANGES: Readonly<Record<string, readonly [string, string, unknown, unknown]>> = {
    'a tag': ['AWS::SQS::Queue', 'Tags', [tag('a', 'x'), tag(PW)], [tag('a', 'x'), tag('fixed')]],
    'a text in a tag': ['AWS::SQS::Queue', 'Tags', [tag(`p ${PW}`)], [tag('p fixed')]],
    'a tag beside another secret': ['AWS::SQS::Queue', 'Tags', [tag(PIN, 'pin'), tag(PW)], [tag(PIN, 'pin'), tag('fixed')]],
    'a tag that is dropped': ['AWS::SQS::Queue', 'Tags', [tag('a', 'x'), tag(PW)], [tag('a', 'x')]],
    'a member': ['AWS::SSM::Document', 'Content', { A: PW, B: 'x' }, { A: 'fixed', B: 'x' }],
    'a member that is dropped': ['AWS::SSM::Document', 'Content', { A: PW, B: 'x' }, { B: 'x' }],
    'a list item': ['AWS::SSM::Document', 'Content', { L: ['x', PW] }, { L: ['x', 'fixed'] }],
    'a list item that is dropped': ['AWS::SSM::Document', 'Content', { L: ['x', PW] }, { L: ['x'] }],
    'the whole property': ['AWS::SSM::Document', 'Content', PW, 'fixed'],
    'a member that becomes a map': ['AWS::SSM::Document', 'Content', { A: PW }, { A: { C: 'fixed' } }],
    'a map that becomes a text': ['AWS::SSM::Document', 'Content', { A: { C: PW } }, { A: 'fixed' }],
  };
  const MASKED = ['a member that is dropped', 'a map that becomes a text'];
  it.each(Object.keys(CHANGES))('%s', async (change) => {
    const [type, name, before, after] = CHANGES[change]!;
    const extra = type === 'AWS::SSM::Document' ? { UpdateMethod: 'NewVersion' } : {};
    const template = (value: unknown, text: string) => ({
      Resources: { R: { Type: type, Properties: { [name]: value, ...extra, Note: text } } },
    });
    for (const isLate of [true, false]) {
      const current = new UnsentSecretWorld(type);
      expect(await current.deploy(template(before, '1'))).toBeUndefined();
      const old = structuredClone(current.live[name]);
      if (isLate) current.render = (live) => ({ ...live, [name]: structuredClone(old) });
      expect(await current.deploy(template(after, '1'))).toBeUndefined();
      current.render = (live) => live;
      const first = await verdictOf(current, name);
      expect(await current.deploy(template(after, '2'))).toBeUndefined();
      const second = await verdictOf(current, name);
      expect(shownIn(current.saved)).toEqual([]);
      // Nothing says what stands where the template has nothing any more, so a mask waits there.
      const isMasked = isLate && MASKED.includes(change);
      expect([first, second]).toEqual([isMasked ? 'drifted' : 'clean', 'clean']);
    }
  });

  it.each(['a tag', 'a member', 'a list item'])('%s, on the way back of a failed deploy', async (change) => {
    const [type, name, before, after] = CHANGES[change]!;
    const extra = type === 'AWS::SSM::Document' ? { UpdateMethod: 'NewVersion' } : {};
    const template = (value: unknown, text: string) => ({
      Resources: {
        R: { Type: type, Properties: { [name]: value, ...extra } },
        Later: { Type: 'AWS::SNS::Topic', Properties: { DisplayName: text }, DependsOn: 'R' },
      },
    });
    const current = new UnsentSecretWorld(type);
    expect(await current.deploy(template(after, '1'))).toBeUndefined();
    current.failsLater = true;
    let reads = 0;
    let old: unknown;
    current.render = (live) => {
      old = live[name] !== undefined && JSON.stringify(live[name]).includes(secret.pw) ? live[name] : old;
      return ++reads > 1 && old !== undefined ? { ...live, [name]: structuredClone(old) } : live;
    };
    expect(await current.deploy(template(before, '2'))).toBeInstanceOf(Error);
    expect(shownIn(current.saved)).toEqual([]);
    current.render = (live) => live;
    expect(await verdictOf(current, name)).toBe('clean');
  });
});
