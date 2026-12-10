import { type CloudWatchClient, DescribeAlarmsCommand } from '@aws-sdk/client-cloudwatch';
import { readAbsenceInRegion } from '../../resource-absence.js';

/**
 * go-to-k/cdkd#7977: whether no alarm is named `physicalId` in the stack's
 * region. `DescribeAlarms` with the exact `AlarmNames` key and both alarm
 * types answers a missing name with two empty lists (it throws no not-found).
 * `client` is the one `CloudWatchAlarmProvider.delete` sends through.
 */
export function readAlarmAbsence(
  client: CloudWatchClient,
  physicalId: string,
  resourceType: string,
  context: { expectedRegion: string }
): Promise<boolean | undefined> {
  if (resourceType !== 'AWS::CloudWatch::Alarm' || !physicalId || physicalId.startsWith('arn:')) {
    return Promise.resolve(undefined);
  }
  return readAbsenceInRegion(
    client,
    context.expectedRegion,
    async () => {
      const resp = await client.send(
        new DescribeAlarmsCommand({
          AlarmNames: [physicalId],
          AlarmTypes: ['MetricAlarm', 'CompositeAlarm'],
        })
      );
      const alarms = [...(resp.MetricAlarms ?? []), ...(resp.CompositeAlarms ?? [])];
      if (alarms.length === 0) return resp.NextToken ? undefined : true;
      return alarms.every((alarm) => alarm.AlarmName === physicalId) ? false : undefined;
    },
    () => false
  );
}
