import { safeMsg } from '../utils/display-safe.js';
import { getLogger } from '../utils/logger.js';
import { cdkdRemedy, pasteableCommand } from '../utils/pasteable-command.js';
import { dockerEngine, inspect, removeTaskResources, type TaskEngine } from './detached-tasks.js';
import {
  forgetTask,
  readTask,
  taskIds,
  type TaskRecord,
} from './ecs-task-runner/detached-record.js';

/**
 * `cdkd local stop-task --target <target>` / `--all`, and the run-task
 * preflight that refuses while a recorded task still holds the ECS endpoint
 * subnet (go-to-k/cdkd#8402). Every run-task network takes the same
 * link-local /24 (`ecs-network.ts`), so a retained task's network refuses the
 * next run's `docker network create` until `stop-task` removes it.
 */

export type TaskSelector = { target: string } | { all: true };

/** One task record as read from disk: missing ones are already dropped. */
export type ReadEntry = { id: string; record: TaskRecord } | { id: string; error: string };

export interface TaskSelection {
  /** On this engine and in scope: stop these. */
  stop: TaskRecord[];
  /** In scope but recorded on another Docker engine. */
  otherEngine: TaskRecord[];
  /** Records that could not be read, so their target is unknown. */
  unreadable: { id: string; error: string }[];
}

/**
 * Pure selection over the records. `--target` matches the target string
 * `run-task` recorded, exactly as `list-tasks` prints it. `--all` scopes to
 * every record, so an unreadable one is in scope; `--target` cannot attribute
 * an unreadable record to a target, so it reports it without failing.
 */
export function selectTasks(
  entries: readonly ReadEntry[],
  selector: TaskSelector,
  engineId: string | undefined
): TaskSelection {
  const selection: TaskSelection = { stop: [], otherEngine: [], unreadable: [] };
  for (const entry of entries) {
    if ('error' in entry) {
      selection.unreadable.push(entry);
      continue;
    }
    const { record } = entry;
    if ('target' in selector && record.target !== selector.target) continue;
    if (engineId !== undefined && record.engine === engineId) selection.stop.push(record);
    else selection.otherEngine.push(record);
  }
  return selection;
}

function readEntries(): ReadEntry[] {
  const entries: ReadEntry[] = [];
  for (const id of taskIds()) {
    try {
      const record = readTask(id);
      // Removed by a concurrent stop since the listing: nothing to do.
      if (record) entries.push({ id, record });
    } catch (err) {
      entries.push({ id, error: (err as Error).message });
    }
  }
  return entries;
}

function describe(record: TaskRecord): string {
  return safeMsg`${record.taskId} (target ${record.target})`;
}

/** How `run-task --replace` differs from `stop-task --target`. */
export interface StopTasksOptions {
  /**
   * Skip, rather than refuse, a task of the target recorded on another Docker
   * engine: it does not hold this engine's subnet, so it must not block the
   * replacing run any more than it blocks a plain one.
   */
  skipOtherEngine?: boolean;
  /** Say nothing when no task matched: the replacing run has nothing to report. */
  quiet?: boolean;
  /**
   * The engine the caller already resolved and pinned, `undefined` when it has
   * no identity. Given, `stopTasks` neither probes nor restores one of its own,
   * so the stop happens on the engine the caller goes on to use.
   */
  engine?: { id: string } | undefined;
}

/** Whether a record could be in scope, read before any Docker call. */
function inScope(entry: ReadEntry, selector: TaskSelector): boolean {
  return 'all' in selector || ('record' in entry && entry.record.target === selector.target);
}

/**
 * Stop every selected task with `stop-task <id>`'s per-record semantics: a
 * record with no task left succeeds, a task on another Docker engine is
 * refused, and a failed cleanup keeps its record. Every selected task is
 * attempted before the failures are reported together.
 */
export async function stopTasks(
  selector: TaskSelector,
  opts: StopTasksOptions = {}
): Promise<void> {
  const logger = getLogger();
  const entries = readEntries();
  // Nothing in scope: no Docker call, as `stop-task <id>` with no record.
  const own =
    !('engine' in opts) && entries.some((e) => inScope(e, selector))
      ? await dockerEngine()
      : undefined;
  const engineId = 'engine' in opts ? opts.engine?.id : own?.id;
  try {
    const { stop, otherEngine, unreadable } = selectTasks(entries, selector, engineId);
    const failures: string[] = [];
    for (const record of stop) {
      try {
        await removeTaskResources(record);
        forgetTask(record.taskId);
        logger.info(safeMsg`Stopped task ${describe(record)}.`);
      } catch (err) {
        // The cleanup error is multi-line and already names the retry command.
        failures.push(`Task ${describe(record)}: ${(err as Error).message}`);
      }
    }
    for (const record of otherEngine) {
      // `--all` means every task on THIS engine; `--target` names the task.
      if ('all' in selector || opts.skipOtherEngine) {
        logger.info(safeMsg`Skipped task ${describe(record)}: recorded on another Docker engine.`);
      } else {
        failures.push(
          `Task ${describe(record)} belongs to another Docker engine. Switch to the original Docker context and retry.`
        );
      }
    }
    for (const { id, error } of unreadable) {
      if ('all' in selector) failures.push(`Task ${id}: ${error}`);
      else logger.warn(safeMsg`Skipping unreadable task record ${id}: ${error}`);
    }
    if (!stop.length && !failures.length && !opts.quiet) {
      logger.info(
        'target' in selector
          ? safeMsg`No recorded task for target ${selector.target} on this Docker engine.`
          : 'No recorded task on this Docker engine.'
      );
    }
    if (failures.length) throw new Error(failures.join('\n'));
  } finally {
    own?.restore();
  }
}

function recordedIds(): string[] {
  try {
    return taskIds();
  } catch {
    // An unreadable task directory is no evidence that a task holds the subnet.
    return [];
  }
}

/**
 * Refuse a run-task up front while a recorded task's network still exists on
 * this Docker engine: that network holds the endpoint subnet the new run needs
 * (go-to-k/cdkd#8402). With `replace`, the target's own tasks on this engine
 * are stopped first. Only positive evidence refuses: an unreadable task
 * directory or record, or a network Docker cannot inspect, leaves the decision
 * to `docker network create`, as before. No task record means no Docker call.
 *
 * When it pins the Docker context it returns that pin UNRESTORED, so the caller
 * starts the task on the engine it checked and restores the pin itself; on a
 * refusal it restores the pin before throwing.
 */
export async function assertEndpointSubnetFree(
  target: string,
  replace = false
): Promise<TaskEngine | undefined> {
  if (!recordedIds().length) return undefined;
  let engine: TaskEngine | undefined;
  try {
    engine = await dockerEngine();
  } catch (err) {
    // `--replace` must stop on the engine the task then starts on; a stop
    // with a pin of its own could land on another one. A plain run proceeds.
    if (replace) throw err;
    return undefined;
  }
  try {
    if (replace) await stopTasks({ target }, { skipOtherEngine: true, quiet: true, engine });
    if (!engine) return undefined;
    const holders: TaskRecord[] = [];
    let entries: ReadEntry[] = [];
    try {
      entries = readEntries();
    } catch {
      // As `recordedIds`: no evidence.
    }
    for (const entry of entries) {
      if ('error' in entry || entry.record.engine !== engine.id) continue;
      const { record } = entry;
      try {
        if ((await inspect('network', record.network, record.taskId)) !== 'gone')
          holders.push(record);
      } catch {
        // Ownership unprovable or the daemon failed: no evidence either way.
      }
    }
    if (holders.length) throw new Error(subnetHeldMessage(holders, target));
    return engine;
  } catch (err) {
    engine?.restore();
    throw err;
  }
}

function subnetHeldMessage(holders: readonly TaskRecord[], target: string): string {
  const lines = holders.map(
    (r) => `  Task ${describe(r)}:\n    ${cdkdRemedy('cdkd local stop-task', r.taskId)}`
  );
  // One command per holding target, each on its own line so no prose sticks to
  // it; a target that cannot be printed as itself is left to the ID commands.
  const byTarget = [...new Set(holders.map((r) => r.target))]
    .map((t) =>
      pasteableCommand('cdkd local stop-task', [{ flag: '--target', value: t, hole: 'target' }])
    )
    .filter((c) => c.exact)
    .map((c) => `    ${c.command}`);
  const replace = holders.some((r) => r.target === target)
    ? '\nOr pass --replace to run-task to stop the tasks of this target first.'
    : '';
  return (
    'A recorded local task still holds the ECS endpoint subnet, so this run cannot create its ' +
    `Docker network. Stop it first:\n${lines.join('\n')}` +
    (byTarget.length ? `\nTo stop every recorded task of a target:\n${byTarget.join('\n')}` : '') +
    replace
  );
}
