import * as cdk from 'aws-cdk-lib';
import * as ssm from 'aws-cdk-lib/aws-ssm';
import type { Construct } from 'constructs';

export interface ParamStackProps extends cdk.StackProps {
  /** Last segment of the parameter name under /cdkd/destroy-targeted-region/. */
  paramName: string;
}

/** One fixed-name SSM parameter: whether it survives a destroy is the assertion. */
export class ParamStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props: ParamStackProps) {
    super(scope, id, props);
    new ssm.StringParameter(this, 'Param', {
      parameterName: `/cdkd/destroy-targeted-region/${props.paramName}`,
      stringValue: `deployed-by-${id}`,
    });
  }
}
