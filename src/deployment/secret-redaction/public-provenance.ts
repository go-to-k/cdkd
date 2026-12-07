import { recordedSecrecyOf, type RecordedSecrecySource } from './recorded-secrecy.js';
import { isPlainObject } from './rules.js';
import { dispatchedIntrinsicKeyOf } from './dispatched-intrinsic.js';
import { dynamicReferenceTokens } from './redact-path/reference-tokens.js';
import { canonicalJson } from './noecho-leaves.js';

/**
 * go-to-k/cdkd#7847: two masking arms that decided by VALUE masked public
 * text. Each now asks first whether the value is public by PROVENANCE, the
 * rule go-to-k/cdkd#7844 applied to its derived needles.
 */

/** Intrinsics whose result is made only of their operands and template text. */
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
 * Is the value `node` resolves to composed only of text the TEMPLATE spells
 * (literals, pseudo parameters, mapping values), so that it is public by
 * provenance? Read off the template node alone, never the resolved text.
 *
 * A value SOURCE is never public here: a parameter (a nested child's carries
 * its parent's secret, positioned only by value), a resource `Ref` or
 * attribute (a name or echo derived from a secret), a cross-stack read, or any
 * `{{resolve:...}}` string. Neither is an intrinsic this table does not list.
 *
 * `resolveBase64` asks it before taking the position twin's word (#3119): the
 * twin registry is keyed by VALUE, so an encoding of a literal equal to a
 * piece some write of the pass masked (a JSON secret's `admin`, split on `"`)
 * was persisted as `***`.
 */
export function composedOfTemplateText(node: unknown): boolean {
  if (typeof node === 'string') return dynamicReferenceTokens(node).length === 0;
  if (node === null || typeof node !== 'object') return true;
  if (Array.isArray(node)) return node.every(composedOfTemplateText);
  // As the resolver dispatches it: a multi-key node holding `Fn::Sub` IS
  // that `Fn::Sub` (go-to-k/cdkd#7847 review), never a plain object.
  const key = dispatchedIntrinsicKeyOf(node);
  if (key === undefined) return Object.values(node).every(composedOfTemplateText);
  const args = (node as Record<string, unknown>)[key];
  if (key === 'Ref') return typeof args === 'string' && PSEUDO_PARAMETER.test(args);
  if (key === 'Fn::Sub') return subComposedOfTemplateText(args);
  return COMPOSING_INTRINSICS.has(key) && composedOfTemplateText(args);
}

/**
 * Intrinsics whose result is a FUNCTION of their operands alone: no condition
 * verdict, mapping, account or AZ list outside the property's own text.
 */
const SELF_CONTAINED_INTRINSICS: ReadonlySet<string> = new Set([
  'Fn::Join',
  'Fn::Select',
  'Fn::Split',
  'Fn::Base64',
  'Fn::Sub',
  'Fn::Cidr',
]);

/** Pseudo parameters fixed for one stack's record (its region, account, name). */
const STACK_FIXED_PSEUDO_PARAMETERS: ReadonlySet<string> = new Set([
  'AWS::Region',
  'AWS::AccountId',
  'AWS::Partition',
  'AWS::URLSuffix',
  'AWS::StackName',
  'AWS::StackId',
]);

/**
 * Is the value `node` resolves to FIXED by the node's own text (literals and
 * stack-fixed pseudo parameters through {@link SELF_CONTAINED_INTRINSICS})?
 * Then an unchanged node (its masked-property fingerprint) proves an unchanged
 * value. Narrower than {@link composedOfTemplateText}: an `Fn::If` verdict, a
 * mapping value or an AZ list can move while the node's text does not.
 *
 * go-to-k/cdkd#7847 review round 1: the diff reads a mask an older cdkd wrote
 * over such a value (an `Fn::Base64` of a literal) as unchanged, so the first
 * deploy after the upgrade sends nothing.
 */
export function fixedByTemplateText(node: unknown): boolean {
  if (typeof node === 'string') return dynamicReferenceTokens(node).length === 0;
  if (node === null || typeof node !== 'object') return true;
  if (Array.isArray(node)) return node.every(fixedByTemplateText);
  const key = dispatchedIntrinsicKeyOf(node);
  if (key === undefined) return Object.values(node).every(fixedByTemplateText);
  const args = (node as Record<string, unknown>)[key];
  if (key === 'Ref') return typeof args === 'string' && STACK_FIXED_PSEUDO_PARAMETERS.has(args);
  if (key === 'Fn::Sub')
    return subPlaceholdersAre(args, STACK_FIXED_PSEUDO_PARAMETERS, fixedByTemplateText);
  return SELF_CONTAINED_INTRINSICS.has(key) && fixedByTemplateText(args);
}

function subComposedOfTemplateText(args: unknown): boolean {
  return subPlaceholdersAre(args, undefined, composedOfTemplateText);
}

/**
 * An `Fn::Sub` whose text holds no reference, each placeholder a bound
 * variable `operand` accepts or a pseudo parameter (`pseudo`, else any).
 */
function subPlaceholdersAre(
  args: unknown,
  pseudo: ReadonlySet<string> | undefined,
  operand: (node: unknown) => boolean
): boolean {
  const [text, variables] = Array.isArray(args) ? args : [args, undefined];
  if (typeof text !== 'string' || dynamicReferenceTokens(text).length > 0) return false;
  const bound =
    variables !== null && typeof variables === 'object' && !Array.isArray(variables)
      ? (variables as Record<string, unknown>)
      : {};
  for (const match of text.matchAll(/\$\{([^}!][^}]*)\}/g)) {
    const name = match[1]!.trim();
    if (Object.hasOwn(bound, name)) continue;
    if (!PSEUDO_PARAMETER.test(name) || name.includes('.')) return false;
    if (pseudo !== undefined && !pseudo.has(name)) return false;
  }
  return Object.values(bound).every(operand);
}

/**
 * Is the attribute `name` (`value` as it persists) the echo of the PUBLIC
 * property of the same name: `record` (as it persists) holds that property
 * `clear` by {@link recordedSecrecyOf} (no marker in its text, no `NoEcho`
 * coordinate or masked-property fingerprint naming it) and equal to the
 * attribute? Such an attribute holds nothing the record does not already
 * persist in the clear, so naming it `NoEcho` only masked a public value (a
 * `Desc` spelling a word a `NoEcho` leaf's piece also spells). Persisted
 * equality is what makes it safe: a property any arm masked (a `NoEcho`
 * position, a literal containing a `NoEcho` value, flattened whole) is never
 * `clear`, so a masked attribute keeps its declaration.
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
