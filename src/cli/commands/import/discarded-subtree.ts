import {
  countDynamicReferenceOpenings,
  mentionsDynamicReference,
} from '../../../deployment/secret-redaction/recorded-secrecy.js';

/**
 * Scan the JSON text, not string leaves: `Fn::Join` splits a token across elements. `undefined`
 * means cannot vouch, not zero.
 */
export function countDynamicReferenceOpeners(bag: unknown): number | undefined {
  let text: string;
  try {
    text = JSON.stringify(bag ?? {}) ?? '';
  } catch {
    return undefined;
  }
  return countDynamicReferenceOpenings(text);
}

/** Deliberately broader than the resolver's dispatch: over-matching only widens a refusal. */
function isIntrinsicShapedKey(key: string): boolean {
  return key === 'Ref' || key.startsWith('Fn::');
}

function isInertDiscardedSubtree(node: unknown): boolean {
  if (typeof node === 'string') return !mentionsDynamicReference(node);
  if (node === null || typeof node !== 'object') return true;
  if (Array.isArray(node)) return node.every((element) => isInertDiscardedSubtree(element));
  const record = node as Record<string, unknown>;
  const keys = Object.keys(record);
  if (keys.length === 1 && keys[0] === 'Ref' && record['Ref'] === 'AWS::NoValue') return true;
  return Object.entries(record).every(
    ([key, value]) => !isIntrinsicShapedKey(key) && isInertDiscardedSubtree(value)
  );
}

/** Canonical digits only: `['a','b']['01']` is undefined here, while CloudFormation reads index 1. */
function isStaticSelectIndex(value: unknown): boolean {
  if (typeof value === 'number') return Number.isInteger(value) && value >= 0;
  return typeof value === 'string' && /^(0|[1-9]\d*)$/.test(value);
}

function isStaticLookupKey(value: unknown): boolean {
  if (typeof value === 'string') return !mentionsDynamicReference(value);
  return typeof value === 'number' || typeof value === 'boolean';
}

/** Callers must wrap this in a fail-closed try: a deep enough bag overflows the call stack. */
export function resolveDiscardsNonInertSubtree(
  node: unknown,
  conditions: Record<string, boolean>,
  mappings: unknown
): boolean {
  if (node === null || typeof node !== 'object') return false;
  if (Array.isArray(node)) {
    return node.some((element) => resolveDiscardsNonInertSubtree(element, conditions, mappings));
  }
  const record = node as Record<string, unknown>;
  const keys = Object.keys(record);
  if (keys.length === 1 && keys[0] === 'Fn::If') {
    const args = record['Fn::If'];
    if (!Array.isArray(args) || args.length !== 3 || typeof args[0] !== 'string') {
      return true;
    }
    const [conditionName, valueIfTrue, valueIfFalse] = args as [string, unknown, unknown];
    if (!Object.hasOwn(conditions, conditionName)) {
      return !isInertDiscardedSubtree(valueIfTrue) || !isInertDiscardedSubtree(valueIfFalse);
    }
    const selected = conditions[conditionName] ? valueIfTrue : valueIfFalse;
    const discarded = conditions[conditionName] ? valueIfFalse : valueIfTrue;
    if (!isInertDiscardedSubtree(discarded)) return true;
    return resolveDiscardsNonInertSubtree(selected, conditions, mappings);
  }
  // A lookup hit discards `DefaultValue` unresolved, and a non-literal key makes the selected
  // entry unknowable here; refuse if the discarded part is not inert.
  if (keys.length === 1 && keys[0] === 'Fn::FindInMap') {
    const args = record['Fn::FindInMap'];
    if (!Array.isArray(args) || args.length < 3 || args.length > 4) return true;
    if (args.length > 3) {
      // The whole 4th argument must be inert: only its `DefaultValue` is read, so sibling keys are
      // discarded.
      if (!isInertDiscardedSubtree(args[3])) return true;
    }
    if (!args.slice(0, 3).every((key) => isStaticLookupKey(key))) {
      const scope =
        typeof args[0] === 'string' &&
        mappings !== null &&
        typeof mappings === 'object' &&
        Object.hasOwn(mappings as Record<string, unknown>, args[0])
          ? (mappings as Record<string, unknown>)[args[0]]
          : mappings;
      if (!isInertDiscardedSubtree(scope)) return true;
    }
    return args.some((arg) => resolveDiscardsNonInertSubtree(arg, conditions, mappings));
  }
  if (keys.length === 1 && keys[0] === 'Fn::Select') {
    const args = record['Fn::Select'];
    if (!Array.isArray(args) || args.length !== 2) return true;
    const staticSelection =
      isStaticSelectIndex(args[0]) && (!Array.isArray(args[1]) || Number(args[0]) < args[1].length);
    if (!staticSelection && !isInertDiscardedSubtree(args[1])) return true;
    return args.some((arg) => resolveDiscardsNonInertSubtree(arg, conditions, mappings));
  }
  if (keys.length > 1 && keys.some((key) => isIntrinsicShapedKey(key))) {
    // Two intrinsic keys refuse outright: a dropped intrinsic's text does not show what it would
    // have pulled.
    if (keys.filter((key) => isIntrinsicShapedKey(key)).length > 1) return true;
    return !keys.every((key) => isInertDiscardedSubtree(record[key]));
  }
  return keys.some((key) => resolveDiscardsNonInertSubtree(record[key], conditions, mappings));
}
