import { stackLockTaken } from '../utils/stack-lock-taken.js';
import { exitCodeWaitingForOutput } from '../utils/exit-after-output.js';

export function installPipeCloseHandler(
  streams: NodeJS.WriteStream[] = [process.stdout, process.stderr],
  exit: (code: number) => never = (code) => process.exit(code)
): void {
  for (const stream of streams) {
    stream.on('error', (err: NodeJS.ErrnoException) => {
      // EIO on a TTY is a hung-up terminal: ignore it so hang-up work can finish. On a file or
      // pipe it is a real fault.
      if (err.code === 'EIO' && stream.isTTY === true) return;
      if (err.code !== 'EPIPE') {
        throw err;
      }
      // A reader that left (Ctrl-C ends `tee` too) must not end a run that changes a stack.
      if (stackLockTaken()) return;
      // A command that failed keeps its exit code when the reader leaves before the last output.
      exit(exitCodeWaitingForOutput() ?? 0);
    });
  }
}
