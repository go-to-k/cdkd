import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as s3 from 'aws-cdk-lib/aws-s3';
import * as sns from 'aws-cdk-lib/aws-sns';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as kms from 'aws-cdk-lib/aws-kms';
import * as logs from 'aws-cdk-lib/aws-logs';
import * as ecs from 'aws-cdk-lib/aws-ecs';
import * as glue from 'aws-cdk-lib/aws-glue';
import * as apigwv2 from 'aws-cdk-lib/aws-apigatewayv2';
import * as ssm from 'aws-cdk-lib/aws-ssm';
import * as dynamodb from 'aws-cdk-lib/aws-dynamodb';
import * as lambda from 'aws-cdk-lib/aws-lambda';

export class DriftRevertStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const bucket = new s3.Bucket(this, 'DriftBucket', {
      removalPolicy: cdk.RemovalPolicy.DESTROY,
      autoDeleteObjects: true,
    });

    cdk.Tags.of(bucket).add('Owner', 'cdkd-integ');
    cdk.Tags.of(bucket).add('Component', 'drift-revert');

    const topic = new sns.Topic(this, 'DriftTopic', {
      displayName: 'integ-display',
    });

    // No DeliveryStatusLogging: SNS create builds `lambdaSuccessFeedbackRoleArn` from `protocol`,
    // which AWS rejects.

    const role = new iam.Role(this, 'DriftRole', {
      assumedBy: new iam.ServicePrincipal('lambda.amazonaws.com'),
      description: 'drift-revert E2E test role',
      inlinePolicies: {
        InitialPolicy: new iam.PolicyDocument({
          statements: [
            new iam.PolicyStatement({
              actions: ['s3:GetObject'],
              resources: ['arn:aws:s3:::cdkd-drift-revert-placeholder/*'],
            }),
          ],
        }),
      },
    });

    // Attach nothing to these, so `cleanup` can delete a leaked bare-named copy with one call
    // each.
    new iam.Role(this, 'DriftNamedRole', {
      roleName: 'cdkd-drift-revert-named-role',
      assumedBy: new iam.ServicePrincipal('lambda.amazonaws.com'),
      description: 'drift-revert named role',
    });
    new iam.ManagedPolicy(this, 'DriftNamedPolicy', {
      managedPolicyName: 'cdkd-drift-revert-named-policy',
      statements: [
        new iam.PolicyStatement({
          actions: ['s3:GetObject'],
          resources: ['arn:aws:s3:::cdkd-drift-revert-placeholder/*'],
        }),
      ],
    });

    // L1 on purpose: `Statement` must be a single object, which the L2 never renders.
    new iam.CfnManagedPolicy(this, 'DriftDenyPolicy', {
      policyDocument: {
        Version: '2012-10-17',
        Statement: {
          Effect: 'Deny',
          Action: 's3:DeleteBucket',
          Resource: 'arn:aws:s3:::cdkd-drift-revert-placeholder',
        },
      },
    });

    const key = new kms.Key(this, 'DriftKey', {
      description: 'drift-revert E2E test key',
      enableKeyRotation: false,
      removalPolicy: cdk.RemovalPolicy.DESTROY,
      pendingWindow: cdk.Duration.days(7),
    });

    // Do not template deletion protection as true: cdkd destroy refuses to delete a protected log
    // group.
    const logGroup = new logs.CfnLogGroup(this, 'DriftLogGroup', {
      retentionInDays: 7,
      deletionProtectionEnabled: false,
    });
    logGroup.applyRemovalPolicy(cdk.RemovalPolicy.DESTROY);

    const cluster = new ecs.CfnCluster(this, 'DriftCluster', {
      clusterSettings: [{ name: 'containerInsights', value: 'enabled' }],
    });
    cluster.applyRemovalPolicy(cdk.RemovalPolicy.DESTROY);

    const glueDb = new glue.CfnDatabase(this, 'DriftGlueDatabase', {
      catalogId: cdk.Stack.of(this).account,
      databaseInput: {
        name: 'cdkd_drift_revert_db',
        description: 'integ-original-description',
        // The unresolvable `{{resolve:...}}` service is deliberate: cdkd deploys the token as
        // written.
        parameters: {
          conn: 'jdbc:mysql://db.internal:3306/app?password={{resolve:cdkdlookalike:/cdkd/drift-revert/2102}}',
        },
      },
    });
    glueDb.applyRemovalPolicy(cdk.RemovalPolicy.DESTROY);

    const httpApi = new apigwv2.CfnApi(this, 'DriftHttpApi', {
      name: 'cdkd-drift-revert-api',
      protocolType: 'HTTP',
      description: 'integ-original',
    });
    httpApi.applyRemovalPolicy(cdk.RemovalPolicy.DESTROY);

    const httpStage = new apigwv2.CfnStage(this, 'DriftHttpStage', {
      apiId: httpApi.ref,
      stageName: '$default',
      autoDeploy: true,
      description: 'integ-stage-original',
    });
    httpStage.applyRemovalPolicy(cdk.RemovalPolicy.DESTROY);

    // `Policies` must stay declared (empty) to be compared; a parameter policy needs the Advanced
    // tier.
    new ssm.CfnParameter(this, 'DriftPoliciesParameter', {
      name: '/cdkd-drift-revert/policies-4884',
      type: 'String',
      value: 'integ-policies-4884',
      tier: 'Advanced',
      policies: '[]',
    });

    const streamTable = new dynamodb.Table(this, 'StreamTable', {
      partitionKey: { name: 'pk', type: dynamodb.AttributeType.STRING },
      billingMode: dynamodb.BillingMode.PAY_PER_REQUEST,
      stream: dynamodb.StreamViewType.NEW_AND_OLD_IMAGES,
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });
    const streamFn = new lambda.Function(this, 'StreamFn', {
      runtime: lambda.Runtime.PYTHON_3_12,
      handler: 'index.handler',
      code: lambda.Code.fromInline('def handler(event, context):\n    return None\n'),
    });
    streamFn.addEventSourceMapping('StreamEsm', {
      eventSourceArn: streamTable.tableStreamArn!,
      startingPosition: lambda.StartingPosition.LATEST,
    });
    streamTable.grantStreamRead(streamFn);

    new cdk.CfnOutput(this, 'BucketName', {
      value: bucket.bucketName,
      description: 'Name of the S3 bucket targeted by inject-drift.ts',
    });

    new cdk.CfnOutput(this, 'TopicArn', {
      value: topic.topicArn,
      description: 'ARN of the SNS topic targeted by inject-drift.ts',
    });

    new cdk.CfnOutput(this, 'RoleName', {
      value: role.roleName,
      description: 'Name of the IAM role targeted by inject-drift.ts',
    });

    new cdk.CfnOutput(this, 'KeyId', {
      value: key.keyId,
      description: 'Id of the KMS key targeted by inject-drift.ts',
    });

    new cdk.CfnOutput(this, 'LogGroupName', {
      value: logGroup.ref,
      description: 'Name of the CloudWatch Logs log group targeted by inject-drift.ts',
    });

    new cdk.CfnOutput(this, 'ClusterName', {
      value: cluster.ref,
      description: 'Name of the ECS cluster targeted by inject-drift.ts',
    });

    new cdk.CfnOutput(this, 'GlueDatabaseName', {
      value: glueDb.ref,
      description: 'Name of the Glue database targeted by inject-drift.ts',
    });

    new cdk.CfnOutput(this, 'HttpApiId', {
      value: httpApi.ref,
      description: 'Id of the API Gateway V2 HTTP API targeted by inject-drift.ts',
    });

    new cdk.CfnOutput(this, 'HttpStageName', {
      value: httpStage.ref,
      description: 'Name of the API Gateway V2 stage targeted by inject-drift.ts',
    });
  }
}
