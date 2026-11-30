import * as cdk from 'aws-cdk-lib';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import * as logs from 'aws-cdk-lib/aws-logs';
import * as destinations from 'aws-cdk-lib/aws-logs-destinations';
import type { Construct } from 'constructs';

/**
 * go-to-k/cdkd#7376: a VPC-attached function stays `Pending` for minutes after
 * CreateFunction while its network interfaces attach, and AWS refuses to
 * publish a version of it (`fn.currentVersion`, under the alias) or to point a
 * log subscription filter at it until it is `Active`. The first deploy of this
 * stack must succeed: those two consumers wait, as CloudFormation's do.
 */
export class LambdaVpcPendingConsumersStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const vpc = new ec2.Vpc(this, 'Vpc', {
      maxAzs: 2,
      natGateways: 0,
      subnetConfiguration: [{ name: 'isolated', subnetType: ec2.SubnetType.PRIVATE_ISOLATED }],
    });

    const fn = new lambda.Function(this, 'Fn', {
      functionName: 'cdkd-lvpc-pending-fn',
      runtime: lambda.Runtime.NODEJS_22_X,
      handler: 'index.handler',
      code: lambda.Code.fromInline('exports.handler = async () => "live";'),
      vpc,
    });

    new lambda.Alias(this, 'Live', { aliasName: 'live', version: fn.currentVersion });

    const logGroup = new logs.LogGroup(this, 'Source', {
      logGroupName: '/cdkd/lvpc-pending/source',
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });
    new logs.SubscriptionFilter(this, 'ToFn', {
      logGroup,
      destination: new destinations.LambdaDestination(fn),
      filterPattern: logs.FilterPattern.allEvents(),
    });
  }
}
