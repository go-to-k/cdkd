import * as cdk from 'aws-cdk-lib';
import type { Construct } from 'constructs';
import * as autoscaling from 'aws-cdk-lib/aws-autoscaling';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as smsvoice from 'aws-cdk-lib/aws-smsvoice';

/**
 * `ElasticGpuSpecifications: []` is deliberate: its mere presence routes CcInstance through Cloud
 * Control.
 * covers: AWS::EC2::Instance
 * covers: AWS::SMSVOICE::ProtectConfiguration
 * covers: AWS::AutoScaling::AutoScalingGroup
 * covers: AWS::EC2::LaunchTemplate
 */
export class RemoveProtectionCompensationStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const subnetId = process.env.CDKD_INTEG_SUBNET_ID;
    if (!subnetId) {
      throw new Error('CDKD_INTEG_SUBNET_ID is required (a default-VPC subnet id; verify.sh sets it)');
    }
    const imageId = ec2.MachineImage.latestAmazonLinux2023().getImage(this).imageId;

    new ec2.CfnInstance(this, 'SdkInstance', {
      imageId,
      instanceType: 't3.nano',
      subnetId,
      disableApiTermination: true,
      tags: [{ key: 'cdkd-integ', value: 'rp-compensation' }],
    });

    new ec2.CfnInstance(this, 'CcInstance', {
      imageId,
      instanceType: 't3.nano',
      subnetId,
      disableApiTermination: true,
      elasticGpuSpecifications: [],
      tags: [{ key: 'cdkd-integ', value: 'rp-compensation' }],
    });

    new smsvoice.CfnProtectConfiguration(this, 'ProtectConfig', {
      deletionProtectionEnabled: true,
      tags: [{ key: 'cdkd-integ', value: 'rp-compensation' }],
    });

    // Group instances need their OWN tag value: the instance sweep must not terminate them while
    // the group can replace them.
    const launchTemplate = new ec2.CfnLaunchTemplate(this, 'ProtectedAsgLt', {
      launchTemplateName: 'cdkd-rp-comp-asg-lt',
      launchTemplateData: {
        imageId,
        instanceType: 't3.nano',
        disableApiTermination: true,
        tagSpecifications: [
          {
            resourceType: 'instance',
            tags: [{ key: 'cdkd-integ', value: 'rp-compensation-asg' }],
          },
        ],
      },
    });
    const group = new autoscaling.CfnAutoScalingGroup(this, 'ProtectedAsg', {
      minSize: '1',
      maxSize: '1',
      desiredCapacity: '1',
      vpcZoneIdentifier: [subnetId],
      launchTemplate: {
        launchTemplateId: launchTemplate.ref,
        version: launchTemplate.attrLatestVersionNumber,
      },
      tags: [{ key: 'cdkd-integ', value: 'rp-compensation-asg', propagateAtLaunch: false }],
    });
    group.addPropertyOverride('DeletionProtection', 'prevent-all-deletion');
  }
}
