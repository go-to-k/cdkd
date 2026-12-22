/**
 * Add a type only after measuring the refusal. Keep dependency-free: the audit script imports it
 * under Node's type stripping.
 */
export const CC_REFUSES_EVERY_REQUEST: ReadonlyMap<string, string> = new Map([
  [
    'AWS::LakeFormation::Permissions',
    'Cloud Control refuses it ("Not supported for CCAPI. AWS::LakeFormation::PrincipalPermissions ' +
      'resource type recommended instead for CCAPI and CFN"). ' +
      'Use AWS::LakeFormation::PrincipalPermissions (CfnPrincipalPermissions) instead.',
  ],
]);
