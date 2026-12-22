import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as cloudformation from 'aws-cdk-lib/aws-cloudformation';
import * as ssm from 'aws-cdk-lib/aws-ssm';

// covers: AWS::CloudFormation::WaitConditionHandle
export class WaitConditionHandleStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const handle = new cloudformation.CfnWaitConditionHandle(this, 'Placeholder');

    const value = process.env.CDKD_TEST_UPDATE === 'true' ? 'updated' : 'base';
    new ssm.StringParameter(this, 'Param', {
      parameterName: `/${this.stackName}/param`,
      stringValue: value,
    });

    new cdk.CfnOutput(this, 'HandleRef', { value: handle.ref });
  }
}
