import { displayIdent } from './display-safe.js';

/**
 * Not a substring test: `AWS::SSM::Parameter::Value<List<...>>` must stay non-list (its value is a
 * key). CDK also accepts bare `List<String>`.
 */
export function isListParameterType(type: string): boolean {
  if (type === 'CommaDelimitedList') return true;
  return type.length > 'List<>'.length && type.startsWith('List<') && type.endsWith('>');
}

/**
 * The text CloudFormation binds and checks for a parameter value, supplied or Default: only space,
 * tab, CR and LF are trimmed (a no-break or other Unicode space is kept).
 */
export function boundParameterText(value: string): string {
  return value.replace(/^[\t\n\r ]+|[\t\n\r ]+$/g, '');
}

export const SSM_PARAMETER_VALUE_PREFIX = 'AWS::SSM::Parameter::Value<';

/** A parameter whose value, supplied or Default, is a key CloudFormation reads from Parameter Store. */
export function isSsmParameterType(type: unknown): boolean {
  return typeof type === 'string' && type.startsWith(SSM_PARAMETER_VALUE_PREFIX);
}

/** What the resolver reads from Parameter Store: a malformed `Value` spelling too. */
export function readsParameterStore(type: unknown): boolean {
  return typeof type === 'string' && type.startsWith('AWS::SSM::Parameter::Value');
}

export function ssmResolvedValueType(type: string): string | undefined {
  if (!type.startsWith(SSM_PARAMETER_VALUE_PREFIX) || !type.endsWith('>')) return undefined;
  const inner = type.slice(SSM_PARAMETER_VALUE_PREFIX.length, -1);
  return inner.length > 0 ? inner : undefined;
}

/** Why an SSM-typed parameter cannot stand for what it names, or undefined where it can. */
export function ssmTypeRefusal(type: string | undefined): string | undefined {
  if (type === 'String' || type === 'StringList') return undefined;
  return type === 'SecureString'
    ? 'It is a SecureString, which an SSM-typed Parameter cannot name'
    : `Its type is ${type === undefined ? 'not reported' : displayIdent(type)}, not String or StringList`;
}
