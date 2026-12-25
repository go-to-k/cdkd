import { withReferenceText, type ScalarNodeTree } from '../../../analyzer/drift-scalar-text.js';
import { valueAtCoordinate } from '../../../deployment/secret-redaction/noecho-leaves.js';
import {
  secretReferenceLeaves,
  secretReferenceTest,
} from '../../../deployment/secret-redaction/off-template-echo.js';

/**
 * `types` with the text of each secret reference `baseline` spells, taken from `resolved`: state
 * records the reference for a value AWS returns as a number or boolean, and it resolves to a text.
 */
export function withReferenceScalars(
  types: ScalarNodeTree | undefined,
  baseline: Record<string, unknown>,
  resolved: Record<string, unknown>
): ScalarNodeTree | undefined {
  let out = types;
  for (const { coordinate } of secretReferenceLeaves(baseline, secretReferenceTest())) {
    const text = valueAtCoordinate(resolved, coordinate);
    if (typeof text !== 'string') continue;
    const path = coordinate.map((segment) => (typeof segment === 'number' ? '[]' : segment));
    out = withReferenceText(out, path, text);
  }
  return out;
}
