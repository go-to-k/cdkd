import { execFile } from 'node:child_process';
import { basename } from 'node:path';
import { promisify } from 'node:util';
import { safeMsg } from '../utils/display-safe.js';
import { describeDockerFailure, getDockerCmd } from '../utils/docker-cmd.js';
import { getLogger } from '../utils/logger.js';
import { cdkdRemedy } from '../utils/pasteable-command.js';
import { dockerStopArgs } from './ecs-task-runner/cleanup.js';
import {
  forgetTask,
  readTask,
  removeProfile,
  removeWiringDirs,
  TASK_LABEL,
  taskIds,
  type TaskRecord,
} from './ecs-task-runner/detached-record.js';

const execFileAsync = promisify(execFile);
type Kind = 'container' | 'network' | 'volume';

async function docker(args: string[], missingKind?: Kind): Promise<string | undefined> {
  try {
    const { stdout } = await execFileAsync(getDockerCmd(), args);
    return stdout.trim();
  } catch (err) {
    const stderr = (err as { stderr?: string }).stderr ?? '';
    if (missingKind) {
      const id = args.at(-1)!;
      const message = stderr
        .trim()
        .replace(/^Error(?: response from daemon)?: /i, '')
        .toLowerCase();
      const key = id.toLowerCase();
      if (
        message === `no such ${missingKind}: ${key}` ||
        message === `${missingKind} ${key} not found` ||
        (missingKind === 'volume' && message === `get ${key}: no such volume`)
      )
        return undefined;
    }
    throw new Error(`Docker ${args[0]} failed: ${describeDockerFailure(err, args)}`);
  }
}

export interface TaskEngine {
  id: string;
  restore: () => void;
}

/** Pin Docker's mutable default for the lifetime of this CLI command.
 * Explicit connections, including a remote DOCKER_HOST, already take
 * precedence over the config file and must not be overridden. */
export async function dockerEngine(): Promise<TaskEngine | undefined> {
  // These clients support run-task but lack Docker's engine identity and
  // inspect contract. Preserve their manual cleanup workflow.
  if (/^(?:podman|nerdctl|finch)(?:\.exe)?$/i.test(basename(getDockerCmd()))) return undefined;
  const previous = process.env['DOCKER_CONTEXT'];
  const pin = !previous && !process.env['DOCKER_HOST'];
  const restore = (): void => {
    if (!pin) return;
    if (previous === undefined) delete process.env['DOCKER_CONTEXT'];
    else process.env['DOCKER_CONTEXT'] = previous;
  };
  if (pin) {
    // No argument selects the active context, including on Docker 20.10
    // where the newer "context show" subcommand is unavailable.
    const context = await docker(['context', 'inspect', '--format', '{{.Name}}']);
    if (!context) return undefined;
    process.env['DOCKER_CONTEXT'] = context;
  }
  try {
    const id = await docker(['info', '--format', '{{.ID}}']);
    if (id && id !== '<no value>') return { id, restore };
  } catch (err) {
    restore();
    throw err;
  }
  restore();
  return undefined;
}

/** Project only ownership and status, never the container environment. */
export async function inspect(
  kind: Kind,
  id: string,
  taskId: string
): Promise<'running' | 'stopped' | 'gone'> {
  const labels = kind === 'container' ? '.Config.Labels' : '.Labels';
  const key = kind === 'volume' ? '.Name' : '.Id';
  const status = kind === 'container' ? '{{.State.Running}}' : 'false';
  const format = `{{${key}}} {{index ${labels} "${TASK_LABEL}"}} ${status}`;
  const value = await docker([kind, 'inspect', '--format', format, id], kind);
  if (value === undefined) return 'gone';
  if (value === `${id} ${taskId} true`) return 'running';
  if (value === `${id} ${taskId} false`) return 'stopped';
  throw new Error(
    `Cannot verify ownership of Docker ${kind} ${id}. Check the task record and Docker context.`
  );
}

export async function listTasks() {
  const ids = taskIds();
  if (!ids.length) return [];
  const engine = await dockerEngine().catch(() => undefined);
  try {
    return await listRecordedTasks(ids, engine?.id);
  } finally {
    engine?.restore();
  }
}

async function listRecordedTasks(ids: string[], engine: string | undefined) {
  const rows = [];
  for (const id of ids) {
    let r: TaskRecord | undefined;
    try {
      r = readTask(id);
    } catch {
      getLogger().warn(
        safeMsg`Skipping unreadable task record ${id}. Check ~/.cdkd/local/tasks/${id}.json.`
      );
      continue;
    }
    if (!r) continue;
    const { taskId, target, createdAt, mode } = r;
    let status = 'UNKNOWN';
    if (engine === r.engine) {
      try {
        const states = await Promise.all(r.containers.map((c) => inspect('container', c, taskId)));
        status = states.includes('running') ? 'RUNNING' : 'STOPPED';
      } catch {
        // Keep the ID discoverable even if the daemon has become unavailable.
      }
    }
    rows.push({ taskId, target, mode, createdAt, status });
  }
  return rows.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}

async function remove(kind: Kind, id: string, record: TaskRecord, graceful = false): Promise<void> {
  const state = await inspect(kind, id, record.taskId);
  if (state === 'gone') return;
  if (graceful && state === 'running') {
    try {
      await docker(dockerStopArgs(id), kind);
    } catch {
      getLogger().debug('Docker stop failed. Retrying with forced container removal.');
    }
  }
  // -v removes the anonymous volumes with their container. Named volumes
  // are checked separately, even if a previous stop already removed the app.
  await docker([kind, 'rm', ...(kind === 'container' ? ['-f', '-v'] : []), id], kind);
}

export async function stopTask(id: string): Promise<void> {
  const record = readTask(id);
  if (!record) return;
  const engine = await dockerEngine();
  try {
    if (record.engine !== engine?.id) {
      throw new Error(
        'This task belongs to another Docker engine. Switch to the original Docker context and retry.'
      );
    }
    await removeTaskResources(record);
    forgetTask(id);
  } finally {
    engine?.restore();
  }
}

export async function removeTaskResources(record: TaskRecord): Promise<void> {
  const id = record.taskId;
  const failures: string[] = [];
  const attempt = async (step: () => Promise<void> | void): Promise<void> => {
    try {
      await step();
    } catch (err) {
      failures.push((err as Error).message);
    }
  };
  for (const c of record.containers) await attempt(() => remove('container', c, record, true));
  // Leave the mounts and network intact if an app could still be using them.
  if (!failures.length) {
    await attempt(() => removeProfile(record));
    for (const f of record.forwarders) await attempt(() => remove('container', f, record));
    await attempt(() => remove('container', record.sidecar, record));
    // The forwarders mount the wiring files too (CA bundle, sidecar config):
    // they go only once every container that mounts them is gone (#8401).
    if (!failures.length) await attempt(() => removeWiringDirs(record));
    await attempt(() => remove('network', record.network, record));
    for (const v of record.volumes) await attempt(() => remove('volume', v, record));
  }
  if (failures.length)
    throw new Error(
      `${failures.join('\n')}\nTask record retained. Retry with ${cdkdRemedy('cdkd local stop-task', id)}.`
    );
}
