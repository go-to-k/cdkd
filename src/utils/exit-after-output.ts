type OutputStream = Pick<NodeJS.WriteStream, 'writableLength' | 'destroyed' | 'write'>;

let waitingExitCode: number | undefined;

/** The code of an exit that is waiting for its output to be read, if one is. */
export function exitCodeWaitingForOutput(): number | undefined {
  return waitingExitCode;
}

/**
 * Exits once stdout and stderr are written. Node writes to a pipe asynchronously on macOS, and
 * `process.exit()` drops what the reader has not taken yet. With nothing pending it exits at once.
 */
export function exitAfterOutput(
  code: number,
  streams: OutputStream[] = [process.stdout, process.stderr],
  exit: (code: number) => never = (c) => process.exit(c)
): never | Promise<never> {
  const pending = streams.filter((stream) => stream.writableLength > 0 && !stream.destroyed);
  if (pending.length === 0) return exit(code);
  waitingExitCode = code;
  return Promise.all(
    pending.map((stream) => new Promise<void>((done) => void stream.write('', () => done())))
  ).then(() => exit(code));
}
