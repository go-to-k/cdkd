import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as athena from 'aws-cdk-lib/aws-athena';
import * as batch from 'aws-cdk-lib/aws-batch';
import * as s3 from 'aws-cdk-lib/aws-s3';
import * as sqs from 'aws-cdk-lib/aws-sqs';

/**
 * covers: AWS::Athena::WorkGroup
 * covers: AWS::S3::Bucket
 * covers: AWS::Batch::ConsumableResource
 * covers: AWS::SQS::Queue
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

    // Too short for cdkd to find by its value. Must match SHORT_PIN in verify.sh.
    const pin = cutoffBump
      ? new cdk.CfnParameter(this, 'Pin', { type: 'String', noEcho: true, default: 'q7z' })
      : undefined;

    const workGroup = new athena.CfnWorkGroup(this, 'WorkGroup', {
      name: `${this.stackName}-wg`,
      description:
        pin?.valueAsString ??
        (process.env.CDKD_TEST_DESC_BUMP === 'true'
          ? 'cdkd athena workgroup update (description only)'
          : updated
            ? 'cdkd athena workgroup update (updated)'
            : 'cdkd athena workgroup update (base)'),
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

    // Declares no publishCloudWatchMetricsEnabled (verify.sh Phase 1b).
    const failing = process.env.CDKD_TEST_FAIL === 'true';
    const bare = new athena.CfnWorkGroup(this, 'BareWorkGroup', {
      name: `${this.stackName}-bare`,
      description: failing ? 'cdkd bare (failing)' : 'cdkd bare',
      recursiveDeleteOption: true,
      workGroupConfiguration: { bytesScannedCutoffPerQuery: 10_000_000 },
    });
    if (failing) {
      new sqs.CfnQueue(this, 'FailingQueue', {
        queueName: `${this.stackName}-failing`,
        messageRetentionPeriod: 9999999,
      }).addDependency(bare);
    }

    new cdk.CfnOutput(this, 'WorkGroupName', { value: workGroup.ref });
    new cdk.CfnOutput(this, 'ResultsBucketName', { value: results.bucketName });
  }
}
