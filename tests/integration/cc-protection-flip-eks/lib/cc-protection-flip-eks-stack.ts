import * as cdk from 'aws-cdk-lib';
import type { Construct } from 'constructs';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as eks from 'aws-cdk-lib/aws-eks';

/**
 * The cluster name is deterministic so verify.sh cleanup can find leftovers without state.
 * covers: AWS::EKS::Cluster
 */
export class CcProtectionFlipEksStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const vpc = new ec2.Vpc(this, 'Vpc', {
      maxAzs: 2,
      natGateways: 0,
      subnetConfiguration: [{ name: 'public', subnetType: ec2.SubnetType.PUBLIC }],
    });

    const role = new iam.Role(this, 'ClusterRole', {
      assumedBy: new iam.ServicePrincipal('eks.amazonaws.com'),
      managedPolicies: [
        iam.ManagedPolicy.fromAwsManagedPolicyName('AmazonEKSClusterPolicy'),
      ],
    });

    new eks.CfnCluster(this, 'Cluster', {
      name: 'cdkd-ccprot-eks',
      roleArn: role.roleArn,
      deletionProtection: true,
      resourcesVpcConfig: {
        subnetIds: vpc.publicSubnets.map((s) => s.subnetId),
      },
    });
  }
}
