import * as cdk from 'aws-cdk-lib';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import { Construct } from 'constructs';

export class DeletionPolicySnapshotStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const az = cdk.Fn.select(0, cdk.Fn.getAzs());
    const keepAz =
      process.env.CDKD_TEST_REPLACE === 'true' ? cdk.Fn.select(1, cdk.Fn.getAzs()) : az;

    const volumeKeep = new ec2.CfnVolume(this, 'VolumeKeep', {
      availabilityZone: keepAz,
      size: 1,
      volumeType: 'gp3',
      tags: [{ key: 'cdkd-integ', value: 'deletion-policy-snapshot-keep' }],
    });
    volumeKeep.cfnOptions.deletionPolicy = cdk.CfnDeletionPolicy.SNAPSHOT;
    volumeKeep.cfnOptions.updateReplacePolicy = cdk.CfnDeletionPolicy.SNAPSHOT;
    new cdk.CfnOutput(this, 'VolumeKeepId', { value: volumeKeep.ref });

    if (process.env.CDKD_TEST_UPDATE !== 'true') {
      const volumeRemove = new ec2.CfnVolume(this, 'VolumeRemove', {
        availabilityZone: az,
        size: 1,
        volumeType: 'gp3',
        tags: [{ key: 'cdkd-integ', value: 'deletion-policy-snapshot-remove' }],
      });
      volumeRemove.cfnOptions.deletionPolicy = cdk.CfnDeletionPolicy.SNAPSHOT;
      new cdk.CfnOutput(this, 'VolumeRemoveId', { value: volumeRemove.ref });
    }
  }
}
