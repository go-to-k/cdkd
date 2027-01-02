import { stackLockTaken } from '../utils/stack-lock-taken.js';
import { exitWaitsForOutput } from '../utils/exit-after-output.js';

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
      // The exit under way keeps its code, and the other stream may still have output to deliver.
      if (exitWaitsForOutput()) return;
      exit(Number(process.exitCode ?? 0));
    });
  }
}
