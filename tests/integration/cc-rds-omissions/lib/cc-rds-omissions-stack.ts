import * as cdk from 'aws-cdk-lib';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as secretsmanager from 'aws-cdk-lib/aws-secretsmanager';
import type { Construct } from 'constructs';

/**
 * covers: AWS::RDS::DBCluster
 *
 * No instances or ingress. Switch an encrypted Aurora cluster from a generated
 * password to an RDS-managed secret without replacing the cluster (#8310).
 */
export class CcRdsOmissionsStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);
    const vpc = new ec2.CfnVPC(this, 'Vpc', {
      cidrBlock: '10.61.0.0/24',
      enableDnsSupport: true,
      enableDnsHostnames: true,
    });
    const subnets = ['10.61.0.0/26', '10.61.0.64/26'].map(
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
      type: 'AWS::RDS::DBSubnetGroup',
      properties: { DBSubnetGroupDescription: id, SubnetIds: subnets.map((s) => s.ref) },
    });
    const secret = new secretsmanager.Secret(this, 'Seed', {
      generateSecretString: { passwordLength: 40, excludePunctuation: true },
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });
    (secret.node.defaultChild as cdk.CfnResource).overrideLogicalId('Seed');
    const managed = process.env.CDKD_TEST_REMOVAL === 'true';
    const cluster = new cdk.CfnResource(this, 'Cluster', {
      type: 'AWS::RDS::DBCluster',
      properties: {
        Engine: 'aurora-postgresql',
        MasterUsername: 'testadmin',
        StorageEncrypted: true,
        BackupRetentionPeriod: 1,
        DBSubnetGroupName: subnetGroup.ref,
        VpcSecurityGroupIds: [group.attrGroupId],
        Tags: [{ Key: 'CdkdRun', Value: id }],
        ...(managed
          ? { ManageMasterUserPassword: true }
          : { MasterUserPassword: secret.secretValue.unsafeUnwrap() }),
      },
    });
    cluster.applyRemovalPolicy(cdk.RemovalPolicy.DESTROY);
  }
}
