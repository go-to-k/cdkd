import * as cdk from 'aws-cdk-lib';
import * as athena from 'aws-cdk-lib/aws-athena';
import * as cloudwatch from 'aws-cdk-lib/aws-cloudwatch';
import * as s3 from 'aws-cdk-lib/aws-s3';
import * as sns from 'aws-cdk-lib/aws-sns';
import type { Construct } from 'constructs';

/**
 * go-to-k/cdkd#8224: four resources on the Cloud Control route, none of
 * which declares the property `verify.sh` sets out of band:
 *
 * - `CcBucket` (`AWS::S3::Bucket`), `CcTopic` (`AWS::SNS::Topic`) and
 *   `CcAlarm` (`AWS::CloudWatch::Alarm`) start on the SDK route and move to Cloud Control via
 *   `--recreate-via-cc-api` in phase 2 (the `phase` tag changes so the deploy
 *   has a difference to plan). Out of band: versioning enabled, a display
 *   name set and alarm tag propagation enabled. The topic and alarm have
 *   measured resets (#8040 batches 8 and 9).
 * - `Wg` (`AWS::Athena::WorkGroup`) is Cloud Control routed by default. Out of
 *   band: a description set. Its `Description` removal is measured to reset
 *   (`cc-top-level-removals-batch-5.ts`), so `--revert` removes it.
 */
export class DriftCcUnsetKeysStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);
    const phase = this.node.tryGetContext('phase') ?? 'v1';
    const tags = [{ key: 'phase', value: String(phase) }];

    const bucket = new s3.CfnBucket(this, 'CcBucket', { tags });
    bucket.applyRemovalPolicy(cdk.RemovalPolicy.DESTROY);
    new sns.CfnTopic(this, 'CcTopic', { tags });
    new cloudwatch.CfnAlarm(this, 'CcAlarm', {
      actionsEnabled: false,
      metricName: 'NoPublishedSamples',
      namespace: 'CdkdRemovalAudit',
      statistic: 'Sum',
      period: 300,
      evaluationPeriods: 2,
      threshold: 17,
      comparisonOperator: 'GreaterThanThreshold',
      tags,
    });
    // A FIXED tag, never the phase one: an Athena workgroup's Cloud Control
    // UPDATE writes `Description: ""` (measured), and an empty-recorded key is
    // drift's #1498 skip, not the unset-key path this arm proves. Created once
    // in phase 1 and unchanged in phase 2, its read leaves Description out.
    const wg = new athena.CfnWorkGroup(this, 'Wg', {
      name: 'cdkd-integ-drift-cc-unset-keys',
      recursiveDeleteOption: true,
      tags: [{ key: 'fixture', value: 'drift-cc-unset-keys' }],
    });
    wg.applyRemovalPolicy(cdk.RemovalPolicy.DESTROY);
  }
}
