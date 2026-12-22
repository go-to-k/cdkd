import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as sns from 'aws-cdk-lib/aws-sns';
import * as ssm from 'aws-cdk-lib/aws-ssm';

export class DeploymentEventsStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    new sns.Topic(this, 'EventsTopic', {
      topicName: `${this.stackName}-topic`,
      displayName: 'cdkd deployment-events fixture topic',
    });

    // verify.sh greps the events output for this exact value, which must never appear.
    new ssm.StringParameter(this, 'EventsParameter', {
      parameterName: `${this.stackName}-marker`,
      stringValue: 'events-integ-secret-value',
      description: 'Marker parameter for the deployment-events integration test',
    });
  }
}
