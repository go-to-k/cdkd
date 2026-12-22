export interface TaskUrgency {
  readonly urgent: boolean;
  /** True if this task is urgent, or any urgent task is queued for a slot. */
  readonly awaited: boolean;
  /** A listener must not throw: it runs synchronously inside `schedule()` or `promote()`. */
  onAwaited(listener: () => void): () => void;
}

export interface ScheduledTask<T> {
  readonly promise: Promise<T>;
  readonly promote: () => void;
  readonly cancel: () => boolean;
}

export interface ConcurrencyLimiter {
  schedule<T>(
    task: (signal: AbortSignal, urgency: TaskUrgency) => Promise<T>,
    options?: { background?: boolean }
  ): ScheduledTask<T>;
  readonly activeCount: number;
  readonly pendingCount: number;
}

export class BackgroundTaskCancelledError extends Error {
  constructor() {
    super('Background task cancelled');
    this.name = 'BackgroundTaskCancelledError';
  }
}

interface QueueEntry {
  urgent: boolean;
  start: () => void;
}

export function createConcurrencyLimiter(limit: number): ConcurrencyLimiter {
  if (!Number.isInteger(limit) || limit < 1) {
    throw new Error(`Concurrency limit must be a positive integer, got ${String(limit)}`);
  }
  let active = 0;
  const queue: QueueEntry[] = [];
  const urgentWaiterListeners = new Set<() => void>();
  const urgentQueued = (): boolean => queue.length > 0 && queue[0]!.urgent;
  const notifyUrgentWaiter = (): void => {
    for (const listener of [...urgentWaiterListeners]) listener();
  };

  const insert = (entry: QueueEntry): void => {
    if (!entry.urgent) {
      queue.push(entry);
      return;
    }
    const firstBackground = queue.findIndex((e) => !e.urgent);
    if (firstBackground === -1) queue.push(entry);
    else queue.splice(firstBackground, 0, entry);
  };

  const drain = (): void => {
    while (active < limit && queue.length > 0) {
      queue.shift()!.start();
    }
  };

  return {
    schedule<T>(
      task: (signal: AbortSignal, urgency: TaskUrgency) => Promise<T>,
      options?: { background?: boolean }
    ): ScheduledTask<T> {
      let resolveTask!: (value: T) => void;
      let rejectTask!: (reason: unknown) => void;
      const promise = new Promise<T>((resolve, reject) => {
        resolveTask = resolve;
        rejectTask = reject;
      });
      const controller = new AbortController();
      let settled = false;
      let released = false;
      const release = (): void => {
        if (released) return;
        released = true;
        active--;
        drain();
      };
      const promoteListeners = new Set<() => void>();
      const urgency: TaskUrgency = {
        get urgent() {
          return entry.urgent;
        },
        get awaited() {
          return entry.urgent || urgentQueued();
        },
        onAwaited: (listener) => {
          if (urgency.awaited) {
            listener();
            return () => {};
          }
          const remove = (): void => {
            promoteListeners.delete(once);
            urgentWaiterListeners.delete(once);
          };
          const once = (): void => {
            remove();
            listener();
          };
          promoteListeners.add(once);
          urgentWaiterListeners.add(once);
          return remove;
        },
      };
      const entry: QueueEntry = {
        urgent: options?.background !== true,
        start: () => {
          active++;
          // Calling the task inside `then` turns a synchronous throw into a rejection, so the slot
          // is still released.
          Promise.resolve()
            .then(() => task(controller.signal, urgency))
            .then(
              (value) => {
                if (settled) return;
                settled = true;
                resolveTask(value);
              },
              (error: unknown) => {
                if (settled) return;
                settled = true;
                rejectTask(error);
              }
            )
            .finally(release);
        },
      };
      insert(entry);
      drain();
      if (entry.urgent && queue.includes(entry)) notifyUrgentWaiter();
      return {
        promise,
        promote: () => {
          if (entry.urgent) return;
          entry.urgent = true;
          for (const listener of [...promoteListeners]) listener();
          const index = queue.indexOf(entry);
          if (index === -1) return;
          queue.splice(index, 1);
          insert(entry);
          notifyUrgentWaiter();
        },
        cancel: () => {
          if (entry.urgent || settled) return false;
          settled = true;
          const index = queue.indexOf(entry);
          if (index !== -1) {
            queue.splice(index, 1);
          } else {
            controller.abort();
            release();
          }
          rejectTask(new BackgroundTaskCancelledError());
          return true;
        },
      };
    },
    get activeCount() {
      return active;
    },
    get pendingCount() {
      return queue.length;
    },
  };
}
