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

import { DiffCalculator } from '../../../src/analyzer/diff-calculator.js';
import {
  buildDiffTree,
  diffTreeToJson,
  renderChangeLines,
} from '../../../src/cli/commands/diff-recursive.js';
import { rollbackCommand } from '../../../src/cli/commands/rollback.js';
import {
  dropHandledChildFailedOps,
  nestedChildFailedOps,
} from '../../../src/deployment/nested-child-failed-ops.js';
import { markNestedRowsForNextDeploy } from '../../../src/cli/commands/nested-child-record-mark.js';
import { isMarkedChildRow } from '../../../src/state/nested-child-record.js';
import { unfinishedNestedChildren } from '../../../src/deployment/unfinished-nested-children.js';
import {
  noteRegeneratedSecrets,
  withRegeneratedSecrets,
} from '../../../src/deployment/rollback-executor/regenerated-scope.js';
import { ssmWriteLookup, type SsmWrites } from '../../../src/analyzer/run-ssm-writes.js';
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
    expect(live()).toEqual({ '/a': 'one', ...x('one') });
    expect(live()).toEqual(await flat(row, before(row)));
    expect(world.journals()).toEqual([]);
    expect(printed.join('\n')).toContain('an earlier deploy left its update unfinished');
  });

  it('cdkd diff of the previous template shows the nested stack, and only while it is unfinished', async () => {
    const diff = () => {
      const { parent, nested } = world.templates(before(row));
      return buildDiffTree({
        stackName: PARENT,
        displayName: PARENT,
        region: 'us-east-1',
        template: parent,
        nestedTemplates: nested,
        recursive: true,
        stateBackend: world.backend,
        diffCalculator: new DiffCalculator(),
        isNestedChild: false,
      });
    };
    let node = await diff();
    expect(diffTreeToJson(node).changes).toEqual([
      expect.objectContaining({ logicalId: 'Child', changeType: 'UPDATE', nestedChildUnfinished: true }),
    ]);
    const lines: string[] = [];
    renderChangeLines(node.changes, (line) => lines.push(line));
    expect(lines.join('\n')).toContain('an earlier deploy left its update unfinished');
    if (row.depth === 2) {
      node = node.children[0]!;
      expect(node.changes.get('Grand')?.nestedChildUnfinished).toBe(true);
    }
    await world.deploy(before(row));
    expect(diffTreeToJson(await diff()).changes).toEqual([]);
  });

  it('cdkd diff --recursive hands a later stack what the nested stack writes, only while it runs', async () => {
    const readOfA = async () => {
      const { parent, nested } = world.templates(before(row));
      let writes: SsmWrites | undefined;
      await buildDiffTree({
        stackName: PARENT,
        displayName: PARENT,
        region: 'us-east-1',
        template: parent,
        nestedTemplates: nested,
        recursive: true,
        stateBackend: world.backend,
        diffCalculator: new DiffCalculator(),
        isNestedChild: false,
        onSsmWrites: (all) => (writes = all),
      });
      return ssmWriteLookup({ region: 'us-east-1', account: undefined }, writes!)?.('/a');
    };
    expect(await readOfA()).toMatchObject({ kind: 'known', value: 'one' });
    await world.deploy(before(row));
    expect(await readOfA()).toBeUndefined();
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

  it('--revert-failed, which the refusal names, puts every value back and ends the state', async () => {
    await rollback({ revertFailed: true });
    expect(live()).toEqual({ '/a': 'one', ...x('one') });
    expect(world.journals()).not.toContain(PARENT);
    const wrote = world.writes.length;
    await world.deploy(before(row));
    expect(world.writes).toHaveLength(wrote);
    expect(world.journals()).toEqual([]);
  });

  it('--revert-failed also reverts the older failed deploy below a newer one', async () => {
    world.fault = faultOf(row.failure);
    await expect(world.deploy({ ...broken(row), value: 'three' }, { noRollback: true })).rejects.toThrow();
    world.fault = undefined;
    expect(live()['/a'], 'premise').toBe('three');
    await rollback({ revertFailed: true });
    expect(live()).toEqual({ '/a': 'one', ...x('one') });
    expect(world.journals()).not.toContain(PARENT);
  });

  it('a revert AWS refuses keeps the journals, and the command it names finishes it', async () => {
    vi.mocked(world.leaf.update).mockRejectedValueOnce(new Error('not now'));
    await expect(rollback({ revertFailed: true })).rejects.toThrow(/cdkd rollback Parent.*--revert-failed/s);
    expect(world.journals()).toContain(PARENT);
    await rollback({ revertFailed: true });
    expect(live()).toEqual({ '/a': 'one', ...x('one') });
    expect(world.journals()).not.toContain(PARENT);
  });

  it('a revert AWS refuses every time does not stop a deploy', async () => {
    vi.mocked(world.leaf.update).mockRejectedValueOnce(new Error('not now'));
    await expect(rollback({ revertFailed: true })).rejects.toThrow();
    expect(printed.join('\n')).toContain('re-deploy the parent to converge');
    await world.deploy(before(row));
    expect(live()).toEqual({ '/a': 'one', ...x('one') });
    expect(world.journals()).toEqual([]);
  });
});

describe.each(ROWS.filter((r) => r.failure !== 'create'))(
  'a repeated --revert-failed after a nested $failure failure at depth $depth, $through',
  (row) => {
    beforeEach(() => failPartway(row));
    const child = held(row).at(-1)!;
    const revertFailed = (): Promise<void> => rollback({ revertFailed: true });
    const xWrites = (): number => world.writes.filter((w) => w.startsWith('/x=')).length;

    it('does not undo a change made after a run that reverted X and then failed', async () => {
      world.refuse = '/a';
      await expect(revertFailed()).rejects.toThrow(/--revert-failed/);
      expect(live(), 'premise: X is back and A is not').toEqual({ '/a': 'two', '/x': 'one' });
      world.aws.set('/x', 'mine');
      await revertFailed();
      expect(live()).toEqual({ '/a': 'one', '/x': 'mine' });
      expect(world.journals()).not.toContain(PARENT);
    });

    it('deletes an id a revert moved off only after the completed operations are back', async () => {
      const send = vi.mocked(world.leaf.update).getMockImplementation()!;
      vi.mocked(world.leaf.update).mockImplementation(async (...args) => {
        const answer = await send(...args);
        if (args[1] !== '/x') return answer;
        return { ...answer, physicalId: '/moved', wasReplaced: true, oldPhysicalIdLeftForCleanup: true };
      });
      const wrote = world.writes.length;
      await revertFailed();
      expect(world.writes.slice(wrote)).toEqual(['/a=one', '/x=one', '-/x']);
    });

    it('leaves the rollback of the nested stack itself nothing to send', async () => {
      await revertFailed();
      world.aws.set('/x', 'mine');
      const wrote = world.writes.length;
      await rollbackCommand(child, {
        statePrefix: 'cdkd',
        verbose: false,
        force: true,
        revertFailed: true,
      } as never);
      expect(world.writes).toHaveLength(wrote);
      expect(live()).toEqual({ '/a': 'one', '/x': 'mine' });
    });

    it('names the plain rollback that ends it once the nested stack was rolled back on its own', async () => {
      await rollbackCommand(child, {
        statePrefix: 'cdkd',
        verbose: false,
        force: true,
        revertFailed: true,
      } as never);
      // Each run names the next stack up, until the top-level one is done.
      for (const [above, below] of held(row).slice(0, -1).map((s, at) => [s, held(row)[at + 1]!]).reverse()) {
        printed.length = 0;
        await expect(revertFailed()).rejects.toThrow();
        expect(printed.join('\n')).toContain(`If ${below} was already rolled back on its own`);
        const named = /finish without --revert-failed: cdkd rollback '?([^\s']+)'? \(/.exec(printed.join('\n'))![1]!;
        expect(named).toBe(above);
        await rollbackCommand(named, { statePrefix: 'cdkd', verbose: false, force: true } as never);
      }
      expect(live()).toEqual({ '/a': 'one', '/x': 'one' });
      expect(world.journals()).not.toContain(PARENT);
    });

    const failStateSaves = (times: number) => {
      const save = world.backend.saveState.bind(world.backend);
      let left = times;
      return vi.spyOn(world.backend, 'saveState').mockImplementation(async (...args) => {
        if (args[0] === child && live()['/x'] === 'one' && left-- > 0) throw new Error('no access');
        return save(...args);
      });
    };
    const entriesOfX = async (): Promise<number> =>
      ((await world.backend.loadRollbackJournal(child, 'us-east-1'))?.segments ?? []).flatMap(
        (s) => s.failedOperations ?? []
      ).length;

    it('keeps the entry while the state of the nested stack cannot be saved', async () => {
      world.refuse = '/a';
      const saves = failStateSaves(Infinity);
      const strip = vi.spyOn(world.backend, 'dropRollbackJournalFailedOperations');
      await expect(revertFailed()).rejects.toThrow();
      expect(live()['/x'], 'premise').toBe('one');
      expect(strip).not.toHaveBeenCalled();
      expect(await entriesOfX()).toBe(1);
      saves.mockRestore();
      strip.mockRestore();
    });

    it('saves the state again before it drops the entry', async () => {
      world.refuse = '/a';
      // The save after the revert, and its one retry.
      const saves = failStateSaves(2);
      await expect(revertFailed()).rejects.toThrow();
      expect(await entriesOfX()).toBe(0);
      saves.mockRestore();
    });

    // The order is: revert, save the state, strip the journal.
    const savedX = (key: string): boolean =>
      key.includes(`/${child}/`) && key.endsWith('/state.json') && live()['/x'] === 'one';
    const stripped = (key: string): boolean =>
      key.includes(`/${child}/`) && key.endsWith('/rollback-journal.json');
    it.each([
      ['the revert', (w: string) => w === 'aws:/x', 1],
      ['the state save', savedX, 1],
      ['the journal strip', stripped, 0],
    ] as const)('killed after %s, the next run ends it', async (_point, at, again) => {
      world.killAfter = at;
      await world.killed(revertFailed);
      expect(live()['/x'], 'premise').toBe('one');
      const wrote = xWrites();
      if (again === 0) world.aws.set('/x', 'mine');
      await revertFailed();
      expect(xWrites() - wrote).toBe(again);
      expect(live()).toEqual({ '/a': 'one', '/x': again === 0 ? 'mine' : 'one' });
      expect(world.journals()).not.toContain(PARENT);
    });

    it('keeps the entry, and says so, when the journal cannot be rewritten', async () => {
      const strip = vi
        .spyOn(world.backend, 'dropRollbackJournalFailedOperations')
        .mockRejectedValueOnce(new Error('no access'));
      await revertFailed();
      expect(printed.join('\n')).toContain('its rollback journal still names operations');
      expect(live()).toEqual({ '/a': 'one', '/x': 'one' });
      strip.mockRestore();
    });
  }
);

it.each(ROWS.filter((r) => r.failure !== 'create'))(
  'the rollback a later deploy names for the nested stack reverts its failed $failure too (depth $depth, $through)',
  async (row) => {
    await failPartway(row);
    world.fault = faultOf(row.failure);
    await expect(world.deploy({ ...broken(row), value: 'three' }, { noRollback: true })).rejects.toThrow();
    world.fault = undefined;
    const named = [...printed.join('\n').matchAll(/Revert it with: cdkd rollback '(\S+)'( --revert-failed)?/g)];
    const nested = named.filter((m) => m[1]!.includes('~'));
    expect(nested.map((m) => m[1])).toEqual(held(row).slice(1));
    expect(nested.every((m) => m[2] !== undefined)).toBe(true);
    await rollbackCommand(`${PARENT}~Child`, {
      statePrefix: 'cdkd',
      verbose: false,
      force: true,
      revertFailed: true,
    } as never);
    await rollback();
    expect(live()).toEqual({ '/a': 'one', '/x': 'one' });
    expect(world.journals()).not.toContain(PARENT);
  }
);

it('names the nested stack to roll back for a create that did not end, and that command ends it', async () => {
  const create = ROWS.find((r) => r.failure === 'create' && r.depth === 1)!;
  await failPartway(create);
  const key = [...world.s3.objects.keys()].find((k) => k.includes('~Child/') && k.endsWith('/rollback-journal.json'))!;
  const stored = world.s3.objects.get(key)!;
  const journal = JSON.parse(stored.body);
  const [op] = journal.segments[0].failedOperations;
  op.pendingCloudControlRequest = { requestToken: 'token-1', abandonedAt: 1 };
  world.s3.objects.set(key, { ...stored, body: JSON.stringify(journal) });
  Object.assign(world.registry, {
    getCloudControlProvider: () => ({
      resumeAbandonedRequest: () => Promise.resolve({ status: 'failed' }),
      buildResumeCommand: () => Promise.resolve(''),
    }),
  });
  await expect(rollback({ revertFailed: true })).rejects.toThrow(/skipped/);
  expect(live()).toEqual({ '/a': 'one' });
  const command = `cdkd rollback '${PARENT}~Child' --revert-failed`;
  // The plan names it, and so does the revert itself.
  expect(printed.filter((line) => line.includes(command))).toHaveLength(2);
  // Exit 2: it says to check by hand for what the create may have made.
  const own = rollbackCommand(`${PARENT}~Child`, {
    statePrefix: 'cdkd',
    verbose: false,
    force: true,
    revertFailed: true,
  } as never);
  await expect(own).rejects.toThrow(/skipped/);
  expect(live()).toEqual({ '/a': 'one' });
  expect(world.journals()).toEqual([]);
});

it('a plain rollback refuses over a nested update that failed first but reached AWS', async () => {
  const shape: Shape = { depth: 1, through: 'parameter', value: 'one', x: 'one' };
  await world.deploy(shape);
  world.fault = 'applied';
  await expect(world.deploy({ ...shape, x: 'bad' }, { noRollback: true })).rejects.toThrow();
  world.fault = undefined;
  await expect(rollback()).rejects.toThrow('--revert-failed');
  await world.deploy(shape);
  expect(live()).toEqual({ '/a': 'one', '/x': 'one' });
});

describe('an unfinished nested stack that reads a value cdkd stores masked', () => {
  const shape: Shape = { depth: 1, through: 'template', value: 'one', x: 'one', secret: 'first' };

  it.each([false, true])('does not stop the deploy, and says how to finish (--no-rollback %s)', async (noRollback) => {
    await world.deploy(shape);
    world.fault = 'refused';
    await expect(
      world.deploy({ ...shape, value: 'two', x: 'bad', secret: 'second' }, { noRollback: true })
    ).rejects.toThrow();
    world.fault = undefined;
    printed.length = 0;
    // `/s` landed on `second`, so this deploy changes nothing the nested stack reads.
    const unchanged = { ...shape, secret: 'second' };
    await world.deploy(unchanged, { noRollback });
    const said = printed.join('\n');
    expect(said).toContain('Child: an earlier deploy left the update of this nested stack unfinished');
    expect(said).toContain('cdkd diff Parent --recursive');
    expect(live()['/a']).toBe('two');
    const { parent, nested } = world.app(unchanged);
    const node = await buildDiffTree({
      stackName: PARENT,
      displayName: PARENT,
      region: 'us-east-1',
      template: parent,
      nestedTemplates: nested,
      recursive: true,
      stateBackend: world.backend,
      diffCalculator: new DiffCalculator(),
      isNestedChild: false,
    });
    expect(diffTreeToJson(node.children[0]!).changes.map((c) => c.logicalId)).toEqual(['A']);
    expect(said).toContain('change the nested stack and the resource that value comes from in one deploy');
    await world.deploy({ ...shape, value: 'three', secret: 'third' });
    expect(live()).toEqual({ '/a': 'three', '/x': 'one', '/s': 'third' });
    expect(printed.join('\n')).not.toContain('hidden-');
  });
});

it.each(['update', 'update applied'] as const)("a rollback that reverts a failed nested %s keeps a command's mark", async (failure) => {
  await failPartway({ failure, depth: 1, through: 'template' });
  await markNestedRowsForNextDeploy(`${PARENT}~Child`, 'us-east-1', {
    stateBackend: world.backend,
    lockManager: { acquireLock: async () => true, releaseLock: async () => undefined },
    owner: 'me',
    operation: 'test',
  });
  await rollback({ revertFailed: true });
  expect(live()).toEqual({ '/a': 'one', '/x': 'one' });
  const row = (await world.backend.getState(PARENT, 'us-east-1'))!.state.resources['Child']!;
  expect(row.properties!['cdkd:ChildRecordChanged']).toBe(true);
});

it("a rollback that reverts a completed nested update keeps a command's mark", async () => {
  const shape: Shape = { depth: 1, through: 'template', value: 'one', x: 'one' };
  const app = world.app.bind(world);
  let z = 'one';
  vi.spyOn(world, 'app').mockImplementation((at) => {
    const made = app(at);
    const Z = { Type: 'AWS::SSM::Parameter', DependsOn: 'Child', Properties: { Name: '/z', Type: 'String', Value: z } };
    made.parent.Resources = { ...made.parent.Resources, Z } as never;
    return made;
  });
  await world.deploy(shape);
  world.fault = 'refused';
  z = 'bad';
  await expect(world.deploy({ ...shape, value: 'two' }, { noRollback: true })).rejects.toThrow('resource Z');
  world.fault = undefined;
  await markNestedRowsForNextDeploy(`${PARENT}~Child`, 'us-east-1', {
    stateBackend: world.backend,
    lockManager: { acquireLock: async () => true, releaseLock: async () => undefined },
    owner: 'me',
    operation: 'test',
  });
  await rollback({ revertFailed: true });
  expect(live()).toEqual({ '/a': 'one', '/x': 'one', '/z': 'one' });
  const row = (await world.backend.getState(PARENT, 'us-east-1'))!.state.resources['Child']!;
  expect(row.properties!['cdkd:ChildRecordChanged']).toBe(true);
});

it("a row marked for a change of its child's record does not stop a deploy that reads a masked value", async () => {
  const shape: Shape = { depth: 1, through: 'template', value: 'one', x: 'one', secret: 'first' };
  await world.deploy(shape);
  const marked = async (): Promise<boolean> =>
    isMarkedChildRow((await world.backend.getState(PARENT, 'us-east-1'))!.state.resources['Child']!);
  await markNestedRowsForNextDeploy(`${PARENT}~Child`, 'us-east-1', {
    stateBackend: world.backend,
    lockManager: { acquireLock: async () => true, releaseLock: async () => undefined },
    owner: 'me',
    operation: 'test',
  });
  printed.length = 0;
  await world.deploy(shape);
  expect(printed.join('\n')).toContain('or its own record changed since, and this deploy does not run it');
  expect(await marked()).toBe(true);
  await world.deploy({ ...shape, value: 'two', secret: 'second' });
  expect(live()).toEqual({ '/a': 'two', '/x': 'one', '/s': 'second' });
  expect(await marked()).toBe(false);
});

it('diff says nothing about an unfinished nested stack the deploy deletes for its Condition', async () => {
  const at = ROWS.find((r) => r.failure === 'update' && r.depth === 1 && r.through === 'template')!;
  await failPartway(at);
  const { parent, nested } = world.app(before(at));
  parent.Conditions = { Never: { 'Fn::Equals': ['a', 'b'] } } as never;
  (parent.Resources['Child'] as unknown as Record<string, unknown>)['Condition'] = 'Never';
  const node = await buildDiffTree({
    stackName: PARENT,
    displayName: PARENT,
    region: 'us-east-1',
    template: parent,
    nestedTemplates: nested,
    recursive: true,
    stateBackend: world.backend,
    diffCalculator: new DiffCalculator(),
    isNestedChild: false,
  });
  expect(node.changes.get('Child')?.changeType).toBe('DELETE');
  expect(printed.join('\n')).not.toContain('deployed again');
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

const NESTED = 'AWS::CloudFormation::Stack';
const record = { physicalId: 'c', resourceType: NESTED, properties: { TemplateURL: 'old' } };
const op = (extra: Record<string, unknown> = {}) => ({
  logicalId: 'A',
  changeType: 'UPDATE',
  resourceType: 'AWS::SSM::Parameter',
  attemptedProperties: { Value: 'two' },
  ...extra,
});
const row = (extra: Record<string, unknown> = {}) =>
  op({ logicalId: 'Child', resourceType: NESTED, attemptedProperties: { TemplateURL: 'new' }, ...extra });
const seg = (extra: Record<string, unknown> = {}) => ({
  runId: 'r1',
  timestamp: 1,
  reason: 'no-rollback-failure',
  operations: [] as unknown[],
  failedOperations: [] as unknown[],
  ...extra,
});
const failedParent = [seg({ failedOperations: [row()] })];

describe('unfinishedNestedChildren', () => {
  interface Case {
    parent: unknown;
    child?: unknown[] | string | Error;
    grand?: unknown[];
    state?: Record<string, unknown>;
    template?: Record<string, unknown>;
    unfinished: boolean;
    reads?: number;
  }
  const cases: Array<[string, Case]> = [
    ['no parent journal', { parent: undefined, unfinished: false, reads: 0 }],
    ['an empty parent journal', { parent: [], unfinished: false, reads: 0 }],
    ['a journal that names no nested stack', { parent: [seg({ failedOperations: [op()] })], unfinished: false, reads: 0 }],
    ['a row that applied nothing', { parent: [seg({ failedOperations: [row({ attemptedProperties: undefined })] })], unfinished: false, reads: 0 }],
    ['a failed delete of the row', { parent: [seg({ failedOperations: [row({ changeType: 'DELETE' })] })], unfinished: true, reads: 0 }],
    ['a completed operation', { parent: failedParent, child: [seg({ operations: [op()] })], unfinished: true }],
    ['a failed update', { parent: failedParent, child: [seg({ failedOperations: [op()] })], unfinished: true }],
    ['a failed update that applied nothing', { parent: failedParent, child: [seg({ failedOperations: [op({ attemptedProperties: undefined })] })], unfinished: false }],
    ['a failed create with no physical id', { parent: failedParent, child: [seg({ failedOperations: [op({ changeType: 'CREATE' })] })], unfinished: false }],
    ['a failed create whose orphan the journal settles', { parent: failedParent, child: [seg({ failedOperations: [op({ changeType: 'CREATE', physicalId: 'x', physicalIdRecoveredFromError: true })] })], unfinished: false }],
    ['a failed create left recorded', { parent: failedParent, child: [seg({ failedOperations: [op({ changeType: 'CREATE', physicalId: 'x' })] })], unfinished: true }],
    ['a clean automatic rollback', { parent: failedParent, child: [seg({ reason: 'auto-rollback-clean' })], unfinished: false }],
    ['an automatic rollback that kept a refused update', { parent: failedParent, child: [seg({ reason: 'auto-rollback-clean', failedOperations: [op()] })], unfinished: false }],
    ['an automatic rollback that kept a failed delete', { parent: failedParent, child: [seg({ reason: 'auto-rollback-clean', failedOperations: [op({ changeType: 'DELETE' })] })], unfinished: false }],
    ['an automatic rollback that kept a recorded create', { parent: failedParent, child: [seg({ reason: 'auto-rollback-clean', failedOperations: [op({ changeType: 'CREATE', physicalId: 'x' })] })], unfinished: true }],
    ['an automatic rollback over a grandchild that is unfinished', { parent: failedParent, child: [seg({ reason: 'auto-rollback-clean', failedOperations: [row({ logicalId: 'Grand' })] })], grand: [seg({ operations: [op()] })], unfinished: true, reads: 2 }],
    ['a failed grandchild with no journal', { parent: failedParent, child: [seg({ failedOperations: [row({ logicalId: 'Grand' })] })], unfinished: true, reads: 2 }],
    ['a parent segment that names no run, over any journal of the child', { parent: [seg({ runId: undefined, failedOperations: [row()] })], child: [seg({ runId: 'r9', operations: [op()] })], unfinished: true }],
    ['a parent segment that names no run, over a child that reverted itself', { parent: [seg({ runId: undefined, failedOperations: [row()] })], child: [seg({ runId: 'r9', reason: 'auto-rollback-clean' })], unfinished: false }],
    ['a segment a later success superseded for this row', { parent: [seg({ failedOperations: [row()], supersededLogicalIds: ['Child'] })], child: [seg({ operations: [op()] })], unfinished: false, reads: 0 }],
    ['a segment that names no run, superseded for this row', { parent: [seg({ runId: undefined, failedOperations: [row()], supersededLogicalIds: ['Child'] })], child: [seg({ operations: [op()] })], unfinished: false, reads: 0 }],
    ['a child that finished before its parent failed', { parent: failedParent, child: [seg({ reason: 'nested-pending-parent' })], unfinished: true }],
    ['a child journal of another run only', { parent: failedParent, child: [seg({ runId: 'r0' })], unfinished: true }],
    ['no child journal', { parent: failedParent, child: [], unfinished: true }],
    ['an unreadable child journal', { parent: failedParent, child: new Error('denied'), unfinished: true }],
    ['an unreadable parent journal over an unfinished child', { parent: null, child: [seg({ operations: [op()] })], unfinished: true }],
    ['a parent journal whose segments are no list, over an unfinished child', { parent: 'x', child: [seg({ operations: [op()] })], unfinished: true }],
    ['a parent journal whose segments are no list, over a child with none', { parent: 'x', child: [], unfinished: false }],
    ['a parent segment without operations, over a child with none', { parent: [{ runId: 'r1' }], child: [], unfinished: false }],
    ['a child journal whose segments are no list', { parent: failedParent, child: 'x', unfinished: true }],
    ['a child segment that is no object', { parent: failedParent, child: [null], unfinished: true }],
    ['an unreadable parent journal over a child with none', { parent: null, child: [], unfinished: false }],
    ['a failed grandchild with a completed operation', { parent: failedParent, child: [seg({ failedOperations: [row({ logicalId: 'Grand' })] })], grand: [seg({ operations: [op()] })], unfinished: true, reads: 2 }],
    ['a failed grandchild that reverted itself', { parent: failedParent, child: [seg({ failedOperations: [row({ logicalId: 'Grand' })] })], grand: [seg({ reason: 'auto-rollback-clean' })], unfinished: false, reads: 2 }],
    ['a nested stack the template no longer has', { parent: failedParent, template: {}, unfinished: false, reads: 0 }],
    ['a segment a later success superseded', { parent: failedParent, state: { supersededJournalSegments: [{ timestamp: 1, runId: 'r1' }] }, unfinished: false, reads: 0 }],
    [
      'a later update of the row that stands',
      {
        parent: [...failedParent, seg({ runId: 'r2', operations: [row({ properties: { TemplateURL: 'old' }, previousState: { properties: { TemplateURL: 'older' } } })] })],
        unfinished: false,
        reads: 0,
      },
    ],
    [
      'a later update of a row a rollback marked since',
      {
        parent: [...failedParent, seg({ runId: 'r2', operations: [row({ properties: { TemplateURL: 'old' }, previousState: { properties: { TemplateURL: 'older', 'cdkd:ChildRecordChanged': true } } })] })],
        unfinished: false,
        reads: 0,
      },
    ],
    [
      'a later update that dropped only the mark',
      {
        parent: [...failedParent, seg({ runId: 'r2', operations: [row({ properties: { TemplateURL: 'old' }, previousState: { properties: { TemplateURL: 'old', 'cdkd:ChildRecordChanged': true } } })] })],
        child: [seg({ operations: [op()] })],
        unfinished: true,
      },
    ],
    [
      'a later update of the row that changed none of its properties',
      {
        parent: [...failedParent, seg({ runId: 'r2', operations: [row({ properties: { TemplateURL: 'old' }, previousState: { properties: { TemplateURL: 'old' } } })] })],
        child: [seg({ operations: [op()] })],
        unfinished: true,
      },
    ],
    [
      'a later update of the row that was reverted',
      {
        parent: [...failedParent, seg({ runId: 'r2', operations: [row({ properties: { TemplateURL: 'new' }, previousState: { properties: { TemplateURL: 'old' } } })] })],
        child: [seg({ operations: [op()] })],
        unfinished: true,
      },
    ],
  ];
  it.each(cases)('%s', async (_name, c) => {
    const reads: string[] = [];
    const found = await unfinishedNestedChildren({
      segments: c.parent as never,
      state: { resources: { Child: record }, ...c.state } as never,
      template: { Resources: (c.template ?? { Child: { Type: NESTED } }) as never },
      stackName: 'P',
      region: 'us-east-1',
      loadJournal: async (name) => {
        reads.push(name);
        const segments = name === 'P~Child' ? (c.child ?? []) : (c.grand ?? []);
        if (segments instanceof Error) throw segments;
        return { segments } as never;
      },
    });
    expect([...found]).toEqual(c.unfinished ? ['Child'] : []);
    expect(reads).toHaveLength(c.reads ?? 1);
  });
});

describe('nestedChildFailedOps', () => {
  const found = (segments: unknown[], resources: unknown = {}) => {
    const { replay, left } = nestedChildFailedOps(segments as never, resources as never);
    return {
      replay: [...replay].map(([s, ops]) => [segments.indexOf(s), ops.map((o) => o.logicalId)]),
      left: left.map((o) => o.logicalId),
    };
  };

  it('reads the newest attempt of a run, and nothing older than one that finished', () => {
    expect(
      found([
        seg({ failedOperations: [op({ logicalId: 'Older' }), op({ logicalId: 'A' })] }),
        seg({ reason: 'nested-pending-parent' }),
        seg({ failedOperations: [op({ logicalId: 'A' }), op({ logicalId: 'B' }), row({ logicalId: 'Grand' })] }),
        seg({ operations: [op({ logicalId: 'A' })], failedOperations: [row({ logicalId: 'Grand' })] }),
      ])
    ).toEqual({ replay: [[3, ['Grand']], [2, ['B']]], left: [] });
  });

  const swappedDependency = op({
    logicalId: 'Dep',
    physicalId: 'new',
    properties: { Name: 'new' },
    previousState: { physicalId: 'old', resourceType: 'AWS::SSM::Parameter', properties: { Name: 'old' } },
  });
  const recreate = (dependencies: string[]) =>
    op({
      oldDeletedBeforeCreate: true,
      previousState: { physicalId: 'a', resourceType: 'AWS::SSM::Parameter', properties: {}, dependencies },
    });
  it.each([
    ['depends on it', ['Dep'], { replay: [], left: ['A'] }],
    ['does not', [], { replay: [[0, ['A']]], left: [] }],
  ])('leaves a re-create that waits for a completed replacement: %s', (_name, deps, expected) => {
    expect(found([seg({ operations: [swappedDependency], failedOperations: [recreate(deps)] })])).toEqual(expected);
  });

  const secretArn = 'arn:aws:secretsmanager:us-east-1:123456789012:secret:s-AbCdEf';
  const secret = (length: number) => ({ GenerateSecretString: { PasswordLength: length } });
  const regenerated = (was: number) =>
    op({
      logicalId: 'Secret',
      resourceType: 'AWS::SecretsManager::Secret',
      physicalId: secretArn,
      properties: secret(20),
      previousState: { physicalId: secretArn, resourceType: 'AWS::SecretsManager::Secret', properties: secret(was) },
    });
  it.each([
    ['regenerates it', 10, { replay: [], left: ['A'] }],
    ['does not', 20, { replay: [[0, ['A']]], left: [] }],
  ])('leaves a reader of a secret when the revert of the secret %s', (_name, was, expected) => {
    const reader = {
      A: {
        physicalId: 'a',
        resourceType: 'AWS::SSM::Parameter',
        properties: { Value: `{{resolve:secretsmanager:${secretArn}:SecretString:password}}` },
      },
    };
    expect(found([seg({ operations: [regenerated(was)], failedOperations: [op()] })], reader)).toEqual(expected);
  });

  it('settles the older failures of a resource with the newest', () => {
    const oldest = op({ attemptedProperties: { Value: 'three' } });
    const newest = op();
    const { entries } = nestedChildFailedOps(
      [seg({ failedOperations: [oldest, op({ logicalId: 'B' })] }), seg({ failedOperations: [newest] })] as never,
      {}
    );
    expect(entries.get(newest as never)).toEqual([JSON.stringify(newest), JSON.stringify(oldest)]);
  });

  it('leaves out what an automatic rollback already put back, but not an older attempt', () => {
    expect(
      found([
        seg({ failedOperations: [op()] }),
        seg({
          reason: 'auto-rollback-clean',
          failedOperations: [op(), row({ logicalId: 'Grand' }), op({ logicalId: 'Made', changeType: 'CREATE', physicalId: 'm' })],
        }),
      ])
    ).toEqual({ replay: [[1, ['Grand', 'Made']], [0, ['A']]], left: [] });
  });
});

describe('dropHandledChildFailedOps', () => {
  const CHILD = `${PARENT}~Child`;
  const full = (extra: Record<string, unknown> = {}) =>
    op({ previousState: { physicalId: 'a', resourceType: 'AWS::SSM::Parameter', properties: { Value: 'one' } }, ...extra });
  const segment = (runId: string, failedOperations: unknown[], extra: Record<string, unknown> = {}) =>
    seg({ runId, initialDeploy: false, failedOperations, ...extra });
  const handle = async (segments: unknown[], remaining: string[] = []) => {
    for (const s of segments) {
      await world.backend.appendRollbackJournalSegment(CHILD, 'us-east-1', structuredClone(s) as never);
    }
    const stored = (await world.backend.loadRollbackJournal(CHILD, 'us-east-1'))!.segments;
    const own = stored.filter((s) => s.runId === 'r1');
    const { replay, entries } = nestedChildFailedOps(own, {});
    for (const [of, ops] of replay) {
      await withRegeneratedSecrets(async () => {
        noteRegeneratedSecrets(['Secret.Value']);
        await dropHandledChildFailedOps({
          stateBackend: world.backend,
          childStackName: CHILD,
          region: 'us-east-1',
          segment: of,
          ops,
          result: { remainingFailedOps: ops.filter((o) => remaining.includes(o.logicalId)) } as never,
          entries,
          logger: { warn: () => expect.unreachable('the strip failed') },
        });
      });
    }
    return (await world.backend.loadRollbackJournal(CHILD, 'us-east-1'))!.segments.map((s) => ({
      runId: s.runId,
      failed: (s.failedOperations ?? []).map((o) => o.logicalId),
      regenerated: s.regeneratedSecrets,
    }));
  };

  it('drops the entries of its own run only, and records what the reverts regenerated', async () => {
    expect(await handle([segment('r0', [full()]), segment('r1', [full()])])).toEqual([
      { runId: 'r0', failed: ['A'], regenerated: undefined },
      { runId: 'r1', failed: [], regenerated: ['Secret.Value'] },
    ]);
  });

  it('keeps an operation whose revert failed', async () => {
    expect(await handle([segment('r1', [full(), full({ logicalId: 'B' })])], ['B'])).toEqual([
      { runId: 'r1', failed: ['B'], regenerated: ['Secret.Value'] },
    ]);
  });

  it('keeps a delete-first replacement while completed operations remain', async () => {
    const swapped = full({ oldDeletedBeforeCreate: true });
    expect(await handle([segment('r1', [swapped], { operations: [full({ logicalId: 'B' })] })])).toEqual([
      { runId: 'r1', failed: ['A'], regenerated: undefined },
    ]);
  });
});
