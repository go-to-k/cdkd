import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as iam from 'aws-cdk-lib/aws-iam';

/**
 * Keep one deploy with no head start and an unnamed role: the test needs the gateway to race a
 * fresh role.
 * covers: AWS::ECS::Gateway
 * covers: AWS::IAM::Role
 */
export class EcsGatewayRolePropagationStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    // Per-run nonce: verify.sh's sweep deletes the fixed-name gateway only if it carries this
    // run's tag.
    const runId = process.env.CDKD_INTEG_RUN_ID ?? 'unset';

    const vpc = new ec2.Vpc(this, 'Vpc', {
      maxAzs: 2,
      natGateways: 0,
      subnetConfiguration: [{ name: 'Public', subnetType: ec2.SubnetType.PUBLIC, cidrMask: 24 }],
    });

    const infraRole = new iam.Role(this, 'GatewayInfraRole', {
      assumedBy: new iam.ServicePrincipal('ecs.amazonaws.com'),
      managedPolicies: [
        iam.ManagedPolicy.fromAwsManagedPolicyName(
          'AmazonECSInfrastructureRoleForGatewayHostSharedALB'
        ),
      ],
    });

    // The gateway API accepts only HTTPS on 443, with no certificate.
    const gateway = new cdk.CfnResource(this, 'Gateway', {
      type: 'AWS::ECS::Gateway',
      properties: {
        GatewayName: 'cdkd-ecs-gw-role-propagation',
        InfrastructureRoleArn: infraRole.roleArn,
        // DeletionProtection defaults to TRUE, which refuses the destroy.
        DeletionProtection: false,
        Tags: [{ Key: 'cdkd-integ-run-id', Value: runId }],
        Configuration: {
          HostSharedAlb: {
            NetworkConfiguration: {
              Subnets: vpc.publicSubnets.map((s) => s.subnetId),
            },
            Scheme: 'internet-facing',
            Protocol: 'HTTPS',
            Port: 443,
          },
        },
      },
    });
    // The ALB needs the internet gateway attached and routed before it is created, and until it is
    // gone.
    gateway.node.addDependency(infraRole);
    for (const subnet of vpc.publicSubnets) {
      gateway.node.addDependency(subnet.internetConnectivityEstablished);
    }

    new cdk.CfnOutput(this, 'GatewayArn', { value: gateway.getAtt('Arn').toString() });
    new cdk.CfnOutput(this, 'InfraRoleArn', { value: infraRole.roleArn });
  }
}
