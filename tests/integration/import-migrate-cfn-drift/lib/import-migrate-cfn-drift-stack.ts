import * as cdk from 'aws-cdk-lib';
import * as apigwv2 from 'aws-cdk-lib/aws-apigatewayv2';
import * as codebuild from 'aws-cdk-lib/aws-codebuild';
import * as cognito from 'aws-cdk-lib/aws-cognito';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as efs from 'aws-cdk-lib/aws-efs';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as logs from 'aws-cdk-lib/aws-logs';
import * as sqs from 'aws-cdk-lib/aws-sqs';
import type { Construct } from 'constructs';

class ChildStack extends cdk.NestedStack {
  constructor(scope: Construct, id: string) {
    super(scope, id);
    new sqs.Queue(this, 'ChildQueue', { visibilityTimeout: cdk.Duration.seconds(45) });
  }
}

/**
 * covers: AWS::SQS::Queue
 * covers: AWS::Logs::LogGroup
 * covers: AWS::IAM::ManagedPolicy
 * covers: AWS::CloudFormation::Stack
 * covers: AWS::ApiGatewayV2::Stage
 * covers: AWS::Logs::LogAnomalyDetector
 * covers: AWS::EFS::FileSystem
 * covers: AWS::Cognito::UserPool
 * covers: AWS::CodeBuild::Project
 * covers: AWS::EC2::VPNConnection
 */
export class ImportMigrateCfnDriftStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);
    new sqs.Queue(this, 'Queue', { visibilityTimeout: cdk.Duration.seconds(60) });
    const group = new logs.LogGroup(this, 'Logs', {
      retention: logs.RetentionDays.ONE_WEEK,
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });
    new iam.ManagedPolicy(this, 'ReadPolicy', {
      statements: [
        new iam.PolicyStatement({
          actions: ['sqs:GetQueueAttributes'],
          resources: [`arn:${cdk.Aws.PARTITION}:sqs:${this.region}:${this.account}:cdkd-integ-none`],
        }),
      ],
    });
    new ChildStack(this, 'Child');

    const api = new apigwv2.CfnApi(this, 'Api', { name: `${id}-api`, protocolType: 'HTTP' });
    new apigwv2.CfnStage(this, 'Stage', {
      apiId: api.ref,
      stageName: '$default',
      autoDeploy: true,
      accessLogSettings: { destinationArn: group.logGroupArn, format: '$context.requestId' },
    });
    new logs.CfnLogAnomalyDetector(this, 'Anomalies', {
      detectorName: `${id}-anomalies`,
      logGroupArnList: [group.logGroupArn],
      evaluationFrequency: 'ONE_HOUR',
    });
    new efs.CfnFileSystem(this, 'Files', {
      backupPolicy: { status: 'DISABLED' },
    }).applyRemovalPolicy(cdk.RemovalPolicy.DESTROY);

    new ec2.CfnVPNConnection(this, 'Vpn', {
      type: 'ipsec.1',
      customerGatewayId: new ec2.CfnCustomerGateway(this, 'CustomerGateway', {
        type: 'ipsec.1',
        ipAddress: '198.51.100.20',
        bgpAsn: 65000,
      }).ref,
      vpnGatewayId: new ec2.CfnVPNGateway(this, 'VpnGateway', { type: 'ipsec.1' }).ref,
      staticRoutesOnly: true,
      vpnTunnelOptionsSpecifications: [
        { tunnelInsideCidr: '169.254.10.0/30' },
        { tunnelInsideCidr: '169.254.9.0/30', ikeVersions: [{ value: 'ikev2' }] },
      ],
    });

    const changed = this.node.tryGetContext('tagged') === 'changed';
    const pool = new cognito.UserPool(this, 'Pool', {
      passwordPolicy: { minLength: changed ? 13 : 12 },
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });
    cdk.Tags.of(pool).add('team', changed ? 'b' : 'a');
    const project = new codebuild.Project(this, 'Build', {
      description: changed ? 'second' : 'first',
      buildSpec: codebuild.BuildSpec.fromObject({
        version: '0.2',
        phases: { build: { commands: ['true'] } },
      }),
    });
    cdk.Tags.of(project).add('team', changed ? 'b' : 'a');
  }
}
