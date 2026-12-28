import * as cdk from 'aws-cdk-lib';
import * as appconfig from 'aws-cdk-lib/aws-appconfig';
import * as apigwv2 from 'aws-cdk-lib/aws-apigatewayv2';
import * as apigwv2Integ from 'aws-cdk-lib/aws-apigatewayv2-integrations';
import * as codecommit from 'aws-cdk-lib/aws-codecommit';
import * as dynamodb from 'aws-cdk-lib/aws-dynamodb';
import * as ecr from 'aws-cdk-lib/aws-ecr';
import * as events from 'aws-cdk-lib/aws-events';
import * as targets from 'aws-cdk-lib/aws-events-targets';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as kinesis from 'aws-cdk-lib/aws-kinesis';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import * as s3 from 'aws-cdk-lib/aws-s3';
import * as sns from 'aws-cdk-lib/aws-sns';
import * as sqs from 'aws-cdk-lib/aws-sqs';
import * as ssm from 'aws-cdk-lib/aws-ssm';
import { Construct } from 'constructs';

// covers: AWS::AppConfig::Environment
// covers: AWS::ApplicationAutoScaling::ScalableTarget
// covers: AWS::ApplicationAutoScaling::ScalingPolicy
// covers: AWS::CodeCommit::Repository
// covers: AWS::Events::EventBus
// covers: AWS::Events::Rule
// covers: AWS::IAM::Policy
// covers: AWS::Kinesis::StreamConsumer
// covers: AWS::Lambda::Permission
// covers: AWS::S3::BucketPolicy
// covers: AWS::SNS::TopicPolicy
// covers: AWS::SQS::QueuePolicy
/**
 * Keep under 51,200 bytes (inline TemplateBody). Only the auto scaling resources go through Cloud
 * Control.
 */
export class MigrateSmallStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const appConfigApp = new appconfig.CfnApplication(this, 'AppConfigApp', {
      name: `cdkd-migrate-${cdk.Names.uniqueId(this).slice(-12)}`,
    });
    new appconfig.CfnEnvironment(this, 'AppConfigEnv', {
      applicationId: appConfigApp.ref,
      name: 'cdkd-migrate-env',
    });

    const bucket = new s3.Bucket(this, 'ExampleBucket', {
      removalPolicy: cdk.RemovalPolicy.DESTROY,
      autoDeleteObjects: true,
      versioned: true,
    });

    // No custom `name`: it would fail UpdateStack. Auto-named, the Retain update replaces the
    // Document, which verify.sh's leak check needs.
    new ssm.CfnDocument(this, 'TestDocument', {
      content: {
        schemaVersion: '2.2',
        description: 'cdkd integ — migrate-from-cfn small path',
        mainSteps: [
          {
            action: 'aws:runShellScript',
            name: 'noop',
            inputs: { runCommand: ['echo "migrate-from-cfn small"'] },
          },
        ],
      },
      documentType: 'Command',
    });

    const handler = new lambda.Function(this, 'RouteHandler', {
      runtime: lambda.Runtime.NODEJS_20_X,
      handler: 'index.handler',
      code: lambda.Code.fromInline(
        'exports.handler = async () => ({ statusCode: 200, body: "ok" });'
      ),
    });

    const httpApi = new apigwv2.HttpApi(this, 'TestHttpApi');
    httpApi.addRoutes({
      path: '/ping',
      methods: [apigwv2.HttpMethod.GET],
      integration: new apigwv2Integ.HttpLambdaIntegration('PingIntegration', handler),
    });

    bucket.grantRead(handler);

    const ecrRepo = new ecr.Repository(this, 'EcrRepo', {
      removalPolicy: cdk.RemovalPolicy.DESTROY,
      emptyOnDelete: true,
    });
    const ecrConsumer = new iam.Role(this, 'EcrConsumer', {
      assumedBy: new iam.ServicePrincipal('lambda.amazonaws.com'),
    });
    ecrConsumer.addToPolicy(
      new iam.PolicyStatement({
        actions: ['ecr:GetAuthorizationToken', 'ecr:BatchGetImage'],
        resources: [ecrRepo.repositoryArn],
      })
    );

    const exampleQueue = new sqs.Queue(this, 'ExampleQueue', {
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });
    exampleQueue.addToResourcePolicy(
      new iam.PolicyStatement({
        actions: ['sqs:SendMessage'],
        principals: [new iam.ServicePrincipal('sns.amazonaws.com')],
        resources: [exampleQueue.queueArn],
      })
    );

    // No default, so retire must send UsePreviousValue. Reference only from an Output: `cdkd
    // import` cannot resolve it in properties.
    const retireParameterProbe = new cdk.CfnParameter(this, 'TopicDisplayName', {
      type: 'String',
      description:
        'No default, on purpose: it is what makes a missing UsePreviousValue ' +
        'forwarding fail the retire UpdateStack instead of passing silently.',
    });
    new cdk.CfnOutput(this, 'RetireParameterProbe', {
      value: retireParameterProbe.valueAsString,
      description:
        'Consumes the parameter so it is not merely declared; the retire path ' +
        'is what this exists to exercise, not the output.',
    });

    const exampleTopic = new sns.Topic(this, 'ExampleTopic', {});
    exampleTopic.addToResourcePolicy(
      new iam.PolicyStatement({
        actions: ['sns:Publish'],
        principals: [new iam.ServicePrincipal('events.amazonaws.com')],
        resources: [exampleTopic.topicArn],
      })
    );

    // A separate bucket, so this BucketPolicy is its only policy resource and the import is
    // unambiguous.
    const policyBucket = new s3.Bucket(this, 'PolicyBucket', {
      removalPolicy: cdk.RemovalPolicy.DESTROY,
      autoDeleteObjects: true,
    });
    policyBucket.addToResourcePolicy(
      new iam.PolicyStatement({
        actions: ['s3:GetObject'],
        principals: [new iam.ServicePrincipal('cloudtrail.amazonaws.com')],
        resources: [policyBucket.arnForObjects('*')],
      })
    );

    // Types whose CloudFormation physical id is not the id a plain lookup takes.
    const bus = new events.EventBus(this, 'OrderBus');
    new events.Rule(this, 'OrderRule', {
      eventBus: bus,
      eventPattern: { source: ['cdkd.migrate'] },
      targets: [new targets.SqsQueue(exampleQueue)],
    });
    const table = new dynamodb.Table(this, 'ScaledTable', {
      partitionKey: { name: 'pk', type: dynamodb.AttributeType.STRING },
      billingMode: dynamodb.BillingMode.PROVISIONED,
      readCapacity: 1,
      writeCapacity: 1,
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });
    table
      .autoScaleReadCapacity({ minCapacity: 1, maxCapacity: 2 })
      .scaleOnUtilization({ targetUtilizationPercent: 70 });
    const stream = new kinesis.Stream(this, 'OrderStream', {
      streamMode: kinesis.StreamMode.PROVISIONED,
      shardCount: 1,
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });
    new kinesis.CfnStreamConsumer(this, 'OrderConsumer', {
      consumerName: 'orders',
      streamArn: stream.streamArn,
    });
    // Still a literal in the template, so the import reads it by name.
    new codecommit.Repository(this, 'NamedRepo', {
      repositoryName: `cdkd-migrate-named-${cdk.Names.uniqueId(this).slice(-12)}`,
    });
    // Its name is not known until the queue is imported, so only the repository id finds it.
    new codecommit.Repository(this, 'DerivedRepo', {
      repositoryName: cdk.Fn.join('-', ['repo', exampleQueue.queueName]),
    });
  }
}
