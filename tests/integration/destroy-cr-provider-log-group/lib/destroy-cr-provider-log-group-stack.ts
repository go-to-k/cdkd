import * as cdk from 'aws-cdk-lib';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import * as logs from 'aws-cdk-lib/aws-logs';
import * as cr from 'aws-cdk-lib/custom-resources';
import type { Construct } from 'constructs';

/**
 * go-to-k/cdkd#7272: a CDK `cr.Provider` custom resource whose framework
 * function and user `onEvent` handler each log to a log group declared by
 * name (the `logGroup` props). The destroy's Delete invokes the framework,
 * which invokes the handler, and both log groups are deleted seconds later:
 * Lambda's late delivery of those invocations' logs must not leave either
 * group behind.
 *
 * Both functions keep CDK's default execution role, whose
 * `logs:CreateLogGroup` is what lets the late delivery re-create a group.
 *
 * covers: AWS::Lambda::Function
 * covers: AWS::Logs::LogGroup
 * covers: AWS::CloudFormation::CustomResource
 */
export class DestroyCrProviderLogGroupStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const userLogs = new logs.LogGroup(this, 'UserLogs', {
      logGroupName: `/aws/lambda/${id}-user`,
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });
    const handler = new lambda.Function(this, 'UserHandler', {
      functionName: `${id}-user`,
      runtime: lambda.Runtime.NODEJS_22_X,
      handler: 'index.handler',
      logGroup: userLogs,
      code: lambda.Code.fromInline(`
exports.handler = async (event) => {
  console.log('cdkd-7272', event.RequestType, Date.now());
  return { PhysicalResourceId: 'cdkd-7272-probe' };
};
`),
    });

    const frameworkLogs = new logs.LogGroup(this, 'FrameworkLogs', {
      logGroupName: `/aws/lambda/${id}-framework`,
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });
    const provider = new cr.Provider(this, 'Provider', {
      onEventHandler: handler,
      providerFunctionName: `${id}-framework`,
      logGroup: frameworkLogs,
    });

    new cdk.CustomResource(this, 'Probe', { serviceToken: provider.serviceToken });
  }
}
