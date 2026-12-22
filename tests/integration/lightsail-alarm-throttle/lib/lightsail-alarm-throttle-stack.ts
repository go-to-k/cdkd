import * as cdk from 'aws-cdk-lib';
import * as lightsail from 'aws-cdk-lib/aws-lightsail';
import type { Construct } from 'constructs';

/**
 * Lightsail allows only two alarms per metric per resource.
 * covers: AWS::Lightsail::Instance
 * covers: AWS::Lightsail::Alarm
 */
export class LightsailAlarmThrottleStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const instance = new lightsail.CfnInstance(this, 'Instance', {
      instanceName: `${this.stackName}-instance`,
      blueprintId: 'amazon_linux_2023',
      bundleId: 'nano_ipv6_3_0',
    });

    const metrics = [
      'CPUUtilization',
      'NetworkIn',
      'NetworkOut',
      'StatusCheckFailed',
      'StatusCheckFailed_Instance',
      'StatusCheckFailed_System',
      'BurstCapacityTime',
      'BurstCapacityPercentage',
    ];
    metrics.forEach((metricName, index) => {
      for (const slot of [1, 2]) {
        new lightsail.CfnAlarm(this, `Alarm${index}x${slot}`, {
          alarmName: `${this.stackName}-alarm-${index}-${slot}`,
          monitoredResourceName: instance.ref,
          metricName,
          comparisonOperator: 'GreaterThanOrEqualToThreshold',
          evaluationPeriods: 1,
          threshold: slot === 1 ? (process.env.CDKD_TEST_UPDATE === 'true' ? 80 : 90) : 99,
        });
      }
    });
  }
}
