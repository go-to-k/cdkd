import type { ResourceProvider } from '../types/resource.js';
import { NEVER_READ_PROPERTIES } from './never-read-properties.js';
import { getSettledWriteOnlyPropertyPaths } from './write-only-properties.js';

/** Every path a read of the resource never returns: by the schema, or by its provider. */
export function neverReadPathsOf(
  provider: Pick<ResourceProvider, 'getDriftUnknownPaths'>,
  resourceType: string,
  properties: Record<string, unknown> | undefined
): (readonly string[])[] {
  const known = Object.hasOwn(NEVER_READ_PROPERTIES, resourceType)
    ? NEVER_READ_PROPERTIES[resourceType]!
    : [];
  return [
    ...getSettledWriteOnlyPropertyPaths(resourceType),
    ...[...known, ...(provider.getDriftUnknownPaths?.(resourceType, properties ?? {}) ?? [])].map(
      (path) => path.split('.')
    ),
  ];
}
