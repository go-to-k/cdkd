import { type PathSourceRules, isDynamicReferenceString, isPlainObject } from '../rules.js';

/**
 * Same generation is required: else a never-deployed reference lands in the baseline, which `drift
 * --revert` pushes to AWS.
 */
export function isReadbackProjectedFromState(rules: PathSourceRules): boolean {
  return rules.trustAnyExpression && !rules.descendArrays && rules.sourceIsSameGeneration;
}

export function subtreeHasDynamicReference(value: unknown): boolean {
  if (isDynamicReferenceString(value)) return true;
  if (Array.isArray(value)) return value.some(subtreeHasDynamicReference);
  if (isPlainObject(value)) return Object.values(value).some(subtreeHasDynamicReference);
  return false;
}

export function pathCrossesDottedKey(bag: unknown, path: string): boolean {
  const segments = path.split('.');
  let cursor: unknown = bag;
  for (let i = 0; i < segments.length; i++) {
    if (cursor === null || typeof cursor !== 'object' || Array.isArray(cursor)) return false;
    const rest = segments.slice(i).join('.');
    for (const key of Object.keys(cursor)) {
      if (key.includes('.') && (rest === key || rest.startsWith(`${key}.`))) return true;
    }
    if (!Object.hasOwn(cursor, segments[i]!)) return false;
    cursor = (cursor as Record<string, unknown>)[segments[i]!];
  }
  return false;
}
