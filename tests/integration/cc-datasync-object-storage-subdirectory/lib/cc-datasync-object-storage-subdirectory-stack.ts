import * as cdk from 'aws-cdk-lib';
import type { Construct } from 'constructs';

/** covers: AWS::DataSync::LocationObjectStorage */
export class CcDatasyncObjectStorageSubdirectoryStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);
    const removed = process.env.CDKD_TEST_REMOVAL === 'true';
    const fail = process.env.CDKD_TEST_FAIL === 'true';
    // go-to-k/cdkd#8907: which kind of secret holds the location's key.
    const kind = process.env.CDKD_TEST_SECRET ?? 'managed';
    const key = new cdk.CfnResource(this, 'Key', {
      type: 'AWS::KMS::Key',
      properties: {
        PendingWindowInDays: 7,
        KeyPolicy: {
          Version: '2012-10-17',
          Statement: [
            {
              Effect: 'Allow',
              Principal: { AWS: `arn:aws:iam::${cdk.Aws.ACCOUNT_ID}:root` },
              Action: 'kms:*',
              Resource: '*',
            },
            {
              Effect: 'Allow',
              Principal: '*',
              Action: ['kms:Decrypt', 'kms:GenerateDataKey', 'kms:DescribeKey'],
              Resource: '*',
              Condition: {
                ArnEquals: {
                  'aws:PrincipalArn': `arn:aws:iam::${cdk.Aws.ACCOUNT_ID}:role/aws-service-role/datasync.amazonaws.com/AWSServiceRoleForDataSync`,
                },
              },
            },
          ],
        },
      },
    });
    const secret = new cdk.CfnResource(this, 'Secret', {
      type: 'AWS::SecretsManager::Secret',
      properties: { GenerateSecretString: { ExcludePunctuation: true, PasswordLength: 32 } },
    });
    const role = new cdk.CfnResource(this, 'SecretRole', {
      type: 'AWS::IAM::Role',
      properties: {
        AssumeRolePolicyDocument: {
          Version: '2012-10-17',
          Statement: [
            {
              Effect: 'Allow',
              Principal: { Service: 'datasync.amazonaws.com' },
              Action: 'sts:AssumeRole',
            },
          ],
        },
        Policies: [
          {
            PolicyName: 'ReadSecret',
            PolicyDocument: {
              Version: '2012-10-17',
              Statement: [
                {
                  Effect: 'Allow',
                  Action: ['secretsmanager:GetSecretValue', 'secretsmanager:DescribeSecret'],
                  Resource: secret.ref,
                },
              ],
            },
          },
        ],
      },
    });
    const secretProperties: Record<string, unknown> = {
      // A placeholder, never a credential; DataSync requires the pair together.
      managed: { SecretKey: 'cdkd-integ-placeholder' },
      cmk: {
        SecretKey: `{{resolve:secretsmanager:${secret.ref}:SecretString}}`,
        CmkSecretConfig: { KmsKeyArn: key.getAtt('Arn') },
      },
      // AWS keeps the KMS key of a block the template drops.
      dropped: { SecretKey: `{{resolve:secretsmanager:${secret.ref}:SecretString}}` },
      custom: {
        CustomSecretConfig: { SecretArn: secret.ref, SecretAccessRoleArn: role.getAtt('Arn') },
      },
    };
    const loc = new cdk.CfnResource(this, 'Loc', {
      type: 'AWS::DataSync::LocationObjectStorage',
      properties: {
        ServerHostname: 'example.com',
        BucketName: 'cdkd-integ-bucket',
        AccessKey: 'cdkd-integ-placeholder',
        ...(secretProperties[kind] as Record<string, unknown>),
        ...(removed ? {} : { Subdirectory: '/cdkd-sub' }),
        Tags: [{ Key: 'CdkdRun', Value: id }],
      },
    });
    // The role's policy must exist before DataSync reads the secret through it.
    loc.addDependency(role);
    if (fail) {
      // Out of range on purpose (60..1209600): this create must fail after the location's update.
      const failing = new cdk.CfnResource(this, 'FailingQueue', {
        type: 'AWS::SQS::Queue',
        properties: { MessageRetentionPeriod: 10 },
      });
      failing.node.addDependency(loc);
    }
  }
}
