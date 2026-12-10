/**
 * go-to-k/cdkd#7977: `EventBridgeBusProvider.readResourceAbsence`, here to keep
 * the provider file under the src file-size cap.
 */
import { DescribeEventBusCommand, type EventBridgeClient } from '@aws-sdk/client-eventbridge';
import { readAbsenceInRegion } from '../../resource-absence.js';
import { isResourceNotFound } from '../orphan-absence-ids.js';

/** Whether no event bus is named `physicalId` (the bus NAME `create()` records). */
export async function readEventBusAbsence(
  client: EventBridgeClient,
  physicalId: string,
  resourceType: string,
  expectedRegion: string
): Promise<boolean | undefined> {
  if (resourceType !== 'AWS::Events::EventBus') return undefined;
  if (!/^[/.\-_A-Za-z0-9]+$/.test(physicalId)) return undefined;
  const probe = async (): Promise<boolean | undefined> => {
    const resp = await client.send(new DescribeEventBusCommand({ Name: physicalId }));
    return resp.Name === physicalId ? false : undefined;
  };
  return readAbsenceInRegion(client, expectedRegion, probe, isResourceNotFound);
}
