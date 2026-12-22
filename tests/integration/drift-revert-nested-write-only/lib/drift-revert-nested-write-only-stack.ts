import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as events from 'aws-cdk-lib/aws-events';
import * as secretsmanager from 'aws-cdk-lib/aws-secretsmanager';

export class DriftRevertNestedWriteOnlyStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    new events.Connection(this, 'PlainConn', {
      description: 'integ',
      authorization: events.Authorization.apiKey(
        'x-api-key',
        cdk.SecretValue.unsafePlainText('plain-key-1')
      ),
    });

    const keySecret = new secretsmanager.Secret(this, 'KeySecret', {
      removalPolicy: cdk.RemovalPolicy.DESTROY,
      secretObjectValue: { key: cdk.SecretValue.unsafePlainText('secret-key-1') },
    });
    new events.Connection(this, 'SecretConn', {
      description: 'integ',
      authorization: events.Authorization.apiKey(
        'x-api-key',
        keySecret.secretValueFromJson('key')
      ),
    });
  }
}
