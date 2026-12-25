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
  let unknown: readonly string[] = [];
  try {
    unknown = provider.getDriftUnknownPaths?.(resourceType, properties ?? {}) ?? [];
  } catch {
    // A path that is not known here only withholds more, and a capture must not fail for it.
  }
  return [
    ...getSettledWriteOnlyPropertyPaths(resourceType),
    ...[...known, ...unknown].map((path) => path.split('.')),
  ];
}
