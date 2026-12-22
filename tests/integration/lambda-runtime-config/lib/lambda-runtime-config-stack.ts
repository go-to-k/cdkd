import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as lambda from 'aws-cdk-lib/aws-lambda';

/**   covers: AWS::Lambda::Function */
export interface LambdaRuntimeConfigStackProps extends cdk.StackProps {
  readonly runtimeArn: string;
}

export class LambdaRuntimeConfigStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props: LambdaRuntimeConfigStackProps) {
    super(scope, id, props);

    const removal = process.env['CDKD_TEST_REMOVAL'] === 'true';
    const modes = (process.env['CDKD_TEST_UPDATE'] ?? '').split(',');
    const alias = modes.includes('alias') ? 'b' : 'a';

    const fn = new lambda.Function(this, 'Fn', {
      functionName: `${this.stackName}-fn`,
      runtime: removal
        ? lambda.Runtime.NODEJS_22_X
        : new lambda.Runtime('custom', lambda.RuntimeFamily.OTHER),
      handler: 'index.handler',
      architecture: lambda.Architecture.ARM_64,
      code: lambda.Code.fromAsset('lambda-code'),
    });
    if (!removal && !modes.includes('drop-config')) {
      (fn.node.defaultChild as lambda.CfnFunction).addPropertyOverride('RuntimeConfig', {
        RuntimeArn: props.runtimeArn,
        RuntimeAlias: alias,
      });
    }
  }
}
