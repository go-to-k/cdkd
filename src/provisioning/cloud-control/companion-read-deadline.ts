/**
 * go-to-k/cdkd#8557: runs a delete-companion read under a deadline, aborting
 * its pending calls when the deadline passes or the read ends. A read made
 * after the delete (a cross-region listing) must not hang the destroy: the
 * SDK clients set no socket timeout of their own.
 */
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
