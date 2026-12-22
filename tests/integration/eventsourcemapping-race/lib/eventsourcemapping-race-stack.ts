import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as sqs from 'aws-cdk-lib/aws-sqs';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import * as lambdaEventSources from 'aws-cdk-lib/aws-lambda-event-sources';

/** covers: AWS::Lambda::EventSourceMapping, AWS::SQS::Queue */
export class EsmRaceStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const queue = new sqs.Queue(this, 'SourceQueue', {
      visibilityTimeout: cdk.Duration.seconds(60),
      retentionPeriod: cdk.Duration.minutes(5),
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });

    const fn = new lambda.Function(this, 'Consumer', {
      runtime: lambda.Runtime.PYTHON_3_12,
      handler: 'index.handler',
      // verify.sh greps the `CDKD_ESM_PROCESSED <body>` log line to prove delivery.
      code: lambda.Code.fromInline(`
import json

def handler(event, context):
    records = event.get('Records', [])
    for record in records:
        body = record.get('body', '')
        print(f"CDKD_ESM_PROCESSED {body}")
    return {'batchItemFailures': []}
`),
      timeout: cdk.Duration.seconds(30),
    });

    fn.addEventSource(
      new lambdaEventSources.SqsEventSource(queue, {
        batchSize: 5,
        enabled: true,
        reportBatchItemFailures: true,
      })
    );

    const esms = fn.node.findAll().filter((c) => c instanceof lambda.CfnEventSourceMapping);
    if (esms.length !== 1) {
      throw new Error(
        `Expected exactly one CfnEventSourceMapping in the Consumer subtree, found ${esms.length}`
      );
    }

    new cdk.CfnOutput(this, 'QueueUrl', {
      value: queue.queueUrl,
      description: 'SQS queue URL (verify.sh sends a probe message here)',
    });
    new cdk.CfnOutput(this, 'QueueArn', {
      value: queue.queueArn,
      description: 'SQS queue ARN (the ESM EventSourceArn)',
    });
    new cdk.CfnOutput(this, 'FunctionName', {
      value: fn.functionName,
      description: 'Consumer Lambda function name',
    });
    new cdk.CfnOutput(this, 'EsmArn', {
      value: (esms[0] as lambda.CfnEventSourceMapping).attrEventSourceMappingArn,
      description: 'EventSourceMapping ARN (Fn::GetAtt EventSourceMappingArn; #1190)',
    });
  }
}
