/**
 * Only types with no physical name and no typed custom-resource payload may join: delete-first
 * skips the holder check and `typedPayloadLeaves`.
 */
const DELETE_FIRST_REPLACEMENT_TYPES: ReadonlySet<string> = new Set([
  'AWS::EC2::VPCGatewayAttachment',
  'AWS::EC2::SubnetRouteTableAssociation',
  'AWS::EC2::EIPAssociation',
]);

export function replacesDeleteFirst(oldType: string, newType: string): boolean {
  return oldType === newType && DELETE_FIRST_REPLACEMENT_TYPES.has(newType);
}
