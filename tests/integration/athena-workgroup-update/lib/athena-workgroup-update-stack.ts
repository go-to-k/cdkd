import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as athena from 'aws-cdk-lib/aws-athena';
import * as batch from 'aws-cdk-lib/aws-batch';
import * as s3 from 'aws-cdk-lib/aws-s3';

/**
 * covers: AWS::Athena::WorkGroup
 * covers: AWS::S3::Bucket
 * covers: AWS::Batch::ConsumableResource
 */
export class AthenaWorkgroupUpdateStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);
    const updated = process.env.CDKD_TEST_UPDATE === 'true';
    const declareEngine = process.env.CDKD_TEST_ENGINE === 'declare';
    const cutoffBump = process.env.CDKD_TEST_CUTOFF_BUMP === 'true';

    const results = new s3.Bucket(this, 'ResultsBucket', {
      removalPolicy: cdk.RemovalPolicy.DESTROY,
      autoDeleteObjects: true,
    });

    const workGroup = new athena.CfnWorkGroup(this, 'WorkGroup', {
      name: `${this.stackName}-wg`,
      description:
        process.env.CDKD_TEST_DESC_BUMP === 'true'
          ? 'cdkd athena workgroup update (description only)'
          : updated
            ? 'cdkd athena workgroup update (updated)'
            : 'cdkd athena workgroup update (base)',
      recursiveDeleteOption: true,
      workGroupConfiguration: {
        enforceWorkGroupConfiguration: !updated,
        bytesScannedCutoffPerQuery: cutoffBump ? 30_000_000 : updated ? 20_000_000 : 10_000_000,
        publishCloudWatchMetricsEnabled: false,
        ...(declareEngine
          ? { engineVersion: { selectedEngineVersion: 'Athena engine version 3' } }
          : {}),
        resultConfiguration: {
          outputLocation: `s3://${results.bucketName}/${updated ? 'results-v2' : 'results'}/`,
        },
      },
      tags: updated
        ? [
            { key: 'phase', value: 'updated' },
            { key: 'added', value: 'yes' },
          ]
        : [{ key: 'phase', value: 'base' }],
    });

    // Its creation time is a number in the recorded attributes (verify.sh Phase 4c).
    new batch.CfnConsumableResource(this, 'Consumable', {
      consumableResourceName: `${this.stackName}-cr`,
      resourceType: 'REPLENISHABLE',
      totalQuantity: 1,
    });

    new cdk.CfnOutput(this, 'WorkGroupName', { value: workGroup.ref });
    new cdk.CfnOutput(this, 'ResultsBucketName', { value: results.bucketName });
  }
}
