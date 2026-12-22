import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import * as ssm from 'aws-cdk-lib/aws-ssm';

/** The VPC, VPC Lambda and SSM parameters make destroy slow enough for a mid-delete SIGINT to land. */
export class DestroyInterruptStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const vpc = new ec2.Vpc(this, 'Vpc', {
      maxAzs: 2,
      natGateways: 0,
      subnetConfiguration: [
        {
          name: 'Isolated',
          subnetType: ec2.SubnetType.PRIVATE_ISOLATED,
          cidrMask: 24,
        },
      ],
      // The S3 gateway endpoint lets the VPC Lambda PUT the cfn-response URL without IGW or NAT.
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
        'PhysicalResourceId': event.get('PhysicalResourceId') or 'destroy-interrupt-' + event['LogicalResourceId'],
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

    new cdk.CustomResource(this, 'CrProbe', {
      serviceToken: handlerFn.functionArn,
      properties: {
        // No properties needed; just exercising the delete path.
      },
    });

    for (let i = 0; i < 4; i++) {
      new ssm.StringParameter(this, `Param${i}`, {
        stringValue: `destroy-interrupt-value-${i}`,
      });
    }

    new cdk.CfnOutput(this, 'HandlerArn', {
      value: handlerFn.functionArn,
      description: 'ARN of the VPC-attached CR handler Lambda',
    });
  }
}
