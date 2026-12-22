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

export type ReadEntry = { id: string; record: TaskRecord } | { id: string; error: string };

export interface TaskSelection {
  stop: TaskRecord[];
  otherEngine: TaskRecord[];
  unreadable: { id: string; error: string }[];
}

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
    return [];
  }
}

/**
 * Never stops a task; refuses only on positive evidence. On success the Docker pin is left
 * unrestored.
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
      // Unreadable task records are not evidence that the subnet is held, so do not refuse the run
      // here.
    }
    const holders: TaskRecord[] = [];
    for (const entry of entries) {
      if ('error' in entry || entry.record.engine !== engine.id) continue;
      const { record } = entry;
      try {
        if ((await inspect('network', record.network, record.taskId)) !== 'gone')
          holders.push(record);
      } catch {
        // Unprovable ownership or a daemon failure is not evidence that the subnet is held, so do
        // not refuse the run here.
      }
    }
    if (holders.length) throw new Error(subnetHeldMessage(holders));
    return engine;
  } catch (err) {
    engine.restore();
    throw err;
  }
}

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
  const commands = [...new Set(holders.map(stopCommand))].map((c) => `    ${c}`);
  return (
    'A recorded local task still holds the ECS endpoint subnet, so this run cannot create its ' +
    `Docker network:\n${tasks.join('\n')}\nStop it first:\n${commands.join('\n')}`
  );
}
