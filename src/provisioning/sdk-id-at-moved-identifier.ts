/**
 * go-to-k/cdkd#8704: the SDK provider's physical id of a resource a failed
 * SDK-to-Cloud Control move (go-to-k/cdkd#6976) left at another identifier.
 *
 * The move's Cloud Control update can change a field of the identifier in
 * place (`UPDATABLE_IDENTIFIER_FIELDS`, #8695). When it then fails after the
 * send, the record stays `provisionedBy: 'sdk'`, so it keeps the SDK id form
 * -- but that id must name where the resource now is, formed as the SDK
 * provider's own update would form it from the values the send carried.
 *
 * {@link SDK_ID_AT_MOVED_IDENTIFIER} holds one former per type that has an SDK
 * provider AND an updatable Cloud Control identifier field; a test over that
 * population fails on a type without one.
 */
import { canonicalizeRoute53QueryName } from './composite-id.js';
import { parseRecordSetCompositeId, recordSetCompositeId } from './providers/route53/shared.js';

/**
 * Forms the SDK id at `sent`'s identifier values from the recorded SDK id and
 * the values it was formed from, or `undefined` when the recorded id is not
 * one this former can place (it is then kept).
 */
type SdkIdFormer = (
  recordedId: string,
  previous: Readonly<Record<string, unknown>>,
  sent: Readonly<Record<string, unknown>>
) => string | undefined;

const nonEmpty = (value: unknown): value is string => typeof value === 'string' && value !== '';

/**
 * `<hostedZoneId>|<Name>|<Type>` (`route53/record-set.ts`), re-built from the
 * sent `Name` / `Type` as `updateRecordSet` does. `SetIdentifier` is not in it.
 * The recorded id is placed only when it is cdkd's composite of the previous
 * `Name` / `Type`: a CloudFormation-imported scalar (the record name) is not.
 */
const recordSetSdkId: SdkIdFormer = (recordedId, previous, sent) => {
  const parsed = parseRecordSetCompositeId(recordedId);
  if (parsed === undefined || !nonEmpty(sent['Name']) || !nonEmpty(sent['Type'])) return undefined;
  if (!nonEmpty(previous['Name']) || !nonEmpty(previous['Type'])) return undefined;
  if (
    parsed.type !== previous['Type'] ||
    canonicalizeRoute53QueryName(parsed.name) !== canonicalizeRoute53QueryName(previous['Name'])
  ) {
    return undefined;
  }
  return recordSetCompositeId(parsed.hostedZoneId, sent['Name'], sent['Type']);
};

/** Per type, the SDK id former for a failed move that changed the identifier. */
export const SDK_ID_AT_MOVED_IDENTIFIER: ReadonlyMap<string, SdkIdFormer> = new Map([
  ['AWS::Route53::RecordSet', recordSetSdkId],
]);

/** The SDK id at the sent identifier values, or `undefined` when it cannot be formed. */
export function sdkIdAtMovedIdentifier(
  resourceType: string,
  recordedId: string,
  previous: Readonly<Record<string, unknown>>,
  sent: Readonly<Record<string, unknown>>
): string | undefined {
  return SDK_ID_AT_MOVED_IDENTIFIER.get(resourceType)?.(recordedId, previous, sent);
}
