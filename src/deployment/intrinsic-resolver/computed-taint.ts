import type { IntrinsicFunctionResolver } from '../intrinsic-function-resolver.js';
import { composedOfTemplateText } from '../secret-redaction/public-provenance.js';
import { SECRET_MASK } from '../secret-redaction.js';
import { logTextOfLeaf, maskSecretsRaw } from './masking.js';
import { markSecretCut } from './display-taint.js';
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
      logTextOfLeaf(resolver, leaf, context) !== leaf ||
      maskSecretsRaw(resolver, leaf, context) !== leaf
  );
}

/**
 * A result computed or looked up from an operand whose log text is masked is new text no twin or
 * needle matches. Render the operands first, then taint the display frame chain, so the result
 * prints in no later line of this intrinsic or of any intrinsic around it.
 */
export function maskedOperands(
  resolver: IntrinsicFunctionResolver,
  operands: readonly ComputedOperand[],
  context: ResolverContext
): readonly boolean[] {
  return operands.map((operand) => logMasked(resolver, operand, context));
}

export function taintComputedResult(masked: readonly boolean[]): void {
  if (masked.includes(true)) markSecretCut(true);
}

/** A masked list or number is coerced to text no twin spells, so it prints whole as the mask. */
export function computedOperandText(operand: ComputedOperand, masked: boolean): string {
  return masked && typeof operand.value !== 'string' ? SECRET_MASK : String(operand.value);
}
