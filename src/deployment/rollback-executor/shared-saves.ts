/**
 * Runs `save` one at a time, and lets every call made while one runs share the next. `save` must
 * read what it writes after it starts, so the shared save holds what each of its callers changed.
 */
export function sharedSaves<T>(save: () => Promise<T>): () => Promise<T> {
  let running: Promise<unknown> | undefined;
  let next: Promise<T> | undefined;
  const start = (): Promise<T> => {
    const now = save();
    const settled = now.then(
      () => undefined,
      () => undefined
    );
    running = settled;
    void settled.then(() => {
      if (running === settled) running = undefined;
    });
    return now;
  };
  return () => {
    if (next !== undefined) return next;
    if (running === undefined) return start();
    next = running.then(() => {
      next = undefined;
      return start();
    });
    return next;
  };
}
