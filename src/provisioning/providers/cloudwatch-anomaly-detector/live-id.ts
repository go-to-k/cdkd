import {
  DescribeAnomalyDetectorsCommand,
  type AnomalyDetector,
  type CloudWatchClient,
} from '@aws-sdk/client-cloudwatch';
import { GetCallerIdentityCommand } from '@aws-sdk/client-sts';
import { getAwsClients } from '../../../utils/aws-clients.js';
import { liveDetectorIdMatch } from './descriptor-id.js';

export async function callerAccount(): Promise<string | undefined> {
  return (await getAwsClients().sts.send(new GetCallerIdentityCommand({}))).Account;
}

export function idAttributes(awsId: string | undefined): Record<string, unknown> {
  return awsId ? { AnomalyDetectorId: awsId, Id: awsId } : {};
}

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
