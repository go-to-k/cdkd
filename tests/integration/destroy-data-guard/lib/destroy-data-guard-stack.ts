import * as cdk from 'aws-cdk-lib';
import * as ecr from 'aws-cdk-lib/aws-ecr';
import * as s3 from 'aws-cdk-lib/aws-s3';
import type { Construct } from 'constructs';

/**
 * Set the tag directly, not `autoDeleteObjects: true`, whose custom resource would empty the
 * bucket first.
 */
export class DestroyDataGuardStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    new s3.Bucket(this, 'GuardedBucket', {
      bucketName: `cdkd-test-ddg-guarded-${this.account}`,
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });

    const optInBucket = new s3.Bucket(this, 'OptInBucket', {
      bucketName: `cdkd-test-ddg-optin-${this.account}`,
      versioned: true,
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });
    cdk.Tags.of(optInBucket).add('aws-cdk:auto-delete-objects', 'true');

    new ecr.Repository(this, 'GuardedRepo', {
      repositoryName: 'cdkd-test-ddg-guarded-repo',
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });

    new ecr.Repository(this, 'OptInRepo', {
      repositoryName: 'cdkd-test-ddg-optin-repo',
      removalPolicy: cdk.RemovalPolicy.DESTROY,
      emptyOnDelete: true,
    });
  }
}
