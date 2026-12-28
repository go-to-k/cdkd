/**
 * Only identical text is one value ("07" is not 7), and only at schema-typed scalars; free-form
 * JSON keeps its types. A resolved reference also equals the number or boolean it spells.
 */
import { isScalar, spellsScalar } from '../deployment/secret-redaction/scalar-text.js';
import { memberNode } from '../provisioning/schema-scalar-coerce.js';

export { isScalar };

const SCHEMA_TYPE = Symbol('schema type');
const REFERENCE_TEXTS = Symbol('reference texts');

export interface ScalarNodeTree {
  readonly [segment: string]: ScalarNodeTree | string;
  /** The type of a value that also carries `REFERENCE_TEXTS`. */
  readonly [SCHEMA_TYPE]?: string | undefined;
  /** What the secret references at this place, in any item of a list, resolved to. */
  readonly [REFERENCE_TEXTS]?: ReadonlySet<string>;
}

export type ScalarNode = ScalarNodeTree | string | undefined;

/** `segment` is a member's name, or `[]` for a list's elements. */
export function scalarChildNode(node: ScalarNode, segment: string): ScalarNode {
  if (node === undefined || typeof node === 'string') return undefined;
  if (segment === '[]') return Object.hasOwn(node, segment) ? node[segment] : undefined;
  return memberNode(node, segment);
}

export function sameScalarTextAt(a: unknown, b: unknown, node: ScalarNode): boolean {
  if (schemaTypeOf(node) !== undefined && sameScalarText(a, b)) return true;
  const texts = typeof node === 'object' ? node[REFERENCE_TEXTS] : undefined;
  return typeof a === 'string' && texts?.has(a) === true && spellsScalar(a, b);
}

export function schemaTypeOf(node: ScalarNode): string | undefined {
  return typeof node === 'object' ? node[SCHEMA_TYPE] : node;
}

/** `node` for a place where a secret reference of the state side resolved to `text`. */
export function withReferenceText(
  node: ScalarNode,
  [segment, ...rest]: readonly string[],
  text: string
): ScalarNodeTree {
  const own: ScalarNodeTree =
    typeof node === 'object' ? node : node === undefined ? {} : { [SCHEMA_TYPE]: node };
  if (segment !== undefined) {
    return { ...own, [segment]: withReferenceText(scalarChildNode(own, segment), rest, text) };
  }
  return { ...own, [REFERENCE_TEXTS]: new Set([...(own[REFERENCE_TEXTS] ?? []), text]) };
}

export function sameScalarText(a: unknown, b: unknown): boolean {
  return isScalar(a) && isScalar(b) && typeof a !== typeof b && scalarText(a) === scalarText(b);
}

export function scalarText(value: string | number | boolean): string {
  return typeof value === 'string' ? value : String(value);
}
