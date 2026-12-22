import * as cdk from 'aws-cdk-lib';
import * as s3 from 'aws-cdk-lib/aws-s3';
import * as sqs from 'aws-cdk-lib/aws-sqs';
import type { Construct } from 'constructs';

export class S3AnalyticsInventoryStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    // This fixture only ever updates: no declaration may disappear between phases.
    const updateMode = process.env['CDKD_TEST_UPDATE'] ?? '';
    const updated = updateMode === 'true' || updateMode.split(',').includes('updated');

    // Keep `updated` false in this mode (phase 3 expects phase-1 values). `--strict` would fail on
    // the blanks.
    const malformed = updateMode.includes('malformed-substitute');
    const BLANK = '   ';

    const account = cdk.Stack.of(this).account;

    const reportBucketName = `cdkd-ai-reports-${account}`;
    const sourceBucketName = `cdkd-ai-source-${account}`;
    const reportBucketArn = `arn:aws:s3:::${reportBucketName}`;

    const reportBucket = new s3.CfnBucket(this, 'ReportBucket', {
      bucketName: reportBucketName,
    });
    reportBucket.applyRemovalPolicy(cdk.RemovalPolicy.DESTROY);

    // S3 rejects the analytics/inventory Put unless the destination bucket policy lets S3 write
    // the reports.
    const reportPolicy = new s3.CfnBucketPolicy(this, 'ReportBucketPolicy', {
      bucket: reportBucket.ref,
      policyDocument: {
        Version: '2012-10-17',
        Statement: [
          {
            Sid: 'AllowS3AnalyticsAndInventoryReports',
            Effect: 'Allow',
            Principal: { Service: 's3.amazonaws.com' },
            Action: 's3:PutObject',
            Resource: `${reportBucketArn}/*`,
            Condition: {
              ArnLike: { 'aws:SourceArn': `arn:aws:s3:::${sourceBucketName}` },
              StringEquals: {
                'aws:SourceAccount': account,
                's3:x-amz-acl': 'bucket-owner-full-control',
              },
            },
          },
        ],
      },
    });

    const sourceBucket = new s3.CfnBucket(this, 'SourceBucket', {
      bucketName: sourceBucketName,

      analyticsConfigurations: [
        {
          id: 'daily-analytics',
          storageClassAnalysis: {
            dataExport: {
              outputSchemaVersion: malformed ? BLANK : 'V_1',
              destination: {
                bucketArn: reportBucketArn,
                format: malformed ? BLANK : 'CSV',
                prefix: updated ? 'analytics-v2/' : 'analytics-v1/',
              },
            },
          },
        },
      ],

      inventoryConfigurations: [
        {
          id: 'daily-inventory',
          destination: {
            bucketArn: reportBucketArn,
            format: malformed ? BLANK : updated ? 'ORC' : 'CSV',
            prefix: updated ? 'inventory-v2/' : 'inventory-v1/',
          },
          enabled: true,
          includedObjectVersions: 'All',
          scheduleFrequency: 'Daily',
        },
      ],
    });
    sourceBucket.applyRemovalPolicy(cdk.RemovalPolicy.DESTROY);

    // The destination policy must exist before the source bucket's configurations are PUT.
    sourceBucket.addResourceDependency(reportPolicy);

    // Fails only after the source bucket update lands; AWS rejects retention 9999999, so no queue
    // is created.
    if (updateMode.split(',').includes('inject-fail')) {
      const failing = new sqs.CfnQueue(this, 'FailingQueue', {
        queueName: `${this.stackName}-failing-queue`,
        messageRetentionPeriod: 9999999,
      });
      failing.addDependency(sourceBucket);
    }

    // Declare unconditionally, not mode-gated: later deploys omit the token. The empty arrays are
    // deliberate.
    const emptyCollectionBucketName = `cdkd-ai-empty-${account}`;
    const emptyCollectionBucket = new s3.CfnBucket(this, 'EmptyCollectionBucket', {
      bucketName: emptyCollectionBucketName,
      lifecycleConfiguration: { rules: [] },
      corsConfiguration: { corsRules: [] },
    });
    emptyCollectionBucket.applyRemovalPolicy(cdk.RemovalPolicy.DESTROY);

    new cdk.CfnOutput(this, 'SourceBucketName', { value: sourceBucketName });
    new cdk.CfnOutput(this, 'ReportBucketName', { value: reportBucketName });
    new cdk.CfnOutput(this, 'EmptyCollectionBucketName', {
      value: emptyCollectionBucketName,
    });
  }
}
