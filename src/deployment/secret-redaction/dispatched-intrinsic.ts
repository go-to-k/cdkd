/**
 * Which intrinsic `IntrinsicFunctionResolver.resolveValue` dispatches for a
 * template object (go-to-k/cdkd#7847 review): the ONE answer every provenance
 * walker over a template node reads, so a walker sees the node the way the
 * resolver resolves it.
 *
 * The resolver dispatches on PRESENCE (`'Fn::Sub' in obj`), in this order, so
 * a MULTI-KEY object holding one of these keys is still that intrinsic
 * (`{ 'Fn::Sub': '${Plain}', Note: 'x' }` resolves the `Fn::Sub`; `Note` is
 * ignored). A walker that read such a node as a plain object read the
 * `Fn::Sub` text, a `Ref` name or a `Fn::GetAtt` pair as literals, and decided
 * "public" or "reads nothing" for a value the resolver had resolved: the
 * fail-open direction. `Condition` is the exception the resolver makes: only
 * a single key with a string operand (a property NAMED `Condition` is a plain
 * member).
 *
 * A single-key `Ref` / `Fn::*` object the resolver does not handle is
 * returned too (it refuses it as an unknown intrinsic), except
 * `Fn::Transform`, which it leaves as authored; `derived-secret-state-pbt`
 * pins {@link DISPATCH_ORDER} to `resolveValue`'s source.
 */
export const DISPATCH_ORDER: readonly string[] = [
  'Ref',
  'Fn::GetAtt',
  'Fn::Join',
  'Fn::Sub',
  'Fn::Select',
  'Fn::Split',
  'Fn::If',
  'Fn::Equals',
  'Condition',
  'Fn::And',
  'Fn::Or',
  'Fn::Not',
  'Fn::ImportValue',
  'Fn::GetStackOutput',
  'Fn::FindInMap',
  'Fn::Base64',
  'Fn::GetAZs',
  'Fn::Cidr',
];

export function dispatchedIntrinsicKeyOf(node: object): string | undefined {
  if (Array.isArray(node)) return undefined;
  const record = node as Record<string, unknown>;
  const keys = Object.keys(record);
  for (const key of DISPATCH_ORDER) {
    if (!Object.hasOwn(record, key)) continue;
    if (key === 'Condition') {
      if (keys.length === 1 && typeof record[key] === 'string') return key;
      continue;
    }
    return key;
  }
  if (keys.length !== 1) return undefined;
  const key = keys[0]!;
  if (key === 'Fn::Transform') return undefined;
  return key === 'Ref' || key.startsWith('Fn::') ? key : undefined;
}
