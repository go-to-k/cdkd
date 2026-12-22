import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as sqs from 'aws-cdk-lib/aws-sqs';

/** covers: AWS::IAM::Role, AWS::IAM::ManagedPolicy, AWS::IAM::User, AWS::SQS::Queue */
export class DiffPrefixMigrationStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const v2 = process.env.CDKD_TEST_V2 === 'true';

    const role = new iam.Role(this, 'NamedRole', {
      roleName: 'cdkd-integ-dpm-role',
      assumedBy: new iam.ServicePrincipal('lambda.amazonaws.com'),
      description: v2 ? 'cdkd 7316 v2' : 'cdkd 7316 v1',
    });

    new iam.ManagedPolicy(this, 'NamedMp', {
      managedPolicyName: 'cdkd-integ-dpm-mp',
      roles: [role],
      statements: [
        new iam.PolicyStatement({
          actions: [v2 ? 'sqs:ReceiveMessage' : 'sqs:SendMessage'],
          resources: ['*'],
        }),
      ],
    });

    new iam.Role(this, 'IdleRole', {
      roleName: 'cdkd-integ-dpm-idle',
      assumedBy: new iam.ServicePrincipal('lambda.amazonaws.com'),
    });

    // UpdateReplacePolicy: Retain only; DeletionPolicy must stay Delete.
    const kept = new iam.Role(this, 'KeptRole', {
      roleName: 'cdkd-integ-dpm-kept',
      assumedBy: new iam.ServicePrincipal('lambda.amazonaws.com'),
      description: v2 ? 'cdkd 7324 v2' : 'cdkd 7324 v1',
    });
    (kept.node.defaultChild as iam.CfnRole).cfnOptions.updateReplacePolicy =
      cdk.CfnDeletionPolicy.RETAIN;

    if (process.env.CDKD_TEST_FAIL === 'true') {
      // Out-of-range retention on purpose so CreateQueue fails; must be created after the renamed
      // role.
      const failing = new sqs.CfnQueue(this, 'FailingQueue', {
        queueName: 'cdkd-integ-dpm-failing',
        messageRetentionPeriod: 9999999,
      });
      failing.node.addDependency(role);
    }

    const user = new iam.User(this, 'NamedUser', { userName: 'cdkd-integ-dpm-user' });
    cdk.Tags.of(user).add('cdkd-7316-phase', v2 ? '2' : '1');
  }
}
