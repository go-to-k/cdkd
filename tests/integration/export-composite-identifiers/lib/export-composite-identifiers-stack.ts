import * as cdk from 'aws-cdk-lib';
import * as appconfig from 'aws-cdk-lib/aws-appconfig';
import * as cognito from 'aws-cdk-lib/aws-cognito';
import * as dynamodb from 'aws-cdk-lib/aws-dynamodb';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as ecs from 'aws-cdk-lib/aws-ecs';
import * as glue from 'aws-cdk-lib/aws-glue';
import * as logs from 'aws-cdk-lib/aws-logs';
import * as wafv2 from 'aws-cdk-lib/aws-wafv2';
import type { Construct } from 'constructs';

/**
 * covers: AWS::AppConfig::Environment
 * covers: AWS::ApplicationAutoScaling::ScalableTarget
 * covers: AWS::ApplicationAutoScaling::ScalingPolicy
 * covers: AWS::Cognito::UserPoolGroup
 * covers: AWS::Cognito::UserPoolIdentityProvider
 * covers: AWS::ECS::Service
 * covers: AWS::Glue::Connection
 * covers: AWS::Logs::MetricFilter
 * covers: AWS::WAFv2::WebACL
 */
export class ExportCompositeIdentifiersStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);
    const removalPolicy = cdk.RemovalPolicy.DESTROY;

    const pool = new cognito.UserPool(this, 'Pool', { removalPolicy });
    new cognito.UserPoolIdentityProviderGoogle(this, 'Google', {
      userPool: pool,
      clientId: 'cdkd-export-client',
      clientSecretValue: cdk.SecretValue.unsafePlainText('not-a-real-secret'),
      scopes: ['profile', 'email'],
      attributeMapping: { email: cognito.ProviderAttribute.GOOGLE_EMAIL },
    });
    pool.addGroup('Admins', { groupName: 'admins' });

    const logGroup = new logs.LogGroup(this, 'Logs', {
      removalPolicy,
      retention: logs.RetentionDays.ONE_DAY,
    });
    // No name: the identifier holds one the template does not declare.
    logGroup.addMetricFilter('Errors', {
      filterPattern: logs.FilterPattern.literal('ERROR'),
      metricName: 'Errors',
      metricNamespace: 'CdkdExportCompositeIds',
    });

    const table = new dynamodb.Table(this, 'Table', {
      partitionKey: { name: 'pk', type: dynamodb.AttributeType.STRING },
      billingMode: dynamodb.BillingMode.PROVISIONED,
      readCapacity: 1,
      writeCapacity: 1,
      removalPolicy,
    });
    table
      .autoScaleReadCapacity({ minCapacity: 1, maxCapacity: 2 })
      .scaleOnUtilization({ targetUtilizationPercent: 70 });

    const vpc = new ec2.Vpc(this, 'Vpc', {
      maxAzs: 2,
      natGateways: 0,
      restrictDefaultSecurityGroup: false,
      subnetConfiguration: [{ name: 'public', subnetType: ec2.SubnetType.PUBLIC }],
    });
    const cluster = new ecs.Cluster(this, 'Cluster', { vpc });
    const taskDefinition = new ecs.FargateTaskDefinition(this, 'Task');
    taskDefinition.addContainer('app', {
      image: ecs.ContainerImage.fromRegistry('public.ecr.aws/docker/library/busybox:stable'),
    });
    const service = new ecs.FargateService(this, 'Service', {
      cluster,
      taskDefinition,
      desiredCount: 0,
      assignPublicIp: true,
    });

    const webAcl = new wafv2.CfnWebACL(this, 'WebAcl', {
      scope: 'REGIONAL',
      defaultAction: { allow: {} },
      visibilityConfig: {
        cloudWatchMetricsEnabled: false,
        metricName: 'cdkdExportCompositeIds',
        sampledRequestsEnabled: false,
      },
    });

    const app = new appconfig.CfnApplication(this, 'ConfigApp', { name: 'cdkd-export-composite' });
    const environment = new appconfig.CfnEnvironment(this, 'ConfigEnv', {
      applicationId: app.ref,
      name: 'prod',
    });

    const connection = new glue.CfnConnection(this, 'Connection', {
      catalogId: this.account,
      connectionInput: {
        name: 'cdkd-export-composite',
        connectionType: 'NETWORK',
        physicalConnectionRequirements: {
          availabilityZone: vpc.publicSubnets[0]!.availabilityZone,
          subnetId: vpc.publicSubnets[0]!.subnetId,
          securityGroupIdList: [service.connections.securityGroups[0]!.securityGroupId],
        },
      },
    });

    new cdk.CfnOutput(this, 'UserPoolId', { value: pool.userPoolId });
    new cdk.CfnOutput(this, 'LogGroupName', { value: logGroup.logGroupName });
    new cdk.CfnOutput(this, 'TableName', { value: table.tableName });
    new cdk.CfnOutput(this, 'ClusterName', { value: cluster.clusterName });
    new cdk.CfnOutput(this, 'ServiceArn', { value: service.serviceArn });
    new cdk.CfnOutput(this, 'WebAclArn', { value: webAcl.attrArn });
    new cdk.CfnOutput(this, 'ConfigEnvId', { value: environment.attrEnvironmentId });
    new cdk.CfnOutput(this, 'ConnectionName', { value: connection.ref });
  }
}
