import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as kms from 'aws-cdk-lib/aws-kms';
import * as s3 from 'aws-cdk-lib/aws-s3';
import * as s3vectors from 'aws-cdk-lib/aws-s3vectors';

export class S3VectorsStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    // VectorBucketName is create-only: keep it constant so CDKD_TEST_UPDATE updates tags in place.
    const isUpdate = process.env.CDKD_TEST_UPDATE === 'true';
    const tags = isUpdate
      ? [
          { key: 'env', value: 'cdkd-integ-updated' },
          { key: 'owner', value: 'cdkd' },
        ]
      : [
          { key: 'env', value: 'cdkd-integ' },
          { key: 'team', value: 'platform' },
        ];

    // EncryptionConfiguration is create-only: keep it constant across the update phases.
    const key = new kms.Key(this, 'VectorBucketKey', {
      description: 'cdkd s3-vectors integ CMK (issue #1385)',
      enableKeyRotation: false,
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });

    const vectorBucket = new s3vectors.CfnVectorBucket(this, 'VectorBucket', {
      vectorBucketName: `${this.stackName}-vector-bucket`.toLowerCase(),
      encryptionConfiguration: {
        sseType: 'aws:kms',
        kmsKeyArn: key.keyArn,
      },
      tags,
    });

    const logBucket = new s3.Bucket(this, 'VectorLogBucket', {
      removalPolicy: cdk.RemovalPolicy.DESTROY,
      autoDeleteObjects: true,
    });
    if (process.env.CDKD_TEST_REMOVAL !== 'true') {
      vectorBucket.addPropertyOverride('LoggingConfiguration', {
        TargetBucket: logBucket.bucketName,
        TargetPrefix: isUpdate ? 'vlogs-updated/' : 'vlogs/',
        TargetObjectKeyFormat: {
          PartitionedPrefix: { PartitionDateSource: isUpdate ? 'DeliveryTime' : 'EventTime' },
        },
      });
    }

    new cdk.CfnOutput(this, 'VectorLogBucketName', {
      value: logBucket.bucketName,
      description: 'S3 bucket the vector bucket logs to (PR #8389)',
    });

    new cdk.CfnOutput(this, 'VectorBucketName', {
      value: vectorBucket.ref,
      description: 'S3 Vector Bucket name',
    });

    // No name, tags or encryption: the generated name must survive the update redeploy.
    const namelessBucket = new s3vectors.CfnVectorBucket(this, 'NamelessVectorBucket', {});

    // By ARN: this bucket's Ref is its ARN, which the index's VectorBucketName (a bare name, max
    // 63 chars) cannot take.
    new s3vectors.CfnIndex(this, 'StackIndex', {
      vectorBucketArn: namelessBucket.attrVectorBucketArn,
      dataType: 'float32',
      dimension: 4,
      distanceMetric: 'cosine',
    });

    new cdk.CfnOutput(this, 'NamelessVectorBucketName', {
      value: namelessBucket.ref,
      description: 'Generated name of the nameless S3 Vector Bucket',
    });

    new cdk.CfnOutput(this, 'VectorBucketKeyArn', {
      value: key.keyArn,
      description: 'CMK the vector bucket must be encrypted with',
    });
  }
}
