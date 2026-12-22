import * as cdk from 'aws-cdk-lib';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as sm from 'aws-cdk-lib/aws-secretsmanager';
import * as ecr from 'aws-cdk-lib/aws-ecr';
import * as backup from 'aws-cdk-lib/aws-backup';
import * as efs from 'aws-cdk-lib/aws-efs';
import * as events from 'aws-cdk-lib/aws-events';
import type { Construct } from 'constructs';

export class ResourcePolicyFreshPrincipalStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const grantee = new iam.Role(this, 'Grantee', {
      assumedBy: new iam.AccountRootPrincipal(),
    });
    const principal = new iam.ArnPrincipal(grantee.roleArn);

    const secret = new sm.Secret(this, 'Secret', { removalPolicy: cdk.RemovalPolicy.DESTROY });
    secret.addToResourcePolicy(
      new iam.PolicyStatement({
        principals: [principal],
        actions: ['secretsmanager:GetSecretValue'],
        resources: ['*'],
      })
    );

    const repo = new ecr.Repository(this, 'Repo', {
      removalPolicy: cdk.RemovalPolicy.DESTROY,
      emptyOnDelete: true,
    });
    repo.addToResourcePolicy(
      new iam.PolicyStatement({ principals: [principal], actions: ['ecr:BatchGetImage'] })
    );

    new backup.BackupVault(this, 'Vault', {
      removalPolicy: cdk.RemovalPolicy.DESTROY,
      accessPolicy: new iam.PolicyDocument({
        statements: [
          new iam.PolicyStatement({
            principals: [principal],
            actions: ['backup:DescribeBackupVault'],
            resources: ['*'],
          }),
        ],
      }),
    });

    new efs.CfnFileSystem(this, 'FileSystem', {
      fileSystemPolicy: {
        Version: '2012-10-17',
        Statement: [
          {
            Effect: 'Allow',
            Principal: { AWS: grantee.roleArn },
            Action: 'elasticfilesystem:ClientMount',
            Resource: '*',
          },
        ],
      },
    });

    // L1: the L2's addToResourcePolicy makes a separate EventBusPolicy, not the bus's own
    // `Policy`.
    const busName = `${this.stackName}-bus`;
    new events.CfnEventBus(this, 'Bus', {
      name: busName,
      policy: {
        Version: '2012-10-17',
        Statement: [
          {
            Sid: 'grantee',
            Effect: 'Allow',
            Principal: { AWS: grantee.roleArn },
            Action: 'events:PutEvents',
            Resource: `arn:aws:events:${this.region}:${this.account}:event-bus/${busName}`,
          },
        ],
      },
    });
  }
}
