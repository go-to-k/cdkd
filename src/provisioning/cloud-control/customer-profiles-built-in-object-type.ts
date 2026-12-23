import { CloudControlOperationFailedError } from './shared.js';

const OBJECT_TYPE = 'AWS::CustomerProfiles::ObjectType';

/**
 * Names Customer Profiles owns: its delete refuses each as not found while every read returns it,
 * and only the domain's delete removes it. Measured names only: a name wrongly listed here drops
 * a live resource's record.
 * cfn-verdict: customer-profiles-built-in-object-type-delete
 */
export const BUILT_IN_OBJECT_TYPE_NAMES: ReadonlySet<string> = new Set([
  '_airBooking',
  '_airPreference',
  '_airSegment',
  '_asset',
  '_case',
  '_communicationRecord',
  '_contact',
  '_device',
  '_hotelPreference',
  '_hotelReservation',
  '_hotelStayRevenue',
  '_loyalty',
  '_loyaltyPromotion',
  '_loyaltyTransaction',
  '_order',
  '_webAnalytics',
]);

/** The built-in name whose delete the service refused, else undefined. */
export function refusedBuiltInObjectType(
  resourceType: string,
  physicalId: string,
  error: unknown
): string | undefined {
  if (resourceType !== OBJECT_TYPE) return undefined;
  if (!(error instanceof CloudControlOperationFailedError)) return undefined;
  const [domain, name, ...rest] = physicalId.split('|');
  if (!domain || name === undefined || rest.length > 0) return undefined;
  if (!BUILT_IN_OBJECT_TYPE_NAMES.has(name)) return undefined;
  return error.message.includes(`Object type ${name} not found (Service: CustomerProfiles,`)
    ? name
    : undefined;
}
