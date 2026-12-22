import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as ssm from 'aws-cdk-lib/aws-ssm';

export class StateInfoStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    new ssm.StringParameter(this, 'MarkerParam', {
      parameterName: '/cdkd-integ/state-info/marker',
      stringValue: 'state-info-integ-marker',
      description: 'Created by cdkd state-info integration test; deleted on destroy.',
    });
  }
}
