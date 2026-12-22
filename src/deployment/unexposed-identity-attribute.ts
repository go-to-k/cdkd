import { WRITABLE_GETATT_ATTRIBUTES } from '../provisioning/getatt-attributes.generated.js';
import { getPropertyCoverage } from '../provisioning/property-coverage.js';
import { isRecordedIdentityAttribute } from './recorded-identity-attributes.js';

/**
 * Identity keys only: committed schema lists are incomplete for some types, so they cannot refuse
 * arbitrary attributes.
 */
export function isUnexposedRecordedIdentity(resourceType: string, attributeName: string): boolean {
  if (!isRecordedIdentityAttribute(resourceType, attributeName)) return false;
  const coverage = getPropertyCoverage(resourceType);
  if (coverage === undefined) return false;
  if (coverage.readOnly.has(attributeName)) return false;
  return !(
    Object.hasOwn(WRITABLE_GETATT_ATTRIBUTES, resourceType) &&
    WRITABLE_GETATT_ATTRIBUTES[resourceType]!.includes(attributeName)
  );
}
