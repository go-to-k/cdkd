import { CREDENTIAL_GETATT_ATTRIBUTES } from './credential-attributes.generated.ts';

const SENSITIVE_ATTRIBUTE_NAME = /secret|password|credential/i;

const NON_SENSITIVE_SUFFIX = /(arn|id|name|url|alias|status)$/i;

export function isSensitiveAttributeName(attributeName: string): boolean {
  return SENSITIVE_ATTRIBUTE_NAME.test(attributeName) && !NON_SENSITIVE_SUFFIX.test(attributeName);
}

export function isSecretValuedAttribute(
  resourceType: string | undefined,
  attribute: string
): boolean {
  if (resourceType === undefined || !Object.hasOwn(CREDENTIAL_GETATT_ATTRIBUTES, resourceType)) {
    return false;
  }
  return CREDENTIAL_GETATT_ATTRIBUTES[resourceType]!.some(
    (path) =>
      path === attribute || path.startsWith(`${attribute}.`) || attribute.startsWith(`${path}.`)
  );
}

export function isSecretCapableGetAtt(
  resourceType: string | undefined,
  attribute: string
): boolean {
  return (
    isSensitiveAttributeName(attribute) ||
    isSecretValuedAttribute(resourceType, attribute) ||
    (typeof resourceType === 'string' &&
      (resourceType.startsWith('Custom::') ||
        resourceType === 'AWS::CloudFormation::CustomResource')) ||
    (resourceType === 'AWS::CloudFormation::Stack' && attribute.startsWith('Outputs.'))
  );
}

/**
 * Containers never match. 'exact': leaf is the credential path; 'under': member of one, so readers
 * apply the name-judged length floor.
 */
export function isSecretValuedLeaf(
  resourceType: string | undefined,
  leafPath: string
): 'exact' | 'under' | false {
  if (resourceType === undefined || !Object.hasOwn(CREDENTIAL_GETATT_ATTRIBUTES, resourceType)) {
    return false;
  }
  const paths = CREDENTIAL_GETATT_ATTRIBUTES[resourceType]!;
  if (paths.includes(leafPath)) return 'exact';
  return paths.some((path) => leafPath.startsWith(`${path}.`)) ? 'under' : false;
}

export function isLogRedactedAttribute(
  resourceType: string | undefined,
  attributeName: string
): boolean {
  return (
    isSensitiveAttributeName(attributeName) || isSecretValuedAttribute(resourceType, attributeName)
  );
}

export function stringifyAttributeForLog(
  attributeName: string,
  value: unknown,
  resourceType?: string
): string {
  if (isLogRedactedAttribute(resourceType, attributeName)) {
    return '<redacted>';
  }
  return stringifyValue(value);
}

export function stringifyValue(value: unknown): string {
  switch (typeof value) {
    case 'string':
      return value;
    case 'number':
    case 'boolean':
    case 'bigint':
      return String(value);
    case 'symbol':
      return value.toString();
    case 'undefined':
      return 'undefined';
    case 'function':
      return value.name ? `[Function: ${value.name}]` : '[Function]';
    case 'object':
      if (value === null) return 'null';
      try {
        const json = JSON.stringify(value);
        if (json !== undefined) return json;
      } catch {
        // Fall through to a stable object tag when JSON serialization fails.
      }
      return Object.prototype.toString.call(value);
  }
}
