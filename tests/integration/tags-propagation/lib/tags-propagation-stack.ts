import * as path from 'path';
import { fileURLToPath } from 'node:url';
import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as s3 from 'aws-cdk-lib/aws-s3';
import * as sns from 'aws-cdk-lib/aws-sns';
import * as sqs from 'aws-cdk-lib/aws-sqs';
import * as ssm from 'aws-cdk-lib/aws-ssm';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as logs from 'aws-cdk-lib/aws-logs';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import * as dynamodb from 'aws-cdk-lib/aws-dynamodb';
import * as athena from 'aws-cdk-lib/aws-athena';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as kinesis from 'aws-cdk-lib/aws-kinesis';
import * as aps from 'aws-cdk-lib/aws-aps';
import * as route53 from 'aws-cdk-lib/aws-route53';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

export class TagsPropagationStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    // No autoDeleteObjects: its extra Lambda and role would make verify.sh's first-of-type lookups
    // ambiguous.
    new s3.Bucket(this, 'TaggedBucket', {
      removalPolicy: cdk.RemovalPolicy.DESTROY,
      encryption: s3.BucketEncryption.S3_MANAGED,
    });

    new sns.Topic(this, 'TaggedTopic', {
      displayName: 'cdkd tags-propagation topic',
    });

    const queue = new sqs.Queue(this, 'TaggedQueue', {
      retentionPeriod: cdk.Duration.days(4),
    });
    cdk.Tags.of(queue).add('CdkdTagShared', 'from-resource');

    const parameter = new ssm.StringParameter(this, 'TaggedParameter', {
      stringValue: 'cdkd-tags-propagation',
    });
    cdk.Tags.of(parameter).add('CdkdTagShared', 'from-resource');

    // Keep this the only IAM role: verify.sh takes the first AWS::IAM::Role in state.
    const role = new iam.Role(this, 'TaggedRole', {
      assumedBy: new iam.ServicePrincipal('lambda.amazonaws.com'),
      managedPolicies: [
        iam.ManagedPolicy.fromAwsManagedPolicyName(
          'service-role/AWSLambdaBasicExecutionRole'
        ),
      ],
    });

    new logs.LogGroup(this, 'TaggedLogGroup', {
      retention: logs.RetentionDays.ONE_DAY,
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });

    new lambda.Function(this, 'TaggedFunction', {
      runtime: lambda.Runtime.PYTHON_3_12,
      handler: 'index.handler',
      code: lambda.Code.fromAsset(path.join(__dirname, '../lambda')),
      timeout: cdk.Duration.seconds(15),
      role,
    });

    new dynamodb.Table(this, 'TaggedTable', {
      partitionKey: { name: 'id', type: dynamodb.AttributeType.STRING },
      billingMode: dynamodb.BillingMode.PAY_PER_REQUEST,
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });

    new dynamodb.TableV2(this, 'TaggedGlobalTable', {
      partitionKey: { name: 'id', type: dynamodb.AttributeType.STRING },
      billing: dynamodb.Billing.onDemand(),
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });

    new kinesis.CfnStream(this, 'TaggedStream', {
      streamModeDetails: { streamMode: 'ON_DEMAND' },
    });

    // L1s on purpose: verify.sh expects exactly one resource per EC2 type, and an L2 VPC adds
    // more.
    const vpc = new ec2.CfnVPC(this, 'TaggedVpc', { cidrBlock: '10.97.0.0/16' });
    new ec2.CfnSubnet(this, 'TaggedSubnet', { vpcId: vpc.ref, cidrBlock: '10.97.1.0/24' });
    new ec2.CfnInternetGateway(this, 'TaggedInternetGateway');
    new ec2.CfnRouteTable(this, 'TaggedRouteTable', { vpcId: vpc.ref });
    new ec2.CfnNetworkAcl(this, 'TaggedNetworkAcl', { vpcId: vpc.ref });
    new ec2.CfnSecurityGroup(this, 'TaggedSecurityGroup', {
      groupDescription: 'cdkd tags-propagation',
      vpcId: vpc.ref,
    });

    const workGroup = new athena.CfnWorkGroup(this, 'TaggedWorkGroup', {
      name: `${this.stackName}-wg`,
      recursiveDeleteOption: true,
      state: 'ENABLED',
      workGroupConfiguration: {
        enforceWorkGroupConfiguration: true,
        publishCloudWatchMetricsEnabled: false,
      },
    });

    if (process.env.CDKD_TEST_LOOKUP_ARM === '1') {
      new route53.CfnHostedZone(this, 'TaggedZone', { name: 'cdkd-tags-propagation.internal' });
      new aps.CfnWorkspace(this, 'TaggedWorkspace');
    }

    new cdk.CfnOutput(this, 'WorkGroupName', {
      value: workGroup.name,
      description: 'Athena WorkGroup name (CC-API-routed taggable resource)',
    });
  }
}
