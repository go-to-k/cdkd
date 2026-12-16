/**
 * go-to-k/cdkd#8401: a task that outlives cdkd (`run-task --detach`, a retained
 * `--keep-running` task) keeps the AWS wiring's temp files its containers
 * bind-mount, records them, and `local stop-task` removes them. Driven with a
 * REAL cdk-local wiring (its exit hook is `dispose`), Docker mocked.
 */
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { rootCertificates } from 'node:tls';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';
import { setEmbedConfig } from 'cdk-local';
import {
  resolveWorkloadAwsWiring,
  setActiveWorkloadAwsWiring,
} from 'cdk-local/internal';
import { createEcsRunState } from '../../../src/local/ecs-task-runner/types.js';
import {
  newTaskIdentity,
  readTask,
  type TaskIdentity,
} from '../../../src/local/ecs-task-runner/detached-record.js';
import { recordTaskKeepingWiring } from '../../../src/local/ecs-task-runner/detached-wiring.js';
import { stopTask } from '../../../src/local/detached-tasks.js';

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
  sidecar = 'c'.repeat(64),
  network = 'd'.repeat(64);

let home: string;
let identity: TaskIdentity;
let failRemove: boolean;

function runState() {
  const state = createEcsRunState();
  state.network = {
    networkId: network,
    networkName: 'temporary',
    sidecarContainerId: sidecar,
    sidecarIp: 'unused',
  };
  state.startedContainers.push({ name: 'app', id: container });
  return state;
}

/** cdk-local's wiring for `--ca-bundle`, active as in a run: its CA bundle is mounted. */
async function activeWiring(): Promise<string> {
  const ca = join(home, 'ca.pem');
  writeFileSync(ca, rootCertificates[0]!);
  const wiring = await resolveWorkloadAwsWiring({ caBundle: ca, env: {}, homeDir: home });
  setActiveWorkloadAwsWiring(wiring);
  return wiring.mounts[0]!.hostPath;
}

beforeEach(() => {
  setEmbedConfig({ cliName: 'cdkd local', binaryName: 'cdkd', productName: 'cdkd' });
  setActiveWorkloadAwsWiring(undefined);
  vi.stubEnv('DOCKER_CONTEXT', undefined);
  vi.stubEnv('DOCKER_HOST', undefined);
  vi.stubEnv('CDK_DOCKER', 'docker');
  home = mkdtempSync(join(tmpdir(), 'task-home-'));
  vi.stubEnv('HOME', home);
  vi.stubEnv('USERPROFILE', home);
  identity = newTaskIdentity('Stack/Task', 'detach', 'engine');
  failRemove = false;
  run.mockImplementation((args) => {
    const name = args.at(-1)!;
    if (args[0] === 'context') return 'original';
    if (args[0] === 'info') return 'engine';
    if (args[1] === 'inspect') return `${name} ${identity.taskId} false`;
    if (args[1] === 'rm' && name === container && failRemove) throw new Error('daemon unavailable');
    return name;
  });
});
afterEach(() => {
  setActiveWorkloadAwsWiring(undefined);
  setEmbedConfig(undefined);
  vi.unstubAllEnvs();
  rmSync(home, { recursive: true, force: true });
});

describe('the wiring temp files of a retained task (#8401)', () => {
  it('outlive the exit hook, are recorded with the task, and go with stop-task', async () => {
    const bundle = await activeWiring();
    recordTaskKeepingWiring(identity, runState());
    // Disposes the active wiring: what cdkd's exit hook runs.
    setActiveWorkloadAwsWiring(undefined);
    expect(readFileSync(bundle, 'utf8')).toContain('BEGIN CERTIFICATE');
    expect(readTask(identity.taskId)!.wiringDirs).toEqual([dirname(bundle)]);
    await stopTask(identity.taskId);
    expect(existsSync(dirname(bundle))).toBe(false);
    expect(readTask(identity.taskId)).toBeUndefined();
  });

  it('stay mounted while a container cannot be removed, then go on the retry', async () => {
    const bundle = await activeWiring();
    recordTaskKeepingWiring(identity, runState());
    failRemove = true;
    await expect(stopTask(identity.taskId)).rejects.toThrow(/Retry/);
    expect(existsSync(bundle)).toBe(true);
    failRemove = false;
    await stopTask(identity.taskId);
    expect(existsSync(dirname(bundle))).toBe(false);
  });

  it('go at once when the task cannot be recorded, leaving no unowned copy', async () => {
    const bundle = await activeWiring();
    const state = runState();
    state.network = undefined;
    expect(() => recordTaskKeepingWiring(identity, state)).toThrow(/Cannot retain task/);
    expect(existsSync(dirname(bundle))).toBe(false);
    expect(readTask(identity.taskId)).toBeUndefined();
  });

  it('records nothing extra without an active wiring', () => {
    recordTaskKeepingWiring(identity, runState());
    expect(readTask(identity.taskId)!).not.toHaveProperty('wiringDirs');
  });

  it('refuses a record naming any other directory, before touching Docker, and one the wiring never handed over', async () => {
    const bundle = await activeWiring();
    recordTaskKeepingWiring(identity, runState());
    const path = join(home, '.cdkd', 'local', 'tasks', identity.taskId + '.json');
    const record = JSON.parse(readFileSync(path, 'utf8'));
    const victim = mkdtempSync(join(tmpdir(), 'cdkd-ca-'));
    for (const wiringDirs of [
      [home],
      ['cdkd-ca-abcdef'],
      [`${tmpdir()}/x/../cdkd-ca-abcdef`],
      [join(tmpdir(), 'cdkd-other-abcdef')],
      ['/'],
      'x',
    ]) {
      writeFileSync(path, JSON.stringify({ ...record, wiringDirs }));
      await expect(stopTask(identity.taskId)).rejects.toThrow('Invalid local task record');
    }
    expect(run).not.toHaveBeenCalled();
    // A well-formed name the wiring never handed over (no kept marker).
    writeFileSync(path, JSON.stringify({ ...record, wiringDirs: [victim] }));
    await expect(stopTask(identity.taskId)).rejects.toThrow(/never handed over/);
    expect(existsSync(victim)).toBe(true);
    expect(existsSync(bundle)).toBe(true);
    rmSync(victim, { recursive: true, force: true });
  });
});
