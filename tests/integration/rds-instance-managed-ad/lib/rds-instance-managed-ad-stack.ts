import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as rds from 'aws-cdk-lib/aws-rds';

/** Must match INSTANCE_ID / CLUSTER_ID in verify.sh, which reads and sweeps by them. */
export const INSTANCE_ID = 'cdkd-rds-managed-ad-integ';
export const CLUSTER_ID = 'cdkd-rds-managed-ad-integ-cluster';

/**
 * The cluster must stay unchanged in later phases: CloudFormation refuses dropping a joined
 * cluster's role.
 * covers: AWS::RDS::DBInstance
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
      manageMasterUserPassword: true,
      dbSubnetGroupName: subnetGroup.ref,
      vpcSecurityGroups: [securityGroup.attrGroupId],
      publiclyAccessible: false,
      deletionProtection: false,
      backupRetentionPeriod: phase === 'join' ? 1 : 2,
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
      // Keep this version: it is known to join a directory.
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
