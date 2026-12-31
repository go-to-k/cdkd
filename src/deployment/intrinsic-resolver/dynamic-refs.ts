import type { IntrinsicFunctionResolver } from '../intrinsic-function-resolver.js';
import { IntrinsicResolutionRefusalError } from '../../utils/error-handler.js';
import { filledUnescaped } from '../../utils/json-text-mark.js';
import { cdkdRemedy, proseQuoted } from '../../utils/pasteable-command.js';
import { markNonRetryable } from '../retryable-errors.js';
import { dynamicReferenceTokens } from '../secret-redaction.js';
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

/**
 * Persisted text does not say whether `Fn::ToJsonString` wrote it, so whether CloudFormation escapes
 * a value a reference in it now has. A pinned one is the value the deploy wrote, as it wrote it.
 */
export function refuseUnescapedReference(
  leaf: string,
  filled: string,
  pins?: ReadonlyMap<string, string>
): string {
  if (!filledUnescaped(leaf, filled)) return filled;
  if (dynamicReferenceTokens(leaf).every((token) => pins?.has(token) === true)) return filled;
  throw markNonRetryable(
    new IntrinsicResolutionRefusalError(
      'Refusing to put the current value of a secret reference into a recorded JSON document: the ' +
        'value holds a quote, a backslash or a control character, and the record does not say ' +
        `whether it must be escaped there. Run ${proseQuoted(cdkdRemedy('cdkd deploy'))} for the stack of that record, which ` +
        'writes the document from the template, or give the secret a value without those characters.'
    )
  );
}

export async function resolveTemplateLeafReferences(
  resolver: IntrinsicFunctionResolver,
  value: string,
  context?: ResolverContext
): Promise<string> {
  return (await resolveDynamicReferencesWithLogTwin(resolver, value, value, context)).result;
}
