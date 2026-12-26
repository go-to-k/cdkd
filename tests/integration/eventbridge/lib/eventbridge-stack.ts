import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as events from 'aws-cdk-lib/aws-events';
import * as targets from 'aws-cdk-lib/aws-events-targets';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import * as sqs from 'aws-cdk-lib/aws-sqs';
import * as scheduler from 'aws-cdk-lib/aws-scheduler';
import * as pipes from 'aws-cdk-lib/aws-pipes';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as kms from 'aws-cdk-lib/aws-kms';
import * as ssm from 'aws-cdk-lib/aws-ssm';

// covers: AWS::Pipes::Pipe
// covers: AWS::Scheduler::Schedule
export class EventBridgeStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const isUpdate = process.env.CDKD_TEST_UPDATE === 'true';
    const isRemoval = process.env.CDKD_TEST_REMOVAL === 'true';

    const busKey = new kms.Key(this, 'BusKey', {
      removalPolicy: cdk.RemovalPolicy.DESTROY,
      pendingWindow: cdk.Duration.days(7),
    });
    const busDlq = new sqs.Queue(this, 'BusDlq');

    const bus = new events.EventBus(this, 'CustomBus', {
      eventBusName: `cdkd-test-bus-${cdk.Aws.ACCOUNT_ID}`,
      ...(isRemoval
        ? {}
        : {
            logConfig: {
              level: events.Level.INFO,
              includeDetail: events.IncludeDetail.FULL,
            },
            description: isUpdate ? 'cdkd test bus (updated)' : 'cdkd test bus',
            kmsKey: busKey,
            deadLetterQueue: busDlq,
          }),
    });
    // `{}` on purpose: CloudFormation clears the DLQ for an empty DeadLetterConfig.
    if (process.env.CDKD_TEST_DLQ_EMPTY === 'true') {
      (bus.node.defaultChild as events.CfnEventBus).deadLetterConfig = {};
    }

    const fn = new lambda.Function(this, 'ScheduledHandler', {
      runtime: lambda.Runtime.PYTHON_3_12,
      handler: 'index.handler',
      code: lambda.Code.fromInline(`
import json

def handler(event, context):
    print("Received scheduled event:")
    print(json.dumps(event))
    return {
        "statusCode": 200,
        "body": json.dumps({"message": "Scheduled event processed"})
    }
`),
      timeout: cdk.Duration.seconds(30),
      ...(isRemoval ? {} : { environment: { EVENT_BUS_NAME: bus.eventBusName } }),
    });

    const sourceKeyFn = new lambda.Function(this, 'SourceKeyHandler', {
      functionName: `cdkd-test-source-key-fn-${cdk.Aws.ACCOUNT_ID}`,
      runtime: lambda.Runtime.PYTHON_3_12,
      handler: 'index.handler',
      code: lambda.Code.fromInline(
        `def handler(event, context):\n    return "${isRemoval ? 'v3' : isUpdate ? 'v2' : 'v1'}"\n`
      ),
    });
    // Lambda refuses a SourceKMSKeyArn key unless its policy lets the Lambda service principal use
    // it.
    busKey.addToResourcePolicy(
      new iam.PolicyStatement({
        principals: [new iam.ServicePrincipal('lambda.amazonaws.com')],
        actions: ['kms:GenerateDataKey', 'kms:Decrypt'],
        resources: ['*'],
      })
    );
    if (!isRemoval) {
      (sourceKeyFn.node.defaultChild as lambda.CfnFunction).addPropertyOverride(
        'Code.SourceKMSKeyArn',
        busKey.keyArn
      );
    }

    if (!isUpdate) {
      const rule = new events.Rule(this, 'EventRule', {
        eventBus: bus,
        eventPattern: {
          source: ['cdkd.test'],
          detailType: ['TestEvent'],
        },
        description: 'Routes cdkd test events to Lambda',
      });

      rule.addTarget(new targets.LambdaFunction(fn));

      new ssm.StringParameter(this, 'RuleRefParam', {
        parameterName: `/${this.stackName}/rule-ref`,
        stringValue: rule.ruleName,
      });

      new cdk.CfnOutput(this, 'RuleArn', {
        value: rule.ruleArn,
        description: 'EventBridge rule ARN',
      });
    }

    const schedulerRole = new iam.Role(this, 'SchedulerRole', {
      assumedBy: new iam.ServicePrincipal('scheduler.amazonaws.com'),
    });
    fn.grantInvoke(schedulerRole);

    new scheduler.CfnSchedule(this, 'HourlySchedule', {
      name: `${this.stackName}-hourly`,
      scheduleExpression: 'rate(1 hour)',
      state: 'DISABLED',
      flexibleTimeWindow: { mode: 'OFF' },
      target: {
        arn: fn.functionArn,
        roleArn: schedulerRole.roleArn,
      },
    });

    const pipeSource = new sqs.Queue(this, 'PipeSourceQueue', {
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });

    const pipeRole = new iam.Role(this, 'PipeRole', {
      assumedBy: new iam.ServicePrincipal('pipes.amazonaws.com'),
    });
    pipeSource.grantConsumeMessages(pipeRole);
    fn.grantInvoke(pipeRole);

    new pipes.CfnPipe(this, 'SqsToLambdaPipe', {
      name: `${this.stackName}-sqs-to-lambda`,
      source: pipeSource.queueArn,
      target: fn.functionArn,
      roleArn: pipeRole.roleArn,
      desiredState: 'STOPPED',
    });

    new cdk.CfnOutput(this, 'EventBusName', {
      value: bus.eventBusName,
      description: 'Custom EventBridge bus name',
    });

    new cdk.CfnOutput(this, 'FunctionName', {
      value: fn.functionName,
      description: 'Lambda function name',
    });

    new cdk.CfnOutput(this, 'SchedulerRoleArn', {
      value: schedulerRole.roleArn,
      description: 'EventBridge Scheduler role ARN',
    });

    new cdk.CfnOutput(this, 'PipeSourceQueueUrl', {
      value: pipeSource.queueUrl,
      description: 'Pipe source SQS queue URL',
    });
  }
}
