import { Command } from 'commander';
import { listTasks, stopTask } from '../../local/detached-tasks.js';
import { stopTargetTasks } from '../../local/detached-task-batch.js';
import { isTaskId } from '../../local/ecs-task-runner/detached-record.js';
import { displaySafe, stringifyJsonLine } from '../../utils/display-safe.js';
import { withErrorHandling } from '../../utils/error-handler.js';
import { reserveStdoutForPayload } from '../../utils/logger.js';
import { writeStdout } from '../../utils/terminal-write.js';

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
          process.stdout.write(`${stringifyJsonLine(rows)}\n`);
          return;
        }
        const lines = rows.map((r) =>
          [
            r.taskId,
            r.status.padEnd(7),
            r.mode.padEnd(12),
            r.createdAt,
            displaySafe(r.target),
          ].join('  ')
        );
        writeStdout(
          [
            'TASK ID                           STATUS   MODE          CREATED                   TARGET',
            ...lines,
          ].join('\n') + '\n'
        );
      })
    );
  local
    .command('stop-task <task-id-or-target>')
    .description(
      'Stop a retained local ECS task and remove its containers, network, task volumes and temporary credentials. ' +
        'A 32-character lowercase hexadecimal value is a task ID; anything else stops every recorded task of that run-task target.'
    )
    .action(
      withErrorHandling(async (arg: string) => {
        if (isTaskId(arg)) await stopTask(arg);
        else await stopTargetTasks(arg);
      })
    );
}
