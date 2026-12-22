import * as cdk from 'aws-cdk-lib';
import * as appconfig from 'aws-cdk-lib/aws-appconfig';
import * as apigwv2 from 'aws-cdk-lib/aws-apigatewayv2';
import * as apigwv2Integ from 'aws-cdk-lib/aws-apigatewayv2-integrations';
import * as ecr from 'aws-cdk-lib/aws-ecr';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import * as s3 from 'aws-cdk-lib/aws-s3';
import * as sns from 'aws-cdk-lib/aws-sns';
import * as sqs from 'aws-cdk-lib/aws-sqs';
import * as ssm from 'aws-cdk-lib/aws-ssm';
import { Construct } from 'constructs';

// covers: AWS::AppConfig::Environment
// covers: AWS::IAM::Policy
// covers: AWS::Lambda::Permission
// covers: AWS::S3::BucketPolicy
// covers: AWS::SNS::TopicPolicy
// covers: AWS::SQS::QueuePolicy
/**
 * Keep under 51,200 bytes (inline TemplateBody) and use SDK-provider types, so destroy does not go
 * through Cloud Control.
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
  }
}
