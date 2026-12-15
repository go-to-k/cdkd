import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as s3 from 'aws-cdk-lib/aws-s3';
import * as iam from 'aws-cdk-lib/aws-iam';

/**
 * An `AWS::S3::BucketPolicy` created on a bucket that ALREADY holds a policy
 * another owner attached (go-to-k/cdkd#6109). `PutBucketPolicy` replaces the
 * whole policy, so a create that sends it blindly drops the other owner's
 * statements (in the wild: the grant a vended-log delivery service attaches
 * for a WAF / VPC Flow Logs destination). CloudFormation refuses the create
 * with "The bucket policy already exists on bucket <name>"; cdkd must too.
 *
 *   covers: AWS::S3::Bucket
 *   covers: AWS::S3::BucketPolicy
 *
 * Without `CDKD_TEST_UPDATE` the stack is the bucket alone. With
 * `CDKD_TEST_UPDATE=policy` it adds the bucket policy (statement Sid
 * `CdkdIntegTemplateStatement`). verify.sh attaches the "other owner's"
 * policy out of band in between.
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
    // go-to-k/cdkd#6609: a second statement replaces the whole document
    // (`PutBucketPolicy`), so the baseline captured right after it is checked.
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

    // #8310: Bucket is the policy's Cloud Control identifier. Moving it to
    // the first bucket must refuse the forced recreate before the SDK delete.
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
