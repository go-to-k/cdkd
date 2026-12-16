/**
 * Property twin of `specs/tla/wiring-lifetime` (`MountedImpliesExists`,
 * `NamedBeforeEnd`, `StopReleases`: CdkdWiringLifetime.tla:209, :214, :218,
 * go-to-k/cdkd#8401): a retained task's app container and its forwarder
 * bind-mount the AWS wiring's temp dir. Whatever the order of the process
 * exit (the wiring's dispose), `stop-task` attempts whose app-container or
 * forwarder removal fails, and the final one, and whether the task record
 * can be written: while any container that mounts it may still run or
 * restart, the file exists; a dir taken off the dispose list is named by
 * the task record; and a successful `stop-task` leaves no dir behind.
 *
 * Driven through the REAL code: `recordTaskKeepingWiring`, `stopTask` and
 * cdk-local's real wiring (`resolveWorkloadAwsWiring`, its dispose), with
 * Docker mocked as in `detached-wiring-8401.test.ts`. The model's `Sweep` is
 * cdk-local's `sweepStaleResignDirs`, not exported to cdkd: its `kept` skip is
 * cdk-local's own test's subject. The `--keep-running` arm with no Docker
 * engine id, and the no-engine notice printed before the `--detach` health
 * wait (the model's `NoticeBeforeWait`), live in the command body and are
 * pinned in `local-run-task-command-body.test.ts`; a marker that cannot be
 * written (`markerFails`) is pinned in `detached-wiring-8401.test.ts`.
 */
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { rootCertificates } from 'node:tls';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';
import fc from 'fast-check';
import { setEmbedConfig } from 'cdk-local';
import { resolveWorkloadAwsWiring, setActiveWorkloadAwsWiring } from 'cdk-local/internal';
import { createEcsRunState } from '../../../src/local/ecs-task-runner/types.js';
import {
  newTaskIdentity,
  readTask,
  type TaskIdentity,
} from '../../../src/local/ecs-task-runner/detached-record.js';
import { recordTaskKeepingWiring } from '../../../src/local/ecs-task-runner/detached-wiring.js';
import { stopTask } from '../../../src/local/detached-tasks.js';

const SEED = Number(process.env['CDKD_PBT_SEED'] ?? 8401);
const NUM_RUNS = Number(process.env['CDKD_PBT_RUNS'] ?? 60);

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
  forwarder = 'b'.repeat(64),
  sidecar = 'c'.repeat(64),
  network = 'd'.repeat(64);

let home: string;
let identity: TaskIdentity;
let failRemove: boolean;
let failForwarder: boolean;

function runState(recordable: boolean) {
  const state = createEcsRunState();
  if (recordable)
    state.network = {
      networkId: network,
      networkName: 'temporary',
      sidecarContainerId: sidecar,
      sidecarIp: 'unused',
    };
  state.startedContainers.push({ name: 'app', id: container });
  state.forwarders.push({ name: 'fwd', id: forwarder, joined: true, container: 'app' });
  return state;
}

beforeEach(() => {
  setEmbedConfig({ cliName: 'cdkd local', binaryName: 'cdkd', productName: 'cdkd' });
  setActiveWorkloadAwsWiring(undefined);
  vi.stubEnv('DOCKER_CONTEXT', undefined);
  vi.stubEnv('DOCKER_HOST', undefined);
  vi.stubEnv('CDK_DOCKER', 'docker');
  run.mockImplementation((args) => {
    const name = args.at(-1)!;
    if (args[0] === 'context') return 'original';
    if (args[0] === 'info') return 'engine';
    if (args[1] === 'inspect') return `${name} ${identity.taskId} false`;
    if (args[1] === 'rm' && name === container && failRemove) throw new Error('daemon unavailable');
    if (args[1] === 'rm' && name === forwarder && failForwarder) throw new Error('forwarder busy');
    return name;
  });
});
afterEach(() => {
  setActiveWorkloadAwsWiring(undefined);
  setEmbedConfig(undefined);
  vi.unstubAllEnvs();
});

/** The model's actions after Retain, the last `stop` ending the scenario. */
type Op = 'exit' | 'stopAppFails' | 'stopForwarderFails' | 'stop';
const opArb = fc.array(
  fc.constantFrom<Op>('exit', 'stopAppFails', 'stopForwarderFails', 'stop'),
  { maxLength: 6 }
);

describe('wiring-lifetime property (CdkdWiringLifetime.tla, #8401)', () => {
  it('keeps the mounted files while a retained container may run, and leaves none behind', async () => {
    await fc.assert(
      fc.asyncProperty(fc.boolean(), opArb, async (recordFails, ops) => {
        home = mkdtempSync(join(tmpdir(), 'task-home-'));
        vi.stubEnv('HOME', home);
        vi.stubEnv('USERPROFILE', home);
        identity = newTaskIdentity('Stack/Task', 'detach', 'engine');
        failRemove = false;
        failForwarder = false;
        try {
          const ca = join(home, 'ca.pem');
          writeFileSync(ca, rootCertificates[0]!);
          const wiring = await resolveWorkloadAwsWiring({ caBundle: ca, env: {}, homeDir: home });
          setActiveWorkloadAwsWiring(wiring);
          const bundle = wiring.mounts[0]!.hostPath;
          const dir = dirname(bundle);

          // Retain (CdkdWiringLifetime.tla `Retain`).
          // An app container that may run or restart; the forwarder.
          let appAlive = true;
          let forwarderAlive = true;
          if (recordFails) {
            expect(() => recordTaskKeepingWiring(identity, runState(false))).toThrow(
              /Cannot retain task/
            );
            // The run removes its containers (`TearDown`); no owner is left.
            appAlive = false;
            forwarderAlive = false;
            expect(existsSync(dir)).toBe(false);
            expect(readTask(identity.taskId)).toBeUndefined();
          } else {
            recordTaskKeepingWiring(identity, runState(true));
          }

          const check = (): void => {
            // MountedImpliesExists
            if (appAlive || forwarderAlive) expect(existsSync(bundle)).toBe(true);
            // NamedBeforeEnd: a dir that survives belongs to the record.
            if (existsSync(dir)) expect(readTask(identity.taskId)?.wiringDirs).toEqual([dir]);
          };
          check();
          for (const op of ops) {
            if (op === 'exit') {
              // What the wiring's `process.once('exit')` hook runs.
              setActiveWorkloadAwsWiring(undefined);
            } else if (!recordFails && (appAlive || forwarderAlive)) {
              failRemove = op === 'stopAppFails';
              failForwarder = op === 'stopForwarderFails';
              if (failRemove || failForwarder) {
                await expect(stopTask(identity.taskId)).rejects.toThrow(/Retry/);
                // The app containers go first; the forwarders only once they are gone.
                if (!failRemove) appAlive = false;
              } else {
                await stopTask(identity.taskId);
                appAlive = false;
                forwarderAlive = false;
                // StopReleases
                expect(existsSync(dir)).toBe(false);
              }
            }
            check();
          }
        } finally {
          setActiveWorkloadAwsWiring(undefined);
          rmSync(home, { recursive: true, force: true });
        }
      }),
      { seed: SEED, numRuns: NUM_RUNS }
    );
  });
});
