import * as cdk from 'aws-cdk-lib';
import * as sqs from 'aws-cdk-lib/aws-sqs';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import * as dynamodb from 'aws-cdk-lib/aws-dynamodb';
import * as events from 'aws-cdk-lib/aws-events';
import * as targets from 'aws-cdk-lib/aws-events-targets';
import * as ssm from 'aws-cdk-lib/aws-ssm';
import { Construct } from 'constructs';

/**
 * covers: AWS::SQS::Queue
 * covers: AWS::DynamoDB::Table
 * covers: AWS::Lambda::Function
 * covers: AWS::Events::Rule
 * covers: AWS::Lambda::Permission
 * covers: AWS::SSM::Parameter
 */
export class RenameRefactorStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const updateMode = process.env.CDKD_TEST_UPDATE === 'true';
    const cid = updateMode ? 'B' : 'A';
    const pfx = 'cdkd-rename-refactor';
    const sfx = updateMode ? 'b' : 'a';

    const queue = new sqs.Queue(this, `WorkQueue${cid}`, {
      queueName: `${pfx}-work-${sfx}`,
      visibilityTimeout: cdk.Duration.seconds(60),
    });

    const table = new dynamodb.Table(this, `Data${cid}`, {
      tableName: `${pfx}-data-${sfx}`,
      partitionKey: { name: 'pk', type: dynamodb.AttributeType.STRING },
      billingMode: dynamodb.BillingMode.PAY_PER_REQUEST,
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });

    const handler = new lambda.Function(this, `Handler${cid}`, {
      functionName: `${pfx}-handler-${sfx}`,
      runtime: lambda.Runtime.NODEJS_22_X,
      handler: 'index.handler',
      code: lambda.Code.fromInline(
        'exports.handler = async () => ({ ok: true, queue: process.env.QUEUE_URL, table: process.env.TABLE_NAME });'
      ),
      environment: {
        QUEUE_URL: queue.queueUrl,
        TABLE_NAME: table.tableName,
      },
    });

    const rule = new events.Rule(this, 'Tick', {
      ruleName: `${pfx}-tick`,
      schedule: events.Schedule.rate(cdk.Duration.days(1)),
    });
    rule.addTarget(new targets.LambdaFunction(handler));

    const holder = new Construct(this, `Holder${cid}`);
    const stable = new ssm.StringParameter(holder, 'Stable', {
      parameterName: `/cdkd-integ/${pfx}/stable`,
      stringValue: 'stable-value-unchanged',
    });
    (stable.node.defaultChild as ssm.CfnParameter).overrideLogicalId('StableParam');
  }
}
