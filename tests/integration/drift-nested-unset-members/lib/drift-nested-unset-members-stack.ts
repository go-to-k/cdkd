import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as apigateway from 'aws-cdk-lib/aws-apigateway';
import * as apigwv2 from 'aws-cdk-lib/aws-apigatewayv2';
import * as autoscaling from 'aws-cdk-lib/aws-autoscaling';
import * as cloudfront from 'aws-cdk-lib/aws-cloudfront';
import * as cloudwatch from 'aws-cdk-lib/aws-cloudwatch';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as ecs from 'aws-cdk-lib/aws-ecs';
import * as firehose from 'aws-cdk-lib/aws-kinesisfirehose';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as logs from 'aws-cdk-lib/aws-logs';
import * as s3 from 'aws-cdk-lib/aws-s3';
import * as sqs from 'aws-cdk-lib/aws-sqs';

/**
 * Each block below leaves out the members verify.sh sets outside cdkd. Nothing runs: the group and
 * the service hold no instance or task.
 * covers: AWS::ApiGateway::Stage
 * covers: AWS::ApiGatewayV2::Api
 * covers: AWS::ApiGatewayV2::Integration
 * covers: AWS::ApiGatewayV2::Stage
 * covers: AWS::AutoScaling::AutoScalingGroup
 * covers: AWS::CloudFront::CachePolicy
 * covers: AWS::CloudFront::OriginRequestPolicy
 * covers: AWS::CloudFront::ResponseHeadersPolicy
 * covers: AWS::ECS::Service
 * covers: AWS::KinesisFirehose::DeliveryStream
 */
export class DriftNestedUnsetMembersStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const api = new apigwv2.CfnApi(this, 'HttpApi', {
      name: 'cdkd-integ-nested-unset',
      protocolType: 'HTTP',
      corsConfiguration: { allowOrigins: ['https://a.example.com'] },
    });
    new apigwv2.CfnApi(this, 'PlainApi', {
      name: 'cdkd-integ-nested-unset-plain',
      protocolType: 'HTTP',
    });
    const integration = new apigwv2.CfnIntegration(this, 'Integration', {
      apiId: api.ref,
      integrationType: 'HTTP_PROXY',
      integrationMethod: 'GET',
      integrationUri: 'https://example.com/',
      payloadFormatVersion: '1.0',
      responseParameters: {
        '200': { ResponseParameters: [{ Destination: 'append:header.a', Source: 'a' }] },
      },
    });
    const route = new apigwv2.CfnRoute(this, 'Route', {
      apiId: api.ref,
      routeKey: 'GET /a',
      target: `integrations/${integration.ref}`,
    });
    const httpStage = new apigwv2.CfnStage(this, 'HttpStage', {
      apiId: api.ref,
      stageName: 'live',
      autoDeploy: true,
      routeSettings: { 'GET /a': { ThrottlingBurstLimit: 10, ThrottlingRateLimit: 20 } },
    });
    httpStage.addDependency(route);

    const accessLog = new logs.LogGroup(this, 'AccessLog', {
      retention: logs.RetentionDays.ONE_DAY,
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });
    const rest = new apigateway.CfnRestApi(this, 'RestApi', { name: 'cdkd-integ-nested-unset' });
    const method = new apigateway.CfnMethod(this, 'RestMethod', {
      restApiId: rest.ref,
      resourceId: rest.attrRootResourceId,
      httpMethod: 'GET',
      authorizationType: 'NONE',
      integration: { type: 'MOCK' },
    });
    const deployment = new apigateway.CfnDeployment(this, 'RestDeployment', {
      restApiId: rest.ref,
    });
    deployment.addDependency(method);
    // Access logging needs the account-level CloudWatch role; set our own, as another fixture may
    // have cleared it. verify.sh puts the earlier one back.
    const apiLogRole = new iam.Role(this, 'ApiLogRole', {
      assumedBy: new iam.ServicePrincipal('apigateway.amazonaws.com'),
      managedPolicies: [
        iam.ManagedPolicy.fromAwsManagedPolicyName(
          'service-role/AmazonAPIGatewayPushToCloudWatchLogs'
        ),
      ],
    });
    const account = new apigateway.CfnAccount(this, 'Account', {
      cloudWatchRoleArn: apiLogRole.roleArn,
    });
    const restStage = new apigateway.CfnStage(this, 'RestStage', {
      restApiId: rest.ref,
      deploymentId: deployment.ref,
      stageName: 'live',
      accessLogSetting: {
        destinationArn: cdk.Fn.select(0, cdk.Fn.split(':*', accessLog.logGroupArn)),
      },
      variables: { first: 'a', second: 'b' },
    });
    restStage.addDependency(account);

    const vpc = new ec2.Vpc(this, 'Vpc', {
      maxAzs: 1,
      natGateways: 0,
      subnetConfiguration: [{ name: 'Public', subnetType: ec2.SubnetType.PUBLIC, cidrMask: 24 }],
    });
    const template = new ec2.CfnLaunchTemplate(this, 'Template', {
      launchTemplateData: {
        imageId: ec2.MachineImage.latestAmazonLinux2023().getImage(this).imageId,
        instanceType: 't3.micro',
      },
    });
    new autoscaling.CfnAutoScalingGroup(this, 'Group', {
      minSize: '0',
      maxSize: '0',
      vpcZoneIdentifier: vpc.publicSubnets.map((subnet) => subnet.subnetId),
      mixedInstancesPolicy: {
        launchTemplate: {
          launchTemplateSpecification: {
            launchTemplateId: template.ref,
            version: template.attrLatestVersionNumber,
          },
          overrides: [{ instanceType: 't3.micro' }],
        },
        instancesDistribution: { spotAllocationStrategy: 'capacity-optimized' },
      },
      lifecycleHookSpecificationList: [
        {
          lifecycleHookName: 'hook',
          lifecycleTransition: 'autoscaling:EC2_INSTANCE_TERMINATING',
          heartbeatTimeout: 300,
        },
      ],
    });
    const hookQueue = new sqs.Queue(this, 'HookQueue');
    const hookRole = new iam.Role(this, 'HookRole', {
      assumedBy: new iam.ServicePrincipal('autoscaling.amazonaws.com'),
    });
    hookQueue.grantSendMessages(hookRole);

    const taskDefinition = new ecs.FargateTaskDefinition(this, 'TaskDef', {
      cpu: 256,
      memoryLimitMiB: 512,
    });
    taskDefinition.addContainer('App', {
      image: ecs.ContainerImage.fromRegistry('public.ecr.aws/docker/library/busybox:latest'),
      command: ['sleep', '3600'],
    });
    const cluster = new ecs.Cluster(this, 'Cluster', { vpc });
    const service = new ecs.FargateService(this, 'Service', {
      cluster,
      taskDefinition,
      desiredCount: 0,
      assignPublicIp: true,
      vpcSubnets: { subnetType: ec2.SubnetType.PUBLIC },
      minHealthyPercent: 0,
    });
    // The construct declares an empty Alarms block, which would leave nothing unset.
    (service.node.defaultChild as ecs.CfnService).addPropertyDeletionOverride(
      'DeploymentConfiguration.Alarms'
    );
    const alarm = new cloudwatch.CfnAlarm(this, 'Alarm', {
      namespace: 'CdkdIntegNestedUnset',
      metricName: 'NoPublishedSamples',
      statistic: 'Sum',
      period: 300,
      evaluationPeriods: 1,
      threshold: 1,
      comparisonOperator: 'GreaterThanThreshold',
      treatMissingData: 'notBreaching',
    });

    const cachePolicy = new cloudfront.CfnCachePolicy(this, 'CachePolicy', {
      cachePolicyConfig: {
        name: 'cdkd-integ-nested-unset',
        defaultTtl: 60,
        minTtl: 1,
        maxTtl: 120,
        parametersInCacheKeyAndForwardedToOrigin: {
          enableAcceptEncodingGzip: false,
          cookiesConfig: { cookieBehavior: 'none' },
          headersConfig: { headerBehavior: 'none' },
          queryStringsConfig: { queryStringBehavior: 'none' },
        },
      },
    });
    const requestPolicy = new cloudfront.CfnOriginRequestPolicy(this, 'RequestPolicy', {
      originRequestPolicyConfig: {
        name: 'cdkd-integ-nested-unset',
        cookiesConfig: { cookieBehavior: 'none' },
        headersConfig: { headerBehavior: 'none' },
        queryStringsConfig: { queryStringBehavior: 'none' },
      },
    });
    const headersPolicy = new cloudfront.CfnResponseHeadersPolicy(this, 'HeadersPolicy', {
      responseHeadersPolicyConfig: {
        name: 'cdkd-integ-nested-unset',
        securityHeadersConfig: { contentTypeOptions: { override: true } },
      },
    });

    const bucket = new s3.Bucket(this, 'Bucket', { removalPolicy: cdk.RemovalPolicy.DESTROY });
    const streamRole = new iam.Role(this, 'StreamRole', {
      assumedBy: new iam.ServicePrincipal('firehose.amazonaws.com'),
    });
    bucket.grantReadWrite(streamRole);
    const stream = new firehose.CfnDeliveryStream(this, 'Stream', {
      extendedS3DestinationConfiguration: {
        bucketArn: bucket.bucketArn,
        roleArn: streamRole.roleArn,
        bufferingHints: { intervalInSeconds: 300, sizeInMBs: 5 },
      },
    });
    stream.node.addDependency(streamRole);

    new cdk.CfnOutput(this, 'HookQueueArn', { value: hookQueue.queueArn });
    new cdk.CfnOutput(this, 'HookRoleArn', { value: hookRole.roleArn });
    new cdk.CfnOutput(this, 'ClusterName', { value: cluster.clusterName });
    new cdk.CfnOutput(this, 'ServiceName', { value: service.serviceName });
    new cdk.CfnOutput(this, 'AlarmName', { value: alarm.ref });
    new cdk.CfnOutput(this, 'CachePolicyId', { value: cachePolicy.ref });
    new cdk.CfnOutput(this, 'RequestPolicyId', { value: requestPolicy.ref });
    new cdk.CfnOutput(this, 'HeadersPolicyId', { value: headersPolicy.ref });
    new cdk.CfnOutput(this, 'StreamRoleArn', { value: streamRole.roleArn });
    new cdk.CfnOutput(this, 'BucketArn', { value: bucket.bucketArn });
  }
}
