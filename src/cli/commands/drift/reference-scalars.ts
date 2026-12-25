import {
  RESOLVED_REFERENCE,
  type ScalarNode,
  type ScalarNodeTree,
} from '../../../analyzer/drift-scalar-text.js';
import {
  secretReferenceLeaves,
  secretReferenceTest,
} from '../../../deployment/secret-redaction/off-template-echo.js';

/**
 * `types` with a mark where `baseline` spells a secret reference: state records the reference for
 * a value AWS returns as a number or boolean, and it resolves to a text.
 */
export function withReferenceScalars(
  types: ScalarNodeTree | undefined,
  baseline: Record<string, unknown>
): ScalarNodeTree | undefined {
  let out = types;
  for (const { coordinate } of secretReferenceLeaves(baseline, secretReferenceTest())) {
    const path = coordinate.map((segment) => (typeof segment === 'number' ? '[]' : segment));
    out = marked(out, path) as ScalarNodeTree;
  }
  return out;
}

function marked(node: ScalarNode, [segment, ...rest]: readonly string[]): ScalarNode {
  if (segment === undefined) return RESOLVED_REFERENCE;
  const own = typeof node === 'object' ? node : {};
  const child = Object.hasOwn(own, segment) ? own[segment] : undefined;
  return { ...own, [segment]: marked(child, rest)! };
}
