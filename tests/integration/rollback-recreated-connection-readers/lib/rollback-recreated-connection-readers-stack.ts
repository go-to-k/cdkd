import * as cdk from 'aws-cdk-lib';
import type { Construct } from 'constructs';
import * as events from 'aws-cdk-lib/aws-events';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import * as secretsmanager from 'aws-cdk-lib/aws-secretsmanager';
import * as sqs from 'aws-cdk-lib/aws-sqs';

/**
 * covers: AWS::Events::Connection
 * covers: AWS::Events::ApiDestination
 * covers: AWS::CloudFormation::CustomResource
 */
export class RollbackRecreatedConnectionReadersStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    cdk.Tags.of(this).add('cdkd:integ-fixture', 'rollback-recreated-connection-readers');

    const password = new secretsmanager.Secret(this, 'Password', {
      removalPolicy: cdk.RemovalPolicy.DESTROY,
      generateSecretString: { excludePunctuation: true, passwordLength: 24 },
    });
    const conn = new events.Connection(this, 'Conn', {
      connectionName: process.env.CONN_NAME,
      authorization: events.Authorization.basic('integ-user', password.secretValue),
    });
    const dest = new events.ApiDestination(this, 'Dest', {
      connection: conn,
      endpoint: 'https://example.com/cdkd-integ',
      rateLimitPerSecond: 1,
    });

    // A reader the failed deploy never reaches: its physical id derives from the ARN it reads, so
    // the rollback's re-point moves it, and the id it moves off is deleted (#9562, #9641).
    const readerHandler = new lambda.Function(this, 'ReaderHandler', {
      runtime: lambda.Runtime.NODEJS_22_X,
      handler: 'index.handler',
      timeout: cdk.Duration.seconds(30),
      code: lambda.Code.fromInline(`
const { createHash } = require('crypto');
exports.handler = async (event) => {
  if (event.RequestType === 'Delete') {
    return { Status: 'SUCCESS', PhysicalResourceId: event.PhysicalResourceId };
  }
  const target = String((event.ResourceProperties || {}).Target || '');
  return {
    PhysicalResourceId: 'conn-reader-' + createHash('sha256').update(target).digest('hex').slice(0, 12),
  };
};
`),
    });
    let failing: sqs.CfnQueue | undefined;
    if (process.env.INJECT_FAIL === 'true') {
      failing = new sqs.CfnQueue(this, 'FailingQueue', {
        queueName: `${this.stackName}-failing-queue`,
        messageRetentionPeriod: 9999999,
      });
      failing.node.addDependency(password, conn, dest);
    }
    const connReader = new cdk.CustomResource(this, 'ConnReader', {
      serviceToken: readerHandler.functionArn,
      properties: {
        Target: conn.connectionArn,
        ...(failing !== undefined && { Gate: failing.attrArn }),
      },
    });
    (connReader.node.defaultChild as cdk.CfnResource).overrideLogicalId('ConnReader');
  }
}
