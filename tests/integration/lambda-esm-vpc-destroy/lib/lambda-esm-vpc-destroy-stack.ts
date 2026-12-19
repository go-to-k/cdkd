import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as lambda from 'aws-cdk-lib/aws-lambda';

/**
 * A self-managed Kafka event source mapping placed in the stack's own VPC
 * through `VPC_SUBNET` / `VPC_SECURITY_GROUP` (go-to-k/cdkd#7934).
 *
 * Lambda creates a network interface for the mapping in the stack's subnets
 * and security group, under the function's execution role (RequesterId
 * `<role id>:eni-provisioning-session`, a hash Description). It removes that
 * interface while the mapping is deleting, but only while the role exists.
 * cdkd's delete returned with the mapping still `Deleting`, deleted the role
 * two seconds later, and the interface stayed behind: the security group's
 * delete failed with DependencyViolation for 16 minutes and destroy exited 2.
 *
 * The broker is a NON-EXISTENT address inside the VPC: Lambda creates the
 * interface within about a minute whether or not a broker answers, and the
 * mapping is enabled so that it does. No Kafka cluster, no NAT gateway.
 *
 * go-to-k/cdkd#7936: with context `foreignNet=<subnet id>,<security group
 * id>` (created by verify.sh OUTSIDE the stack, in a VPC of its own) the
 * mapping is placed there instead, as an MSK mapping sits in its cluster's
 * group: nothing of the stack's cleans that group, so the role's delete must
 * wait until Lambda removed the interface.
 *
 * go-to-k/cdkd#8667: with context `foreignSubnetOwnSg=<subnet id>,<vpc id>`
 * the stack's own security group is created in that outside VPC and the
 * mapping placed in that outside subnet, so only the group's delete (not a
 * subnet's) can clean a stranded interface.
 *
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
      // A self-managed Kafka mapping in a VPC also needs the VPC / subnet /
      // security-group reads (Lambda refuses the create with "Cannot access
      // security groups ... ec2:DescribeSecurityGroups" without them). Inline,
      // so phase 3 can delete the role the way cdkd did before #7934.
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
