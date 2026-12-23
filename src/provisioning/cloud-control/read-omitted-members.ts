/**
 * Members a read handler never returns, though its schema does not call them write-only. Add a row
 * only after AWS's own API returned the member and the handler did not.
 */
const CC_READ_OMITTED_MEMBERS: Readonly<Record<string, readonly string[]>> = {
  'AWS::GlobalAccelerator::CrossAccountAttachment': ['Tags'],
  'AWS::IAM::VirtualMFADevice': ['Tags', 'Users'],
};

export function readOmittedMembers(resourceType: string): readonly string[] {
  return Object.hasOwn(CC_READ_OMITTED_MEMBERS, resourceType)
    ? CC_READ_OMITTED_MEMBERS[resourceType]!
    : [];
}
