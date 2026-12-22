import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as lambda from 'aws-cdk-lib/aws-lambda';

/**
 * covers: AWS::Lambda::EventSourceMapping
 * covers: AWS::Lambda::Function
 * covers: AWS::IAM::Role
 * covers: AWS::EC2::VPC
 * covers: AWS::EC2::Subnet
 * covers: AWS::EC2::SecurityGroup
 */
export class LambdaEsmVpcDestroyStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const vpc = new ec2.Vpc(this, 'Vpc', {
      ipAddresses: ec2.IpAddresses.cidr('10.79.0.0/16'),
      maxAzs: 2,
      natGateways: 0,
      subnetConfiguration: [
        { name: 'Isolated', subnetType: ec2.SubnetType.PRIVATE_ISOLATED, cidrMask: 24 },
      ],
    });

    const ownSgNet = this.node.tryGetContext('foreignSubnetOwnSg') as string | undefined;
    const [ownSgSubnet, ownSgVpc] = ownSgNet ? ownSgNet.split(',') : [];
    const sg = new ec2.SecurityGroup(this, 'EsmSg', {
      vpc: ownSgVpc
        ? ec2.Vpc.fromVpcAttributes(this, 'OutsideVpc', {
            vpcId: ownSgVpc,
            availabilityZones: ['outside'],
          })
        : vpc,
      description: 'cdkd #7934 event source mapping interfaces',
      allowAllOutbound: true,
    });

    const role = new iam.Role(this, 'FnRole', {
      roleName: `${this.stackName}-role`,
      assumedBy: new iam.ServicePrincipal('lambda.amazonaws.com'),
      managedPolicies: [
        iam.ManagedPolicy.fromAwsManagedPolicyName('service-role/AWSLambdaVPCAccessExecutionRole'),
      ],
      // Lambda needs these EC2 reads to create the mapping; inline so phase 3 can delete the role
      // as cdkd once did.
      inlinePolicies: {
        EsmVpcAccess: new iam.PolicyDocument({
          statements: [
            new iam.PolicyStatement({
              actions: [
                'ec2:CreateNetworkInterface',
                'ec2:DeleteNetworkInterface',
                'ec2:DescribeNetworkInterfaces',
                'ec2:DescribeSecurityGroups',
                'ec2:DescribeSubnets',
                'ec2:DescribeVpcs',
              ],
              resources: ['*'],
            }),
          ],
        }),
      },
    });

    const fn = new lambda.Function(this, 'Fn', {
      functionName: `${this.stackName}-fn`,
      runtime: lambda.Runtime.NODEJS_22_X,
      handler: 'index.handler',
      code: lambda.Code.fromInline('exports.handler = async () => {};'),
      role,
    });

    const foreignNet = this.node.tryGetContext('foreignNet') as string | undefined;
    const [foreignSubnet, foreignSg] = foreignNet ? foreignNet.split(',') : [];
    const esm = new lambda.CfnEventSourceMapping(this, 'Esm', {
      functionName: fn.functionName,
      topics: ['cdkd-7934'],
      startingPosition: 'LATEST',
      batchSize: 10,
      selfManagedEventSource: {
        endpoints: {
          kafkaBootstrapServers: [foreignNet || ownSgNet ? '10.80.0.10:9092' : '10.79.0.10:9092'],
        },
      },
      sourceAccessConfigurations:
        foreignSubnet && foreignSg
          ? [
              { type: 'VPC_SUBNET', uri: `subnet:${foreignSubnet}` },
              { type: 'VPC_SECURITY_GROUP', uri: `security_group:${foreignSg}` },
            ]
          : [
              ...(ownSgSubnet
                ? [{ type: 'VPC_SUBNET', uri: `subnet:${ownSgSubnet}` }]
                : vpc.isolatedSubnets.map((s) => ({ type: 'VPC_SUBNET', uri: `subnet:${s.subnetId}` }))),
              { type: 'VPC_SECURITY_GROUP', uri: `security_group:${sg.securityGroupId}` },
            ],
    });
    // The mapping's interfaces are created under the role's managed policy.
    esm.node.addDependency(role);

    new cdk.CfnOutput(this, 'EsmUuid', { value: esm.ref });
    new cdk.CfnOutput(this, 'SecurityGroupId', { value: sg.securityGroupId });
    new cdk.CfnOutput(this, 'VpcId', { value: vpc.vpcId });
  }
}
