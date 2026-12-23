import { AsyncLocalStorage } from 'node:async_hooks';

type WarningSink = (message: string) => void;

const sinkStore = new AsyncLocalStorage<WarningSink>();

/** Hands every warning logged under `fn` to `sink`, masked and uncolored, instead of printing it. */
export function withWarningSink<T>(sink: WarningSink, fn: () => T): T {
  return sinkStore.run(sink, fn);
}

export function currentWarningSink(): WarningSink | undefined {
  return sinkStore.getStore();
}
