import { AsyncLocalStorage } from 'node:async_hooks';

export interface CollectedWarning {
  message: string;
  /** Set when the warning says that a deploy may refuse or fail; the stack it concerns. */
  refusalOf?: string;
}

interface SinkScope {
  collect: (warning: CollectedWarning) => void;
  refusalOf?: string;
}

const sinkStore = new AsyncLocalStorage<SinkScope>();

/** Hands every warning logged under `fn` to `collect`, masked and uncolored, instead of printing it. */
export function withWarningSink<T>(collect: SinkScope['collect'], fn: () => T): T {
  return sinkStore.run({ collect }, fn);
}

export function currentWarningSink(): ((message: string) => void) | undefined {
  const scope = sinkStore.getStore();
  if (scope === undefined) return undefined;
  const { collect, refusalOf } = scope;
  return (message) => collect({ message, ...(refusalOf !== undefined && { refusalOf }) });
}

/** Logs a warning that a deploy of `stackName` may refuse or fail. */
export function warnOfRefusal(
  logger: { warn: (message: string) => void },
  stackName: string,
  message: string
): void {
  const scope = sinkStore.getStore();
  if (scope === undefined) logger.warn(message);
  else sinkStore.run({ ...scope, refusalOf: stackName }, () => logger.warn(message));
}
