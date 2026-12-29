import { DELETE_THEN_CREATE_TYPES } from '../provisioning/handler-timeouts.generated.js';

/**
 * AWS refuses a second copy beside the old one, in words no collision check knows. Only types with
 * no typed custom-resource payload may join: delete-first skips the holder check.
 */
const DELETE_FIRST_REPLACEMENT_TYPES: ReadonlySet<string> = new Set([
  'AWS::EC2::VPCGatewayAttachment',
  'AWS::EC2::SubnetRouteTableAssociation',
  'AWS::EC2::EIPAssociation',
  'AWS::EC2::NetworkInterfaceAttachment',
  'AWS::EC2::TransitGatewayRouteTableAssociation',
  'AWS::EKS::IdentityProviderConfig',
  'AWS::LicenseManagerUserSubscriptions::LicenseServerEndpoint',
  'AWS::Logs::AccountPolicy',
  'AWS::Route53Profiles::ProfileAssociation',
  // One settings object per Region: after a create-first, the old copy's delete takes out the
  // entries the new copy declares.
  'AWS::LakeFormation::DataLakeSettings',
]);

export function replacesDeleteFirst(oldType: string, newType: string): boolean {
  return oldType === newType && DELETE_FIRST_REPLACEMENT_TYPES.has(newType);
}

/** The create takes the parent's one slot over from the old copy, so it never collides with it. */
const CREATE_TAKES_OVER: ReadonlySet<string> = new Set([
  'AWS::EC2::SubnetNetworkAclAssociation',
  'AWS::EC2::VPCDHCPOptionsAssociation',
]);

/**
 * CloudFormation deletes these first. cdkd does once the create collides: a copy that can exist
 * beside the old one keeps the old one until it is up.
 */
export function deletesFirstOnCollision(oldType: string, newType: string): boolean {
  return (
    oldType === newType && DELETE_THEN_CREATE_TYPES.has(newType) && !CREATE_TAKES_OVER.has(newType)
  );
}
