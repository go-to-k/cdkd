/**
 * Must match `resolveValue`'s order. It dispatches on key presence, so multi-key objects are
 * intrinsics too, except `Condition` (single key, string operand).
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
