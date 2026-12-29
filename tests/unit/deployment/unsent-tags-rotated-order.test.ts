/**
 * go-to-k/cdkd#9634 with go-to-k/cdkd#9626: whatever the order of the tags in the template and in
 * AWS's answer, and also where that answer still has the secret of before the rotation, what drift
 * reports after the write can be cleared, and no secret is stored.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';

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
import { EARLIER, FIRST, HANDS, PW, SECOND, SHAPES, TagWorld } from './_rotated-tags-world.js';
import { type Bag, UnsentSecretWorld } from './_unsent-secret-harness-9626.js';

let exit: ReturnType<typeof vi.spyOn>;
beforeEach(() => {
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


const ORDERS = {
  'the template order': {},
  'the template reversed': { isReversed: true },
  'another order in AWS': { isAnsweredReversed: true },
};
const CHANGES = { changed: 'blue', dropped: undefined };
const ROUTES = {
  'a deploy': async (world: TagWorld, color: string | undefined) =>
    expect(await world.deploy(world.template(color))).toBeUndefined(),
  'a deploy after one that did not finish': async (world: TagWorld, color: string | undefined) => {
    world.failsLater = true;
    expect(await world.deploy(world.template('green'), { noRollback: true })).toBeInstanceOf(Error);
    Object.assign(world, { failsLater: false, readsJournal: true });
    expect(await world.deploy(world.template(color))).toBeUndefined();
  },
  'a rollback': async (world: TagWorld, color: string | undefined) => {
    world.failsLater = true;
    expect(await world.deploy(world.template(color))).toBeInstanceOf(Error);
    world.failsLater = false;
  },
};
type Route = keyof typeof ROUTES;

interface Cell {
  shape: string;
  order: keyof typeof ORDERS;
  route: Route;
  change: keyof typeof CHANGES;
  isStale: boolean;
}
async function written(cell: Cell, earlier: string, hand: string): Promise<TagWorld> {
  secret.pw = FIRST;
  const world = Object.assign(new TagWorld(SHAPES[cell.shape]!), ORDERS[cell.order]);
  expect(await world.deploy(world.template('red'))).toBeUndefined();
  EARLIER[earlier]!(world);
  world.edit(HANDS[hand]!);
  secret.pw = SECOND;
  world.isStale = cell.isStale;
  await ROUTES[cell.route](world, CHANGES[cell.change]);
  world.isStale = false;
  return world;
}
const hasNoSecret = (world: TagWorld): boolean =>
  [FIRST, SECOND].every((text) => !JSON.stringify([world.saved, world.journaled]).includes(text));

const CELLS = Object.keys(SHAPES).flatMap((shape) =>
  (Object.keys(ORDERS) as Cell['order'][]).flatMap((order) =>
    (Object.keys(ROUTES) as Route[]).flatMap((route) =>
      (Object.keys(CHANGES) as Cell['change'][]).flatMap((change) =>
        [false, true].map((isStale): Cell => ({ shape, order, route, change, isStale }))
      )
    )
  )
);

/** Whether one of the two modes of `cdkd drift` leaves nothing to report. */
async function isCleared(make: () => Promise<TagWorld>, key: string): Promise<boolean> {
  for (const mode of ['--accept', '--revert']) {
    const world = await make();
    await drift(world, mode, '--yes');
    expect(hasNoSecret(world)).toBe(true);
    if ((await verdictOf(world, key)) === 'clean') return true;
  }
  return false;
}

describe.each(CELLS)('$shape, $order, $route, a tag $change, read before the rotation shows: $isStale', (cell) => {
  it.each(Object.keys(EARLIER))('the earlier baseline %s', async (earlier) => {
    const { key } = SHAPES[cell.shape]!;
    for (const hand of Object.keys(HANDS)) {
      const make = () => written(cell, earlier, hand);
      const deployed = async (): Promise<TagWorld> => {
        const world = await make();
        expect(await world.deploy(world.template('last'))).toBeUndefined();
        return world;
      };
      const world = await make();
      expect(hasNoSecret(world)).toBe(true);
      const verdict = await verdictOf(world, key);
      const isEdited = hand !== 'left alone';
      if (cell.route === 'a rollback' && earlier.includes('mask')) {
        // The baseline stays as it was, so the next deploy says what is still changed.
        expect(verdict, hand).not.toBe('clean');
        expect(await verdictOf(await deployed(), key), hand).toBe(isEdited ? 'drifted' : 'clean');
        if (isEdited) expect(await isCleared(deployed, key), hand).toBe(true);
      } else if (isEdited) {
        expect(verdict, hand).toBe('drifted');
        expect(await isCleared(make, key), hand).toBe(true);
      } else if (cell.shape === 'the list of a replica' && cell.change === 'dropped') {
        // As without these rules: redaction pairs a nested list by position, and masks one AWS moved.
        expect(verdict, hand).not.toBe('drifted');
      } else {
        expect(verdict, hand).toBe('clean');
      }
    }
  });
});

describe('an accepted value beside a secret, or beside a text with a mask in it', () => {
  const BESIDE = {
    'a secret': {},
    'a secret, rotated': { isRotated: true },
    'a public text': { token: 'logs-***' },
  };
  const VPC = { ...SHAPES['a list']!, type: 'AWS::EC2::VPC' };
  const ROWS = Object.entries({ ...SHAPES, 'the list of a VPC': VPC }).flatMap(([name, shape]) =>
    Object.entries(BESIDE).flatMap(([beside, how]) =>
      ['edited', 'removed'].flatMap((hand) =>
        (Object.keys(ROUTES) as Route[]).map((route) => ({ name, shape, beside, how, hand, route }))
      )
    )
  );

  it.each(ROWS)('$name, beside $beside, $hand by hand, $route', async ({ shape, how, hand, route }) => {
    const { isRotated, token }: { isRotated?: boolean; token?: string } = how;
    const make = async (): Promise<TagWorld> => {
      secret.pw = FIRST;
      const world = Object.assign(new TagWorld(shape), { ...(token !== undefined && { token }) });
      expect(await world.deploy(world.template('red'))).toBeUndefined();
      world.edit((live) => void (live['team'] = 'accepted'));
      // `--accept` takes no list with a secret in it; `state refresh-observed` stores one like this.
      world.baseline[shape.key] = shape.hold({ ...world.stored, team: 'accepted' });
      expect(await verdictOf(world, shape.key)).toBe('clean');
      world.edit(HANDS[hand]!);
      if (isRotated) secret.pw = SECOND;
      await ROUTES[route](world, 'blue');
      return world;
    };
    const world = await make();
    expect(world.stored['team']).toBe('core');
    expect(await verdictOf(world, shape.key)).toBe('drifted');
    expect(hasNoSecret(world)).toBe(true);
    expect(await isCleared(make, shape.key)).toBe(true);
  });
});

/** `u` is no tag of the template: AWS, or someone, copied the secret into it. */
describe.each(Object.keys(SHAPES))('%s: a stored tag that holds the secret of before the rotation', (shape) => {
  const { key } = SHAPES[shape]!;
  const holding = async (tag: string, hasSecret = true): Promise<TagWorld> => {
    secret.pw = FIRST;
    const world = Object.assign(new TagWorld(SHAPES[shape]!), { hasSecret });
    expect(await world.deploy(world.template('red'))).toBeUndefined();
    secret.pw = SECOND;
    world.edit((live) => void (live[tag] = FIRST));
    const plain = structuredClone(world.stored);
    world.baseline[key] = SHAPES[shape]!.hold({ ...plain, [tag]: FIRST });
    return world;
  };
  const HAND_EDITS: Record<string, (tag: string) => (live: Record<string, unknown>) => void> = {
    'set to another value': (tag) => (live) => void (live[tag] = 'clean'),
    removed: (tag) => (live) => void delete live[tag],
  };

  describe.each(Object.keys(ROUTES) as Route[])('%s', (route) => {
    for (const tag of ['u', 'team']) {
      it.each(Object.keys(HAND_EDITS))(`${tag}, %s by hand: it comes back nowhere`, async (hand) => {
        const world = await holding(tag);
        world.edit(HAND_EDITS[hand]!(tag));
        const held = structuredClone(world.liveTags[tag]);
        // A rollback sends no such property as the template has it, and masks what it cannot place.
        const isMasked = route === 'a rollback' && tag === 'u' && held !== undefined;
        const color = route === 'a rollback' ? 'red' : 'blue';
        await ROUTES[route](world, 'blue');
        // The template's value of a tag it has, else what AWS holds.
        const stored = {
          ...{ color, team: 'core', token: `a ${PW}` },
          ...(tag !== 'team' && held !== undefined && { [tag]: isMasked ? '***' : held }),
        };
        expect(world.stored).toEqual(stored);
        const settled = isMasked ? 'not compared' : 'clean';
        expect(await verdictOf(world, key)).toBe(tag === 'team' ? 'drifted' : settled);
        // What a deploy that fails journals is the record as it was, whatever that holds.
        if (route === 'a deploy') expect(world.journaled).toEqual([]);

        world.plans.length = 0;
        world.edit((live) => void (live['color'] = 'hand'));
        await drift(world, '--revert', '--yes');
        const sent = JSON.stringify(world.plans);
        for (const text of ['***', FIRST]) expect(sent).not.toContain(text);
        expect(world.liveTags[tag]).toEqual(tag === 'team' ? 'core' : held);
        expect(world.stored).toEqual(stored);
        // No revert sends a list of replicas with a mask in it, so the edited color stays.
        const isHeldBack = isMasked && shape === 'the list of a replica';
        expect(await verdictOf(world, key)).toBe(isHeldBack ? 'drifted' : settled);
        expect(await world.deploy(world.template('last'))).toBeUndefined();
        expect(await verdictOf(world, key)).toBe('clean');
        expect(JSON.stringify(world.state)).not.toContain(FIRST);
      });

      it.each(Object.keys(HAND_EDITS))(`${tag}, %s by hand, with no secret beside it: reported, and put back`, async (hand) => {
        const world = await holding(tag, false);
        world.edit(HAND_EDITS[hand]!(tag));
        await ROUTES[route](world, 'blue');
        expect(world.stored[tag]).toBe(FIRST);
        expect(await verdictOf(world, key)).toBe('drifted');
        // `--revert` adds no tag to a list that the template does not have.
        if (tag === 'u' && hand === 'removed' && shape !== 'a map') return;
        await drift(world, '--revert', '--yes');
        expect(world.liveTags[tag]).toBe(FIRST);
        expect(await verdictOf(world, key)).toBe('clean');
      });

      it(`${tag}, left alone: stays as it was`, async () => {
        const world = await holding(tag);
        await ROUTES['a deploy'](world, 'blue');
        expect(world.stored[tag]).toBe(FIRST);
        expect(await verdictOf(world, key)).toBe('clean');
      });
    }
  });
});
