import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';
import { createEcsRunState } from '../../../src/local/ecs-task-runner/types.js';
import {
  newTaskIdentity,
  readTask,
  recordTask,
  taskIds,
} from '../../../src/local/ecs-task-runner/detached-record.js';
import { dockerEngine, listTasks, stopTask } from '../../../src/local/detached-tasks.js';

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

const container = 'a'.repeat(64),
  helper = 'b'.repeat(64),
  sidecar = 'c'.repeat(64),
  network = 'd'.repeat(64);
const volume = 'cdkd-local-vol-0123abcd';
const ids = [container, helper, sidecar, network, volume];
let home: string;
let id: string;
let path: string;
let dir: string;
let creds: string;
let engine: string;
const gone = new Set<string>();
const mismatch = new Set<string>();
const removed: string[] = [];
let running: boolean;

beforeEach(() => {
  vi.stubEnv('DOCKER_CONTEXT', undefined);
  vi.stubEnv('DOCKER_HOST', undefined);
  vi.stubEnv('CDK_DOCKER', 'docker');
  home = mkdtempSync(join(tmpdir(), 'task-home-'));
  vi.stubEnv('HOME', home);
  vi.stubEnv('USERPROFILE', home);
  const identity = newTaskIdentity('Stack/Task', 'detach', 'engine');
  id = identity.taskId;
  path = join(home, '.cdkd', 'local', 'tasks', id + '.json');
  dir = mkdtempSync(join(tmpdir(), `cdkd-profile-creds-${id}-`));
  creds = join(dir, 'credentials');
  writeFileSync(creds, 'test-only');
  const state = createEcsRunState();
  state.network = {
    networkId: network,
    networkName: 'temporary',
    sidecarContainerId: sidecar,
    sidecarIp: 'unused',
  };
  state.startedContainers.push({ name: 'app', id: container });
  state.forwarders.push({ name: 'helper', id: helper, joined: true, container: 'app' });
  state.dockerVolumeNames.push(volume);
  recordTask(identity, state, creds);
  engine = 'engine';
  running = true;
  gone.clear();
  mismatch.clear();
  removed.length = 0;
  run.mockImplementation((args) => {
    const name = args.at(-1)!;
    if (args[0] === 'context') return 'original';
    if (args[0] === 'info') return engine;
    if (args[1] === 'inspect') {
      if (gone.has(name)) {
        const msg =
          args[0] === 'volume'
            ? `get ${name}: no such volume`
            : args[0] === 'network'
              ? `network ${name} not found`
              : `No such container: ${name}`;
        throw Object.assign(new Error('absent'), {
          stderr: `Error response from daemon: ${msg}\n`,
        });
      }
      return `${name} ${mismatch.has(name) ? 'foreign' : id} ${name === container && running}`;
    }
    if (args[1] === 'rm') {
      removed.push(name);
      gone.add(name);
    }
    return name;
  });
});
afterEach(() => {
  vi.unstubAllEnvs();
  for (const root of [home, dir]) rmSync(root, { recursive: true, force: true });
});

describe('local retained tasks', () => {
  it.each(['podman', '/usr/local/bin/nerdctl', 'Finch.exe'])(
    'preserves manual cleanup for %s',
    async (client) => {
      vi.stubEnv('CDK_DOCKER', client);
      expect(await dockerEngine()).toBeUndefined();
      expect((await listTasks())[0]?.status).toBe('UNKNOWN');
      await expect(stopTask(id)).rejects.toThrow(/another Docker engine/);
      expect(run).not.toHaveBeenCalled();
      expect(existsSync(creds)).toBe(true);
    }
  );
  it('lists valid tasks alongside unreadable or unsupported records without discarding them', async () => {
    const bad = 'f'.repeat(32);
    const broken = path.replace(id + '.json', bad + '.json');
    for (const data of ['{', JSON.stringify({ ...readTask(id), taskId: bad, version: 2 })]) {
      writeFileSync(broken, data);
      expect((await listTasks()).map((row) => row.taskId)).toEqual([id]);
      await expect(stopTask(bad)).rejects.toThrow(/record/);
      expect(readFileSync(broken, 'utf8')).toBe(data);
    }
  });
  it('requires the original temp root only while the profile directory exists', async () => {
    vi.stubEnv('TMPDIR', home);
    vi.stubEnv('TEMP', home);
    vi.stubEnv('TMP', home);
    await expect(stopTask(id)).rejects.toThrow(/TMPDIR/);
    expect(existsSync(creds)).toBe(true);
    rmSync(dir, { recursive: true });
    await stopTask(id);
    expect(taskIds()).toEqual([]);
  });
  it('lists public fields only, stops in dependency order and forgets a completed run', async () => {
    expect(statSync(path).mode & 0o777).toBe(0o600);
    expect(readFileSync(path, 'utf8')).not.toContain('test-only');
    expect(await listTasks()).toEqual([
      {
        taskId: id,
        target: 'Stack/Task',
        createdAt: expect.any(String),
        mode: 'detach',
        status: 'RUNNING',
      },
    ]);
    running = false;
    expect((await listTasks())[0]?.status).toBe('STOPPED');
    running = true;
    await stopTask(id);
    expect(run).toHaveBeenCalledWith(['stop', '-t', '10', container]);
    expect(run).toHaveBeenCalledWith(['container', 'rm', '-f', '-v', container]);
    expect(removed).toEqual(ids);
    expect(existsSync(dir)).toBe(false);
    expect(taskIds()).toEqual([]);
    run.mockClear();
    await stopTask(id);
    expect(run).not.toHaveBeenCalled();
  });
  it.each(ids)('refuses mismatched ownership, then retries %s', async (name) => {
    mismatch.add(name);
    await expect(stopTask(id)).rejects.toThrow(/ownership/);
    expect(removed).not.toContain(name);
    expect(readTask(id)).toBeDefined();
    if (name === container) expect(existsSync(creds)).toBe(true);
    mismatch.clear();
    await stopTask(id);
    expect(removed.sort()).toEqual([...ids].sort());
    expect(existsSync(path)).toBe(false);
  });
  it('recovers credentials after all Docker objects were manually removed', async () => {
    ids.forEach((n) => gone.add(n));
    await stopTask(id);
    expect(existsSync(dir)).toBe(false);
    expect(removed).toEqual([]);
  });
  it('keeps the record on an unavailable or different engine', async () => {
    engine = 'other';
    expect((await listTasks())[0]?.status).toBe('UNKNOWN');
    await expect(stopTask(id)).rejects.toThrow(/another Docker engine/);
    run.mockImplementation((args) => {
      if (args[0] === 'context') return 'original';
      throw new Error('daemon offline');
    });
    await expect(stopTask(id)).rejects.toThrow(/Docker info failed/);
    expect(process.env['DOCKER_CONTEXT']).toBeUndefined();
    expect(existsSync(creds)).toBe(true);
    expect(existsSync(path)).toBe(true);
    expect(removed).toEqual([]);
  });
  it('pins the selected context across every invocation even when the default changes', async () => {
    const original = run.getMockImplementation()!;
    let current = 'original';
    const seen: (string | undefined)[] = [];
    run.mockImplementation((args) => {
      if (args[0] === 'context') return current;
      seen.push(process.env['DOCKER_CONTEXT']);
      current = 'other';
      return original(args);
    });
    await stopTask(id);
    expect(run).toHaveBeenCalledWith(['context', 'inspect', '--format', '{{.Name}}']);
    expect(seen.length).toBeGreaterThan(5);
    expect(new Set(seen)).toEqual(new Set(['original']));
    expect(process.env['DOCKER_CONTEXT']).toBeUndefined();
  });
  it.each(['DOCKER_HOST', 'DOCKER_CONTEXT'])('respects explicit %s', async (key) => {
    vi.stubEnv(key, 'explicit');
    await stopTask(id);
    expect(run.mock.calls.some(([args]) => args[0] === 'context')).toBe(false);
    expect(process.env[key]).toBe('explicit');
  });
  it('keeps mounts and helpers while removal fails, then retries with force if stop fails', async () => {
    const original = run.getMockImplementation()!;
    let fail = 'inspect';
    run.mockImplementation((args) => {
      if (args.at(-1) === container && (args[1] === fail || args[0] === 'stop')) {
        throw new Error('daemon unavailable');
      }
      return original(args);
    });
    expect((await listTasks())[0]?.status).toBe('UNKNOWN');
    fail = 'rm';
    await expect(stopTask(id)).rejects.toThrow(/Retry/);
    expect(removed).toEqual([]);
    expect(existsSync(creds)).toBe(true);
    expect(existsSync(path)).toBe(true);
    expect(process.env['DOCKER_CONTEXT']).toBeUndefined();
    fail = '';
    await stopTask(id);
    expect(removed).toEqual(ids);
    expect(existsSync(creds)).toBe(false);
  });
  it('retains the record on a daemon error after a partial removal', async () => {
    const original = run.getMockImplementation()!;
    run.mockImplementation((args) => {
      if (args[0] === 'network' && args[1] === 'rm') throw new Error('network in use');
      return original(args);
    });
    await expect(stopTask(id)).rejects.toThrow(/Retry/);
    expect(existsSync(creds)).toBe(false);
    expect(removed).toContain(volume);
    expect(existsSync(path)).toBe(true);
    run.mockImplementation(original);
    await stopTask(id);
    expect(removed.at(-1)).toBe(network);
    expect(existsSync(path)).toBe(false);
  });
  it('refuses arbitrary paths, options and a record for a different run before touching Docker', async () => {
    for (const value of ['../bad', '--all', id.slice(1), id + '\n'])
      await expect(stopTask(value)).rejects.toThrow('Invalid task ID');
    const record = readTask(id)!;
    for (const change of [
      { taskId: 'a'.repeat(32) },
      { profileDir: home },
      { network: '-f' },
      { volumes: ['other'] },
      { containers: [1] },
      { version: 99 },
    ]) {
      writeFileSync(path, JSON.stringify({ ...record, ...change }));
      await expect(stopTask(id)).rejects.toThrow('Invalid local task record');
    }
    expect(run).not.toHaveBeenCalled();
  });
  it('never follows a substituted profile directory or recursively removes siblings', async () => {
    const other = join(home, 'other');
    mkdirSync(other);
    writeFileSync(join(other, 'credentials'), 'untouched');
    rmSync(dir, { recursive: true });
    symlinkSync(other, dir, 'dir');
    await expect(stopTask(id)).rejects.toThrow(/link/);
    expect(readFileSync(join(other, 'credentials'), 'utf8')).toBe('untouched');
    rmSync(dir);
    mkdirSync(dir);
    writeFileSync(join(dir, 'unrelated'), 'untouched');
    await expect(stopTask(id)).rejects.toThrow(/Retry/);
    expect(existsSync(join(dir, 'unrelated'))).toBe(true);
  });
});
