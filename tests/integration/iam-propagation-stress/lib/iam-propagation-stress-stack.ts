import * as path from 'path';
import { fileURLToPath } from 'node:url';
import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import * as sfn from 'aws-cdk-lib/aws-stepfunctions';
import * as events from 'aws-cdk-lib/aws-events';
import * as targets from 'aws-cdk-lib/aws-events-targets';
import * as sqs from 'aws-cdk-lib/aws-sqs';
import * as sns from 'aws-cdk-lib/aws-sns';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

// covers: AWS::IAM::Policy
// covers: AWS::SNS::TopicPolicy
// covers: AWS::SQS::QueuePolicy
export class IamPropagationStressStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    cdk.Tags.of(this).add('cdkd:integ-fixture', 'iam-propagation-stress');

    if (process.env['CDKD_TEST_MALFORMED'] === 'true') {
      // Lambda refuses a one-character variable name; CDK does not check it.
      new lambda.Function(this, 'MalformedFn', {
        runtime: lambda.Runtime.PYTHON_3_12,
        code: lambda.Code.fromInline('def handler(event, context): return 1'),
        handler: 'index.handler',
        environment: { Q: 'x' },
      });
      return;
    }

    // Explicit role, not CDK's implicit one: the function must follow the role create immediately
    // to race IAM.
    const lambdaRole = new iam.Role(this, 'WorkerLambdaRole', {
      assumedBy: new iam.ServicePrincipal('lambda.amazonaws.com'),
      managedPolicies: [
        iam.ManagedPolicy.fromAwsManagedPolicyName('service-role/AWSLambdaBasicExecutionRole'),
      ],
    });

    const workerFn = new lambda.Function(this, 'WorkerFn', {
      runtime: lambda.Runtime.PYTHON_3_12,
      code: lambda.Code.fromAsset(path.join(__dirname, '../lambda')),
      handler: 'index.handler',
      timeout: cdk.Duration.seconds(30),
      role: lambdaRole,
    });

    const sfnRole = new iam.Role(this, 'StateMachineRole', {
      assumedBy: new iam.ServicePrincipal('states.amazonaws.com'),
    });
    workerFn.grantInvoke(sfnRole);

    const passState = new sfn.Pass(this, 'StartPass', {
      result: sfn.Result.fromObject({ started: true }),
    });
    const invokeTask = new sfn.CustomState(this, 'InvokeWorker', {
      stateJson: {
        Type: 'Task',
        Resource: 'arn:aws:states:::lambda:invoke',
        Parameters: {
          FunctionName: workerFn.functionArn,
          'Payload.$': '$',
        },
        End: true,
      },
    });

    const stateMachine = new sfn.StateMachine(this, 'StressStateMachine', {
      definitionBody: sfn.DefinitionBody.fromChainable(passState.next(invokeTask)),
      role: sfnRole,
      timeout: cdk.Duration.minutes(5),
    });

    const eventRule = new events.Rule(this, 'StressRule', {
      schedule: events.Schedule.rate(cdk.Duration.days(365)),
      enabled: false,
    });
    eventRule.addTarget(new targets.SfnStateMachine(stateMachine));

    const publisherRole = new iam.Role(this, 'PublisherRole', {
      assumedBy: new iam.ServicePrincipal('lambda.amazonaws.com'),
    });

    const queue = new sqs.Queue(this, 'StressQueue', {
      retentionPeriod: cdk.Duration.minutes(5),
    });
    // Not grantSendMessages: for a same-account role it edits only the role's policy and emits no
    // QueuePolicy.
    queue.addToResourcePolicy(
      new iam.PolicyStatement({
        actions: ['sqs:SendMessage'],
        principals: [publisherRole],
        resources: [queue.queueArn],
      })
    );

    const topic = new sns.Topic(this, 'StressTopic', {});
    topic.addToResourcePolicy(
      new iam.PolicyStatement({
        actions: ['sns:Publish'],
        principals: [publisherRole],
        resources: [topic.topicArn],
      })
    );

    new cdk.CfnOutput(this, 'WorkerFnName', { value: workerFn.functionName });
    new cdk.CfnOutput(this, 'StateMachineArn', { value: stateMachine.stateMachineArn });
    new cdk.CfnOutput(this, 'RuleName', { value: eventRule.ruleName });
    new cdk.CfnOutput(this, 'QueueUrl', { value: queue.queueUrl });
    new cdk.CfnOutput(this, 'TopicArn', { value: topic.topicArn });
  }
}
