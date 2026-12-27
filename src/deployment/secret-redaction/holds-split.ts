import { composedOfTemplateText } from './public-provenance.js';

const splits = new WeakMap<object, boolean>();

/**
 * What a cut yields can be below the floor, and what a lookup or computation yields from a masked
 * operand is text no needle matches: either taints the frames around it.
 */
const CUTTING_OR_COMPUTING = ['Fn::Split', 'Fn::FindInMap', 'Fn::Select', 'Fn::Cidr', 'Fn::GetAZs'];

/** Is or holds an intrinsic that can cut a secret or compute from one. Fails closed. */
export function holdsCutOrComputation(node: unknown, depth = 0): boolean {
  if (node === null || typeof node !== 'object') return false;
  if (depth > 64) return true;
  const known = splits.get(node);
  if (known !== undefined) return known;
  const found = Array.isArray(node)
    ? node.some((item) => holdsCutOrComputation(item, depth + 1))
    : CUTTING_OR_COMPUTING.some((key) => Object.hasOwn(node, key)) ||
      looksUpByComputedName(node as Record<string, unknown>) ||
      Object.values(node as Record<string, unknown>).some((value) =>
        holdsCutOrComputation(value, depth + 1)
      );
  splits.set(node, found);
  return found;
}

/** A name computed at deploy time selects what is read, as a `Fn::FindInMap` key does. */
function looksUpByComputedName(node: Record<string, unknown>): boolean {
  const getAtt = Object.hasOwn(node, 'Fn::GetAtt') ? node['Fn::GetAtt'] : undefined;
  if (Array.isArray(getAtt)) return !composedOfTemplateText(getAtt[1]);
  const output = Object.hasOwn(node, 'Fn::GetStackOutput') ? node['Fn::GetStackOutput'] : undefined;
  if (output === null || typeof output !== 'object' || !Object.hasOwn(output, 'Region')) {
    return false;
  }
  return !composedOfTemplateText((output as Record<string, unknown>)['Region']);
}

const cutNodes = new WeakSet<object>();

/** Set by the resolver when a node's resolution cut a secret, or read one below the floor. */
export function noteSecretCut(node: object): void {
  cutNodes.add(node);
}

/** Is or holds a node whose resolution cut a secret, or read one below the floor. */
export function holdsSecretCut(node: unknown, depth = 0): boolean {
  if (node === null || typeof node !== 'object') return false;
  if (depth > 64) return true;
  if (cutNodes.has(node)) return true;
  return Array.isArray(node)
    ? node.some((item) => holdsSecretCut(item, depth + 1))
    : Object.values(node as Record<string, unknown>).some((value) =>
        holdsSecretCut(value, depth + 1)
      );
}
