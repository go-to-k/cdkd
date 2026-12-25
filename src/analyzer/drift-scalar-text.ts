/**
 * Only identical text is one value ("07" is not 7), and only at schema-typed scalars; free-form
 * JSON keeps its types. A resolved reference also equals the number or boolean it spells.
 */
import { isScalar, spellsScalar } from '../deployment/secret-redaction/scalar-text.js';

export { isScalar };

export interface ScalarNodeTree {
  readonly [segment: string]: ScalarNodeTree | string;
}

export type ScalarNode = ScalarNodeTree | string | undefined;

export function scalarChildNode(node: ScalarNode, segment: string): ScalarNode {
  if (node === undefined || typeof node === 'string' || !Object.hasOwn(node, segment))
    return undefined;
  return node[segment];
}

export function sameScalarTextAt(a: unknown, b: unknown, node: ScalarNode): boolean {
  if (node === RESOLVED_REFERENCE) return typeof a === 'string' && spellsScalar(a, b);
  return typeof node === 'string' && sameScalarText(a, b);
}

/** Marks a text of the state side that a secret reference resolved to. */
export const RESOLVED_REFERENCE = 'resolved reference';

export function sameScalarText(a: unknown, b: unknown): boolean {
  return isScalar(a) && isScalar(b) && typeof a !== typeof b && scalarText(a) === scalarText(b);
}

export function scalarText(value: string | number | boolean): string {
  return typeof value === 'string' ? value : String(value);
}
