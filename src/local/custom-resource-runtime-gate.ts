import { AsyncLocalStorage } from 'node:async_hooks';

import { getActiveWorkloadAwsWiring } from 'cdk-local/internal';

import { synthesizedStacks } from '../synthesis/synthesized-stacks.js';

function localAwsEmulatorActive(): boolean {
  return getActiveWorkloadAwsWiring()?.mode === 'emulator';
}

/**
 * Keep free of Docker machinery: the provider loads the runtime module only once this gate is
 * open.
 */

export const NO_LOCAL_CUSTOM_RESOURCES_FLAG = '--no-local-custom-resources';

let enabled = true;
let commandPath: string | undefined;

export function setLocalCustomResourceRuntimeEnabled(value: boolean, command?: string): void {
  enabled = value;
  commandPath = command;
}

export function localCustomResourceCommand(): string | undefined {
  return commandPath;
}

export function localCustomResourceRuntimeActive(): boolean {
  return enabled && localAwsEmulatorActive();
}

export function customResourcesRunWithoutApp(): boolean {
  return localCustomResourceRuntimeActive() && synthesizedStacks().length === 0;
}

const sentToEmulatorRuntime = new Set<string>();
const failedWithoutApp = new Set<string>();

export function noteSentToEmulatorRuntime(logicalId: string): void {
  if (customResourcesRunWithoutApp()) sentToEmulatorRuntime.add(logicalId);
}

export function noteCustomResourceFailure(logicalId: string): void {
  if (sentToEmulatorRuntime.has(logicalId)) failedWithoutApp.add(logicalId);
}

export function customResourcesFailedWithoutApp(): readonly string[] {
  return [...failedWithoutApp];
}

export function resetCustomResourceFailuresForTest(): void {
  sentToEmulatorRuntime.clear();
  failedWithoutApp.clear();
}

const destroyingStack = new AsyncLocalStorage<string>();

/** A destroy binds no naming scope; without this, a same-named resource in another stack can match. */
export function withCustomResourceStack<T>(stackName: string, fn: () => T): T {
  return destroyingStack.run(stackName, fn);
}

export function customResourceStackName(): string | undefined {
  return destroyingStack.getStore();
}
