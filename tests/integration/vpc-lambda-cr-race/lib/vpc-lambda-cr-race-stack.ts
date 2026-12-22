import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import * as s3 from 'aws-cdk-lib/aws-s3';
import * as s3n from 'aws-cdk-lib/aws-s3-notifications';

/**
 * VPC attachment keeps the Lambda `Pending` long enough to reproduce the race; do not remove it.
 * covers: Custom::S3BucketNotifications
 */
export class VpcLambdaCrRaceStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const vpc = new ec2.Vpc(this, 'Vpc', {
      maxAzs: 1,
      natGateways: 0,
      subnetConfiguration: [
        {
          name: 'Isolated',
          subnetType: ec2.SubnetType.PRIVATE_ISOLATED,
          cidrMask: 24,
        },
      ],
      gatewayEndpoints: {
        S3: { service: ec2.GatewayVpcEndpointAwsService.S3 },
      },
    });

    const sg = new ec2.SecurityGroup(this, 'LambdaSg', {
      vpc,
      description: 'CR handler Lambda SG (egress only)',
      allowAllOutbound: true,
    });

    const role = new iam.Role(this, 'HandlerRole', {
      assumedBy: new iam.ServicePrincipal('lambda.amazonaws.com'),
      managedPolicies: [
        iam.ManagedPolicy.fromAwsManagedPolicyName(
          'service-role/AWSLambdaVPCAccessExecutionRole'
        ),
      ],
    });

    const handlerCode = `
import json
import urllib.request

def handler(event, context):
    print('Event: ' + json.dumps(event))
    body = {
        'Status': 'SUCCESS',
        'PhysicalResourceId': event.get('PhysicalResourceId') or 'vpc-lambda-cr-race-' + event['LogicalResourceId'],
        'StackId': event['StackId'],
        'RequestId': event['RequestId'],
        'LogicalResourceId': event['LogicalResourceId'],
        'Data': {'Message': 'ok'},
    }
    req = urllib.request.Request(
        event['ResponseURL'],
        data=json.dumps(body).encode('utf-8'),
        method='PUT',
        headers={'Content-Type': ''},
    )
    with urllib.request.urlopen(req) as resp:
        print('Response status: ' + str(resp.status))
    return body
`;

    const handlerFn = new lambda.Function(this, 'HandlerFn', {
      runtime: lambda.Runtime.PYTHON_3_12,
      handler: 'index.handler',
      code: lambda.Code.fromInline(handlerCode),
      role,
      vpc,
      vpcSubnets: { subnetType: ec2.SubnetType.PRIVATE_ISOLATED },
      securityGroups: [sg],
      timeout: cdk.Duration.seconds(30),
    });

    new cdk.CustomResource(this, 'RaceProbe', {
      serviceToken: handlerFn.functionArn,
      properties: {
        // No properties needed; just exercising the Invoke path.
      },
    });

    // VPC attachment keeps this S3 notification destination `Pending`, which the test needs.
    const notifyFn = new lambda.Function(this, 'NotifyFn', {
      runtime: lambda.Runtime.NODEJS_20_X,
      handler: 'index.handler',
      code: lambda.Code.fromInline('exports.handler = async () => {};'),
      vpc,
      vpcSubnets: { subnetType: ec2.SubnetType.PRIVATE_ISOLATED },
      securityGroups: [sg],
      timeout: cdk.Duration.seconds(30),
    });

    const notifyBucket = new s3.Bucket(this, 'NotifyBucket', {
      removalPolicy: cdk.RemovalPolicy.DESTROY,
      autoDeleteObjects: true,
    });
    notifyBucket.addEventNotification(
      s3.EventType.OBJECT_CREATED,
      new s3n.LambdaDestination(notifyFn),
      { suffix: 'manifest-files.json' }
    );

    new cdk.CfnOutput(this, 'HandlerArn', {
      value: handlerFn.functionArn,
      description: 'ARN of the VPC-attached CR handler Lambda',
    });
    new cdk.CfnOutput(this, 'NotifyBucketName', {
      value: notifyBucket.bucketName,
      description: 'Bucket whose notification targets the VPC-attached NotifyFn',
    });
  }
}
