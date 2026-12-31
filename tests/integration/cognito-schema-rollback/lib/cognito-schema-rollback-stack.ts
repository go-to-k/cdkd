import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as cognito from 'aws-cdk-lib/aws-cognito';
import * as sqs from 'aws-cdk-lib/aws-sqs';

export class CognitoSchemaRollbackStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const update = process.env.CDKD_TEST_UPDATE === 'true';

    const customAttributes: Record<string, cognito.ICustomAttribute> = {
      team: new cognito.StringAttribute({ mutable: true }),
    };
    if (update) {
      customAttributes['level'] = new cognito.NumberAttribute({ min: 1, max: 9, mutable: true });
    }

    if (process.env.CDKD_TEST_REGION === 'true') {
      customAttributes['region'] = new cognito.StringAttribute({ mutable: true });
    }

    const pool = new cognito.UserPool(this, 'Pool', {
      userPoolName: 'cdkd-cognito-schema-rollback-test',
      signInAliases: { email: true },
      customAttributes,
      passwordPolicy: { minLength: update ? 12 : 8 },
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });

    if (process.env.CDKD_TEST_REFUSED === 'true') {
      // Cognito refuses a one-character ExternalId, so UpdateUserPool fails before any attribute is added.
      (pool.node.defaultChild as cognito.CfnUserPool).smsConfiguration = {
        externalId: 'x',
        snsCallerArn: `arn:${this.partition}:iam::${this.account}:role/cdkd-test-no-such-role`,
      };
    }

    if (process.env.CDKD_TEST_FAIL === 'true') {
      const failing = new sqs.CfnQueue(this, 'FailingQueue', {
        queueName: `${this.stackName}-failing-queue`,
        messageRetentionPeriod: 9999999,
      });
      failing.node.addDependency(pool);
    }
  }
}
