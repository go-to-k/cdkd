import * as cdk from 'aws-cdk-lib';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as sqs from 'aws-cdk-lib/aws-sqs';
import type { Construct } from 'constructs';

/** covers: AWS::EC2::Volume, AWS::SQS::Queue */
export class ReplacePredeleteSnapshotFailedRollbackStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    cdk.Tags.of(this).add('cdkd-integ-fixture', 'replace-predelete-snapshot-failed-rollback');

    const azIndex = process.env.VOL_AZ === 'b' ? 1 : 0;
    const vol = new ec2.CfnVolume(this, 'Vol', {
      availabilityZone: cdk.Fn.select(azIndex, cdk.Fn.getAzs()),
      size: 1,
      volumeType: 'gp3',
    });
    vol.cfnOptions.deletionPolicy = cdk.CfnDeletionPolicy.DELETE;
    vol.cfnOptions.updateReplacePolicy = cdk.CfnDeletionPolicy.SNAPSHOT;

    if (process.env.BREAK === 'true') {
      // Deliberately invalid (valid range is 60..1209600) so the deploy fails after the
      // replacement.
      const badQueue = new sqs.CfnQueue(this, 'BadQueue', { messageRetentionPeriod: 1 });
      badQueue.addDependency(vol);
    }
  }
}
