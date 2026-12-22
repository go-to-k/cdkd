import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as kms from 'aws-cdk-lib/aws-kms';
import * as s3 from 'aws-cdk-lib/aws-s3';

// covers: AWS::KMS::Alias
export class KmsEncryptionStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const isRemoval = process.env.CDKD_TEST_REMOVAL === 'true';

    const key = new kms.Key(this, 'EncKey', {
      enableKeyRotation: true,
      rotationPeriod: cdk.Duration.days(90),
      description: isRemoval ? 'cdkd test encryption key (removal)' : 'cdkd test encryption key',
      pendingWindow: cdk.Duration.days(7),
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });
    // A statement only the declared policy has, to tell it apart from the default policy.
    key.addToResourcePolicy(
      new iam.PolicyStatement({
        sid: 'Cdkd1160Extra',
        principals: [new iam.AccountRootPrincipal()],
        actions: ['kms:DescribeKey'],
        resources: ['*'],
      })
    );
    if (isRemoval) {
      const cfnKey = key.node.defaultChild as kms.CfnKey;
      cfnKey.addPropertyDeletionOverride('RotationPeriodInDays');
      cfnKey.addPropertyDeletionOverride('KeyPolicy');
    }

    new kms.CfnKey(this, 'DisabledKey', {
      description: 'cdkd test disabled key',
      enableKeyRotation: true,
      pendingWindowInDays: 7,
      ...(isRemoval ? {} : { enabled: false, rotationPeriodInDays: 90 }),
    }).applyRemovalPolicy(cdk.RemovalPolicy.DESTROY);

    const isImmutable = process.env.CDKD_TEST_IMMUTABLE === 'true';
    new kms.CfnKey(this, 'SpecKey', {
      description: isImmutable ? 'cdkd test spec key (changed)' : 'cdkd test spec key',
      keySpec: 'RSA_2048',
      keyUsage: isImmutable ? 'SIGN_VERIFY' : 'ENCRYPT_DECRYPT',
      pendingWindowInDays: 7,
    }).applyRemovalPolicy(cdk.RemovalPolicy.DESTROY);

    // The bypass policy must keep kms:ScheduleKeyDeletion, so destroy can still remove the key.
    const isBypass = process.env.CDKD_TEST_BYPASS === 'true';
    const root = `arn:${cdk.Aws.PARTITION}:iam::${cdk.Aws.ACCOUNT_ID}:root`;
    new kms.CfnKey(this, 'LockKey', {
      description: 'cdkd test lockout bypass key',
      pendingWindowInDays: 7,
      keyPolicy: {
        Version: '2012-10-17',
        Statement: [
          isBypass
            ? {
                Sid: 'Cdkd5299NoPutKeyPolicy',
                Effect: 'Allow',
                Principal: { AWS: root },
                Action: [
                  'kms:Describe*',
                  'kms:Get*',
                  'kms:List*',
                  'kms:ScheduleKeyDeletion',
                  'kms:CancelKeyDeletion',
                  'kms:Enable*',
                  'kms:Disable*',
                  'kms:TagResource',
                  'kms:UntagResource',
                  'kms:UpdateKeyDescription',
                ],
                Resource: '*',
              }
            : {
                Sid: 'Cdkd5299Full',
                Effect: 'Allow',
                Principal: { AWS: root },
                Action: 'kms:*',
                Resource: '*',
              },
        ],
      },
      ...(isBypass ? { bypassPolicyLockoutSafetyCheck: true } : {}),
    }).applyRemovalPolicy(cdk.RemovalPolicy.DESTROY);

    key.addAlias('alias/cdkd-kms-test');

    const bucket = new s3.Bucket(this, 'EncBucket', {
      encryption: s3.BucketEncryption.KMS,
      encryptionKey: key,
      removalPolicy: cdk.RemovalPolicy.DESTROY,
      autoDeleteObjects: false,
    });

    new cdk.CfnOutput(this, 'KeyArn', {
      value: key.keyArn,
      description: 'KMS Key ARN',
    });

    new cdk.CfnOutput(this, 'AliasName', {
      value: 'alias/cdkd-kms-test',
      description: 'KMS Alias name',
    });

    new cdk.CfnOutput(this, 'BucketName', {
      value: bucket.bucketName,
      description: 'Encrypted S3 bucket name',
    });
  }
}
