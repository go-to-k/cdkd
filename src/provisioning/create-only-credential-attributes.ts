/**
 * The `Fn::GetAtt` attributes whose value is a credential AWS returns ONLY
 * when the resource is created (go-to-k/cdkd#8832). No later call reads it
 * back, so cdkd could serve a later reader only from a plaintext copy in
 * state; it keeps none. The record stores the redaction mask, as for a
 * custom resource response declared `NoEcho` (`noEchoAttributeNames`), and a
 * reader that needs the value after the create deploy is refused with a
 * remedy that creates a new credential.
 *
 * A credential AWS can read back (a Cognito client secret, an IVS stream key)
 * is NOT listed: refusing its later readers would make the user rotate a
 * secret AWS still serves.
 *
 * LEAF: imported by a provider and by the deploy engine.
 */
export const CREATE_ONLY_CREDENTIAL_ATTRIBUTES: Readonly<Record<string, readonly string[]>> = {
  'AWS::IAM::AccessKey': ['SecretAccessKey'],
};

/** The create-only credential attributes of `resourceType` (empty for none). */
export function createOnlyCredentialAttributesOf(
  resourceType: string | undefined
): readonly string[] {
  if (resourceType === undefined) return [];
  return Object.hasOwn(CREATE_ONLY_CREDENTIAL_ATTRIBUTES, resourceType)
    ? CREATE_ONLY_CREDENTIAL_ATTRIBUTES[resourceType]!
    : [];
}

/** Whether `attribute` of `resourceType` is a create-only credential. */
export function isCreateOnlyCredentialAttribute(
  resourceType: string | undefined,
  attribute: string
): boolean {
  return createOnlyCredentialAttributesOf(resourceType).includes(attribute);
}
