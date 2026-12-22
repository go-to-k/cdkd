import { canonicalizeRoute53QueryName } from './composite-id.js';
import { parseRecordSetCompositeId, recordSetCompositeId } from './providers/route53/shared.js';

type SdkIdFormer = (
  recordedId: string,
  previous: Readonly<Record<string, unknown>>,
  sent: Readonly<Record<string, unknown>>
) => string | undefined;

const nonEmpty = (value: unknown): value is string => typeof value === 'string' && value !== '';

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

export const SDK_ID_AT_MOVED_IDENTIFIER: ReadonlyMap<string, SdkIdFormer> = new Map([
  ['AWS::Route53::RecordSet', recordSetSdkId],
]);

export function sdkIdAtMovedIdentifier(
  resourceType: string,
  recordedId: string,
  previous: Readonly<Record<string, unknown>>,
  sent: Readonly<Record<string, unknown>>
): string | undefined {
  return SDK_ID_AT_MOVED_IDENTIFIER.get(resourceType)?.(recordedId, previous, sent);
}
