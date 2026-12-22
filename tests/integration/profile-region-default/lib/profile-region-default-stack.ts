import * as cdk from 'aws-cdk-lib';
import * as ssm from 'aws-cdk-lib/aws-ssm';
import type { Construct } from 'constructs';

/** covers: AWS::SSM::Parameter */
export class ProfileRegionDefaultStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const param = new ssm.StringParameter(this, 'RegionParam', {
      parameterName: '/cdkd-integ/profile-region-default/region',
      stringValue: cdk.Aws.REGION,
      description: String(this.node.tryGetContext('paramDescription') ?? 'v1'),
    });

    new cdk.CfnOutput(this, 'RegionParamName', {
      value: param.parameterName,
      exportName: 'CdkdProfileRegionDefaultParamName',
    });
  }
}
