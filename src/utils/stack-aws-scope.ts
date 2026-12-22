/** Loaded by plain node: keep relative imports type-only. */
import { AsyncLocalStorage } from 'node:async_hooks';
import type { AwsClients } from './aws-clients.ts';

export interface StackAwsScope {
  readonly region: string;
  readonly clients: AwsClients;
}

const storage = new AsyncLocalStorage<StackAwsScope>();

export function runInStackAwsScope<T>(scope: StackAwsScope, fn: () => T): T {
  if (typeof scope.region !== 'string' || scope.region === '') {
    throw new Error('runInStackAwsScope requires a non-empty region');
  }
  return storage.run(scope, fn);
}

export function currentStackAwsScope(): StackAwsScope | undefined {
  return storage.getStore();
}

/**
 * Use instead of process.env.AWS_REGION in deploy-reachable code: the env cannot tell concurrently
 * deploying stacks apart.
 */
export function ambientRegion(): string | undefined {
  return storage.getStore()?.region ?? process.env['AWS_REGION'];
}
