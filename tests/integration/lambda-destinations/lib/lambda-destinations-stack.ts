import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import * as sqs from 'aws-cdk-lib/aws-sqs';
import * as destinations from 'aws-cdk-lib/aws-lambda-destinations';

/**
 * covers: AWS::Lambda::EventInvokeConfig
 * covers: AWS::Lambda::Function
 * covers: AWS::SQS::Queue
 */
export class LambdaDestinationsStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const successQ = new sqs.Queue(this, 'SuccessQ', {
      queueName: 'cdkd-lambda-dest-success',
      retentionPeriod: cdk.Duration.hours(1),
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });
    const failureQ = new sqs.Queue(this, 'FailureQ', {
      queueName: 'cdkd-lambda-dest-failure',
      retentionPeriod: cdk.Duration.hours(1),
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });

    const updating = process.env.CDKD_TEST_UPDATE === 'true';

    const fn = new lambda.Function(this, 'Handler', {
      functionName: 'cdkd-lambda-dest-fn',
      runtime: lambda.Runtime.NODEJS_20_X,
      handler: 'index.handler',
      code: lambda.Code.fromInline(
        `exports.handler = async (e) => { if (e && e.fail) { throw new Error("intentional"); } return { ok: true, echo: e }; };`,
      ),
      onSuccess: new destinations.SqsDestination(successQ),
      onFailure: new destinations.SqsDestination(failureQ),
      retryAttempts: updating ? 1 : 2,
      maxEventAge: cdk.Duration.minutes(5),
    });

    new cdk.CfnOutput(this, 'FnName', { value: fn.functionName });
    new cdk.CfnOutput(this, 'SuccessQUrl', { value: successQ.queueUrl });
    new cdk.CfnOutput(this, 'FailureQUrl', { value: failureQ.queueUrl });
  }
}
