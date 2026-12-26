import type { ResourceProvider } from '../types/resource.js';

export function replaysCreatedResource(
  provider: Pick<ResourceProvider, 'idempotentCreateTypes' | 'resumingCreateTypes'> | undefined,
  resourceType: string | undefined
): boolean {
  return (
    replaysAmbiguousCreate(provider, resourceType) ||
    (resourceType !== undefined && provider?.resumingCreateTypes?.has(resourceType) === true)
  );
}

export function replaysAmbiguousCreate(
  provider: Pick<ResourceProvider, 'idempotentCreateTypes'> | undefined,
  resourceType: string | undefined
): boolean {
  return resourceType !== undefined && provider?.idempotentCreateTypes?.has(resourceType) === true;
}
