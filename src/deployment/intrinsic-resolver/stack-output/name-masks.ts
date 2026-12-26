import type { IntrinsicFunctionResolver } from '../../intrinsic-function-resolver.js';
import { displayMasked } from '../masking-display.js';
import { displaySafe, displayStackName } from '../../../utils/display-safe.js';
import type { NamedRequestMasks, ResolverContext } from '../support.js';
import {
  MIN_NEEDLE_LENGTH,
  SECRET_MASK,
  hasMaskableValues,
  maskSecretsInError,
  unionOfSecretBags,
} from '../../secret-redaction.js';

/**
 * No minimum length: value bags miss short secrets inside longer names. A short key masks the whole
 * text instead.
 * Longest key first.
 */
const UNSHOWN_AWS_TEXT = `${SECRET_MASK} (AWS's text is not shown: it names a value cdkd masks)`;

export function positionalNameMask(
  _resolver: IntrinsicFunctionResolver,
  pairs: readonly (readonly [string, string])[]
): ((text: string) => string) | undefined {
  // Drop unmasked pairs BEFORE expanding, or a sanitized spelling gets rewritten back to the raw
  // one.
  const masking = pairs.filter(([raw, masked]) => raw !== '' && raw !== masked);
  // Where a key below the floor is masked out of a text, the masks spell it.
  if (masking.some(([raw]) => raw.length < MIN_NEEDLE_LENGTH)) return () => UNSHOWN_AWS_TEXT;
  const substitutions = masking
    .flatMap(([raw, masked]) => {
      // Each replacement must be at least as sanitized and as masked as its key.
      const shown = displaySafe(raw, { asciiOnly: true });
      // displayStackName prints a non-plain name inside a JSON string, so match the escaped
      // spelling too.
      const escaped = (text: string): string => JSON.stringify(text).slice(1, -1);
      // displayStackName cuts long names, which no whole-name key matches: replace the rendered
      // token too.
      const rendered = displayStackName(raw);
      const escapedPair = [
        ...(shown !== '' && escaped(shown) !== shown
          ? [[escaped(shown), escaped(displaySafe(masked, { asciiOnly: true }))] as const]
          : []),
        ...(rendered !== raw && rendered !== shown && rendered !== escaped(shown)
          ? [[rendered, displayStackName(displaySafe(masked, { asciiOnly: true }))] as const]
          : []),
      ];
      if (shown === raw) return [[raw, masked] as const, ...escapedPair];
      // Never substitute an empty key: it splices the replacement between every character.
      const shownMask = displaySafe(masked, { asciiOnly: true });
      return shown === '' || shownMask === ''
        ? [[raw, masked] as const]
        : ([[raw, masked] as const, [shown, shownMask] as const, ...escapedPair] as const);
    })
    .sort(([a], [b]) => b.length - a.length);
  if (substitutions.length === 0) return undefined;
  return (text: string): string => {
    let out = text;
    for (const [raw, masked] of substitutions) out = out.split(raw).join(masked);
    return out;
  };
}

/**
 * Clone the whole cause chain, not a wrapper: formatError prints `Caused by`, which would leak the
 * original.
 */
export function maskStateReadError(
  resolver: IntrinsicFunctionResolver,
  error: unknown,
  pairs: readonly (readonly [string, string])[],
  context?: ResolverContext
): never {
  throw maskNamedError(resolver, error, positionalNameMask(resolver, pairs), context);
}

export function maskNamedError(
  _resolver: IntrinsicFunctionResolver,
  error: unknown,
  extraMask: ((text: string) => string) | undefined,
  context?: ResolverContext
): unknown {
  // extraMask is not idempotent: apply it on the first pass only.
  let masked: unknown = error;
  let positional = extraMask;
  // One pass over the UNION of bags: bag by bag, a shorter needle cuts a longer one and the rest
  // prints.
  const union = unionOfSecretBags([
    context?.inheritedSecrets,
    context?.recordedSecretValues,
    context?.printingSecrets,
  ]);
  if (hasMaskableValues(union)) {
    masked = maskSecretsInError(masked, union, positional);
    positional = undefined;
  }
  // Apply the positional mask even with empty bags: a pair can differ by control characters alone.
  if (positional) masked = maskSecretsInError(masked, new Map(), positional);
  return masked;
}

export function namedRequestMasks(
  resolver: IntrinsicFunctionResolver,
  pairs: readonly (readonly [string, string])[],
  context?: ResolverContext
): NamedRequestMasks {
  // A producer-region guest's region is template-derived and quoted in endpoint errors, so mask it
  // too.
  const positional = positionalNameMask(
    resolver,
    resolver.explicitRegion !== undefined && resolver.explicitRegionLogText !== undefined
      ? [...pairs, [resolver.explicitRegion, resolver.explicitRegionLogText]]
      : pairs
  );
  const text = (message: string): string =>
    displayMasked(resolver, positional ? positional(message) : message, context);
  // displaySafe trims, so carry the leading spaces across to keep retry.ts's indent.
  const line = (message: string): string => {
    const indent = /^ */.exec(message)?.[0] ?? '';
    return indent + text(message.slice(indent.length));
  };
  return {
    error: (error) => maskNamedError(resolver, error, positional, context),
    text,
    retryLogger: {
      debug: (message) => resolver.logger.debug(line(message)),
      warn: (message) => resolver.logger.warn(line(message)),
    },
  };
}
