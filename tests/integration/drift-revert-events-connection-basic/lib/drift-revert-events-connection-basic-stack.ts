import * as cdk from 'aws-cdk-lib';
import type { Construct } from 'constructs';
import * as events from 'aws-cdk-lib/aws-events';
import * as secretsmanager from 'aws-cdk-lib/aws-secretsmanager';

/** covers: AWS::Events::Connection */
export class DriftRevertEventsConnectionBasicStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const password = new secretsmanager.Secret(this, 'Password', {
      removalPolicy: cdk.RemovalPolicy.DESTROY,
      generateSecretString: { excludePunctuation: true, passwordLength: 24 },
    });
    new events.Connection(this, 'BasicConn', {
      description: (this.node.tryGetContext('description') as string | undefined) ?? 'integ',
      authorization: events.Authorization.basic('integ-user', password.secretValue),
    });
  }
}
