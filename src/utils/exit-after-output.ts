type OutputStream = Pick<NodeJS.WriteStream, 'writableLength' | 'destroyed' | 'write'>;

let waiting = false;

/** Whether the process is about to exit and only waits for its last output to be read. */
export function exitWaitsForOutput(): boolean {
  return waiting;
}

/**
 * Exits once stdout and stderr are written. A write to a pipe can still be pending, and
 * `process.exit()` drops what the reader has not taken yet. With nothing pending it exits at once.
 */
export function exitAfterOutput(
  code: number,
  streams: OutputStream[] = [process.stdout, process.stderr],
  exit: (code: number) => never = (c) => process.exit(c)
): never | Promise<never> {
  const pending = streams.filter((stream) => stream.writableLength > 0 && !stream.destroyed);
  if (pending.length === 0) return exit(code);
  waiting = true;
  return Promise.all(
    pending.map((stream) => new Promise<void>((done) => void stream.write('', () => done())))
  ).then(() => exit(code));
}
