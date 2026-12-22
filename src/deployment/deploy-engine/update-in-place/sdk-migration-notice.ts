import { STICKY_CC_MIGRATION_EXEMPT } from '../../../provisioning/provider-registry.js';
import { safeMsg } from '../../../utils/display-safe.js';

export function sdkMigrationNotice(
  logicalId: string,
  resourceType: string,
  idPreserved: boolean
): string {
  const exemptMode = STICKY_CC_MIGRATION_EXEMPT.get(resourceType)?.mode;
  const preserved = idPreserved
    ? 'The physical id is preserved'
    : "The resource is kept in place, and its recorded physical id takes the SDK provider's form";
  switch (exemptMode) {
    case 'cc-broken':
      return (
        safeMsg`${logicalId} (${resourceType}): moving to the SDK provider — Cloud ` +
        `Control cannot manage this type correctly. ${preserved}, and this ` +
        `routing is not optional.`
      );
    case 'sdk-coverage':
      return (
        safeMsg`${logicalId} (${resourceType}): returning to the SDK provider — cdkd now ` +
        `covers every property this resource uses. ${preserved}; pass ` +
        safeMsg`--pin-cc-api ${logicalId} to decline this for a deploy.`
      );
    default:
      return safeMsg`${logicalId} (${resourceType}): moving to the SDK provider. ${preserved}.`;
  }
}
