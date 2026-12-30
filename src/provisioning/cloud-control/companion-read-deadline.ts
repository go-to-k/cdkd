/** Nothing came back in time: AWS may still have acted on the request. */
export class NoAnswerError extends Error {}

/** SDK clients set no socket timeout, so post-delete reads need a deadline or destroy can hang. */
export async function withReadDeadline<T>(
  read: (signal: AbortSignal) => Promise<T>,
  timeoutMs: number,
  what = 'the read'
): Promise<T> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      read(controller.signal),
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new NoAnswerError(`${what} did not answer within ${timeoutMs / 1000}s`)),
          timeoutMs
        );
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    controller.abort();
  }
}
