import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import * as sns from 'aws-cdk-lib/aws-sns';
import * as sqs from 'aws-cdk-lib/aws-sqs';
import * as cr from 'aws-cdk-lib/custom-resources';

/**
 * `fail` replaces `Sub` (the SNS provider deletes the old subscription first: the policy moves to the
 * message body), moves `Reader` onto the new subscription, then fails at `Gate`.
 * covers: AWS::SNS::Subscription
 * covers: AWS::SNS::Topic
 * covers: AWS::SQS::Queue
 * covers: AWS::CloudFormation::CustomResource
 * covers: AWS::Lambda::Function
 */
export class RollbackDeleteFirstFailedReaderStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const fail = process.env.CDKD_TEST_UPDATE === 'fail';
    const root = `/cdkd-integ/${this.stackName}`;

    const topic = new sns.Topic(this, 'Topic', { topicName: `${this.stackName}-topic` });
    const queue = new sqs.Queue(this, 'Queue', {
      queueName: `${this.stackName}-queue`,
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });
    const sub = new sns.CfnSubscription(this, 'Sub', {
      topicArn: topic.topicArn,
      protocol: 'sqs',
      endpoint: queue.queueArn,
      rawMessageDelivery: false,
      filterPolicy: { kind: [fail ? 'c' : 'b'] },
      filterPolicyScope: fail ? 'MessageBody' : undefined,
    });
    // Logical ids must stay as written: verify.sh matches cdkd output and state by them.
    sub.overrideLogicalId('Sub');

    const onEvent = new lambda.Function(this, 'OnEvent', {
      functionName: `${this.stackName}-on-event`,
      runtime: lambda.Runtime.NODEJS_20_X,
      handler: 'index.handler',
      timeout: cdk.Duration.seconds(30),
      environment: { ROOT: root },
      code: lambda.Code.fromInline(`
const {
  SSMClient, PutParameterCommand, DeleteParameterCommand, GetParameterCommand,
} = require('@aws-sdk/client-ssm');
const ssm = new SSMClient({});
exports.handler = async (event) => {
  if (event.ResourceProperties.Role === 'gate') {
    if (event.RequestType !== 'Delete' && event.ResourceProperties.Fail === 'yes') {
      throw new Error('cdkd-integ deliberate Gate failure');
    }
    return { PhysicalResourceId: 'gate' };
  }
  const at = process.env.ROOT + '/reader';
  if (event.RequestType === 'Delete') {
    try {
      await ssm.send(new DeleteParameterCommand({ Name: at }));
    } catch (err) {
      if (err.name !== 'ParameterNotFound') throw err;
    }
    return { PhysicalResourceId: 'reader' };
  }
  if (event.RequestType === 'Update') {
    let blocked = true;
    try {
      await ssm.send(new GetParameterCommand({ Name: process.env.ROOT + '/block-reader' }));
    } catch (err) {
      if (err.name !== 'ParameterNotFound') throw err;
      blocked = false;
    }
    if (blocked) throw new Error('cdkd-integ deliberate Reader update failure');
  }
  await ssm.send(new PutParameterCommand({
    Name: at, Value: event.ResourceProperties.Target, Type: 'String', Overwrite: true,
  }));
  return { PhysicalResourceId: 'reader' };
};
`),
    });
    onEvent.addToRolePolicy(
      new iam.PolicyStatement({
        actions: ['ssm:PutParameter', 'ssm:DeleteParameter', 'ssm:GetParameter'],
        resources: [`arn:${this.partition}:ssm:${this.region}:${this.account}:parameter${root}/*`],
      })
    );
    const provider = new cr.Provider(this, 'Provider', { onEventHandler: onEvent });

    // Reads Sub only after `fail`: its revert runs before Sub's reversal and needs nothing of it.
    const reader = new cdk.CustomResource(this, 'Reader', {
      serviceToken: provider.serviceToken,
      resourceType: 'Custom::CdkdDeleteFirstReader',
      properties: { Role: 'reader', Target: fail ? sub.ref : 'none' },
    });
    (reader.node.defaultChild as cdk.CfnResource).overrideLogicalId('Reader');
    const gate = new cdk.CustomResource(this, 'Gate', {
      serviceToken: provider.serviceToken,
      resourceType: 'Custom::CdkdDeleteFirstGate',
      properties: { Role: 'gate', Fail: fail ? 'yes' : 'no' },
    });
    gate.node.addDependency(sub);
    gate.node.addDependency(reader);

    new cdk.CfnOutput(this, 'TopicArn', { value: topic.topicArn });
  }
}
