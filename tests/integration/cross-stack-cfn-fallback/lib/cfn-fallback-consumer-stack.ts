import * as cdk from 'aws-cdk-lib';
import * as ssm from 'aws-cdk-lib/aws-ssm';
import { Construct } from 'constructs';

/**
 * The producer is raw CloudFormation on purpose (no cdkd state). No cdk.Fn.getStackOutput, hence
 * the override.
 */

export const PRODUCER_STACK_NAME = 'CdkdCfnFallbackProducer';
export const EXPORT_NAME = 'CdkdCfnFallbackExport';
export const IMPORTVALUE_PARAM_NAME = '/cdkd/cfn-fallback-integ/via-importvalue';
export const GETSTACKOUTPUT_PARAM_NAME = '/cdkd/cfn-fallback-integ/via-getstackoutput';

export class CfnFallbackConsumerStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    new ssm.CfnParameter(this, 'ViaImportValue', {
      type: 'String',
      name: IMPORTVALUE_PARAM_NAME,
      value: cdk.Fn.importValue(EXPORT_NAME),
      description: 'cdkd #1697 integ: value resolved via the ListExports fallback',
    });

    const viaGetStackOutput = new ssm.CfnParameter(this, 'ViaGetStackOutput', {
      type: 'String',
      name: GETSTACKOUTPUT_PARAM_NAME,
      value: 'placeholder-replaced-at-deploy-time',
      description: 'cdkd #1697 integ: value resolved via the DescribeStacks fallback',
    });
    viaGetStackOutput.addPropertyOverride('Value', {
      'Fn::GetStackOutput': {
        StackName: PRODUCER_STACK_NAME,
        OutputName: 'SharedValue',
      },
    });
  }
}
