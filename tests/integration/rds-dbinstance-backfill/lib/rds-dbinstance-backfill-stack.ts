import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as kms from 'aws-cdk-lib/aws-kms';
import * as rds from 'aws-cdk-lib/aws-rds';

/**
 * L1 on purpose: an SDK-unwired L2 default routes to Cloud Control. No custom OptionGroupName: the
 * final snapshot holds it, so destroy fails.
 */
export class RdsDbInstanceBackfillStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const isUpdate = process.env.CDKD_TEST_UPDATE === 'true';

    const vpc = new ec2.Vpc(this, 'BackfillVpc', {
      maxAzs: 2,
      natGateways: 0,
      subnetConfiguration: [
        {
          cidrMask: 24,
          name: 'Isolated',
          subnetType: ec2.SubnetType.PRIVATE_ISOLATED,
        },
      ],
    });

    const securityGroup = new ec2.SecurityGroup(this, 'InstanceSecurityGroup', {
      vpc,
      description: 'Security group for the standalone RDS DBInstance backfill integ',
      allowAllOutbound: true,
    });

    const subnetGroup = new rds.SubnetGroup(this, 'BackfillSubnetGroup', {
      vpc,
      vpcSubnets: { subnetType: ec2.SubnetType.PRIVATE_ISOLATED },
      description: 'Subnet group for the backfill integ DBInstance',
    });

    const s3ImportRole = new iam.Role(this, 'S3ImportRole', {
      assumedBy: new iam.ServicePrincipal('rds.amazonaws.com'),
    });
    const s3ExportRole = new iam.Role(this, 'S3ExportRole', {
      assumedBy: new iam.ServicePrincipal('rds.amazonaws.com'),
    });

    const monitoringRole = new iam.Role(this, 'MonitoringRole', {
      assumedBy: new iam.ServicePrincipal('monitoring.rds.amazonaws.com'),
      managedPolicies: [
        iam.ManagedPolicy.fromAwsManagedPolicyName('service-role/AmazonRDSEnhancedMonitoringRole'),
      ],
    });

    // Declare both groups in every phase so neither is deleted mid-run.
    const paramGroupFamily = 'postgres17';
    const paramGroupA = new rds.CfnDBParameterGroup(this, 'ParamGroupA', {
      family: paramGroupFamily,
      description: 'cdkd rds-dbinstance-backfill parameter group A (go-to-k/cdkd#2762)',
      parameters: { log_min_duration_statement: '2000' },
    });
    const paramGroupB = new rds.CfnDBParameterGroup(this, 'ParamGroupB', {
      family: paramGroupFamily,
      description: 'cdkd rds-dbinstance-backfill parameter group B (go-to-k/cdkd#2762)',
      // Static parameter: applies only on a reboot.
      parameters: { max_connections: '60' },
    });
    const useParamGroupB = process.env.CDKD_TEST_PARAM_GROUP === 'b';

    const piKeyA = new kms.Key(this, 'PiKeyA', {
      removalPolicy: cdk.RemovalPolicy.DESTROY,
      pendingWindow: cdk.Duration.days(7),
    });
    const piKeyB =
      process.env.CDKD_TEST_PI_KEY_NEW === 'true'
        ? new kms.Key(this, 'PiKeyB', {
            removalPolicy: cdk.RemovalPolicy.DESTROY,
            pendingWindow: cdk.Duration.days(7),
          })
        : undefined;

    const logsRemoved = process.env.CDKD_TEST_LOGS_REMOVED === 'true';
    const logExports = isUpdate ? ['postgresql', 'upgrade'] : ['postgresql'];

    // Non-default values expose drops. EngineVersion must be orderable on db.t3.micro with a minor
    // upgrade target. addDependency deletes PiKeyA after the instance.
    const piKeyRemoved = process.env.CDKD_TEST_PI_KEY_REMOVED === 'true';
    const backfillInstance = new rds.CfnDBInstance(this, 'BackfillInstance', {
      dbInstanceClass: 'db.t3.micro',
      engine: 'postgres',
      masterUsername: 'postgres',
      manageMasterUserPassword: true,
      masterUserSecret: { kmsKeyId: 'alias/aws/secretsmanager' },
      // The port change proves ModifyDBInstance fired, so the KEPT assertions are not vacuous.
      port: isUpdate ? '5434' : '5433',
      engineVersion: '17.11',
      ...(isUpdate ? {} : { deletionProtection: true }),
      storageEncrypted: true,
      kmsKeyId: 'alias/aws/rds',
      ...(isUpdate ? {} : { monitoringInterval: 60 }),
      monitoringRoleArn: monitoringRole.roleArn,
      ...(isUpdate ? {} : { enableIamDatabaseAuthentication: true }),
      ...(isUpdate ? {} : { vpcSecurityGroups: [securityGroup.securityGroupId] }),
      dbSubnetGroupName: subnetGroup.subnetGroupName,
      publiclyAccessible: false,
      // Keep storage unchanged in phase 2: a storage change starts an hours-long storage
      // optimization.
      storageType: 'gp3',
      allocatedStorage: '400',
      iops: 13000,
      storageThroughput: 600,
      ...(isUpdate ? {} : { maxAllocatedStorage: 500 }),
      backupRetentionPeriod: isUpdate ? 5 : 3,
      preferredBackupWindow: '03:00-03:30',
      preferredMaintenanceWindow: isUpdate ? 'mon:05:00-mon:05:30' : 'sun:05:00-sun:05:30',
      ...(isUpdate ? {} : { autoMinorVersionUpgrade: false }),
      copyTagsToSnapshot: true,
      caCertificateIdentifier: 'rds-ca-rsa4096-g1',
      enablePerformanceInsights: true,
      ...(piKeyRemoved ? {} : { performanceInsightsKmsKeyId: (piKeyB ?? piKeyA).keyArn }),
      // 31 is not the default (7), so a dropped create value shows.
      performanceInsightsRetentionPeriod: isUpdate ? 7 : 31,
      networkType: 'IPV4',
      licenseModel: 'postgresql-license',
      databaseInsightsMode: 'standard',
      allowMajorVersionUpgrade: true,
      dbParameterGroupName: (useParamGroupB ? paramGroupB : paramGroupA).ref,
      ...(logsRemoved ? {} : { enableCloudwatchLogsExports: logExports }),
      dbName: 'cdkdbackfill',
      availabilityZone: vpc.isolatedSubnets[process.env.CDKD_TEST_AZ_MOVED === 'true' ? 0 : 1]!
        .availabilityZone,
      ...(isUpdate ? {} : { engineLifecycleSupport: 'open-source-rds-extended-support-disabled' }),
      masterUserAuthenticationType: 'password',
      ...(logsRemoved
        ? {}
        : {
            associatedRoles: [
              isUpdate
                ? { roleArn: s3ExportRole.roleArn, featureName: 's3Export' }
                : { roleArn: s3ImportRole.roleArn, featureName: 's3Import' },
            ],
          }),
    });
    if (piKeyRemoved) backfillInstance.addDependency(piKeyA.node.defaultChild as cdk.CfnResource);

    // Separate source: RDS refuses replicas of a PostgreSQL source with a managed master password.
    // Replicas also need backups on.
    const replicaMode = process.env.CDKD_TEST_REPLICA;
    if (replicaMode === 'create' || replicaMode === 'promote') {
      const promoted = replicaMode === 'promote';
      const source = new rds.CfnDBInstance(this, 'ReplicaSourceInstance', {
        dbInstanceClass: 'db.t3.micro',
        engine: 'postgres',
        masterUsername: 'postgres',
        masterUserPassword: 'CdkdIntegNotASecret5640',
        allocatedStorage: '20',
        storageType: 'gp3',
        backupRetentionPeriod: 1,
        dbSubnetGroupName: subnetGroup.subnetGroupName,
        vpcSecurityGroups: [securityGroup.securityGroupId],
      });
      source.applyRemovalPolicy(cdk.RemovalPolicy.DESTROY);
      new rds.CfnDBInstance(this, 'ReadReplicaKept', {
        sourceDbInstanceIdentifier: source.attrDbInstanceArn,
        dbInstanceClass: 'db.t3.micro',
        dbSubnetGroupName: subnetGroup.subnetGroupName,
        vpcSecurityGroups: [securityGroup.securityGroupId],
        preferredMaintenanceWindow: 'mon:06:00-mon:06:30',
      });
      new rds.CfnDBInstance(this, 'ReadReplicaPromoted', {
        ...(promoted
          ? { backupRetentionPeriod: 2, preferredBackupWindow: '04:00-04:30' }
          : { sourceDbInstanceIdentifier: source.attrDbInstanceArn }),
        dbInstanceClass: 'db.t3.micro',
        dbSubnetGroupName: subnetGroup.subnetGroupName,
        vpcSecurityGroups: [securityGroup.securityGroupId],
        preferredMaintenanceWindow: 'tue:06:00-tue:06:30',
      });

      const xrSourceRegion = process.env.CDKD_TEST_XR_SOURCE_REGION;
      if (xrSourceRegion !== undefined && xrSourceRegion !== '') {
        new rds.CfnDBInstance(this, 'ReadReplicaCrossRegion', {
          dbInstanceIdentifier: xrIdentifier('CDKD_TEST_XR_REPLICA_ID'),
          sourceDbInstanceIdentifier: `arn:${cdk.Aws.PARTITION}:rds:${xrSourceRegion}:${cdk.Aws.ACCOUNT_ID}:db:${xrIdentifier('CDKD_TEST_XR_SOURCE_ID')}`,
          sourceRegion: xrSourceRegion,
          dbInstanceClass: 'db.t3.micro',
          dbSubnetGroupName: subnetGroup.subnetGroupName,
          vpcSecurityGroups: [securityGroup.securityGroupId],
          preferredMaintenanceWindow: 'wed:06:00-wed:06:30',
        });
      }
    }
  }
}

/** Derived from the run's region so runs in two regions never share an identifier. */
function xrIdentifier(name: 'CDKD_TEST_XR_SOURCE_ID' | 'CDKD_TEST_XR_REPLICA_ID'): string {
  const value = process.env[name];
  if (value === undefined || value === '') {
    throw new Error(`${name} must be set with CDKD_TEST_XR_SOURCE_REGION`);
  }
  return value;
}

/**
 * Literal password: a managed one blocks replicas. Unencrypted so the cross-region replica needs
 * no KMS key.
 */
export class RdsDbInstanceBackfillXrSourceStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);
    const vpc = new ec2.Vpc(this, 'XrSourceVpc', {
      maxAzs: 2,
      natGateways: 0,
      subnetConfiguration: [
        { cidrMask: 24, name: 'Isolated', subnetType: ec2.SubnetType.PRIVATE_ISOLATED },
      ],
    });
    const subnetGroup = new rds.SubnetGroup(this, 'XrSourceSubnetGroup', {
      vpc,
      vpcSubnets: { subnetType: ec2.SubnetType.PRIVATE_ISOLATED },
      description: 'Subnet group for the backfill integ cross-region replica source',
    });
    subnetGroup.applyRemovalPolicy(cdk.RemovalPolicy.DESTROY);
    const source = new rds.CfnDBInstance(this, 'XrSourceInstance', {
      dbInstanceIdentifier: xrIdentifier('CDKD_TEST_XR_SOURCE_ID'),
      dbInstanceClass: 'db.t3.micro',
      engine: 'postgres',
      masterUsername: 'postgres',
      masterUserPassword: 'CdkdIntegNotASecret5640',
      allocatedStorage: '20',
      storageType: 'gp3',
      backupRetentionPeriod: 1,
      dbSubnetGroupName: subnetGroup.subnetGroupName,
    });
    source.applyRemovalPolicy(cdk.RemovalPolicy.DESTROY);
  }
}
