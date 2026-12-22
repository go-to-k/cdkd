import * as cdk from 'aws-cdk-lib';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as secretsmanager from 'aws-cdk-lib/aws-secretsmanager';
import type { Construct } from 'constructs';

/**
 * `ApplyImmediately` is unwired in the SDK provider, so it routes the replica and SQL Server
 * instance to Cloud Control.
 * covers: AWS::RDS::DBInstance
 */
export class CcRdsInstanceUpdatesStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);
    const removal = process.env.CDKD_TEST_REMOVAL === 'true';
    const vpc = new ec2.CfnVPC(this, 'Vpc', {
      cidrBlock: '10.62.0.0/24',
      enableDnsSupport: true,
      enableDnsHostnames: true,
    });
    const subnets = ['10.62.0.0/26', '10.62.0.64/26'].map(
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
    const network = {
      DBSubnetGroupName: subnetGroup.ref,
      VPCSecurityGroups: [group.attrGroupId],
      PubliclyAccessible: false,
      DeletionProtection: false,
    };

    const source = new cdk.CfnResource(this, 'Src', {
      type: 'AWS::RDS::DBInstance',
      properties: {
        Engine: 'mysql',
        DBInstanceClass: 'db.t3.micro',
        AllocatedStorage: '20',
        StorageType: 'gp3',
        MasterUsername: 'cdkdadmin',
        // RDS refuses a MySQL read replica of a source with ManageMasterUserPassword.
        MasterUserPassword: secret.secretValue.unsafeUnwrap(),
        // A replica needs the source's automated backups.
        BackupRetentionPeriod: 1,
        ...network,
      },
    });
    source.applyRemovalPolicy(cdk.RemovalPolicy.DESTROY);

    const replica = new cdk.CfnResource(this, 'Replica', {
      type: 'AWS::RDS::DBInstance',
      properties: {
        SourceDBInstanceIdentifier: source.ref,
        DBInstanceClass: 'db.t3.micro',
        ApplyImmediately: true,
        PubliclyAccessible: false,
        DeletionProtection: false,
        Tags: [{ Key: 'CdkdPhase', Value: removal ? 'updated' : 'initial' }],
      },
    });
    replica.applyRemovalPolicy(cdk.RemovalPolicy.DESTROY);

    // SQL Server SE on db.m6i.large is the smallest engine and class that takes additional storage
    // volumes.
    const sql = new cdk.CfnResource(this, 'Sql', {
      type: 'AWS::RDS::DBInstance',
      properties: {
        Engine: 'sqlserver-se',
        LicenseModel: 'license-included',
        DBInstanceClass: 'db.m6i.large',
        AllocatedStorage: '20',
        StorageType: 'gp3',
        MasterUsername: 'cdkdadmin',
        MasterUserPassword: secret.secretValue.unsafeUnwrap(),
        ApplyImmediately: true,
        // Keeps a pre-delete backup on volume removal, which causes the handler's ResourceConflict
        // under test.
        BackupRetentionPeriod: 1,
        ...network,
        ...(!removal && {
          AdditionalStorageVolumes: [
            { VolumeName: 'rdsdbdata2', AllocatedStorage: '20', StorageType: 'gp3' },
          ],
        }),
      },
    });
    sql.applyRemovalPolicy(cdk.RemovalPolicy.DESTROY);
  }
}
