import type { IntrinsicFunctionResolver } from '../intrinsic-function-resolver.js';
import { displaySafe } from '../../utils/display-safe.js';
import { UNSHOWABLE_VALUE } from '../../utils/pasteable-command.js';
import { stripControlChars } from '../../utils/regexp.js';
import { type ResolverContext, boundAltered, isLogInert, isLogInertJson } from './support.js';
import { logTextOfLeaf, maskSecretsRaw } from './masking.js';
import {
  type OperandProvenance,
  maskedLookupText,
  operandDisplayTainted,
} from './display-taint.js';
import { SECRET_MASK } from '../secret-redaction.js';

export type ResolverMasker = IntrinsicFunctionResolver;

/** Mask leaves and keys BEFORE encoding: JSON escaping hides a literal needle. */
/** @internal */
export function maskValueLeaves(
  masker: ResolverMasker,
  value: unknown,
  context?: ResolverContext
): unknown {
  // A Map, not a visited Set: a repeated non-cyclic sub-object must still render.
  const done = new Map<object, unknown>();
  const walk = (node: unknown): unknown => {
    if (typeof node === 'string') {
      return displayMasked(masker, node, context);
    }
    if (node === null || typeof node !== 'object') return node;
    const memo = done.get(node);
    if (memo !== undefined) return memo;
    if (Array.isArray(node)) {
      const out: unknown[] = [];
      done.set(node, out);
      for (const item of node) out.push(walk(item));
      return out;
    }
    // Null prototype, so a masked key of `__proto__` stays an own key.
    const out: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
    done.set(node, out);
    for (const [key, child] of Object.entries(node as Record<string, unknown>)) {
      // allow-template-keyed-bag-read: `out` is `Object.create(null)` two lines
      // up, so this write has no inherited setter to reach — which is the whole
      // reason the receiver was changed from `{}`. The critic's own
      // `Object.create(null)` arm does not fire here because the bag is
      // declared inside this arrow rather than an enclosing scope.
      out[displayMasked(masker, key, context)] = walk(child);
    }
    return out;
  };
  return walk(value);
}

/**
 * Mask, strip, mask: stripping control characters can rejoin a split plaintext, or break a needle
 * that matched before.
 */
function maskThenStripThenMask(
  masker: ResolverMasker,
  value: string,
  context?: ResolverContext
): string {
  return maskSecretsRaw(masker, stripControlChars(maskSecretsRaw(masker, value, context)), context);
}

/** @internal */
export function displayMasked(
  masker: ResolverMasker,
  value: string,
  context?: ResolverContext
): string {
  return displaySafe(maskThenStripThenMask(masker, value, context));
}

/**
 * `redacted` and `structured` are set by the caller from what produced the text, never inferred
 * from the text.
 */
/** @internal */
export function logRender(
  masker: ResolverMasker,
  value: string,
  context: ResolverContext | undefined,
  opts: { readonly structured?: boolean; readonly redacted?: boolean } = {}
): string {
  const shown = displayMasked(masker, value, context);
  if (opts.redacted === true && shown === '<redacted>') return shown;
  const inert = opts.structured === true ? isLogInertJson(shown) : isLogInert(shown);
  return inert ? shown : UNSHOWABLE_VALUE;
}

/** For operands and results, not names: only provenance can mask a 1-3 character secret. */
/** @internal */
export function logOperand(
  masker: ResolverMasker,
  value: string,
  context: ResolverContext | undefined,
  opts: {
    readonly structured?: boolean;
    readonly redacted?: boolean;
    readonly render?: 'plain' | ((text: string) => string);
  } & OperandProvenance = {}
): string {
  const render = opts.render;
  const shown =
    render === 'plain'
      ? displayMasked(masker, value, context)
      : typeof render === 'function'
        ? render(value)
        : logRender(masker, value, context, opts);
  return operandDisplayTainted(context, opts) ? SECRET_MASK : shown;
}

export function splitDelimiterRender(
  masker: ResolverMasker,
  delimiter: string,
  context: ResolverContext | undefined
): string {
  const shown = displayMasked(masker, delimiter, context);
  return isLogInert(shown) ? `"${shown}"` : 'a delimiter (not shown: it is not a plain identifier)';
}

/** @internal */
export function displayMaskedIdent(
  masker: ResolverMasker,
  value: string,
  context?: ResolverContext,
  maxCodePoints?: number
): string {
  // Mask on both sides of the ASCII blanking: blanking can turn text into a recorded secret.
  const asciiMasked = displayMasked(
    masker,
    displaySafe(displayMasked(masker, value, context), { asciiOnly: true }),
    context
  );
  return boundAltered(value, asciiMasked, maxCodePoints);
}

/** @internal */
export function displayLeaf(
  resolver: ResolverMasker,
  value: string,
  context?: ResolverContext
): string {
  return displayMasked(resolver, logTextOfLeaf(resolver, value, context), context);
}

/**
 * An attribute name, as the read a secret chose it registered it. By position, never by value:
 * a logical id spelling the same text must print the same for every secret.
 */
export function displayAttributeName(
  resolver: ResolverMasker,
  name: string,
  context?: ResolverContext,
  opts: { readonly leaf?: boolean } = {}
): string {
  const shown = maskedLookupText(name);
  if (shown !== undefined) return displayMasked(resolver, shown, context);
  return opts.leaf === true
    ? displayLeaf(resolver, name, context)
    : displayMasked(resolver, name, context);
}
