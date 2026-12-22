import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as kms from 'aws-cdk-lib/aws-kms';
import * as logs from 'aws-cdk-lib/aws-logs';

export class LoggroupKmsAssociateStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const withKey = process.env.CDKD_TEST_UPDATE === 'true';

    const key = new kms.Key(this, 'LgKey', {
      description: 'cdkd loggroup-kms-associate integ probe key',
      removalPolicy: cdk.RemovalPolicy.DESTROY,
      pendingWindow: cdk.Duration.days(7),
    });

    // AssociateKmsKey needs the key policy to allow the CloudWatch Logs service principal (the L2
    // does not add it). Keep it in both phases.
    key.addToResourcePolicy(
      new iam.PolicyStatement({
        principals: [new iam.ServicePrincipal(`logs.${cdk.Aws.REGION}.amazonaws.com`)],
        actions: [
          'kms:Encrypt*',
          'kms:Decrypt*',
          'kms:ReEncrypt*',
          'kms:GenerateDataKey*',
          'kms:Describe*',
        ],
        resources: ['*'],
        conditions: {
          ArnLike: {
            'kms:EncryptionContext:aws:logs:arn': `arn:aws:logs:${cdk.Aws.REGION}:${cdk.Aws.ACCOUNT_ID}:log-group:*`,
          },
        },
      })
    );

    const lg = new logs.LogGroup(this, 'KmsLg', {
      retention: logs.RetentionDays.ONE_DAY,
      encryptionKey: withKey ? key : undefined,
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });

    new cdk.CfnOutput(this, 'LgName', { value: lg.logGroupName });
    new cdk.CfnOutput(this, 'KeyArn', { value: key.keyArn });
  }
}
