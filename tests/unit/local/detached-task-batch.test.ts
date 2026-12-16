import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';
import { createEcsRunState } from '../../../src/local/ecs-task-runner/types.js';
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
  stopTasks,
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
    [{ target: 'A' }, 'here', ['1'], ['2']],
    [{ target: 'B' }, 'here', ['3'], []],
    [{ target: 'C' }, 'here', [], []],
    [{ all: true as const }, 'here', ['1', '3'], ['2']],
    // No engine ID (a non-Docker client): nothing is on this engine.
    [{ all: true as const }, undefined, [], ['1', '2', '3']],
    [{ target: 'A' }, undefined, [], ['1', '2']],
  ])('%j on engine %s', (selector, engineId, stop, other) => {
    const s = selectTasks(entries, selector, engineId);
    expect(s.stop.map((r) => r.taskId)).toEqual(stop);
    expect(s.otherEngine.map((r) => r.taskId)).toEqual(other);
    expect(s.unreadable.map((u) => u.id)).toEqual(['4']);
  });
  it('matches the recorded target exactly', () => {
    expect(selectTasks(entries, { target: 'a' }, 'here').stop).toEqual([]);
    expect(selectTasks(entries, { target: 'A ' }, 'here').stop).toEqual([]);
  });
});

describe('stopTasks (go-to-k/cdkd#8402)', () => {
  it('--target stops every task of the target on this engine and leaves the rest', async () => {
    const a1 = task('Stack/A');
    const a2 = task('Stack/A');
    const b = task('Stack/B');
    await stopTasks({ target: 'Stack/A' });
    expect(taskIds().sort()).toEqual([b.taskId]);
    for (const r of [a1, a2]) expect(removed).toEqual(expect.arrayContaining([r.network, r.sidecar, ...r.containers]));
    expect(removed).not.toContain(b.network);
    expect(process.env['DOCKER_CONTEXT']).toBeUndefined();
  });
  it('is idempotent: no records means no Docker call, no match succeeds', async () => {
    await stopTasks({ target: 'Stack/A' });
    await stopTasks({ all: true });
    expect(run).not.toHaveBeenCalled();
    task('Stack/B');
    await stopTasks({ target: 'Stack/A' });
    expect(removed).toEqual([]);
    expect(taskIds()).toHaveLength(1);
  });
  it('--target makes no Docker call when only other targets are recorded', async () => {
    task('Stack/B');
    await stopTasks({ target: 'Stack/A' });
    expect(run).not.toHaveBeenCalled();
  });
  it('--target refuses a task of the target on another engine after stopping the rest', async () => {
    const here = task('Stack/A');
    const there = task('Stack/A', 'other');
    await expect(stopTasks({ target: 'Stack/A' })).rejects.toThrow(
      new RegExp(`${there.taskId} \\(target Stack/A\\) belongs to another Docker engine`)
    );
    expect(taskIds()).toEqual([there.taskId]);
    expect(removed).toContain(here.network);
    expect(removed).not.toContain(there.network);
  });
  it('--all stops every task on this engine and skips other engines without failing', async () => {
    task('Stack/A');
    task('Stack/B');
    const there = task('Stack/C', 'other');
    await stopTasks({ all: true });
    expect(taskIds()).toEqual([there.taskId]);
  });
  it('--all fails on an unreadable record and keeps it; --target only warns', async () => {
    const a = task('Stack/A');
    const bad = 'f'.repeat(32);
    const file = join(home, '.cdkd', 'local', 'tasks', `${bad}.json`);
    writeFileSync(file, '{');
    await expect(stopTasks({ target: 'Stack/A' })).resolves.toBeUndefined();
    expect(taskIds()).toEqual([bad]);
    task('Stack/A');
    await expect(stopTasks({ all: true })).rejects.toThrow(new RegExp(`Task ${bad}: Cannot parse`));
    expect(existsSync(file)).toBe(true);
    expect(taskIds()).toEqual([bad]);
    expect(removed).toContain(a.network);
  });
  it('keeps the record of a task whose cleanup fails, still stopping the others', async () => {
    const stuck = task('Stack/A');
    const ok = task('Stack/A');
    failRm = stuck.network;
    await expect(stopTasks({ target: 'Stack/A' })).rejects.toThrow(
      new RegExp(`Task ${stuck.taskId} \\(target Stack/A\\): [^]*Task record retained`)
    );
    expect(taskIds()).toEqual([stuck.taskId]);
    expect(removed).toContain(ok.network);
    failRm = undefined;
    await stopTasks({ target: 'Stack/A' });
    expect(taskIds()).toEqual([]);
  });
});

describe('assertEndpointSubnetFree (go-to-k/cdkd#8402)', () => {
  it('makes no Docker call when no task is recorded', async () => {
    await assertEndpointSubnetFree('Stack/A');
    expect(run).not.toHaveBeenCalled();
  });
  it('lets the run proceed when the task directory cannot be read', async () => {
    mkdirSync(join(home, '.cdkd', 'local'), { recursive: true });
    writeFileSync(join(home, '.cdkd', 'local', 'tasks'), 'not a directory');
    await expect(assertEndpointSubnetFree('Stack/A', true)).resolves.toBeUndefined();
    expect(run).not.toHaveBeenCalled();
  });
  it('keeps the Docker context pinned for the run it lets through, and restores it on a refusal', async () => {
    const r = task('Stack/A');
    objects.delete(r.network);
    const engineHeld = await assertEndpointSubnetFree('Stack/A');
    expect(process.env['DOCKER_CONTEXT']).toBe('original');
    engineHeld!.restore();
    expect(process.env['DOCKER_CONTEXT']).toBeUndefined();
    task('Stack/B');
    await expect(assertEndpointSubnetFree('Stack/A')).rejects.toThrow(/endpoint subnet/);
    expect(process.env['DOCKER_CONTEXT']).toBeUndefined();
  });
  it('refuses while a recorded task network exists, naming the task, its target and stop-task', async () => {
    const live = task('Stack/Other');
    const err = await assertEndpointSubnetFree('Stack/A').catch((e: Error) => e);
    expect(err).toBeInstanceOf(Error);
    const message = (err as Error).message;
    expect(message).toContain('holds the ECS endpoint subnet');
    expect(message).toContain(`${live.taskId} (target Stack/Other)`);
    expect(message).toContain(`cdkd local stop-task ${live.taskId}`);
    // The hint names the HOLDING target: stopping Stack/A would free nothing.
    expect(message).toContain('\n    cdkd local stop-task --target Stack/Other');
    expect(message).toMatch(/--target Stack\/Other$/m);
    expect(message).not.toContain('--target Stack/A');
    expect(message).not.toContain('--replace');
    expect(taskIds()).toEqual([live.taskId]);
    expect(removed).toEqual([]);
    expect(process.env['DOCKER_CONTEXT']).toBeUndefined();
  });
  it('withholds a target that is not paste-safe from the --target command', async () => {
    task('My Stack/$(x)');
    const message = await assertEndpointSubnetFree('Stack/A').catch((e: Error) => e.message);
    // Left to the per-ID command: a placeholder pasted as is matches nothing.
    expect(message).not.toContain('--target');
    expect(message).toMatch(/^    cdkd local stop-task [0-9a-f]{32}$/m);
  });
  it('a stopped task whose containers exited still holds the subnet through its network', async () => {
    const r = task('Stack/A');
    for (const c of r.containers) objects.delete(c);
    await expect(assertEndpointSubnetFree('Stack/A')).rejects.toThrow(r.taskId);
  });
  it('offers --replace and the target command when the holder is this target', async () => {
    const a = task('Stack/A');
    const b = task('Stack/B');
    const message = await assertEndpointSubnetFree('Stack/A').catch((e: Error) => e.message);
    expect(message).toContain(`cdkd local stop-task ${a.taskId}`);
    expect(message).toContain(`cdkd local stop-task ${b.taskId}`);
    expect(message).toContain('cdkd local stop-task --target Stack/A');
    expect(message).toContain('cdkd local stop-task --target Stack/B');
    expect(message).toContain('Or pass --replace to run-task');
  });
  it.each([
    ['its network is gone', (r: TaskRecord) => objects.delete(r.network)],
    ['it is on another engine', () => (engine = 'other')],
    ['the network ownership cannot be proven', (r: TaskRecord) => objects.set(r.network, 'x')],
    [
      'the record is unreadable',
      (r: TaskRecord) => writeFileSync(join(home, '.cdkd', 'local', 'tasks', `${r.taskId}.json`), '{'),
    ],
  ])('lets the run proceed when %s', async (_label, mutate) => {
    mutate(task('Stack/A'));
    (await assertEndpointSubnetFree('Stack/A'))?.restore();
    expect(process.env['DOCKER_CONTEXT']).toBeUndefined();
  });
  it('lets the run proceed when Docker cannot report an engine', async () => {
    task('Stack/A');
    run.mockImplementation((args) => {
      if (args[0] === 'context') return 'original';
      throw new Error('daemon offline');
    });
    await expect(assertEndpointSubnetFree('Stack/A')).resolves.toBeUndefined();
  });
  it('with replace, stops the target first and then proceeds', async () => {
    const old = task('Stack/A');
    await assertEndpointSubnetFree('Stack/A', true);
    expect(taskIds()).toEqual([]);
    expect(removed).toContain(old.network);
  });
  it('with replace, skips a task of the target recorded on another engine', async () => {
    const there = task('Stack/A', 'other');
    const here = task('Stack/A');
    (await assertEndpointSubnetFree('Stack/A', true))?.restore();
    expect(taskIds()).toEqual([there.taskId]);
    expect(removed).toContain(here.network);
  });
  it('with replace, fails when Docker cannot report the engine to stop on', async () => {
    task('Stack/A');
    run.mockImplementation((args) => {
      if (args[0] === 'context') return 'original';
      throw new Error('daemon offline');
    });
    await expect(assertEndpointSubnetFree('Stack/A', true)).rejects.toThrow(/Docker info failed/);
    expect(taskIds()).toHaveLength(1);
    expect(process.env['DOCKER_CONTEXT']).toBeUndefined();
  });
  it('with replace, probes the engine once: a failed probe is not retried by the stop', async () => {
    task('Stack/A');
    const original = run.getMockImplementation()!;
    let probes = 0;
    run.mockImplementation((args) => {
      if (args[0] === 'info' && ++probes === 1) throw new Error('daemon busy');
      return original(args);
    });
    await expect(assertEndpointSubnetFree('Stack/A', true)).rejects.toThrow(/Docker info failed/);
    expect(probes).toBe(1);
    expect(removed).toEqual([]);
    expect(taskIds()).toHaveLength(1);
  });
  it('with replace and no engine identity, stops nothing rather than probing again', async () => {
    const r = task('Stack/A');
    const original = run.getMockImplementation()!;
    let probes = 0;
    run.mockImplementation((args) => {
      if (args[0] === 'info' && ++probes === 1) return '<no value>';
      return original(args);
    });
    await expect(assertEndpointSubnetFree('Stack/A', true)).resolves.toBeUndefined();
    expect(probes).toBe(1);
    expect(removed).toEqual([]);
    expect(taskIds()).toEqual([r.taskId]);
    expect(process.env['DOCKER_CONTEXT']).toBeUndefined();
  });
  it('with replace, still refuses for a live task of ANOTHER target', async () => {
    task('Stack/A');
    const other = task('Stack/B');
    await expect(assertEndpointSubnetFree('Stack/A', true)).rejects.toThrow(other.taskId);
    expect(taskIds()).toEqual([other.taskId]);
  });
  it('with replace, fails when stopping the target fails and keeps its record', async () => {
    const stuck = task('Stack/A');
    failRm = stuck.network;
    await expect(assertEndpointSubnetFree('Stack/A', true)).rejects.toThrow(/Task record retained/);
    expect(taskIds()).toEqual([stuck.taskId]);
  });
});
