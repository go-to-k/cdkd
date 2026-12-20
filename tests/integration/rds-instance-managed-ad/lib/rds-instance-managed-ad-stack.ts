import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as rds from 'aws-cdk-lib/aws-rds';

/** The instance's and cluster's fixed names, which verify.sh reads and sweeps by. */
export const INSTANCE_ID = 'cdkd-rds-managed-ad-integ';
export const CLUSTER_ID = 'cdkd-rds-managed-ad-integ-cluster';

/**
 * go-to-k/cdkd#8730: a PostgreSQL DB instance joined to an AWS Managed
 * Microsoft AD directory, on the Cloud Control route (cdkd's SDK provider does
 * not wire `Domain` / `DomainIAMRoleName`).
 *
 * covers: AWS::RDS::DBInstance
 *
 * Cloud Control reads a joined instance back with the self-managed
 * `DomainFqdn` / `DomainDnsIps`, and its handler sends them on every
 * `ModifyDBInstance`, so before #8730 every update was refused as a
 * self-managed join. verify.sh creates the directory with the AWS CLI (it
 * takes ~30 min) in the default VPC and passes its id and that VPC's subnets:
 *
 *   CDKD_INTEG_DIRECTORY_ID  the directory (`d-...`)
 *   CDKD_INTEG_VPC_ID        the default VPC
 *   CDKD_INTEG_SUBNET_IDS    comma-separated default-VPC subnets
 *   CDKD_TEST_PHASE          join | change | drop-role | drop-both
 *
 * go-to-k/cdkd#8732: an Aurora PostgreSQL cluster (no DB instances) joined
 * to the same directory, created in the same deploy as its own
 * `DomainIAMRoleName` role: RDS refuses a role it has not seen yet ("IAM role
 * provided is not valid"), which cdkd retries while the role propagates. The
 * cluster stays unchanged in every later phase (CloudFormation refuses
 * dropping a joined cluster's role too).
 *
 * L1 (`CfnDBInstance` / `CfnDBCluster`), so the template carries exactly these
 * properties.
 */
export class RdsInstanceManagedAdStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const need = (name: string): string => {
      const value = process.env[name];
      if (!value) throw new Error(`${name} is required (verify.sh sets it)`);
      return value;
    };
    const phase = process.env.CDKD_TEST_PHASE ?? 'join';

    const securityGroup = new ec2.CfnSecurityGroup(this, 'InstanceSecurityGroup', {
      groupDescription: 'cdkd RDS managed AD integ',
      vpcId: need('CDKD_INTEG_VPC_ID'),
    });
    const subnetGroup = new rds.CfnDBSubnetGroup(this, 'SubnetGroup', {
      dbSubnetGroupDescription: 'cdkd RDS managed AD integ',
      subnetIds: need('CDKD_INTEG_SUBNET_IDS').split(','),
    });
    subnetGroup.applyRemovalPolicy(cdk.RemovalPolicy.DESTROY);
    const role = new iam.Role(this, 'DomainRole', {
      assumedBy: new iam.CompositePrincipal(
        new iam.ServicePrincipal('directoryservice.rds.amazonaws.com'),
        new iam.ServicePrincipal('rds.amazonaws.com')
      ),
      managedPolicies: [
        iam.ManagedPolicy.fromAwsManagedPolicyName('service-role/AmazonRDSDirectoryServiceAccess'),
      ],
    });

    const instance = new rds.CfnDBInstance(this, 'Instance', {
      dbInstanceIdentifier: INSTANCE_ID,
      engine: 'postgres',
      engineVersion: '16.12',
      dbInstanceClass: 'db.t4g.micro',
      allocatedStorage: '20',
      masterUsername: 'cdkdadmin',
      // No password literal: RDS manages the secret and deletes it with the
      // instance.
      manageMasterUserPassword: true,
      dbSubnetGroupName: subnetGroup.ref,
      vpcSecurityGroups: [securityGroup.attrGroupId],
      publiclyAccessible: false,
      deletionProtection: false,
      // `change` is the unrelated update every joined instance failed.
      backupRetentionPeriod: phase === 'join' ? 1 : 2,
      // `drop-role` drops the role (CloudFormation keeps the membership and
      // role), `drop-both` the directory too (CloudFormation leaves it).
      domain: phase === 'drop-both' ? undefined : need('CDKD_INTEG_DIRECTORY_ID'),
      domainIamRoleName: phase === 'join' || phase === 'change' ? role.roleName : undefined,
    });
    instance.applyRemovalPolicy(cdk.RemovalPolicy.DESTROY);

    const clusterRole = new iam.Role(this, 'ClusterDomainRole', {
      assumedBy: new iam.CompositePrincipal(
        new iam.ServicePrincipal('directoryservice.rds.amazonaws.com'),
        new iam.ServicePrincipal('rds.amazonaws.com')
      ),
      managedPolicies: [
        iam.ManagedPolicy.fromAwsManagedPolicyName('service-role/AmazonRDSDirectoryServiceAccess'),
      ],
    });
    const cluster = new rds.CfnDBCluster(this, 'Cluster', {
      dbClusterIdentifier: CLUSTER_ID,
      engine: 'aurora-postgresql',
      // The version lane 05 of the #8040 batch 11 run joined to a directory.
      engineVersion: '17.5',
      masterUsername: 'cdkdadmin',
      manageMasterUserPassword: true,
      dbSubnetGroupName: subnetGroup.ref,
      vpcSecurityGroupIds: [securityGroup.attrGroupId],
      deletionProtection: false,
      domain: need('CDKD_INTEG_DIRECTORY_ID'),
      domainIamRoleName: clusterRole.roleName,
    });
    cluster.applyRemovalPolicy(cdk.RemovalPolicy.DESTROY);
  }
}
