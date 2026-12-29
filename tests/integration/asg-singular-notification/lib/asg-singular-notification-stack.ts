import * as cdk from 'aws-cdk-lib';
import * as autoscaling from 'aws-cdk-lib/aws-autoscaling';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as sns from 'aws-cdk-lib/aws-sns';
import type { Construct } from 'constructs';

/**
 * An empty Auto Scaling group whose singular NotificationConfiguration names no topic, the first
 * or the second (CDKD_TEST_TOPIC); CDKD_TEST_PLURAL spells it as a list. CDKD_TEST_BROKEN names a launch template version that does not
 * exist. Its tags are for the drift arm.
 *
 * covers: AWS::AutoScaling::AutoScalingGroup, AWS::SNS::Topic
 */
export class AsgSingularNotificationStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const wanted = process.env.CDKD_TEST_TOPIC ?? 'none';
    const vpc = new ec2.CfnVPC(this, 'Vpc', { cidrBlock: '10.64.0.0/24' });
    vpc.overrideLogicalId('Vpc');
    const subnet = new ec2.CfnSubnet(this, 'Subnet', {
      vpcId: vpc.ref,
      cidrBlock: '10.64.0.0/28',
      availabilityZone: cdk.Fn.select(0, cdk.Fn.getAzs()),
    });
    subnet.overrideLogicalId('Subnet');
    const template = new ec2.CfnLaunchTemplate(this, 'Lt', {
      launchTemplateData: {
        instanceType: 't3.micro',
        imageId: ec2.MachineImage.latestAmazonLinux2023().getImage(this).imageId,
      },
    });
    const topics: Record<string, sns.CfnTopic> = {
      one: new sns.CfnTopic(this, 'TopicOne'),
      two: new sns.CfnTopic(this, 'TopicTwo'),
    };
    topics['one']!.overrideLogicalId('TopicOne');
    topics['two']!.overrideLogicalId('TopicTwo');
    const topic = topics[wanted];

    const notification = (to: sns.CfnTopic) => ({
      topicArn: to.ref,
      notificationTypes: ['autoscaling:EC2_INSTANCE_LAUNCH'],
    });
    const group = new autoscaling.CfnAutoScalingGroup(this, 'Asg', {
      minSize: '0',
      maxSize: '0',
      vpcZoneIdentifier: [subnet.ref],
      tags: [
        { key: 'team', value: 'core', propagateAtLaunch: true },
        { key: 'other', value: 'kept', propagateAtLaunch: false },
      ],
      launchTemplate: {
        launchTemplateId: template.ref,
        version: process.env.CDKD_TEST_BROKEN === 'true' ? '99' : template.attrLatestVersionNumber,
      },
      ...(topic && {
        [process.env.CDKD_TEST_PLURAL === 'true'
          ? 'notificationConfigurations'
          : 'notificationConfiguration']:
          process.env.CDKD_TEST_PLURAL === 'true' ? [notification(topic)] : notification(topic),
      }),
    });
    group.overrideLogicalId('Asg');
  }
}
