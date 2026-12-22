import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as s3express from 'aws-cdk-lib/aws-s3express';
import * as kms from 'aws-cdk-lib/aws-kms';
import * as s3 from 'aws-cdk-lib/aws-s3';
import * as ssm from 'aws-cdk-lib/aws-ssm';

export class S3DirectoryBucketStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const secretName = process.env.S3DIR_SECRET_NAME;
    if (secretName) {
      if (process.env.S3DIR_DROP === 'true') {
        // Keeps the stack non-empty once the bucket is dropped.
        new cdk.CfnWaitConditionHandle(this, 'KeepAlive');
        return;
      }
      const azId = process.env.S3DIR_AZ_ID ?? 'use1-az4';
      const secretBucket = new s3express.CfnDirectoryBucket(this, 'SecretNamedBucket', {
        bucketName: cdk.Fn.join('', [
          cdk.SecretValue.secretsManager(secretName).unsafeUnwrap(),
          `--${azId}--x-s3`,
        ]),
        dataRedundancy: 'SingleAvailabilityZone',
        locationName: `${this.region}c--x-s3`,
      });
      if (process.env.S3DIR_FAIL === 'true') {
        const breaker = new ssm.CfnParameter(this, 'RollbackBreaker', {
          type: 'String',
          tier: 'Standard',
          value: 'x'.repeat(5000),
        });
        breaker.addDependency(secretBucket);
      }
      return;
    }

    const bucket = new s3express.CfnDirectoryBucket(this, 'DirectoryBucket', {
      dataRedundancy: 'SingleAvailabilityZone',
      locationName: `${this.region}c--x-s3`, // us-east-1c is use1-az4, which supports S3 Express.
    });

    if (process.env.CDKD_TEST_UPDATE !== 'true') {
      bucket.addPropertyOverride('BucketEncryption', {
        ServerSideEncryptionConfiguration: [
          { ServerSideEncryptionByDefault: { SSEAlgorithm: 'AES256' } },
        ],
      });
      bucket.addPropertyOverride('LifecycleConfiguration', {
        Rules: [{ Id: 'guard-expire', Status: 'Enabled', Prefix: 'old/', ExpirationInDays: 30 }],
      });
    }

    // Tags go through addPropertyOverride so the fixture does not depend on an aws-cdk-lib version
    // with the L1 `tags` prop.
    const updateMode = process.env.CDKD_TEST_UPDATE === 'true';
    const autoBucket = new s3express.CfnDirectoryBucket(this, 'AutoDeleteBucket', {
      dataRedundancy: 'SingleAvailabilityZone',
      locationName: `${this.region}c--x-s3`,
    });
    autoBucket.addPropertyOverride('Tags', [
      { Key: 'aws-cdk:auto-delete-objects', Value: 'true' },
      { Key: 'cdkd-integ', Value: updateMode ? 'updated' : 'initial' },
      ...(updateMode ? [] : [{ Key: 'transient', Value: 'drop-me' }]),
    ]);

    // A directory bucket keeps one customer managed key for life, so never change it. Keep it on
    // the tagged bucket, which is destroyed before the key.
    const configKey = new kms.Key(this, 'ConfigKey', {
      removalPolicy: cdk.RemovalPolicy.DESTROY,
      pendingWindow: cdk.Duration.days(7),
    });
    autoBucket.addPropertyOverride('BucketEncryption', {
      ServerSideEncryptionConfiguration: [
        {
          ServerSideEncryptionByDefault: {
            SSEAlgorithm: 'aws:kms',
            KMSMasterKeyID: configKey.keyArn,
          },
          BucketKeyEnabled: true,
        },
      ],
    });

    const inventoryDest = new s3.Bucket(this, 'InventoryDestination', {
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });
    autoBucket.addPropertyOverride('LifecycleConfiguration', {
      Rules: [
        {
          Id: 'expire-logs',
          Status: 'Enabled',
          Prefix: 'logs/',
          ObjectSizeGreaterThan: '1024',
          ExpirationInDays: updateMode ? 14 : 7,
        },
        ...(updateMode
          ? []
          : [
              {
                Id: 'abort-mpu',
                Status: 'Enabled',
                AbortIncompleteMultipartUpload: { DaysAfterInitiation: 3 },
              },
            ]),
      ],
    });
    autoBucket.addPropertyOverride('MetricsConfigurations', [
      { Id: 'all-objects' },
      updateMode ? { Id: 'tmp-prefix', Prefix: 'tmp/' } : { Id: 'logs-prefix', Prefix: 'logs/' },
    ]);
    if (!updateMode) {
      autoBucket.addPropertyOverride('InventoryConfigurations', [
        {
          Id: 'daily-inventory',
          Enabled: true,
          IncludedObjectVersions: 'Current',
          ScheduleFrequency: 'Daily',
          OptionalFields: ['Size', 'LastModifiedDate'],
          Destination: {
            BucketArn: inventoryDest.bucketArn,
            Format: 'CSV',
            Prefix: 'inventory/',
          },
        },
      ]);
    }

    new cdk.CfnOutput(this, 'BucketName', {
      value: bucket.ref,
      description: 'Directory Bucket name (no opt-in — guard target)',
    });

    new cdk.CfnOutput(this, 'BucketArn', {
      value: bucket.attrArn,
      description: 'Directory Bucket ARN',
    });

    new cdk.CfnOutput(this, 'AutoBucketName', {
      value: autoBucket.ref,
      description: 'Tagged directory bucket name (auto-delete opt-in)',
    });

    new cdk.CfnOutput(this, 'AutoBucketArn', {
      value: autoBucket.attrArn,
      description: 'Tagged directory bucket ARN',
    });

    new cdk.CfnOutput(this, 'ConfigKeyArn', {
      value: configKey.keyArn,
      description: "KMS key of the tagged bucket's default encryption",
    });

    new cdk.CfnOutput(this, 'InventoryDestinationArn', {
      value: inventoryDest.bucketArn,
      description: "General purpose bucket the tagged bucket's inventory reports go to",
    });
  }
}
