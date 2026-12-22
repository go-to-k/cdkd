import * as cdk from 'aws-cdk-lib';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as sqs from 'aws-cdk-lib/aws-sqs';
import { Construct } from 'constructs';

export class RollbackDeletionPolicySnapshotStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const volume = new ec2.CfnVolume(this, 'VolumeSnap', {
      availabilityZone: cdk.Fn.select(0, cdk.Fn.getAzs()),
      size: 1,
      volumeType: 'gp3',
      tags: [{ key: 'cdkd-integ', value: 'rollback-deletion-policy-snapshot' }],
    });
    volume.cfnOptions.deletionPolicy = cdk.CfnDeletionPolicy.SNAPSHOT;
    new cdk.CfnOutput(this, 'VolumeSnapId', { value: volume.ref });

    const badQueue = new sqs.CfnQueue(this, 'BadQueue', {
      messageRetentionPeriod: 1,
    });
    badQueue.addDependency(volume);
  }
}
