import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as events from 'aws-cdk-lib/aws-events';
import * as targets from 'aws-cdk-lib/aws-events-targets';

export class EventbridgeApiDestinationStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const connection = new events.Connection(this, 'Connection', {
      connectionName: `${this.stackName.toLowerCase()}-conn`,
      authorization: events.Authorization.apiKey(
        'x-api-key',
        cdk.SecretValue.unsafePlainText('cdkd-integ-api-key')
      ),
    });

    const destination = new events.ApiDestination(this, 'Destination', {
      apiDestinationName: `${this.stackName.toLowerCase()}-dest`,
      connection,
      endpoint: 'https://example.com/cdkd-integ-webhook',
      httpMethod: events.HttpMethod.POST,
    });

    const rule = new events.Rule(this, 'Rule', {
      ruleName: `${this.stackName.toLowerCase()}-rule`,
      schedule: events.Schedule.rate(cdk.Duration.days(1)),
    });
    rule.addTarget(new targets.ApiDestination(destination));
  }
}
