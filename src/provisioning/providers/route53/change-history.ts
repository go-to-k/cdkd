import { GetHostedZoneCommand, type Route53Client } from '@aws-sdk/client-route-53';
import { isoTimestampAttribute } from '../../attribute-timestamp.js';

/** The CloudFormation return value this module answers (go-to-k/cdkd#7822). */
export const HOSTED_ZONE_CHANGE_HISTORY_ATTRIBUTE = 'HostedZoneFeatures.ChangeHistory';

/**
 * `Fn::GetAtt [<AWS::Route53::HostedZone>, HostedZoneFeatures.ChangeHistory]`,
 * read live from `GetHostedZone` → `HostedZone.Features.ChangeHistory`
 * (go-to-k/cdkd#7822). One read for both callers: the provider's
 * `getAttribute` (the orphan rewriter) and the deploy-time resolver's
 * `constructAttribute` arm, which reads it live on every deploy because
 * `Status` and `RetentionStartsAt` change after the create (a tier change),
 * so no recorded copy is served (`isAlwaysLiveAttribute`).
 *
 * The struct is `{ Status: ENABLED | DISABLED, RetentionStartsAt }`, the
 * timestamp only when AWS reports one; `undefined` when the zone reports no
 * change history at all. A failed read throws to the caller. Measured against
 * CloudFormation: a STANDARD-tier zone answers `{"Status":"DISABLED"}` (no
 * timestamp key), an ADVANCED one `{"RetentionStartsAt":
 * "2026-12-07T08:44:27.718Z","Status":"ENABLED"}` — AWS's millisecond text
 * as sent, which `isoTimestampAttribute` keeps. CloudFormation accepts only
 * the whole struct: a dotted `HostedZoneFeatures.ChangeHistory.Status` fails
 * the stack ("must be a readonly property"), so no dotted member is served.
 */
export async function readHostedZoneChangeHistory(
  client: Route53Client,
  hostedZoneId: string
): Promise<{ Status?: string; RetentionStartsAt?: string } | undefined> {
  const response = await client.send(new GetHostedZoneCommand({ Id: hostedZoneId }));
  const history = response.HostedZone?.Features?.ChangeHistory;
  if (!history) return undefined;
  const retentionStartsAt = isoTimestampAttribute(history.RetentionStartsAt);
  return {
    ...(history.Status !== undefined && { Status: history.Status }),
    ...(retentionStartsAt !== undefined && { RetentionStartsAt: retentionStartsAt }),
  };
}
