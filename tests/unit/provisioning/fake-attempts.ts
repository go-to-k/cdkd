type Next = (args: object) => Promise<unknown>;

/** A fake SDK client's middleware stack: a send is one attempt, run through what was added. */
export function fakeAttempts() {
  let wrap = (next: Next): Next => next;
  return {
    middlewareStack: {
      addRelativeTo: (middleware: typeof wrap): void => {
        wrap = middleware;
      },
    },
    attempt: (send: () => Promise<unknown>): Promise<unknown> => wrap(send)({}),
  };
}
