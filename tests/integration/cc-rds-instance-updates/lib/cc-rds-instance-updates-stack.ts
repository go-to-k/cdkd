import * as cdk from 'aws-cdk-lib';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as secretsmanager from 'aws-cdk-lib/aws-secretsmanager';
import type { Construct } from 'constructs';

/**
 * covers: AWS::RDS::DBInstance
 *
 * Cloud Control updates of DB instances (#8748, #8749). `ApplyImmediately`,
 * which cdkd's SDK provider does not wire, routes the replica and the SQL
 * Server instance to Cloud Control; the source stays on the SDK route.
 *
 * `CDKD_TEST_REMOVAL=true`:
 *  - Replica: a tag changes. Before #8749 every Cloud Control update of a read
 *    replica re-sent its unchanged `SourceDBInstanceIdentifier`, which the RDS
 *    handler refused ("Resource is immutable").
 *  - Sql: `AdditionalStorageVolumes` is removed. The handler deletes the volume
 *    and then fails `ResourceConflict` while the instance backs up; before
 *    #8748 cdkd surfaced that and its rollback re-added the volume. The
 *    unchanged `MasterUserPassword` is no longer re-sent, so RDS does not reset
 *    the master credentials.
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

    // SQL Server Standard Edition on db.m6i.large: the smallest engine and class
    // that takes additional storage volumes (rds-dbinstance-additional-storage-volumes).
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
        // The volume removal's pre-delete backup keeps the instance busy: the
        // handler's ResourceConflict comes from it.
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
