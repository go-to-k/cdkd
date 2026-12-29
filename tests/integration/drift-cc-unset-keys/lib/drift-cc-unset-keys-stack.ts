import * as cdk from 'aws-cdk-lib';
import * as athena from 'aws-cdk-lib/aws-athena';
import * as cloudwatch from 'aws-cdk-lib/aws-cloudwatch';
import * as s3 from 'aws-cdk-lib/aws-s3';
import * as ses from 'aws-cdk-lib/aws-ses';
import * as sns from 'aws-cdk-lib/aws-sns';
import type { Construct } from 'constructs';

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
    // Fixed tag: an Athena UPDATE writes `Description: ""`, which drift skips; this arm needs the
    // key unset.
    const wg = new athena.CfnWorkGroup(this, 'Wg', {
      name: 'cdkd-integ-drift-cc-unset-keys',
      recursiveDeleteOption: true,
      tags: [{ key: 'fixture', value: 'drift-cc-unset-keys' }],
    });
    wg.applyRemovalPolicy(cdk.RemovalPolicy.DESTROY);

    // go-to-k/cdkd#9678. SES allows one contact list per account and Region.
    const list = new ses.CfnContactList(this, 'List', {
      contactListName: 'cdkd-integ-drift-cc-unset-keys',
      topics: [{ topicName: 'news', displayName: 'News', defaultSubscriptionStatus: 'OPT_IN' }],
    });
    list.addPropertyOverride('Topics.0.SubscriptionManagement', 'DISABLED');
    list.applyRemovalPolicy(cdk.RemovalPolicy.DESTROY);
    const configurationSet = new ses.CfnConfigurationSet(this, 'ConfigSet', {
      name: 'cdkd-integ-drift-cc-unset-keys',
    });
    // The list cannot be deleted while a configuration set uses it.
    configurationSet.addDependency(list);
  }
}
