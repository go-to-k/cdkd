import type { IntrinsicFunctionResolver } from '../intrinsic-function-resolver.js';
import type { CachedDynamicReference, ResolverContext } from './support.js';
import { resolveDynamicReferencesWithLogTwin } from './dynamic-refs/log-twin-pass.js';

export { resolveDynamicReferencesWithLogTwin };

export class DynamicReferenceCache {
  /**
   * Must stay per resolver (one per stack and region): a wider cache reuses another region's value
   * and skips secret recording.
   */
  readonly cachedDynamicReferences = new Map<string, CachedDynamicReference>();

  readonly warnedUnrecognizedSsmTypes = new Set<string>();
}

/**
 * PERSISTED text only: skips the template refusals, which would fail every retry there; template
 * leaves use `resolveTemplateLeafReferences`.
 */
export async function resolveDynamicReferences(
  resolver: IntrinsicFunctionResolver,
  value: string,
  context?: ResolverContext
): Promise<string> {
  return (
    await resolveDynamicReferencesWithLogTwin(resolver, value, value, context, undefined, true)
  ).result;
}

export async function resolveTemplateLeafReferences(
  resolver: IntrinsicFunctionResolver,
  value: string,
  context?: ResolverContext
): Promise<string> {
  return (await resolveDynamicReferencesWithLogTwin(resolver, value, value, context)).result;
}
