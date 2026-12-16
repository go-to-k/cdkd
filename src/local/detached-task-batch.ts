import { safeMsg } from '../utils/display-safe.js';
import { getLogger } from '../utils/logger.js';
import { cdkdRemedy, pasteableCommand } from '../utils/pasteable-command.js';
import { dockerEngine, inspect, removeTaskResources } from './detached-tasks.js';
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

/**
 * Stop every selected task with `stop-task <id>`'s per-record semantics: a
 * record with no task left succeeds, a task on another Docker engine is
 * refused, and a failed cleanup keeps its record. Every selected task is
 * attempted before the failures are reported together.
 */
export async function stopTasks(selector: TaskSelector): Promise<void> {
  const logger = getLogger();
  const entries = readEntries();
  // No record: no Docker call, as `stop-task <id>` with no record.
  const engine = entries.length ? await dockerEngine() : undefined;
  try {
    const { stop, otherEngine, unreadable } = selectTasks(entries, selector, engine?.id);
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
      if ('all' in selector) {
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
    if (!stop.length && !failures.length) {
      logger.info(
        'target' in selector
          ? safeMsg`No recorded task for target ${selector.target} on this Docker engine.`
          : 'No recorded task on this Docker engine.'
      );
    }
    if (failures.length) throw new Error(failures.join('\n'));
  } finally {
    engine?.restore();
  }
}

/**
 * Refuse a run-task up front while a recorded task's network still exists on
 * this Docker engine: that network holds the endpoint subnet the new run needs
 * (go-to-k/cdkd#8402). With `replace`, the target's own tasks are stopped
 * first. Only positive evidence refuses — a record that cannot be read or a
 * network Docker cannot inspect leaves the decision to `docker network create`,
 * as before. No task record means no Docker call.
 */
export async function assertEndpointSubnetFree(target: string, replace = false): Promise<void> {
  if (!taskIds().length) return;
  if (replace) await stopTasks({ target });
  const entries = readEntries();
  if (!entries.length) return;
  const engine = await dockerEngine().catch(() => undefined);
  if (!engine) return;
  const holders: TaskRecord[] = [];
  try {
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
  } finally {
    engine.restore();
  }
  if (!holders.length) return;
  const lines = holders.map(
    (r) => `  Task ${describe(r)}: ${cdkdRemedy('cdkd local stop-task', r.taskId)}`
  );
  // A hint per holding target: stopping the NEW run's target frees nothing
  // when another target's task holds the subnet.
  const hints = [...new Set(holders.map((r) => r.target))].map(
    (t) =>
      pasteableCommand('cdkd local stop-task', [{ flag: '--target', value: t, hole: 'target' }])
        .command
  );
  const replaceHint = holders.some((r) => r.target === target)
    ? ', or pass --replace to run-task to stop this target first'
    : '';
  throw new Error(
    'A recorded local task still holds the ECS endpoint subnet, so this run cannot create its ' +
      `Docker network. Stop it first:\n${lines.join('\n')}\n` +
      `To stop every recorded task of a target, run ${hints.join(' / ')}${replaceHint}.`
  );
}
