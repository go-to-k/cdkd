import { type CloudWatchClient, DescribeAlarmsCommand } from '@aws-sdk/client-cloudwatch';
import { readAbsenceInRegion } from '../../resource-absence.js';

/**
 * DescribeAlarms throws no not-found: a missing name gives two empty lists, so query both alarm
 * types.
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
