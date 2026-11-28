import * as cdk from 'aws-cdk-lib';
import * as autoscaling from 'aws-cdk-lib/aws-autoscaling';
import * as cloudfront from 'aws-cdk-lib/aws-cloudfront';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import type { Construct } from 'constructs';

/**
 * go-to-k/cdkd#7212. Two Cloud Control-routed types whose read model holds a
 * value the template never declared, which their update refuses:
 *
 * - a `scaleOnSchedule` action (`AWS::AutoScaling::ScheduledAction`) reads
 *   back `EndTime: "null"` and the computed next run as `StartTime`;
 * - a response headers policy declaring only a frame option reads back `{}`
 *   for each other security header.
 *
 * `CDKD_TEST_UPDATE=true` changes the schedule to every minute (and its max
 * capacity) and the policy's custom header value. The group never launches an
 * instance: desired and min capacity are 0.
 */
export class CcScheduledActionRhpRevertStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);
    const update = process.env['CDKD_TEST_UPDATE'] === 'true';

    const vpc = new ec2.Vpc(this, 'Vpc', {
      maxAzs: 1,
      natGateways: 0,
      subnetConfiguration: [{ name: 'iso', subnetType: ec2.SubnetType.PRIVATE_ISOLATED }],
    });
    const asg = new autoscaling.AutoScalingGroup(this, 'Asg', {
      vpc,
      vpcSubnets: { subnetType: ec2.SubnetType.PRIVATE_ISOLATED },
      launchTemplate: new ec2.LaunchTemplate(this, 'Lt', {
        instanceType: ec2.InstanceType.of(ec2.InstanceClass.T4G, ec2.InstanceSize.NANO),
        machineImage: ec2.MachineImage.latestAmazonLinux2023({
          cpuType: ec2.AmazonLinuxCpuType.ARM_64,
        }),
      }),
      minCapacity: 0,
      maxCapacity: 2,
    });
    asg.scaleOnSchedule('Sched', {
      schedule: update
        ? autoscaling.Schedule.expression('* * * * *')
        : autoscaling.Schedule.cron({ hour: '20', minute: '0' }),
      minCapacity: 0,
      maxCapacity: update ? 2 : 1,
    });

    new cloudfront.ResponseHeadersPolicy(this, 'Rhp', {
      comment: 'cdkd integ #7212',
      customHeadersBehavior: {
        customHeaders: [{ header: 'x-cdkd-integ', value: update ? 'v2' : 'v1', override: true }],
      },
      securityHeadersBehavior: {
        frameOptions: { frameOption: cloudfront.HeadersFrameOption.DENY, override: true },
      },
    });
  }
}
