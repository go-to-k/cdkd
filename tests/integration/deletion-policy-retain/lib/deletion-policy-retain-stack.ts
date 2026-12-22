import * as cdk from 'aws-cdk-lib';
import * as ssm from 'aws-cdk-lib/aws-ssm';
import { Construct } from 'constructs';

export class DeletionPolicyRetainStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    // covers: AWS::SSM::Parameter
    const retainParam = new ssm.StringParameter(this, 'RetainParam', {
      parameterName: '/cdkd-integ/deletion-policy-retain/retain',
      stringValue: 'this-parameter-must-survive-cdkd-destroy',
      description: 'Carries RemovalPolicy.RETAIN; cdkd destroy must skip it.',
    });
    retainParam.applyRemovalPolicy(cdk.RemovalPolicy.RETAIN);

    const destroyParam = new ssm.StringParameter(this, 'DestroyParam', {
      parameterName: '/cdkd-integ/deletion-policy-retain/destroy',
      stringValue: 'this-parameter-must-be-deleted-on-cdkd-destroy',
      description: 'Carries RemovalPolicy.DESTROY; cdkd destroy must delete it.',
    });
    destroyParam.applyRemovalPolicy(cdk.RemovalPolicy.DESTROY);

    new cdk.CfnOutput(this, 'RetainParamName', {
      value: retainParam.parameterName,
      description: 'SSM parameter name for the Retain-policy resource (for verify.sh assertions).',
    });
    new cdk.CfnOutput(this, 'DestroyParamName', {
      value: destroyParam.parameterName,
      description: 'SSM parameter name for the Destroy-policy resource (for verify.sh assertions).',
    });
  }
}
