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
      exit(0);
    });
  }
}
