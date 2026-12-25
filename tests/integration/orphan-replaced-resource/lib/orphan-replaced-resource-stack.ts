import * as cdk from 'aws-cdk-lib';
import * as dynamodb from 'aws-cdk-lib/aws-dynamodb';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import * as secretsmanager from 'aws-cdk-lib/aws-secretsmanager';
import * as sns from 'aws-cdk-lib/aws-sns';
import * as sqs from 'aws-cdk-lib/aws-sqs';
import type { Construct } from 'constructs';

/**
 * CDKD_TEST_UPDATE, a comma-separated list:
 *   env      adds a value to the function's environment, beside its secret
 *   replace  replaces the table (new key) and the topic (new name)
 *   fail     adds a queue AWS refuses, after everything else
 *   without  drops the table and the topic; the function reads the first topic by its ARN
 *   retopic  with `without`, puts the topic back under its first name
 *   readd    with `without`, puts the table back as it first was
 */
export class OrphanReplacedResourceStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);
    const modes = new Set((process.env.CDKD_TEST_UPDATE ?? '').split(',').filter(Boolean));
    const destroy = cdk.RemovalPolicy.DESTROY;
    const topicA = 'cdkd-integ-9266-topic-a';

    const queue = new sqs.Queue(this, 'Queue', { removalPolicy: destroy });
    const secret = new secretsmanager.Secret(this, 'Token', {
      // No punctuation: verify.sh searches the state's JSON for the value as it is.
      generateSecretString: {
        secretStringTemplate: '{}',
        generateStringKey: 'token',
        excludePunctuation: true,
      },
      removalPolicy: destroy,
    });

    const replaced: cdk.CfnResource[] = [];
    if (!modes.has('without') || modes.has('readd')) {
      const table = new dynamodb.Table(this, 'Orders', {
        partitionKey: {
          name: modes.has('replace') ? 'orderId' : 'id',
          type: dynamodb.AttributeType.STRING,
        },
        billingMode: dynamodb.BillingMode.PAY_PER_REQUEST,
        removalPolicy: destroy,
      });
      replaced.push(table.node.defaultChild as cdk.CfnResource);
    }
    let topicArn = this.formatArn({ service: 'sns', resource: topicA });
    if (!modes.has('without') || modes.has('retopic')) {
      const topic = new sns.Topic(this, 'Topic', {
        topicName: modes.has('replace') ? 'cdkd-integ-9266-topic-b' : topicA,
      });
      if (!modes.has('without')) topicArn = topic.topicArn;
      replaced.push(topic.node.defaultChild as cdk.CfnResource);
    }

    const fn = new lambda.Function(this, 'Fn', {
      runtime: lambda.Runtime.NODEJS_22_X,
      handler: 'index.handler',
      code: lambda.Code.fromInline('exports.handler = async () => 1;'),
      environment: {
        QUEUE_URL: queue.queueUrl,
        TOPIC_ARN: topicArn,
        TOKEN: secret.secretValueFromJson('token').unsafeUnwrap(),
        ...(modes.has('env') && { QUEUE_ARN: queue.queueArn }),
      },
    });

    if (modes.has('fail')) {
      const failing = new sqs.CfnQueue(this, 'FailingQueue', { messageRetentionPeriod: 9999999 });
      for (const r of [...replaced, fn.node.defaultChild as cdk.CfnResource]) {
        failing.addDependency(r);
      }
    }
  }
}
