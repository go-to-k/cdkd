export function singleFlight(
  fn: () => Promise<void>,
  onError?: (err: unknown) => void
): () => Promise<void> {
  let promise: Promise<void> | undefined;
  return async (): Promise<void> => {
    if (!promise) {
      promise = (async () => {
        try {
          await fn();
        } catch (err) {
          if (onError) onError(err);
        }
      })();
    }
    await promise;
  };
}
