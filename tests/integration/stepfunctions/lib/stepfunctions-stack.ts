import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import * as sfn from 'aws-cdk-lib/aws-stepfunctions';
import * as tasks from 'aws-cdk-lib/aws-stepfunctions-tasks';

export class StepFunctionsStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const fn = new lambda.Function(this, 'ProcessorFunction', {
      runtime: lambda.Runtime.PYTHON_3_12,
      handler: 'index.handler',
      code: lambda.Code.fromInline(`
import json
import random

def handler(event, context):
    """Simple processor that randomly succeeds or fails."""
    input_value = event.get('value', 0)
    result = input_value * 2
    success = result < 100

    return {
        'statusCode': 200,
        'input': input_value,
        'result': result,
        'success': success,
    }
`),
      timeout: cdk.Duration.seconds(10),
    });

    const invokeTask = new tasks.LambdaInvoke(this, 'InvokeProcessor', {
      lambdaFunction: fn,
      outputPath: '$.Payload',
    });

    const waitState = new sfn.Wait(this, 'WaitOneSecond', {
      time: sfn.WaitTime.duration(cdk.Duration.seconds(1)),
    });

    const succeedState = new sfn.Succeed(this, 'ProcessingSucceeded', {
      comment: 'Processing completed successfully',
    });

    const failState = new sfn.Fail(this, 'ProcessingFailed', {
      cause: 'Result exceeded threshold',
      error: 'ThresholdExceeded',
    });

    const choiceState = new sfn.Choice(this, 'CheckResult')
      .when(sfn.Condition.booleanEquals('$.success', true), succeedState)
      .otherwise(failState);

    const definition = invokeTask.next(waitState).next(choiceState);

    const stateMachine = new sfn.StateMachine(this, 'ProcessorStateMachine', {
      definitionBody: sfn.DefinitionBody.fromChainable(definition),
      timeout: cdk.Duration.minutes(5),
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });

    // Its execution must outlive the destroy's start, so destroy has to wait while it is DELETING.
    new sfn.StateMachine(this, 'LongRunStateMachine', {
      definitionBody: sfn.DefinitionBody.fromChainable(
        new sfn.Wait(this, 'WaitNinetySeconds', {
          time: sfn.WaitTime.duration(cdk.Duration.seconds(90)),
        })
      ),
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });

    new cdk.CfnOutput(this, 'StateMachineArn', {
      value: stateMachine.stateMachineArn,
      description: 'Step Functions state machine ARN',
    });

    new cdk.CfnOutput(this, 'FunctionName', {
      value: fn.functionName,
      description: 'Lambda function name',
    });
  }
}
