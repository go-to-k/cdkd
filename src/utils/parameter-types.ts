/**
 * Not a substring test: `AWS::SSM::Parameter::Value<List<...>>` must stay non-list (its value is a
 * key). CDK also accepts bare `List<String>`.
 */
export function isListParameterType(type: string): boolean {
  if (type === 'CommaDelimitedList') return true;
  return type.length > 'List<>'.length && type.startsWith('List<') && type.endsWith('>');
}

export const SSM_PARAMETER_VALUE_PREFIX = 'AWS::SSM::Parameter::Value<';

export function ssmResolvedValueType(type: string): string | undefined {
  if (!type.startsWith(SSM_PARAMETER_VALUE_PREFIX) || !type.endsWith('>')) return undefined;
  const inner = type.slice(SSM_PARAMETER_VALUE_PREFIX.length, -1);
  return inner.length > 0 ? inner : undefined;
}
