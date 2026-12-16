import { Command } from 'commander';
import { listTasks, stopTask } from '../../local/detached-tasks.js';
import { stopTasks } from '../../local/detached-task-batch.js';
import { terminalSafe } from '../../utils/display-safe.js';
import { withErrorHandling } from '../../utils/error-handler.js';
import { reserveStdoutForPayload } from '../../utils/logger.js';

export function registerTaskCommands(local: Command): void {
  local
    .command('list-tasks')
    .description('List local ECS tasks retained by --detach or --keep-running.')
    .option('--json', 'Print the task list as a JSON array.')
    .action(
      withErrorHandling(async (options: { json?: boolean }) => {
        reserveStdoutForPayload();
        const rows = await listTasks();
        if (options.json) {
          process.stdout.write(JSON.stringify(rows) + '\n');
          return;
        }
        const lines = rows.map((r) =>
          [
            r.taskId,
            r.status.padEnd(7),
            r.mode.padEnd(12),
            r.createdAt,
            terminalSafe(r.target),
          ].join('  ')
        );
        process.stdout.write(
          [
            'TASK ID                           STATUS   MODE          CREATED                   TARGET',
            ...lines,
          ].join('\n') + '\n'
        );
      })
    );
  local
    .command('stop-task [task-id]')
    .description(
      'Stop a retained local ECS task and remove its containers, network, task volumes and temporary credentials. ' +
        'Pass a task ID, --target <target> or --all.'
    )
    .option('--target <target>', 'Stop every recorded task started for this run-task target.')
    .option('--all', 'Stop every recorded task on the current Docker engine.')
    .action(
      withErrorHandling(
        async (id: string | undefined, options: { target?: string; all?: boolean }) => {
          const given = [id !== undefined, options.target !== undefined, options.all === true];
          if (given.filter(Boolean).length !== 1) {
            throw new Error('Pass exactly one of a task ID, --target <target> or --all.');
          }
          if (id !== undefined) await stopTask(id);
          else if (options.target !== undefined) await stopTasks({ target: options.target });
          else await stopTasks({ all: true });
        }
      )
    );
}
