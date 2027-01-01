import { TemplateParser } from '../analyzer/template-parser.js';
import type { CloudFormationTemplate } from '../types/resource.js';

export function collectRefTargets(value: unknown, refs: Set<string>): void {
  if (Array.isArray(value)) {
    for (const element of value) collectRefTargets(element, refs);
    return;
  }
  if (!value || typeof value !== 'object') return;
  const obj = value as Record<string, unknown>;
  if (typeof obj['Ref'] === 'string') refs.add(obj['Ref']);
  for (const nested of Object.values(obj)) collectRefTargets(nested, refs);
}

/** The text of every `Fn::Sub` in `value`. */
function substitutionText(value: unknown): string {
  if (!value || typeof value !== 'object') return '';
  return Object.entries(value)
    .map(([key, nested]) =>
      key === 'Fn::Sub' ? (JSON.stringify(nested) ?? '') : substitutionText(nested)
    )
    .join('\n');
}

export function collectConditionTargets(value: unknown, names: Set<string>): void {
  if (Array.isArray(value)) {
    for (const element of value) collectConditionTargets(element, names);
    return;
  }
  if (!value || typeof value !== 'object') return;
  const obj = value as Record<string, unknown>;
  if (typeof obj['Condition'] === 'string') names.add(obj['Condition']);
  for (const nested of Object.values(obj)) collectConditionTargets(nested, names);
}

/**
 * Include transitive `{Condition: X}` deps: the evaluator reads a condition missing from its map
 * as FALSE, which prunes.
 */
export function unknownConditionNames(
  template: CloudFormationTemplate,
  unknownParameterNames: ReadonlySet<string>,
  /** Conditions unknown for a reason of their own. */
  unknownConditions: ReadonlySet<string> = new Set()
): Set<string> {
  const unknown = new Set(unknownConditions);
  const definitions = template.Conditions;
  if (!definitions || typeof definitions !== 'object') return unknown;
  if (unknownParameterNames.size === 0 && unknown.size === 0) return unknown;

  // A fixpoint, not a memoized DFS: with reference cycles, a memo makes the answer depend on
  // declaration order.
  const parser = new TemplateParser();
  const conditionRefsOf = new Map<string, Set<string>>();
  for (const [name, definition] of Object.entries(definitions as Record<string, unknown>)) {
    const parameterRefs = new Set<string>();
    collectRefTargets(definition, parameterRefs);
    for (const ref of parser.extractReferences(definition)) parameterRefs.add(ref);
    // The parser skips a pseudo parameter inside an `Fn::Sub`.
    const text = substitutionText(definition);
    const readsUnknown = [...unknownParameterNames].some(
      (ref) => parameterRefs.has(ref) || (ref.startsWith('AWS::') && text.includes(`\${${ref}}`))
    );
    if (readsUnknown) unknown.add(name);
    const conditionRefs = new Set<string>();
    collectConditionTargets(definition, conditionRefs);
    conditionRefsOf.set(name, conditionRefs);
  }
  let grew = true;
  while (grew) {
    grew = false;
    for (const [name, conditionRefs] of conditionRefsOf) {
      if (unknown.has(name)) continue;
      if ([...conditionRefs].some((ref) => unknown.has(ref))) {
        unknown.add(name);
        grew = true;
      }
    }
  }
  return unknown;
}
