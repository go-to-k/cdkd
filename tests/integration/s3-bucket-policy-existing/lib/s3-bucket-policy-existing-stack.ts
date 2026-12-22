import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as s3 from 'aws-cdk-lib/aws-s3';
import * as iam from 'aws-cdk-lib/aws-iam';

/**
 *   covers: AWS::S3::Bucket
 *   covers: AWS::S3::BucketPolicy
 */
export class S3BucketPolicyExistingStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    const runId = process.env.CDKD_INTEG_RUN_ID;
    super(scope, runId ? `${id}-${runId}` : id, props);

    const modes = (process.env.CDKD_TEST_UPDATE ?? '').split(',');
    const suffix = runId ?? `${this.account}-${this.region}`;

    const bucket = new s3.Bucket(this, 'Bucket', {
      bucketName: `cdkd-integ-bp-existing-${suffix}`,
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });

    if (modes.includes('policy')) {
      bucket.addToResourcePolicy(
        new iam.PolicyStatement({
          sid: 'CdkdIntegTemplateStatement',
          principals: [new iam.AccountRootPrincipal()],
          actions: ['s3:GetObject'],
          resources: [bucket.arnForObjects('*')],
        })
      );
    }
    if (modes.includes('policy2')) {
      bucket.addToResourcePolicy(
        new iam.PolicyStatement({
          sid: 'CdkdIntegTemplateStatement2',
          principals: [new iam.AccountRootPrincipal()],
          actions: ['s3:ListBucket'],
          resources: [bucket.bucketArn],
        })
      );
    }

    if (modes.includes('second')) {
      const second = new s3.CfnBucket(this, 'SecondBucket', {
        bucketName: `cdkd-integ-8310-bp-${suffix}`,
      });
      const move = modes.includes('move');
      new s3.CfnBucketPolicy(this, 'MovingPolicy', {
        bucket: move ? bucket.bucketName : second.ref,
        policyDocument: new iam.PolicyDocument({
          statements: [
            new iam.PolicyStatement({
              sid: 'CdkdIntegMovingPolicy',
              principals: [new iam.AccountRootPrincipal()],
              actions: ['s3:ListBucket'],
              resources: [move ? bucket.bucketArn : second.attrArn],
            }),
          ],
        }).toJSON(),
      });
    }
  }
}
