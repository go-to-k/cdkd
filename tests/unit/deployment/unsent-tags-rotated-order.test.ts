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
import { EARLIER, FIRST, HANDS, SECOND, SHAPES, TagWorld } from './_rotated-tags-world.js';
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
