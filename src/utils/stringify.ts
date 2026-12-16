import { CREDENTIAL_GETATT_ATTRIBUTES } from './credential-attributes.generated.ts';

/**
 * Attribute names whose VALUES must never reach a log line, even at debug
 * level. `Fn::GetAtt` resolution debug-logs the resolved value, and some
 * attributes carry live long-lived credentials — the first was
 * `AWS::IAM::AccessKey.SecretAccessKey` (issue #1323), where a `--verbose`
 * deploy (or a CI log) would otherwise print a usable IAM secret key.
 * Matched against the ATTRIBUTE NAME (not the value), so legitimate
 * non-secret attributes keep full debug output.
 */
const SENSITIVE_ATTRIBUTE_NAME = /secret|password|credential/i;

/**
 * Names that MATCH the sensitive pattern but denote identifiers, not the
 * credential material itself (`SecretArn`, `MasterUserSecret.SecretArn`,
 * `SecretId`, ...). ARNs / ids are load-bearing debug output — redacting them
 * would hurt debuggability without protecting anything.
 */
const NON_SENSITIVE_SUFFIX = /(arn|id|name|url|alias|status)$/i;

/**
 * Whether an attribute NAME looks credential-bearing (see
 * {@link SENSITIVE_ATTRIBUTE_NAME}) — the one predicate behind
 * {@link stringifyAttributeForLog}, shared so a reader deciding whether to
 * SERVE such a value cannot disagree with the one deciding whether to print it.
 */
export function isSensitiveAttributeName(attributeName: string): boolean {
  return SENSITIVE_ATTRIBUTE_NAME.test(attributeName) && !NON_SENSITIVE_SUFFIX.test(attributeName);
}

/**
 * Whether `attribute` of `resourceType` records a secret VALUE, per the
 * service spec's `Fn::GetAtt` attributes as classified in
 * `scripts/credential-attribute-classification.ts` (go-to-k/cdkd#7391): an
 * AppSync `ApiKey`, an IVS `StreamKey`, an IAM `SecretAccessKey`, ... — most
 * under a name {@link isSensitiveAttributeName} cannot see. A dotted
 * `attribute` matches a credential path, an attribute nested under one, or a
 * container holding one (its whole value is then treated as the credential):
 * the rule for a reader of ONE `Fn::GetAtt` value. A walk over a record's
 * leaves uses {@link isSecretValuedLeaf}, so a credential's siblings stay
 * visible.
 * The table is generated and closed: a custom resource's `Data` keys have no
 * row, so readers keep the name rule for those.
 */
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

/**
 * Whether an `Fn::GetAtt` of `attribute` on `resourceType` is or may be a
 * secret when nothing recorded says otherwise: a credential by name
 * ({@link isSensitiveAttributeName}) or by type ({@link isSecretValuedAttribute}),
 * any attribute of a custom resource (its handler decides what it returns), or
 * any `Outputs.<Name>` of a nested stack (a child's secret passed up). The rule
 * cdk-local's ECS resolver applies to every value (`isSecretCapableGetAtt`,
 * not exported from `cdk-local/internal`); its parity is pinned in
 * `tests/unit/local/secret-capable-getatt-parity.test.ts` (go-to-k/cdkd#8431).
 */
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
 * Whether ONE string leaf of a recorded attribute, named by its index-free
 * dotted path, is a credential per the same table: the leaf IS a credential
 * path or sits under one. Unlike {@link isSecretValuedAttribute} a container
 * never matches, so a walk over a struct masks only its credential member,
 * not its siblings (a verification record's `State` of `verified`, its DNS
 * record name).
 *
 * `'exact'` when the leaf IS a credential path (the value is the secret, so
 * a reader may match it from a few characters); `'under'` when it is a member
 * of a credential map / json value or container (any member value, a Region
 * or `true` included, so a reader holds it to the name-judged floor).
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

/**
 * Whether a resolved `Fn::GetAtt` value is redacted in a log line: its name
 * looks credential-bearing, or the type's attribute is a credential
 * ({@link isSecretValuedAttribute}, go-to-k/cdkd#7391).
 */
export function isLogRedactedAttribute(
  resourceType: string | undefined,
  attributeName: string
): boolean {
  return (
    isSensitiveAttributeName(attributeName) || isSecretValuedAttribute(resourceType, attributeName)
  );
}

/**
 * Render an attribute value for a debug log line, redacting values
 * {@link isLogRedactedAttribute} names (`resourceType` omitted: the name rule
 * alone).
 */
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
