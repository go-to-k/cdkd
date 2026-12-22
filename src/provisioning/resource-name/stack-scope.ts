import { AsyncLocalStorage } from 'node:async_hooks';

/**
 * `stackInstanceId` is `undefined` for a legacy (pre-v13) stack and for declared-names-only
 * scopes.
 */
export interface StackScope {
  stackName: string;
  stackInstanceId: string | undefined;
  nameGenerations: ReadonlyMap<string, number> | undefined;
}

export const stackScopeStore = new AsyncLocalStorage<StackScope & { beforeStateRead?: true }>();

export function withStackScopeBeforeStateRead<T>(
  stackName: string,
  fn: () => Promise<T>
): Promise<T> {
  return stackScopeStore.run(
    { stackName, stackInstanceId: undefined, nameGenerations: undefined, beforeStateRead: true },
    fn
  );
}

export function withStackScope<T>(scope: StackScope, fn: () => Promise<T>): Promise<T>;
export function withStackScope<T>(scope: StackScope, fn: () => T): T;
export function withStackScope<T>(scope: StackScope, fn: () => T | Promise<T>): T | Promise<T> {
  // Copied so later caller mutation renames nothing; `exit` keeps an outer `withNameGeneration`
  // binding out of a nested stack.
  return nameGenerationStore.exit(() =>
    stackScopeStore.run(
      {
        stackName: scope.stackName,
        stackInstanceId: scope.stackInstanceId,
        nameGenerations: scope.nameGenerations,
      },
      fn
    )
  );
}

interface NameGenerationOverride {
  logicalId: string;
  generation: number;
}

const nameGenerationStore = new AsyncLocalStorage<NameGenerationOverride>();

export function isNameGeneration(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

export function withNameGeneration<T>(
  binding: { logicalId: string; generation: number },
  fn: () => Promise<T>
): Promise<T>;
export function withNameGeneration<T>(
  binding: { logicalId: string; generation: number },
  fn: () => T
): T;
export function withNameGeneration<T>(
  binding: { logicalId: string; generation: number },
  fn: () => T | Promise<T>
): T | Promise<T> {
  if (!isNameGeneration(binding.generation)) {
    throw new Error(
      `cdkd internal error: name generation ${String(binding.generation)} for ${binding.logicalId} is not a non-negative integer`
    );
  }
  return nameGenerationStore.run(
    { logicalId: binding.logicalId, generation: binding.generation },
    fn
  );
}

export function currentNameGeneration(logicalId: string): number | undefined {
  const bound = nameGenerationStore.getStore();
  if (bound !== undefined && bound.logicalId === logicalId) return bound.generation;
  const scope = stackScopeStore.getStore();
  if (scope?.nameGenerations === undefined) {
    return scope?.stackInstanceId === undefined ? 0 : undefined;
  }
  return scope.nameGenerations.get(logicalId) ?? 0;
}

export function getCurrentStackName(): string | undefined {
  return stackScopeStore.getStore()?.stackName;
}

export function isBeforeStateRead(): boolean {
  return stackScopeStore.getStore()?.beforeStateRead === true;
}

// Never log the stack instance id: names derived from it must not be predictable from a log.
export function getCurrentStackInstanceId(): string | undefined {
  return stackScopeStore.getStore()?.stackInstanceId;
}

const skipPrefixStore = new AsyncLocalStorage<boolean>();

export function withSkipPrefix<T>(skip: boolean, fn: () => Promise<T>): Promise<T>;
export function withSkipPrefix<T>(skip: boolean, fn: () => T): T;
export function withSkipPrefix<T>(skip: boolean, fn: () => T | Promise<T>): T | Promise<T> {
  return skipPrefixStore.run(skip, fn);
}

export function getCurrentSkipPrefix(): boolean {
  return skipPrefixStore.getStore() ?? false;
}

/**
 * `undefined` (no scope) differs from `false`: a caller that never chose a naming scheme must not
 * be told records will be renamed.
 */
export function getExplicitSkipPrefix(): boolean | undefined {
  return skipPrefixStore.getStore();
}
