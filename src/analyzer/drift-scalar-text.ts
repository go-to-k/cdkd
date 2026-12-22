/**
 * Only identical text is one value ("07" is not 7), and only at schema-typed scalars; free-form
 * JSON keeps its types.
 */
import type { ScalarTypeTree } from '../provisioning/schema-scalar-coerce.js';

export type ScalarNode = ScalarTypeTree | string | undefined;

export function scalarChildNode(node: ScalarNode, segment: string): ScalarNode {
  if (node === undefined || typeof node === 'string' || !Object.hasOwn(node, segment))
    return undefined;
  return node[segment];
}

export function sameScalarTextAt(a: unknown, b: unknown, node: ScalarNode): boolean {
  return typeof node === 'string' && sameScalarText(a, b);
}

export function sameScalarText(a: unknown, b: unknown): boolean {
  return isScalar(a) && isScalar(b) && typeof a !== typeof b && scalarText(a) === scalarText(b);
}

export function scalarText(value: string | number | boolean): string {
  return typeof value === 'string' ? value : String(value);
}

export function isScalar(value: unknown): value is string | number | boolean {
  return typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean';
}
