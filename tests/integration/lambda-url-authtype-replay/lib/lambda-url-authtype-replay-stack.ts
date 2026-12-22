import * as cdk from 'aws-cdk-lib';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import * as sqs from 'aws-cdk-lib/aws-sqs';
import type { Construct } from 'constructs';

export class LambdaUrlAuthTypeReplayStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    cdk.Tags.of(this).add('cdkd:integ-fixture', 'lambda-url-authtype-replay');

    const makeFn = (constructId: string): lambda.Function =>
      new lambda.Function(this, constructId, {
        runtime: lambda.Runtime.NODEJS_20_X,
        handler: 'index.handler',
        code: lambda.Code.fromInline(
          'export const handler = async () => ({ statusCode: 200, body: "ok" });'
        ),
        timeout: cdk.Duration.seconds(10),
      });

    const fnA = makeFn('UrlFnA');
    const fnB = makeFn('UrlFnB');

    const target = process.env.URL_TARGET === 'b' ? fnB : fnA;

    const url = new lambda.CfnUrl(this, 'FnUrl', {
      targetFunctionArn: target.functionArn,
      authType: 'AWS_IAM',
      ...(process.env.URL_STREAM === 'true' && { invokeMode: 'RESPONSE_STREAM' }),
    });

    if (process.env.AUTHTYPE_JUNK === 'true') {
      // An array on purpose: a string passes the shape guard and ''/{} may be pruned at synth. The
      // override bypasses the L1 validator.
      url.addPropertyOverride('AuthType', ['AWS_IAM']);
    }

    if (process.env.AUTHTYPE_ABSENT === 'true') {
      url.addPropertyDeletionOverride('AuthType');
    } else if (process.env.AUTHTYPE_ABSENT === 'if') {
      const never = new cdk.CfnCondition(this, 'NeverIam', {
        expression: cdk.Fn.conditionEquals('a', 'b'),
      });
      url.addPropertyOverride(
        'AuthType',
        cdk.Fn.conditionIf(never.logicalId, 'AWS_IAM', cdk.Aws.NO_VALUE)
      );
    }

    if (process.env.INJECT_FAIL === 'true') {
      // AWS rejects this retention value on purpose; DependsOn finishes the URL work first so the
      // journal records the replacement.
      const failing = new sqs.CfnQueue(this, 'FailingQueue', {
        queueName: `${this.stackName}-failing-queue`,
        messageRetentionPeriod: 9999999,
      });
      failing.node.addDependency(url);
    }

    new cdk.CfnOutput(this, 'UrlFnAName', { value: fnA.functionName });
    new cdk.CfnOutput(this, 'UrlFnBName', { value: fnB.functionName });
    new cdk.CfnOutput(this, 'FnUrlValue', { value: url.attrFunctionUrl });
  }
}
