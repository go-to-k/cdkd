import * as cdk from 'aws-cdk-lib';
import * as autoscaling from 'aws-cdk-lib/aws-autoscaling';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as sqs from 'aws-cdk-lib/aws-sqs';
import type { Construct } from 'constructs';

/**
 * covers: AWS::EC2::LaunchTemplate
 * covers: AWS::EC2::Instance
 * covers: AWS::AutoScaling::AutoScalingGroup
 *
 * `LT_VERSION_HOPS` changes the launch template in place. `LT_VERSION_FAIL=true` adds a queue AWS
 * refuses, after the group and before the instance: the group is updated and reverted, and the
 * instance is never touched.
 */
export class RollbackLaunchTemplateVersionStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const vpc = new ec2.Vpc(this, 'Vpc', {
      maxAzs: 1,
      natGateways: 0,
      subnetConfiguration: [{ cidrMask: 24, name: 'Public', subnetType: ec2.SubnetType.PUBLIC }],
    });
    const subnetId = vpc.publicSubnets[0]!.subnetId;

    const launchTemplate = new ec2.CfnLaunchTemplate(this, 'Lt', {
      launchTemplateData: {
        imageId: ec2.MachineImage.latestAmazonLinux2023().getImage(this).imageId,
        instanceType: 't3.micro',
        metadataOptions: {
          httpTokens: 'required',
          httpPutResponseHopLimit: Number(process.env['LT_VERSION_HOPS'] ?? '2'),
        },
      },
    });
    const latest = {
      launchTemplateId: launchTemplate.ref,
      version: launchTemplate.attrLatestVersionNumber,
    };
    const group = new autoscaling.CfnAutoScalingGroup(this, 'Asg', {
      minSize: '0',
      maxSize: '0',
      desiredCapacity: '0',
      vpcZoneIdentifier: [subnetId],
      launchTemplate: latest,
    });
    const instance = new ec2.CfnInstance(this, 'Inst', { subnetId, launchTemplate: latest });

    if (process.env['LT_VERSION_FAIL'] === 'true') {
      const failing = new sqs.CfnQueue(this, 'FailingQueue', { messageRetentionPeriod: 10 });
      failing.addDependency(group);
      instance.addDependency(failing);
    }

    new cdk.CfnOutput(this, 'LtVersion', { value: launchTemplate.attrLatestVersionNumber });
  }
}
