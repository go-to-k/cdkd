import { safeMsg } from '../utils/display-safe.js';
import { getLogger } from '../utils/logger.js';
import { cdkdRemedy, pasteableCommand } from '../utils/pasteable-command.js';
import { dockerEngine, inspect, removeTaskResources, type TaskEngine } from './detached-tasks.js';
import {
  forgetTask,
  isTaskId,
  readTask,
  taskIds,
  type TaskRecord,
} from './ecs-task-runner/detached-record.js';

/**
 * `cdkd local stop-task <target>`, and the run-task preflight that refuses
 * while a recorded task still holds the ECS endpoint subnet
 * (go-to-k/cdkd#8402). Every run-task network takes the same link-local /24
 * (`ecs-network.ts`), so a retained task's network refuses the next run's
 * `docker network create` until `stop-task` removes it.
 */

/** One task record as read from disk: missing ones are already dropped. */
export type ReadEntry = { id: string; record: TaskRecord } | { id: string; error: string };

export interface TaskSelection {
  /** Of the target and on this engine: stop these. */
  stop: TaskRecord[];
  /** Of the target but recorded on another Docker engine. */
  otherEngine: TaskRecord[];
  /** Records that could not be read, so their target is unknown. */
  unreadable: { id: string; error: string }[];
}

/**
 * Pure selection over the records: the target string `run-task` recorded,
 * matched exactly as `list-tasks` prints it. An unreadable record cannot be
 * attributed to a target, so it is reported, never stopped.
 */
export function selectTasks(
  entries: readonly ReadEntry[],
  target: string,
  engineId: string | undefined
): TaskSelection {
  const selection: TaskSelection = { stop: [], otherEngine: [], unreadable: [] };
  for (const entry of entries) {
    if ('error' in entry) {
      selection.unreadable.push(entry);
      continue;
    }
    const { record } = entry;
    if (record.target !== target) continue;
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
 * Stop every recorded task of `target` with `stop-task <id>`'s per-record
 * semantics: a record with no task left succeeds, a task on another Docker
 * engine is refused, and a failed cleanup keeps its record. Every matching
 * task is attempted before the failures are reported together. No match
 * succeeds with an info line, and makes no Docker call.
 */
export async function stopTargetTasks(target: string): Promise<void> {
  const logger = getLogger();
  const entries = readEntries();
  const matches = entries.some((e) => 'record' in e && e.record.target === target);
  const engine = matches ? await dockerEngine() : undefined;
  try {
    const { stop, otherEngine, unreadable } = selectTasks(entries, target, engine?.id);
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
      failures.push(
        `Task ${describe(record)} belongs to another Docker engine. Switch to the original Docker context and retry.`
      );
    }
    for (const { id, error } of unreadable) {
      logger.warn(safeMsg`Skipping unreadable task record ${id}: ${error}`);
    }
    if (!stop.length && !failures.length) {
      logger.info(
        safeMsg`No recorded task for target ${target}. A task ID is 32 lowercase hexadecimal characters.`
      );
    }
    if (failures.length) throw new Error(failures.join('\n'));
  } finally {
    engine?.restore();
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
 * (go-to-k/cdkd#8402). It never stops a task: one the user detached on purpose
 * stays up. Only positive evidence refuses: an unreadable task directory or
 * record, an engine Docker cannot report, or a network Docker cannot inspect
 * leaves the decision to `docker network create`, as before. No task record
 * means no Docker call.
 *
 * When it pins the Docker context it returns that pin UNRESTORED, so the caller
 * starts the task on the engine it checked and restores the pin itself; on a
 * refusal it restores the pin before throwing.
 */
export async function assertEndpointSubnetFree(): Promise<TaskEngine | undefined> {
  if (!recordedIds().length) return undefined;
  const engine = await dockerEngine().catch(() => undefined);
  if (!engine) return undefined;
  try {
    let entries: ReadEntry[] = [];
    try {
      entries = readEntries();
    } catch {
      // As `recordedIds`: no evidence.
    }
    const holders: TaskRecord[] = [];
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
    if (holders.length) throw new Error(subnetHeldMessage(holders));
    return engine;
  } catch (err) {
    engine.restore();
    throw err;
  }
}

/**
 * The command that stops a holder: `stop-task <target>` when the target
 * prints as itself and cannot read as a task ID, else `stop-task <task-id>`.
 */
function stopCommand(record: TaskRecord): string {
  const byTarget = pasteableCommand('cdkd local stop-task', [
    { value: record.target, hole: 'target' },
  ]);
  return byTarget.exact && !isTaskId(record.target)
    ? byTarget.command
    : cdkdRemedy('cdkd local stop-task', record.taskId);
}

function subnetHeldMessage(holders: readonly TaskRecord[]): string {
  const tasks = holders.map((r) => `  Task ${describe(r)}`);
  // Each command on its own line, so no prose sticks to a pasted target, and
  // once per target however many of its tasks hold the subnet.
  const commands = [...new Set(holders.map(stopCommand))].map((c) => `    ${c}`);
  return (
    'A recorded local task still holds the ECS endpoint subnet, so this run cannot create its ' +
    `Docker network:\n${tasks.join('\n')}\nStop it first:\n${commands.join('\n')}`
  );
}
