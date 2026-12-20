import * as cdk from 'aws-cdk-lib';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import type { Construct } from 'constructs';

/**
 * covers: AWS::DocDB::DBCluster
 *
 * No instances. A DocDB cluster with an RDS-managed master secret that keeps
 * `RotateMasterUserPassword: true`, on the Cloud Control route (verify.sh moves
 * it there). `CDKD_TEST_UPDATE=true` changes only a tag. Before #8759 every
 * Cloud Control update of such a cluster failed ("A ManageMasterUserPassword
 * value is required when MasterUserSecretKmsKeyId is specified."); the update
 * now succeeds and rotates the secret, as CloudFormation's does.
 */
export class CcDocdbRotationStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);
    const vpc = new ec2.CfnVPC(this, 'Vpc', {
      cidrBlock: '10.63.0.0/24',
      enableDnsSupport: true,
      enableDnsHostnames: true,
    });
    const subnets = ['10.63.0.0/26', '10.63.0.64/26'].map(
      (cidrBlock, i) =>
        new ec2.CfnSubnet(this, 'Subnet' + i, {
          vpcId: vpc.ref,
          cidrBlock,
          availabilityZone: cdk.Fn.select(i, cdk.Fn.getAzs()),
          mapPublicIpOnLaunch: false,
        })
    );
    const group = new ec2.CfnSecurityGroup(this, 'Group', {
      groupDescription: id,
      vpcId: vpc.ref,
    });
    const subnetGroup = new cdk.CfnResource(this, 'Subnets', {
      type: 'AWS::DocDB::DBSubnetGroup',
      properties: { DBSubnetGroupDescription: id, SubnetIds: subnets.map((s) => s.ref) },
    });
    const phase = process.env.CDKD_TEST_UPDATE === 'true' ? 'updated' : 'initial';
    const cluster = new cdk.CfnResource(this, 'Cluster', {
      type: 'AWS::DocDB::DBCluster',
      properties: {
        MasterUsername: 'cdkdadmin',
        // No password in state: RDS manages the secret and deletes it with the cluster.
        ManageMasterUserPassword: true,
        RotateMasterUserPassword: true,
        DBSubnetGroupName: subnetGroup.ref,
        VpcSecurityGroupIds: [group.attrGroupId],
        Tags: [
          { Key: 'CdkdRun', Value: id },
          { Key: 'CdkdPhase', Value: phase },
        ],
      },
    });
    cluster.applyRemovalPolicy(cdk.RemovalPolicy.DESTROY);
  }
}
