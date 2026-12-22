import * as cdk from 'aws-cdk-lib';
import type { Construct } from 'constructs';
import * as events from 'aws-cdk-lib/aws-events';
import * as secretsmanager from 'aws-cdk-lib/aws-secretsmanager';
import * as sqs from 'aws-cdk-lib/aws-sqs';

/**
 * covers: AWS::Events::Connection
 * covers: AWS::Events::ApiDestination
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

    if (process.env.INJECT_FAIL === 'true') {
      const failing = new sqs.CfnQueue(this, 'FailingQueue', {
        queueName: `${this.stackName}-failing-queue`,
        messageRetentionPeriod: 9999999,
      });
      failing.node.addDependency(password, conn, dest);
    }
  }
}
