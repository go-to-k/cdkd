/**
 * Node exits 0 when the event loop drains, even with `main()` still pending; this turns that into
 * a failure.
 */

import { pasteableCommand } from '../utils/pasteable-command.js';
import { inspect } from 'node:util';
import { terminalSafe } from '../utils/display-safe.js';
import { writeStderr } from '../utils/terminal-write.js';
import { exitAfterOutput } from '../utils/exit-after-output.js';

export const UNSETTLED_COMMAND_EXIT_CODE = 70;

export function unsettledCommandMessage(): string {
  return (
    'Error: cdkd stopped before the command finished: it was waiting on work that ' +
    'nothing could resume, so the process ran out of things to do. This is most ' +
    'likely a cdkd bug; please report it at https://github.com/go-to-k/cdkd/issues. ' +
    'The command did not complete, and anything after the point it stopped did not run.\n' +
    'If the command takes a stack lock, it may still be held: it expires at its TTL, ' +
    'or, once no other cdkd process is working on the stack, ' +
    `release it with: ${pasteableCommand('cdkd force-unlock', [{ hole: 'stack-name' }]).command}\n`
  );
}

/** Must match the `code` of `CliUsageError` in `arg-parser.ts`. */
export const CLI_USAGE_ERROR_CODE = 'cdkd.invalidArgument';

export function runCli(main: () => Promise<void>): void {
  let settled = false;
  const onBeforeExit = (): void => {
    // Once only: writing the message can drain the loop again and re-fire `beforeExit`.
    process.off('beforeExit', onBeforeExit);
    if (settled) return;
    process.exitCode = UNSETTLED_COMMAND_EXIT_CODE;
    process.stderr.write(unsettledCommandMessage());
  };
  process.on('beforeExit', onBeforeExit);

  main().then(
    () => {
      settled = true;
    },
    async (error: unknown) => {
      settled = true;
      // Match by code: importing the class would load commander before `index.ts` answers a bare
      // `--version`.
      const usage = error as { code?: unknown; message?: unknown; exitCode?: unknown } | null;
      if (
        usage?.code === CLI_USAGE_ERROR_CODE &&
        typeof usage.message === 'string' &&
        typeof usage.exitCode === 'number'
      ) {
        writeStderr(`${usage.message}\n`);
        await exitAfterOutput(usage.exitCode);
        return;
      }
      console.error(
        'Fatal error:',
        terminalSafe(
          typeof error === 'string'
            ? error
            : inspect(error, { colors: process.stderr.hasColors?.() === true })
        )
      );
      await exitAfterOutput(1);
    }
  );
}
