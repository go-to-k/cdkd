import { displayIdent } from './display-safe.js';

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

/** Why CloudFormation refuses what an SSM-typed parameter names, or undefined where it does not. */
export function ssmTypeRefusal(type: string | undefined): string | undefined {
  if (type === 'String' || type === 'StringList') return undefined;
  return type === 'SecureString'
    ? 'It is a SecureString, which CloudFormation does not accept for an SSM-typed Parameter'
    : `Its type is ${type === undefined ? 'not reported' : displayIdent(type)}, not String or StringList`;
}
