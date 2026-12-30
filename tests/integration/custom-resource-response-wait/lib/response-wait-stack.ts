import * as cdk from 'aws-cdk-lib';
import type { Construct } from 'constructs';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import * as sns from 'aws-cdk-lib/aws-sns';
import * as subscriptions from 'aws-cdk-lib/aws-sns-subscriptions';

export class ResponseWaitStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const topic = new sns.Topic(this, 'Topic');
    const handler = new lambda.Function(this, 'Handler', {
      runtime: lambda.Runtime.PYTHON_3_13,
      handler: 'index.handler',
      timeout: cdk.Duration.seconds(90),
      environment: { TOPIC: topic.topicArn },
      code: lambda.Code.fromInline(`
import json, os, time, urllib.request
import boto3

def handler(event, context):
    if 'Records' in event:
        event = json.loads(event['Records'][0]['Sns']['Message'])
    elif event['ResourceProperties']['Kind'] == 'handed-on':
        # Like a handler that starts a build: it returns the start's answer, and another run answers.
        return boto3.client('sns').publish(TopicArn=os.environ['TOPIC'], Message=json.dumps(event))
    kind = event['ResourceProperties']['Kind']
    if event['RequestType'] != 'Delete':
        if kind == 'silent':
            return
        time.sleep(45)
    body = {'Status': 'SUCCESS', 'StackId': event['StackId'], 'RequestId': event['RequestId'],
            'LogicalResourceId': event['LogicalResourceId'],
            'PhysicalResourceId': event.get('PhysicalResourceId', 'made-' + kind),
            'Data': {'Kind': kind}}
    req = urllib.request.Request(event['ResponseURL'], data=json.dumps(body).encode(), method='PUT')
    req.add_header('content-type', '')
    urllib.request.urlopen(req).read()
`),
    });
    const subscription = topic.addSubscription(new subscriptions.LambdaSubscription(handler));

    const slow = new cdk.CustomResource(this, 'Slow', {
      serviceToken: topic.topicArn,
      resourceType: 'Custom::CdkdIntegSlow',
      properties: { Kind: 'slow' },
    });
    slow.node.addDependency(subscription, handler);
    new cdk.CfnOutput(this, 'SlowKind', { value: slow.getAttString('Kind') });

    const grant = topic.grantPublish(handler);
    const handedOn = new cdk.CustomResource(this, 'HandedOn', {
      serviceToken: handler.functionArn,
      resourceType: 'Custom::CdkdIntegHandedOn',
      properties: { Kind: 'handed-on' },
    });
    handedOn.node.addDependency(subscription, handler, grant);
    new cdk.CfnOutput(this, 'HandedOnKind', { value: handedOn.getAttString('Kind') });

    if (process.env['CDKD_INTEG_SILENT'] === 'true') {
      new cdk.CustomResource(this, 'Silent', {
        serviceToken: handler.functionArn,
        serviceTimeout: cdk.Duration.seconds(60),
        resourceType: 'Custom::CdkdIntegSilent',
        properties: { Kind: 'silent' },
      });
    }
  }
}
