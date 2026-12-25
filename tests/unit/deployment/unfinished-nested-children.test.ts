/** A nested stack's update that failed partway, against what the next command does with it. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';

const printed = vi.hoisted(() => [] as string[]);
vi.mock('../../../src/utils/logger.js', () => {
  const say = (message: unknown): void => void printed.push(String(message));
  const l = { debug: vi.fn(), info: say, warn: say, error: say, setLevel: vi.fn(), child: () => l };
  return { getLogger: () => l };
});
vi.mock('../../../src/utils/live-renderer.js', () => ({
  getLiveRenderer: () => ({
    start: vi.fn(),
    stop: vi.fn(),
    addTask: vi.fn(),
    removeTask: vi.fn(),
    updateTaskLabel: vi.fn(),
    printAbove: (write: () => void) => write(),
  }),
}));
vi.mock('../../../src/utils/aws-clients.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../src/utils/aws-clients.js')>()),
  getAwsClients: () => ({
    cloudFormation: {
      send: () =>
        Promise.reject(
          Object.assign(new Error('not authorized'), {
            name: 'AccessDeniedException',
            $metadata: { httpStatusCode: 403 },
          })
        ),
    },
    sts: { send: vi.fn().mockResolvedValue({ Account: '123456789012' }) },
  }),
}));
vi.mock('../../../src/provisioning/register-providers.js', () => ({
  loadProviderClasses: vi.fn(async () => ({})),
  registerAllProviders: vi.fn(),
}));
const cli = vi.hoisted(() => ({ registry: undefined as unknown, setup: undefined as unknown }));
vi.mock('../../../src/provisioning/provider-registry.js', () => ({
  ProviderRegistry: vi.fn(() => cli.registry),
}));
vi.mock('../../../src/cli/commands/deployment-events-run.js', () => ({
  startRunRecorder: () => ({ record: vi.fn(), finalize: vi.fn().mockResolvedValue(undefined) }),
}));
vi.mock('../../../src/cli/commands/state.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../src/cli/commands/state.js')>()),
  setupStateBackend: async () => cli.setup,
}));

import { rollbackCommand } from '../../../src/cli/commands/rollback.js';
import { PARENT, World, type Fault, type Shape, type Through } from './_nested-failure-world.js';

type Failure = 'create' | 'update' | 'update applied';

interface Row {
  failure: Failure;
  depth: 1 | 2;
  through: Through;
}

const ROWS: Row[] = (['create', 'update', 'update applied'] as const).flatMap((failure) =>
  ([1, 2] as const).flatMap((depth) =>
    (['parameter', 'template'] as const).map((through) => ({ failure, depth, through }))
  )
);

let world: World;

beforeEach(() => {
  world = new World();
  cli.registry = world.registry;
  cli.setup = world.rollbackSetup();
  printed.length = 0;
});
afterEach(() => world.dispose());

const faultOf = (failure: Failure): Fault => (failure === 'update applied' ? 'applied' : 'refused');
const before = (row: Row): Shape => ({
  depth: row.depth,
  through: row.through,
  value: 'one',
  ...(row.failure !== 'create' && { x: 'one' }),
});
const broken = (row: Row): Shape => ({ ...before(row), value: 'two', x: 'bad' });
const live = (): Record<string, string> => Object.fromEntries(world.aws);

/** What the same resources hold in a stack without nesting after the same deploys. */
async function flat(row: Row, next: Shape): Promise<Record<string, string>> {
  const other = new World();
  const at = (shape: Shape): Shape => ({ ...shape, depth: 0, through: 'template' });
  await other.deploy(at(before(row)));
  other.fault = faultOf(row.failure);
  await expect(other.deploy(at(broken(row)), { noRollback: true })).rejects.toThrow();
  other.fault = undefined;
  await other.deploy(at(next));
  other.dispose();
  return Object.fromEntries(other.aws);
}
const held = (row: Row): string[] =>
  row.depth === 1 ? [PARENT, `${PARENT}~Child`] : [PARENT, `${PARENT}~Child`, `${PARENT}~Child~Grand`];

async function failPartway(row: Row): Promise<void> {
  await world.deploy(before(row));
  world.fault = faultOf(row.failure);
  await expect(world.deploy(broken(row), { noRollback: true })).rejects.toThrow();
  world.fault = undefined;
  expect(live()['/a'], 'premise: the update before the failure reached AWS').toBe('two');
  expect(world.journals(), 'premise: every level journaled').toEqual(held(row));
  printed.length = 0;
}

const rollback = (flags: Record<string, unknown> = {}): Promise<void> =>
  rollbackCommand(PARENT, { statePrefix: 'cdkd', verbose: false, force: true, ...flags } as never);

describe.each(ROWS)('a nested $failure failure at depth $depth, changed through the $through', (row) => {
  beforeEach(() => failPartway(row));
  const x = (value: string): Record<string, string> => (row.failure === 'create' ? {} : { '/x': value });

  it('the previous template puts every value back and settles the journals', async () => {
    await world.deploy(before(row));
    expect(live()['/a']).toBe('one');
    expect(live()).toEqual(await flat(row, before(row)));
    expect(world.journals()).toEqual([]);
    expect(printed.join('\n')).toContain('an earlier deploy left its update unfinished');
  });

  it('the same template finishes the update', async () => {
    await world.deploy(broken(row));
    expect(live()).toEqual({ '/a': 'two', '/x': 'bad' });
    expect(world.journals()).toEqual([]);
  });

  it('a third template reaches its own values', async () => {
    await world.deploy({ ...before(row), value: 'three', ...(row.failure !== 'create' && { x: 'three' }) });
    expect(live()).toEqual({ '/a': 'three', ...x('three') });
    expect(world.journals()).toEqual([]);
  });

  it('a plain rollback refuses and leaves everything for --revert-failed', async () => {
    const wrote = world.writes.length;
    await expect(rollback()).rejects.toThrow('--revert-failed');
    expect(world.writes).toHaveLength(wrote);
    expect(world.journals()).toEqual(held(row));
  });

  it('--revert-failed reverts what completed, and names and keeps what it does not revert', async () => {
    const reverted = rollback({ revertFailed: true });
    if (row.failure === 'create') {
      await reverted;
      expect(world.journals()).not.toContain(PARENT);
    } else {
      await expect(reverted).rejects.toThrow();
      expect(printed.join('\n')).toMatch(/failed on X, which this revert does not undo/);
      expect(printed.join('\n')).toMatch(/\(left as-is\) X /);
      expect(world.journals()).toContain(PARENT);
    }
    expect(live()['/a']).toBe('one');
    await world.deploy(before(row));
    expect(live()['/a']).toBe('one');
    expect(world.journals()).toEqual([]);
  });
});

describe.each(ROWS)('an automatic rollback after a nested $failure failure at depth $depth, $through', (row) => {
  it('leaves nothing for the previous template to do', async () => {
    await world.deploy(before(row));
    world.fault = faultOf(row.failure);
    await expect(world.deploy(broken(row))).rejects.toThrow();
    world.fault = undefined;
    expect(live()['/a']).toBe('one');
    const wrote = world.writes.length;
    printed.length = 0;
    await world.deploy(before(row));
    expect(live()['/a']).toBe('one');
    if (row.failure === 'create') {
      expect(world.writes).toHaveLength(wrote);
      expect(printed.join('\n')).not.toContain('left its update unfinished');
    }
  });
});

it('a deploy with no journal reads the journals below the root only to settle them', async () => {
  const shape: Shape = { depth: 2, through: 'parameter', value: 'one', x: 'one' };
  await world.deploy(shape);
  world.gets.length = 0;
  await world.deploy(shape);
  // The success settle's own sweep.
  expect(
    world.gets.filter((key) => key.includes('~') && key.endsWith('/rollback-journal.json'))
  ).toHaveLength(2);
});
