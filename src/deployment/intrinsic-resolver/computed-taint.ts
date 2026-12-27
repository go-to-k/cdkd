import type { IntrinsicFunctionResolver } from '../intrinsic-function-resolver.js';
import { composedOfTemplateText } from '../secret-redaction/public-provenance.js';
import { SECRET_MASK } from '../secret-redaction.js';
import { logTextOfLeaf, maskRenderedNeedlesForLog, registeredLogTwin } from './masking.js';
import { markSecretCut, resolveInOwnFrame } from './display-taint.js';
import type { ResolverContext } from './support.js';

export interface ComputedOperand {
  /** The template node, which decides provenance: template text is never evidence. */
  readonly node: unknown;
  /** As resolved, before any `Number()` / `String()`: a coercion drops the twin. */
  readonly value: unknown;
}

function leavesOf(value: unknown): string[] {
  if (typeof value === 'string') return [value];
  if (typeof value === 'number' || typeof value === 'boolean') return [String(value)];
  if (Array.isArray(value)) return value.flatMap(leavesOf);
  return [];
}

function logMasked(
  resolver: IntrinsicFunctionResolver,
  { node, value }: ComputedOperand,
  context: ResolverContext
): boolean {
  if (composedOfTemplateText(node, context.template)) return false;
  return leavesOf(value).some(
    (leaf) =>
      // A secret spelled `***` masks to itself.
      leaf.includes(SECRET_MASK) ||
      logTextOfLeaf(resolver, leaf, context) !== leaf ||
      registeredLogTwin(resolver, leaf, context) !== undefined ||
      maskRenderedNeedlesForLog(resolver, leaf, context) !== leaf
  );
}

/**
 * A result computed or looked up from an operand whose log text is masked is new text no twin or
 * needle matches.
 */
export function maskedOperands(
  resolver: IntrinsicFunctionResolver,
  operands: readonly ComputedOperand[],
  context: ResolverContext
): readonly boolean[] {
  return operands.map((operand) => logMasked(resolver, operand, context));
}

/**
 * For an operand naming what to read (an attribute, a region): masked when its log text is, or
 * when anything it read was tainted, as a sub-floor `NoEcho` value is. A tainted operand's log
 * twin can still spell that value, so only an untainted one may print as its twin.
 */
export async function resolveLookupOperand(
  resolver: IntrinsicFunctionResolver,
  node: unknown,
  context: ResolverContext
): Promise<{ readonly value: unknown; readonly masked: boolean; readonly twinSafe: boolean }> {
  const { value, tainted } = await resolveInOwnFrame(node, context, () =>
    resolver.resolveValue(node, context)
  );
  const masked = tainted || logMasked(resolver, { node, value }, context);
  return { value, masked, twinSafe: !tainted };
}

/** Call after the operands are rendered: the result then prints in no line of this frame chain. */
export function taintComputedResult(masked: readonly boolean[]): void {
  if (masked.includes(true)) markSecretCut(true);
}

/** A masked list or number is coerced to text no twin spells, so it prints whole as the mask. */
export function computedOperandText(operand: ComputedOperand, masked: boolean): string {
  return masked && typeof operand.value !== 'string' ? SECRET_MASK : String(operand.value);
}
