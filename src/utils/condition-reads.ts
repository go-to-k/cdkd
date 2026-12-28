import { subTargets } from './sub-target.js';

/** The functions whose value comes from their arguments alone. */
const PURE_FUNCTIONS: ReadonlySet<string> = new Set([
  'Fn::And',
  'Fn::Base64',
  'Fn::Cidr',
  'Fn::Equals',
  'Fn::FindInMap',
  'Fn::Join',
  'Fn::Length',
  'Fn::Not',
  'Fn::Or',
  'Fn::Select',
  'Fn::Split',
  'Fn::ToJsonString',
]);

const MAX_DEPTH = 256;

export interface ConditionReads {
  /** Parameters, pseudo parameters included. */
  names: Set<string>;
  conditions: Set<string>;
  /** False when part of the definition can read something not listed here. */
  complete: boolean;
}

export function conditionReads(definition: unknown): ConditionReads {
  const reads: ConditionReads = { names: new Set(), conditions: new Set(), complete: true };
  const walk = (node: unknown, depth: number): void => {
    if (node === null || typeof node !== 'object') return;
    if (depth > MAX_DEPTH) {
      reads.complete = false;
      return;
    }
    if (Array.isArray(node)) {
      for (const item of node) walk(item, depth + 1);
      return;
    }
    for (const [key, value] of Object.entries(node)) {
      if (key === 'Ref' && typeof value === 'string') reads.names.add(value);
      else if (key === 'Condition' && typeof value === 'string') reads.conditions.add(value);
      else if (key === 'Fn::Sub') {
        const [text, variables = {}, ...rest] = (
          Array.isArray(value) ? value : [value]
        ) as unknown[];
        const map = variables !== null && typeof variables === 'object' ? variables : {};
        if (typeof text !== 'string' || rest.length > 0 || map !== variables)
          reads.complete = false;
        else subTargets(text, new Set(Object.keys(map)), reads.names);
        // The keys are variable names, not functions.
        for (const item of Object.values(map)) walk(item, depth + 1);
      } else if (key === 'Fn::If' && Array.isArray(value) && typeof value[0] === 'string') {
        reads.conditions.add(value[0]);
        walk(value.slice(1), depth + 1);
      } else {
        if (key === 'Ref' || key === 'Condition') reads.complete = false;
        if (key.startsWith('Fn::') && !PURE_FUNCTIONS.has(key)) reads.complete = false;
        walk(value, depth + 1);
      }
    }
  };
  walk(definition, 0);
  return reads;
}

/** The conditions decided by the names `isKnown` accepts and nothing else. */
export function conditionsReadingOnly(
  definitions: Readonly<Record<string, unknown>>,
  isKnown: (name: string) => boolean
): Set<string> {
  const reads = new Map(
    Object.entries(definitions).map(([name, definition]) => [name, conditionReads(definition)])
  );
  const kept = new Set(
    [...reads]
      .filter(([, { complete, names }]) => complete && [...names].every(isKnown))
      .map(([name]) => name)
  );
  // Until nothing more drops: an answer remembered inside a cycle depends on the order.
  for (let size = -1; size !== kept.size;) {
    size = kept.size;
    for (const name of kept) {
      if (![...reads.get(name)!.conditions].every((next) => kept.has(next))) kept.delete(name);
    }
  }
  return kept;
}
