import * as cdk from 'aws-cdk-lib';
import * as ssm from 'aws-cdk-lib/aws-ssm';
import type { Construct } from 'constructs';

export const PARAM_PREFIX = '/cdkd/destroy-manifest-deps';

/** covers: AWS::SSM::Parameter */
export class ParamStack extends cdk.Stack {
  public readonly param: ssm.StringParameter;

  constructor(
    scope: Construct,
    id: string,
    props: cdk.StackProps & { paramName: string; reads?: ssm.StringParameter }
  ) {
    super(scope, id, props);
    this.param = new ssm.StringParameter(this, 'Param', {
      parameterName: `${PARAM_PREFIX}/${props.paramName}`,
      stringValue: props.reads !== undefined ? props.reads.parameterArn : props.paramName,
    });
  }
}
