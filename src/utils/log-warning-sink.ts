import { AsyncLocalStorage } from 'node:async_hooks';

export interface CollectedWarning {
  message: string;
  /** Set when the warning says that a deploy may refuse or fail; the stack it concerns. */
  refusalOf?: string;
  /** Its source says it once in the whole run, so a collector must not drop it. */
  oncePerRun?: true;
}

interface SinkScope {
  collect: (warning: CollectedWarning) => void;
  refusalOf?: string;
  oncePerRun?: true;
}

const sinkStore = new AsyncLocalStorage<SinkScope>();

/** Hands every warning logged under `fn` to `collect`, masked and uncolored, instead of printing it. */
export function withWarningSink<T>(collect: SinkScope['collect'], fn: () => T): T {
  return sinkStore.run({ collect }, fn);
}

export function currentWarningSink(): ((message: string) => void) | undefined {
  const scope = sinkStore.getStore();
  if (scope === undefined) return undefined;
  const { collect, refusalOf, oncePerRun } = scope;
  return (message) =>
    collect({
      message,
      ...(refusalOf !== undefined && { refusalOf }),
      ...(oncePerRun && { oncePerRun }),
    });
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

/** Logs a warning that its caller never repeats in this run. */
export function warnOncePerRun(logger: { warn: (message: string) => void }, message: string): void {
  const scope = sinkStore.getStore();
  if (scope === undefined) logger.warn(message);
  else sinkStore.run({ ...scope, oncePerRun: true }, () => logger.warn(message));
}
