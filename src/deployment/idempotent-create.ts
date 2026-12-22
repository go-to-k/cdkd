import type { ResourceProvider } from '../types/resource.js';

export function replaysAmbiguousCreate(
  provider: Pick<ResourceProvider, 'idempotentCreateTypes'> | undefined,
  resourceType: string | undefined
): boolean {
  return resourceType !== undefined && provider?.idempotentCreateTypes?.has(resourceType) === true;
}
