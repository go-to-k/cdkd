import * as cdk from 'aws-cdk-lib';
import * as logs from 'aws-cdk-lib/aws-logs';
import * as route53 from 'aws-cdk-lib/aws-route53';
import * as s3 from 'aws-cdk-lib/aws-s3';
import * as sqs from 'aws-cdk-lib/aws-sqs';
import type { Construct } from 'constructs';

export class RollbackObservedBaselineStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const fail = process.env.ROLLBACK_BASELINE_FAIL === 'true';

    const bucket = new s3.Bucket(this, 'Bkt', {
      bucketName: `cdkd-rb-baseline-${this.account}-${this.region}`,
      removalPolicy: cdk.RemovalPolicy.DESTROY,
      ...(!fail && {
        lifecycleRules: [{ expiration: cdk.Duration.days(30), prefix: 'tmp/' }],
      }),
    });

    const zone = new route53.PublicHostedZone(this, 'Zone', {
      zoneName: `cdkd-rb-baseline-${this.account}-${this.region}.internal`,
    });
    const record = new route53.CnameRecord(this, 'Cname', {
      zone,
      recordName: fail ? 'www2' : 'www',
      domainName: 'example.com',
      ttl: cdk.Duration.seconds(fail ? 60 : 300),
    });

    // Only the tag differs under `fail`, so the rollback never sends the retention.
    const logGroup = new logs.CfnLogGroup(this, 'Group', {
      logGroupName: '/cdkd/CdkdRollbackObservedBaseline',
      retentionInDays: 7,
      tags: [{ key: 'phase', value: fail ? 'v2' : 'v1' }],
    });
    logGroup.applyRemovalPolicy(cdk.RemovalPolicy.DESTROY);

    if (fail) {
      // L1, so CDK does not reject the out-of-range value at synth.
      const failing = new sqs.CfnQueue(this, 'FailingQueue', {
        queueName: 'CdkdRollbackObservedBaseline-failing',
        messageRetentionPeriod: 10,
      });
      failing.node.addDependency(bucket);
      failing.node.addDependency(record);
      failing.node.addDependency(logGroup);
    }
  }
}
