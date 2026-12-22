/**
 * Create-only credentials are never stored; do not list ones AWS can read back (Cognito client
 * secret, IVS stream key).
 */
export const CREATE_ONLY_CREDENTIAL_ATTRIBUTES: Readonly<Record<string, readonly string[]>> = {
  'AWS::IAM::AccessKey': ['SecretAccessKey'],
};

export function createOnlyCredentialAttributesOf(
  resourceType: string | undefined
): readonly string[] {
  if (resourceType === undefined) return [];
  return Object.hasOwn(CREATE_ONLY_CREDENTIAL_ATTRIBUTES, resourceType)
    ? CREATE_ONLY_CREDENTIAL_ATTRIBUTES[resourceType]!
    : [];
}

export function isCreateOnlyCredentialAttribute(
  resourceType: string | undefined,
  attribute: string
): boolean {
  return createOnlyCredentialAttributesOf(resourceType).includes(attribute);
}
