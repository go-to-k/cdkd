/**
 * Resource types whose Cloud Control handlers refuse every request although
 * AWS reports them `FULLY_MUTABLE` / `IMMUTABLE` (go-to-k/cdkd#8602).
 *
 * `ProvisioningType` says only that the type HAS handlers. A handler can still
 * refuse every Cloud Control caller: routing such a type through Cloud Control
 * fails the deploy mid-way where a pre-flight refusal would stop it before
 * anything is created. The provider-coverage audit classifies each type here
 * as Tier 3, so it lands in `NON_PROVISIONABLE_TYPES` and every Cloud Control
 * population leaves it out, and `audit:coverage:check` fails on a committed
 * report that tiers one 2.
 *
 * Membership is a MEASUREMENT: a Cloud Control `CreateResource` whose request
 * failed with the refusal recorded here (`AWS::LakeFormation::Permissions`:
 * us-east-1, 2026-12-18, #8602). Each value is that refusal, which the
 * pre-flight error repeats; that error offers no `--allow-unsupported-types`
 * re-run for it. A type AWS later opens to Cloud Control leaves only
 * when someone re-measures it. Dependency-free: the audit script imports it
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
