import { recordedSecrecyOf, type RecordedSecrecySource } from './recorded-secrecy.js';
import { isPlainObject } from './rules.js';
import { dispatchedIntrinsicKeyOf } from './dispatched-intrinsic.js';
import { dynamicReferenceTokens } from './redact-path/reference-tokens.js';
import { canonicalJson } from './noecho-leaves.js';

/** Only intrinsics whose result is made solely of operands and template text belong here. */
const COMPOSING_INTRINSICS: ReadonlySet<string> = new Set([
  'Fn::Join',
  'Fn::Select',
  'Fn::Split',
  'Fn::If',
  'Fn::Base64',
  'Fn::Sub',
  'Fn::FindInMap',
  'Fn::GetAZs',
  'Fn::Cidr',
  'Fn::Equals',
  'Fn::And',
  'Fn::Or',
  'Fn::Not',
  'Condition',
]);

const PSEUDO_PARAMETER = /^AWS::/;

/**
 * Judge the template node, never resolved text. Pseudo-parameter Refs are public, and the
 * parameters `isPublic` vouches for; other Refs, attributes, cross-stack reads and `{{resolve:}}`
 * never are.
 */
export function composedOfTemplateText(
  node: unknown,
  isPublic: (parameter: string) => boolean = () => false
): boolean {
  if (typeof node === 'string') return dynamicReferenceTokens(node).length === 0;
  if (node === null || typeof node !== 'object') return true;
  if (Array.isArray(node)) return node.every((item) => composedOfTemplateText(item, isPublic));
  const key = dispatchedIntrinsicKeyOf(node);
  if (key === undefined) {
    return Object.values(node).every((item) => composedOfTemplateText(item, isPublic));
  }
  const args = (node as Record<string, unknown>)[key];
  if (key === 'Ref') {
    return typeof args === 'string' && (PSEUDO_PARAMETER.test(args) || isPublic(args));
  }
  if (key === 'Fn::Sub') return subComposedOfTemplateText(args, isPublic);
  return COMPOSING_INTRINSICS.has(key) && composedOfTemplateText(args, isPublic);
}

function subComposedOfTemplateText(
  args: unknown,
  isPublic: (parameter: string) => boolean
): boolean {
  const [text, variables] = Array.isArray(args) ? args : [args, undefined];
  if (typeof text !== 'string' || dynamicReferenceTokens(text).length > 0) return false;
  const bound =
    variables !== null && typeof variables === 'object' && !Array.isArray(variables)
      ? (variables as Record<string, unknown>)
      : {};
  for (const match of text.matchAll(/\$\{([^}!][^}]*)\}/g)) {
    const name = match[1]!.trim();
    if (Object.hasOwn(bound, name) || isPublic(name)) continue;
    if (!PSEUDO_PARAMETER.test(name) || name.includes('.')) return false;
  }
  return Object.values(bound).every((item) => composedOfTemplateText(item, isPublic));
}

/**
 * Requiring equality of the persisted values is what makes this safe: a property any arm masked is
 * never `clear`.
 */
export function echoesPublicProperty(
  name: string,
  value: unknown,
  record: RecordedSecrecySource
): boolean {
  const properties = record.properties;
  if (value === undefined || !isPlainObject(properties) || !Object.hasOwn(properties, name)) {
    return false;
  }
  if (recordedSecrecyOf(record, { field: 'properties', key: name }) !== 'clear') return false;
  return canonicalJson(properties[name]) === canonicalJson(value);
}
