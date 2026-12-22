/** SDK clients set no socket timeout, so post-delete reads need a deadline or destroy can hang. */
export async function withReadDeadline<T>(
  read: (signal: AbortSignal) => Promise<T>,
  timeoutMs: number
): Promise<T> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      read(controller.signal),
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new Error(`the read did not answer within ${timeoutMs / 1000}s`)),
          timeoutMs
        );
        (timer as { unref?: () => void }).unref?.();
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    controller.abort();
  }
}
