/** Turns by key: whoever joins a key waits for everyone who joined it earlier. */
export class KeyedLine {
  private readonly tails = new Map<string, Promise<void>>();

  /** Joins every key in one step, so two callers that share keys can never wait for each other. */
  join(keys: ReadonlySet<string>): { ahead: Promise<void> | undefined; leave: () => void } {
    let leave!: () => void;
    const mine = new Promise<void>((resolve) => {
      leave = resolve;
    });
    const tails = [...keys].flatMap((key) => this.tails.get(key) ?? []);
    const ahead = tails.length === 0 ? undefined : Promise.all(tails).then(() => undefined);
    // A waiter that gives up must not let the next one past those still ahead of both.
    const last = ahead === undefined ? mine : Promise.all([ahead, mine]).then(() => undefined);
    for (const key of keys) this.tails.set(key, last);
    void last.then(() => {
      for (const key of keys) if (this.tails.get(key) === last) this.tails.delete(key);
    });
    return { ahead, leave };
  }
}

export async function untilSettled(
  ahead: Promise<void>,
  throwIfStopped: () => void,
  sleep: (ms: number) => Promise<void>,
  pollMs = 1_000
): Promise<void> {
  let settled = false;
  const done = ahead.then(() => {
    settled = true;
  });
  while (!settled) {
    throwIfStopped();
    await Promise.race([done, sleep(pollMs)]);
  }
}
