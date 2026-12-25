/** Flushers are in memory only so an uninterrupted deploy pays no AWS call for them. */

export type ForceQuitFlush = () => Promise<string | undefined>;

export interface ForceQuitRegistration {
  /**
   * `false`: a force-quit flush writes the segment, so write none (else rollback replays twice);
   * resolves once it settles.
   */
  takeOver(): Promise<boolean>;
  unregister(): void;
}

export interface StartedForceQuitFlush {
  pending: number;
  done: Promise<string[]>;
}

interface Entry {
  flush: ForceQuitFlush;
  started?: Promise<string | undefined>;
}

const registered = new Set<Entry>();

const journalWrites = new Map<Promise<unknown>, string | undefined>();

let latestFlush: Promise<string[]> | undefined;

export function trackJournalWrite<T>(write: Promise<T>, stackName?: string): Promise<T> {
  // A test double may answer a bare value.
  const tracked = Promise.resolve(write);
  journalWrites.set(tracked, stackName);
  const untrack = (): void => {
    journalWrites.delete(tracked);
  };
  tracked.then(untrack, untrack);
  return tracked;
}

export function registerForceQuitFlush(flush: ForceQuitFlush): ForceQuitRegistration {
  const entry: Entry = { flush };
  registered.add(entry);
  return {
    takeOver: async (): Promise<boolean> => {
      registered.delete(entry);
      if (entry.started === undefined) return true;
      await entry.started.catch(() => undefined);
      return false;
    },
    unregister: (): void => {
      registered.delete(entry);
    },
  };
}

export type ForceQuitFlushRegistrar = (flush: ForceQuitFlush) => ForceQuitRegistration;

export async function withForceQuitFlushScope<T>(
  fn: (register: ForceQuitFlushRegistrar) => Promise<T>
): Promise<T> {
  const held: ForceQuitRegistration[] = [];
  try {
    return await fn((flush) => {
      const registration = registerForceQuitFlush(flush);
      held.push(registration);
      return registration;
    });
  } finally {
    for (const registration of held) registration.unregister();
  }
}

/**
 * Mark each flusher started synchronously before running it, so a later takeOver writes no second
 * segment.
 */
export function startForceQuitFlushes(): StartedForceQuitFlush {
  const entries = [...registered];
  registered.clear();
  for (const entry of entries) {
    entry.started = Promise.resolve().then(() => entry.flush());
  }
  const inFlight = [...journalWrites];
  const named = (results: PromiseSettledResult<string | undefined>[]): string[] =>
    results.flatMap((result) =>
      result.status === 'fulfilled' && result.value !== undefined ? [result.value] : []
    );
  const own = Promise.allSettled(
    inFlight.map(([write, stackName]) => write.then(() => stackName))
  ).then((written) =>
    Promise.allSettled(entries.map((entry) => entry.started!)).then((flushed) => [
      ...new Set([...named(written), ...named(flushed)]),
    ])
  );
  // A second force-quit handler of the same signal must not exit before the first one's flushes.
  const prior = latestFlush;
  const done =
    prior === undefined
      ? own
      : Promise.all([prior, own]).then(([before, now]) => [...new Set([...before, ...now])]);
  latestFlush = done;
  const settle = (): void => {
    if (latestFlush === done) latestFlush = undefined;
  };
  done.then(settle, settle);
  return { pending: entries.length + inFlight.length, done };
}

export function forceQuitFlushPending(): boolean {
  return registered.size > 0 || latestFlush !== undefined;
}

export function registeredForceQuitFlushCount(): number {
  return registered.size;
}

/**
 * Keep short: a cancelled GitHub Actions job gets SIGKILL ~2.5s after SIGTERM, and the journal
 * write must fit.
 */
export const FORCE_QUIT_STATE_WAIT_MS = 1000;
