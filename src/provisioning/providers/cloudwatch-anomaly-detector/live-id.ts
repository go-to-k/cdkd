import {
  DescribeAnomalyDetectorsCommand,
  type AnomalyDetector,
  type CloudWatchClient,
} from '@aws-sdk/client-cloudwatch';
import { GetCallerIdentityCommand } from '@aws-sdk/client-sts';
import { getAwsClients } from '../../../utils/aws-clients.js';
import { liveDetectorIdMatch } from './descriptor-id.js';

/** The caller's account (one STS call), for an own-account match a listing cannot prove alone. */
export async function callerAccount(): Promise<string | undefined> {
  return (await getAwsClients().sts.send(new GetCallerIdentityCommand({}))).Account;
}

/** The id attributes for AWS's `AnomalyDetectorId`, under both names; none when AWS answered none. */
export function idAttributes(awsId: string | undefined): Record<string, unknown> {
  return awsId ? { AnomalyDetectorId: awsId, Id: awsId } : {};
}

/**
 * The AWS id of the single-metric detector whose cdkd physical id is
 * `physicalId` (go-to-k/cdkd#8604), or `undefined` (none listed, or a
 * metric-math id, which no listing reproduces). An `exact` match answers as
 * soon as a page lists it; an `own-account` match is only collected, and taken
 * after every page is read with no exact match, and only when its account is
 * `callerAccount()`'s (asked once, only then), so a monitoring account's
 * cross-account detector on the same metric never answers for the record's own.
 */
export async function awsIdByPhysicalId(
  client: Pick<CloudWatchClient, 'send'>,
  physicalId: string,
  callerAccount: () => Promise<string | undefined>
): Promise<string | undefined> {
  if (physicalId.startsWith('math:')) return undefined;
  const fallbacks: Array<{ detector: AnomalyDetector; account: string }> = [];
  let nextToken: string | undefined;
  do {
    const resp = await client.send(
      new DescribeAnomalyDetectorsCommand({
        AnomalyDetectorTypes: ['SINGLE_METRIC'],
        ...(nextToken && { NextToken: nextToken }),
      })
    );
    for (const detector of resp.AnomalyDetectors ?? []) {
      const match = liveDetectorIdMatch(detector, physicalId);
      if (match?.kind === 'exact') return detector.AnomalyDetectorId;
      if (match?.kind === 'own-account') fallbacks.push({ detector, account: match.account });
    }
    nextToken = resp.NextToken;
  } while (nextToken);
  if (fallbacks.length === 0) return undefined;
  const caller = await callerAccount();
  if (caller === undefined) return undefined;
  return fallbacks.find((f) => f.account === caller)?.detector.AnomalyDetectorId;
}
