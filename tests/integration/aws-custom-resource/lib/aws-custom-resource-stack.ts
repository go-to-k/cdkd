import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as cr from 'aws-cdk-lib/custom-resources';

/** covers: Custom::AWS */
export class AwsCustomResourceStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const paramName = '/cdkd-awscr/value';
    const value = process.env.CDKD_TEST_UPDATE === 'true' ? 'v2-updated' : 'v1-created';

    new cr.AwsCustomResource(this, 'PutParam', {
      installLatestAwsSdk: false,
      onCreate: {
        service: 'SSM',
        action: 'PutParameter',
        parameters: { Name: paramName, Value: value, Type: 'String', Overwrite: true },
        physicalResourceId: cr.PhysicalResourceId.of(paramName),
      },
      onUpdate: {
        service: 'SSM',
        action: 'PutParameter',
        parameters: { Name: paramName, Value: value, Type: 'String', Overwrite: true },
        physicalResourceId: cr.PhysicalResourceId.of(paramName),
      },
      onDelete: {
        service: 'SSM',
        action: 'DeleteParameter',
        parameters: { Name: paramName },
      },
      policy: cr.AwsCustomResourcePolicy.fromSdkCalls({
        resources: cr.AwsCustomResourcePolicy.ANY_RESOURCE,
      }),
    });

    new cdk.CfnOutput(this, 'ParamName', { value: paramName });
  }
}
