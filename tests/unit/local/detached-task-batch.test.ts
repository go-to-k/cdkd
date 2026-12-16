import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';
import { createEcsRunState } from '../../../src/local/ecs-task-runner/types.js';
import { getLogger } from '../../../src/utils/logger.js';
import {
  newTaskIdentity,
  readTask,
  recordTask,
  taskIds,
  type TaskRecord,
} from '../../../src/local/ecs-task-runner/detached-record.js';
import {
  assertEndpointSubnetFree,
  selectTasks,
  stopTargetTasks,
} from '../../../src/local/detached-task-batch.js';

const { run } = vi.hoisted(() => ({ run: vi.fn<(args: string[]) => string>() }));
vi.mock('node:child_process', async (original) => ({
  ...(await original<typeof import('node:child_process')>()),
  execFile: (
    _command: string,
    args: string[],
    cb: (err: unknown, result?: { stdout: string }) => void
  ) => {
    try {
      cb(null, { stdout: run(args) });
    } catch (err) {
      cb(err);
    }
  },
}));

let home: string;
let engine: string;
/** Docker object ID -> owning task ID. Anything absent is gone. */
const objects = new Map<string, string>();
const removed: string[] = [];
let failRm: string | undefined;
let n = 0;

function hex(): string {
  n += 1;
  return n.toString(16).padStart(64, '0');
}

/** Record a task with its own container, sidecar and network, all present. */
function task(target: string, taskEngine = 'engine'): TaskRecord {
  const identity = newTaskIdentity(target, 'detach', taskEngine);
  const state = createEcsRunState();
  const [container, sidecar, network] = [hex(), hex(), hex()];
  state.network = { networkId: network, networkName: 'n', sidecarContainerId: sidecar, sidecarIp: 'x' };
  state.startedContainers.push({ name: 'app', id: container });
  recordTask(identity, state);
  for (const id of [container, sidecar, network]) objects.set(id, identity.taskId);
  return readTask(identity.taskId)!;
}

beforeEach(() => {
  vi.stubEnv('DOCKER_CONTEXT', undefined);
  vi.stubEnv('DOCKER_HOST', undefined);
  vi.stubEnv('CDK_DOCKER', 'docker');
  home = mkdtempSync(join(tmpdir(), 'task-batch-home-'));
  vi.stubEnv('HOME', home);
  vi.stubEnv('USERPROFILE', home);
  engine = 'engine';
  objects.clear();
  removed.length = 0;
  failRm = undefined;
  run.mockReset();
  run.mockImplementation((args) => {
    const name = args.at(-1)!;
    if (args[0] === 'context') return 'original';
    if (args[0] === 'info') return engine;
    if (args[1] === 'inspect') {
      const owner = objects.get(name);
      if (owner === undefined) {
        const msg = args[0] === 'network' ? `network ${name} not found` : `No such container: ${name}`;
        throw Object.assign(new Error('absent'), { stderr: `Error response from daemon: ${msg}\n` });
      }
      return `${name} ${owner} ${args[0] === 'container'}`;
    }
    if (args[1] === 'rm') {
      if (name === failRm) throw new Error('daemon refused');
      removed.push(name);
      objects.delete(name);
    }
    return name;
  });
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(home, { recursive: true, force: true });
});

describe('selectTasks (go-to-k/cdkd#8402)', () => {
  const rec = (taskId: string, target: string, e: string) =>
    ({ taskId, target, engine: e }) as TaskRecord;
  const entries = [
    { id: '1', record: rec('1', 'A', 'here') },
    { id: '2', record: rec('2', 'A', 'there') },
    { id: '3', record: rec('3', 'B', 'here') },
    { id: '4', error: 'Invalid local task record' },
  ];
  it.each([
    ['A', 'here', ['1'], ['2']],
    ['B', 'here', ['3'], []],
    ['C', 'here', [], []],
    // No engine ID (a non-Docker client): nothing is on this engine.
    ['A', undefined, [], ['1', '2']],
  ])('target %s on engine %s', (target, engineId, stop, other) => {
    const s = selectTasks(entries, target, engineId);
    expect(s.stop.map((r) => r.taskId)).toEqual(stop);
    expect(s.otherEngine.map((r) => r.taskId)).toEqual(other);
    expect(s.unreadable.map((u) => u.id)).toEqual(['4']);
  });
  it('matches the recorded target exactly', () => {
    expect(selectTasks(entries, 'a', 'here').stop).toEqual([]);
    expect(selectTasks(entries, 'A ', 'here').stop).toEqual([]);
  });
});

describe('stopTargetTasks (go-to-k/cdkd#8402)', () => {
  it('stops every task of the target on this engine and leaves the rest', async () => {
    const a1 = task('Stack/A');
    const a2 = task('Stack/A');
    const b = task('Stack/B');
    await stopTargetTasks('Stack/A');
    expect(taskIds().sort()).toEqual([b.taskId]);
    for (const r of [a1, a2])
      expect(removed).toEqual(expect.arrayContaining([r.network, r.sidecar, ...r.containers]));
    expect(removed).not.toContain(b.network);
    expect(process.env['DOCKER_CONTEXT']).toBeUndefined();
  });
  it('is idempotent: no record or no match succeeds with an info line and no Docker call', async () => {
    const info = vi.spyOn(getLogger(), 'info');
    const said = 'No recorded task for target Stack/A. A task ID is 32 lowercase hexadecimal characters.';
    await stopTargetTasks('Stack/A');
    expect(info).toHaveBeenCalledWith(said);
    info.mockClear();
    task('Stack/B');
    await stopTargetTasks('Stack/A');
    expect(info).toHaveBeenCalledWith(said);
    expect(run).not.toHaveBeenCalled();
    expect(taskIds()).toHaveLength(1);
    info.mockRestore();
  });
  it('refuses a task of the target on another engine after stopping the rest', async () => {
    const here = task('Stack/A');
    const there = task('Stack/A', 'other');
    await expect(stopTargetTasks('Stack/A')).rejects.toThrow(
      new RegExp(`${there.taskId} \\(target Stack/A\\) belongs to another Docker engine`)
    );
    expect(taskIds()).toEqual([there.taskId]);
    expect(removed).toContain(here.network);
    expect(removed).not.toContain(there.network);
  });
  it('warns about an unreadable record and keeps it', async () => {
    const a = task('Stack/A');
    const bad = 'f'.repeat(32);
    const file = join(home, '.cdkd', 'local', 'tasks', `${bad}.json`);
    writeFileSync(file, '{');
    await expect(stopTargetTasks('Stack/A')).resolves.toBeUndefined();
    expect(existsSync(file)).toBe(true);
    expect(taskIds()).toEqual([bad]);
    expect(removed).toContain(a.network);
  });
  it('keeps the record of a task whose cleanup fails, still stopping the others', async () => {
    const stuck = task('Stack/A');
    const ok = task('Stack/A');
    failRm = stuck.network;
    await expect(stopTargetTasks('Stack/A')).rejects.toThrow(
      new RegExp(`Task ${stuck.taskId} \\(target Stack/A\\): [^]*Task record retained`)
    );
    expect(taskIds()).toEqual([stuck.taskId]);
    expect(removed).toContain(ok.network);
    failRm = undefined;
    await stopTargetTasks('Stack/A');
    expect(taskIds()).toEqual([]);
  });
});

describe('assertEndpointSubnetFree (go-to-k/cdkd#8402)', () => {
  it('makes no Docker call when no task is recorded', async () => {
    await assertEndpointSubnetFree();
    expect(run).not.toHaveBeenCalled();
  });
  it('lets the run proceed when the task directory cannot be read', async () => {
    mkdirSync(join(home, '.cdkd', 'local'), { recursive: true });
    writeFileSync(join(home, '.cdkd', 'local', 'tasks'), 'not a directory');
    await expect(assertEndpointSubnetFree()).resolves.toBeUndefined();
    expect(run).not.toHaveBeenCalled();
  });
  it('keeps the Docker context pinned for the run it lets through, and restores it on a refusal', async () => {
    const r = task('Stack/A');
    objects.delete(r.network);
    const engineHeld = await assertEndpointSubnetFree();
    expect(process.env['DOCKER_CONTEXT']).toBe('original');
    engineHeld!.restore();
    expect(process.env['DOCKER_CONTEXT']).toBeUndefined();
    task('Stack/B');
    await expect(assertEndpointSubnetFree()).rejects.toThrow(/endpoint subnet/);
    expect(process.env['DOCKER_CONTEXT']).toBeUndefined();
  });
  it('refuses while a recorded task network exists, naming the task ID and stop-task <target>, stopping nothing', async () => {
    const live = task('Stack/Other');
    const message = await assertEndpointSubnetFree().catch((e: Error) => e.message);
    expect(message).toContain('holds the ECS endpoint subnet');
    expect(message).toContain(`${live.taskId} (target Stack/Other)`);
    // Its own line: no punctuation sticks to a pasted target.
    expect(message).toMatch(/^    cdkd local stop-task Stack\/Other$/m);
    expect(taskIds()).toEqual([live.taskId]);
    expect(removed).toEqual([]);
    expect(process.env['DOCKER_CONTEXT']).toBeUndefined();
  });
  it.each([
    ['is not paste-safe', 'My Stack/$(x)'],
    ['reads as a task ID', 'a'.repeat(32)],
  ])('names the task ID command when the target %s', async (_label, target) => {
    const r = task(target);
    const message = await assertEndpointSubnetFree().catch((e: Error) => e.message);
    expect(message).toMatch(new RegExp(`^    cdkd local stop-task ${r.taskId}$`, 'm'));
    expect(message).not.toMatch(/cdkd local stop-task '<target>'/);
  });
  it('prints the target command once for several holders of one target', async () => {
    const a = task('Stack/A');
    const b = task('Stack/A');
    const message = await assertEndpointSubnetFree().catch((e: Error) => e.message);
    expect(message).toContain(`${a.taskId} (target Stack/A)`);
    expect(message).toContain(`${b.taskId} (target Stack/A)`);
    expect(String(message).match(/cdkd local stop-task Stack\/A$/gm)).toHaveLength(1);
  });
  it('a stopped task whose containers exited still holds the subnet through its network', async () => {
    const r = task('Stack/A');
    for (const c of r.containers) objects.delete(c);
    await expect(assertEndpointSubnetFree()).rejects.toThrow(r.taskId);
  });
  it.each([
    ['its network is gone', (r: TaskRecord) => objects.delete(r.network)],
    ['it is on another engine', () => (engine = 'other')],
    ['the network ownership cannot be proven', (r: TaskRecord) => objects.set(r.network, 'x')],
    [
      'the record is unreadable',
      (r: TaskRecord) =>
        writeFileSync(join(home, '.cdkd', 'local', 'tasks', `${r.taskId}.json`), '{'),
    ],
  ])('lets the run proceed when %s', async (_label, mutate) => {
    mutate(task('Stack/A'));
    (await assertEndpointSubnetFree())?.restore();
    expect(process.env['DOCKER_CONTEXT']).toBeUndefined();
  });
  it('lets the run proceed when Docker cannot report an engine', async () => {
    task('Stack/A');
    run.mockImplementation((args) => {
      if (args[0] === 'context') return 'original';
      throw new Error('daemon offline');
    });
    await expect(assertEndpointSubnetFree()).resolves.toBeUndefined();
    expect(process.env['DOCKER_CONTEXT']).toBeUndefined();
  });
});
