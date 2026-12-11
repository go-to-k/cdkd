import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as kms from 'aws-cdk-lib/aws-kms';
import * as rds from 'aws-cdk-lib/aws-rds';

/**
 * Standalone (non-Aurora) RDS DBInstance integ fixture for the issue
 * #609 SDK-unwired backfill of DBInstance siblings of DBCluster.
 *
 * Original (#738) properties:
 *   AllocatedStorage / DeletionProtection / EngineVersion /
 *   MasterUsername / Port / StorageEncrypted / VPCSecurityGroups
 *
 * Folded-in security properties (this fixture absorbs the former
 * standalone `rds-security-backfill` fixture per the "do not proliferate
 * per-property integ fixtures" directive):
 *   KmsKeyId / MasterUserSecret / ManageMasterUserPassword /
 *   MonitoringRoleArn / MonitoringInterval / EnableIAMDatabaseAuthentication
 *
 * Note the credentials shape changed when folding in the security props:
 * the original fixture used a literal MasterUserPassword, but
 * ManageMasterUserPassword (Secrets-Manager-managed master password) is
 * mutually exclusive with an explicit MasterUserPassword. This fixture now
 * sets ManageMasterUserPassword + MasterUserSecret { KmsKeyId } and sets NO
 * MasterUserPassword — so the "MasterUserPassword reached AWS" signal from
 * #738 is replaced by the populated MasterUserSecret read-back.
 *
 * A standalone Postgres instance (NOT a cluster member) is required —
 * Aurora ClusterInstance inherits these props from the cluster and
 * does not exercise the DBInstance write path.
 *
 * Implementation note: the fixture uses CfnDBInstance L1 directly (NOT
 * `rds.DatabaseInstance` L2). The L2 emits CDK defaults like
 * `BackupRetentionPeriod` / `CopyTagsToSnapshot` / `StorageType` that
 * are still in the #609 SDK-unwired list for DBInstance, and per cdkd's
 * routing rule (any unhandled top-level prop → auto-route via Cloud
 * Control), even a single one of those defaults flips the entire
 * resource off the SDK provider — defeating the integ's whole purpose
 * (verifying that the SDK code path's silent-drop is closed). The L1
 * lets us assert exactly which CFn properties reach the template.
 *
 * go-to-k/cdkd#2762 storage / backup / maintenance / certificate /
 * Performance Insights props, each set to a non-default value so a silent drop
 * reads back differently:
 *   StorageType gp3 + Iops + StorageThroughput (above the gp3 baseline, which
 *   needs >= 400 GiB on Postgres) / MaxAllocatedStorage / BackupRetentionPeriod /
 *   PreferredBackupWindow / PreferredMaintenanceWindow / AutoMinorVersionUpgrade /
 *   CopyTagsToSnapshot / CACertificateIdentifier / EnablePerformanceInsights +
 *   PerformanceInsightsRetentionPeriod.
 * Not set here, unit-tested only: MultiAZ (a standby doubles the create and
 * delete time and rides the same update path as AutoMinorVersionUpgrade) and
 * OptionGroupName (a custom group is held by the #4030 final snapshot, so the
 * destroy could not delete it).
 *
 * go-to-k/cdkd#7052: PerformanceInsightsKMSKeyId is the stack's own key
 * (PiKeyA) in every phase. Phase 2c-pi (CDKD_TEST_PI_KEY_NEW=true) moves it to
 * a key created in that same deploy (PiKeyB), which the diff cannot resolve
 * yet; CloudFormation's handler replaces the instance for a changed non-empty
 * key (measured on #7038), so verify.sh asserts the diff's replacement and the
 * stateful refusal, and no deploy ever applies it.
 *
 * go-to-k/cdkd#7713: phase 2c-pi-removed (CDKD_TEST_PI_KEY_REMOVED=true, kept
 * by every later phase) drops PerformanceInsightsKMSKeyId. CloudFormation
 * updates the instance in place and RDS keeps PiKeyA, so verify.sh asserts an
 * in-place diff row, a deploy with no stateful refusal, the same DbiResourceId
 * and the same live key.
 *
 * Shape: db.t3.micro / 400 GiB gp3 / 2 isolated subnets / no NAT.
 */
export class RdsDbInstanceBackfillStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    // #5004 removal UPDATE phase: CDKD_TEST_UPDATE=true DROPS
    // DeletionProtection + EnableIAMDatabaseAuthentication + MonitoringInterval
    // from the DBInstance below so cdkd's ModifyDBInstance sees ABSENT fields
    // (removal), not a value change; CloudFormation keeps all three. It also
    // drops VPCSecurityGroups, which CloudFormation resets to the VPC's
    // `default` security group (#5542).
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

    // RDS needs a DBSubnetGroup spanning >= 2 AZs. Use CDK's L2 helper for
    // this (the subnet-group code path is unaffected by the DBInstance
    // routing concern; it has its own dedicated SDK provider).
    const subnetGroup = new rds.SubnetGroup(this, 'BackfillSubnetGroup', {
      vpc,
      vpcSubnets: { subnetType: ec2.SubnetType.PRIVATE_ISOLATED },
      description: 'Subnet group for the backfill integ DBInstance',
    });

    // Enhanced Monitoring role: RDS assumes monitoring.rds.amazonaws.com and
    // needs the AWS-managed AmazonRDSEnhancedMonitoringRole policy. Required
    // by the MonitoringRoleArn / MonitoringInterval security props below.
    // go-to-k/cdkd#5640: the instance's AssociatedRoles. Phase 1 attaches the
    // import role for `s3Import`; phase 2 swaps it for the export role for
    // `s3Export` (one detach, one attach); phase 2c (CDKD_TEST_LOGS_REMOVED)
    // DROPS the property, which detaches the export role, as CloudFormation's
    // handler removes the previous roles the desired list lacks. Before #5640
    // the declared list routed the instance to Cloud Control (the
    // provisionedBy=sdk guard in verify.sh catches it). Both roles exist in
    // every phase; an association needs only the trust policy.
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

    // go-to-k/cdkd#2762 (DBParameterGroupName): two custom groups, declared in
    // every phase so neither is deleted mid-run. The instance starts on A; the
    // phase-2b deploy (CDKD_TEST_PARAM_GROUP=b, nothing else changed) moves it
    // to B, which leaves the group `pending-reboot` until a reboot, as any
    // group change does; B also sets a static parameter. CloudFormation
    // reboots the instance after that update, and so must cdkd.
    const paramGroupFamily = 'postgres17';
    const paramGroupA = new rds.CfnDBParameterGroup(this, 'ParamGroupA', {
      family: paramGroupFamily,
      description: 'cdkd rds-dbinstance-backfill parameter group A (go-to-k/cdkd#2762)',
      parameters: { log_min_duration_statement: '2000' },
    });
    const paramGroupB = new rds.CfnDBParameterGroup(this, 'ParamGroupB', {
      family: paramGroupFamily,
      description: 'cdkd rds-dbinstance-backfill parameter group B (go-to-k/cdkd#2762)',
      // Static: applies only on a reboot.
      parameters: { max_connections: '60' },
    });
    const useParamGroupB = process.env.CDKD_TEST_PARAM_GROUP === 'b';

    // go-to-k/cdkd#7052: the Performance Insights keys. Both are deleted with
    // the stack (a KMS key's CDK default is to retain it) after the shortest
    // pending window. PiKeyB exists only in phase 2c-pi, whose refused deploy
    // rolls back the key it created.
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

    // go-to-k/cdkd#5640 (EnableCloudwatchLogsExports): phase 1 exports
    // `postgresql`; the phase-2 update adds `upgrade` (ModifyDBInstance's
    // CloudwatchLogsExportConfiguration enables it); the phase-2c deploy
    // (CDKD_TEST_LOGS_REMOVED=true) drops the property, which disables both, as
    // CloudFormation's handler does (it disables what the previous template
    // declared). Before #5640 the declared list routed the instance to Cloud
    // Control (the provisionedBy=sdk guard catches it).
    const logsRemoved = process.env.CDKD_TEST_LOGS_REMOVED === 'true';
    const logExports = isUpdate ? ['postgresql', 'upgrade'] : ['postgresql'];

    // CfnDBInstance L1 — emits EXACTLY the properties listed below, with
    // no L2-injected defaults that would trip the SDK-unwired routing.
    // Each prop the #609 backfill closes is set explicitly so verify.sh
    // can prove it reached AWS:
    //   * AllocatedStorage: '400' (CFn string-typed) — AWS-required for
    //     standalone Postgres.
    //   * DeletionProtection: true in phase 1 — the strong #1160 signal:
    //     phase 2 (CDKD_TEST_UPDATE=true) DROPS the property; CloudFormation
    //     keeps `true` (#5004), so verify.sh asserts it is still true and
    //     the destroy passes --remove-protection.
    //   * EngineVersion: '17.11' — pinned so verify.sh can assert the
    //     literal string. A silent-drop would have AWS pick the default
    //     for the engine family. It must stay orderable on db.t3.micro
    //     and list a minor upgrade target (phase 1d); AWS retired 17.6.
    //   * MasterUsername: 'postgres' — AWS-required; silent-drop would
    //     fail the create outright.
    //   * Port: 5433 — non-default (Postgres default is 5432); a silent
    //     drop would leave AWS at 5432.
    //   * StorageEncrypted: true — non-default (RDS defaults to false
    //     for db.t3.micro Postgres); silent-drop → AWS-side false.
    //   * VPCSecurityGroups: explicit SG — silent-drop would have AWS
    //     assign the default VPC SG instead, which has a different id.
    //     DROPPED in phase 2: verify.sh asserts the instance then sits on
    //     the VPC's default SG only, as CloudFormation does (#5542).
    // Folded-in #609 security props:
    //   * ManageMasterUserPassword: true — Secrets-Manager-managed master
    //     password. Mutually exclusive with MasterUserPassword, so NO
    //     literal password is set; AWS provisions + rotates the secret.
    //   * MasterUserSecret { KmsKeyId } → SDK MasterUserSecretKmsKeyId.
    //     The account-default AWS-managed Secrets Manager key (no CMK).
    //   * KmsKeyId: 'alias/aws/rds' — storage-encryption key paired with
    //     StorageEncrypted=true; AWS resolves it to a key ARN on read-back.
    //   * MonitoringInterval: 60 — Enhanced Monitoring seconds (AWS default
    //     0); silent-drop would leave AWS at 0.
    //   * MonitoringRoleArn: the shared monitoring role; silent-drop would
    //     fail Enhanced Monitoring activation.
    //   * EnableIAMDatabaseAuthentication: true — AWS surfaces as
    //     IAMDatabaseAuthenticationEnabled; silent-drop → false. Also a
    //     #1160 removable field: DROPPED in phase 2 alongside
    //     DeletionProtection; verify.sh asserts it is KEPT (#5004).
    // go-to-k/cdkd#7713: CDKD_TEST_PI_KEY_REMOVED=true (phase 2c-pi-removed
    // and every later phase) drops PerformanceInsightsKMSKeyId while Performance
    // Insights stays on. CloudFormation keeps the instance and its key in place;
    // the explicit dependency keeps PiKeyA's deletion after the instance's on
    // destroy, as the dropped reference did.
    const piKeyRemoved = process.env.CDKD_TEST_PI_KEY_REMOVED === 'true';
    const backfillInstance = new rds.CfnDBInstance(this, 'BackfillInstance', {
      dbInstanceClass: 'db.t3.micro',
      engine: 'postgres',
      masterUsername: 'postgres',
      // ManageMasterUserPassword is mutually exclusive with
      // MasterUserPassword — set neither password literal.
      manageMasterUserPassword: true,
      masterUserSecret: { kmsKeyId: 'alias/aws/secretsmanager' },
      // Companion change (#5004): the port moves 5433 -> 5434 in phase 2 (an
      // immediately-applied ModifyDBInstance, ApplyImmediately=true), so
      // verify.sh can prove ModifyDBInstance fired in the removal deploy
      // before it asserts the three dropped fields were KEPT.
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
      // go-to-k/cdkd#2762. Phase 2 CHANGES BackupRetentionPeriod,
      // PreferredMaintenanceWindow and PerformanceInsightsRetentionPeriod (sent
      // by ModifyDBInstance), DROPS AutoMinorVersionUpgrade (CloudFormation keeps
      // it: its handler sends diff(previous, desired), nothing for a removal) and
      // DROPS MaxAllocatedStorage (CloudFormation turns storage autoscaling off,
      // setting the maximum to the allocated storage). The storage itself stays
      // unchanged: a storage change starts an hours-long storage optimization.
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
      // 31 is not the default (7), so a dropped create value reads back 7.
      performanceInsightsRetentionPeriod: isUpdate ? 7 : 31,
      // go-to-k/cdkd#2762, unchanged in phase 2. Each is the value RDS picks
      // anyway (IPv4-only subnets, Postgres's only license, the free Database
      // Insights tier); before #2762 any one of them routed the instance to
      // Cloud Control, which the provisionedBy=sdk guard catches. Not set here:
      // PromotionTier (RDS refuses it outside a DB cluster; rds-aurora's L2
      // writer carries it). Unit-tested only:
      // DedicatedLogVolume (needs io1 / io2 storage) and
      // CertificateRotationRestart (rides only a CA change).
      networkType: 'IPV4',
      licenseModel: 'postgresql-license',
      databaseInsightsMode: 'standard',
      allowMajorVersionUpgrade: true,
      // go-to-k/cdkd#2762: before #2762 a declared group routed the instance
      // to Cloud Control (the provisionedBy=sdk guard catches it).
      dbParameterGroupName: (useParamGroupB ? paramGroupB : paramGroupA).ref,
      ...(logsRemoved ? {} : { enableCloudwatchLogsExports: logExports }),
      // go-to-k/cdkd#5640: both ride CreateDBInstance only (DBName is
      // create-only). Before #5640 either one routed the instance to Cloud
      // Control (the provisionedBy=sdk guard catches it). The zone is the
      // subnet group's SECOND subnet's, read back from the state record by
      // verify.sh. go-to-k/cdkd#7044: CDKD_TEST_AZ_MOVED=true moves it to the
      // FIRST subnet's, a change CloudFormation answers with a new instance;
      // verify.sh asserts the diff's replacement and the stateful refusal, so
      // no deploy ever applies it.
      dbName: 'cdkdbackfill',
      availabilityZone: vpc.isolatedSubnets[process.env.CDKD_TEST_AZ_MOVED === 'true' ? 0 : 1]!
        .availabilityZone,
      // go-to-k/cdkd#5640: before #5640 either one routed the instance to
      // Cloud Control (the provisionedBy=sdk guard catches it).
      // EngineLifecycleSupport is not AWS's default, so verify.sh asserts it
      // live. go-to-k/cdkd#8006: phase 2 (CDKD_TEST_UPDATE=true) DROPS it,
      // which resets it to AWS's default with a warning (CloudFormation fails
      // the removal); 17.x is in standard support, so nothing is billed.
      // MasterUserAuthenticationType is write-only (no Describe field);
      // `password` is the one type a managed master password allows.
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

    // go-to-k/cdkd#5640 (SourceDBInstanceIdentifier): two same-region read
    // replicas, declared from phase 2d on (CDKD_TEST_REPLICA `create`, then
    // `promote`), of a dedicated small PostgreSQL source declared with them.
    // Not BackfillInstance: RDS refuses a replica of a PostgreSQL instance
    // whose ManageMasterUserPassword is on ("Creating read replicas for source
    // instance with engine postgres where ManageMasterUserPassword is enabled
    // is not supported.", InvalidParameterValue, us-east-1), so the source
    // takes a literal, non-secret password, and backups on, which a replica
    // needs. It is deleted plainly (RemovalPolicy.DESTROY). Each replica names
    // the source by ARN, as CDK's DatabaseInstanceReadReplica does, and
    // declares a maintenance window CreateDBInstanceReadReplica cannot carry:
    // CloudFormation's after-create ModifyDBInstance applies it. Phase 2e
    // (`promote`) drops ReadReplicaPromoted's source, which promotes it
    // (PromoteReadReplica) with the backup settings it declares from then on.
    // ReadReplicaKept stays a replica, so the destroy deletes it without a
    // final snapshot, as CloudFormation ignores a replica's DeletionPolicy
    // (both are policy-less, whose default is Snapshot). Before #5640 a
    // declared source routed the replica to Cloud Control (verify.sh's
    // provisionedBy=sdk guard catches it).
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

      // go-to-k/cdkd#5640 (SourceRegion): a cross-region read replica of the
      // RdsDbInstanceBackfillXrSourceStack source (deployed first by verify.sh,
      // in CDKD_TEST_XR_SOURCE_REGION), named by ARN with the source's region
      // declared, as CloudFormation's examples spell it. Before #5640 the
      // declared SourceRegion routed the replica to Cloud Control (verify.sh's
      // provisionedBy=sdk guard catches it). Kept a replica in every later
      // phase; the destroy deletes it without a final snapshot, before the
      // source stack's destroy. Both identifiers come from verify.sh, derived
      // from the run's region: cleanup deletes the replica by its name even
      // when no state record holds it, before deleting the source.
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

/**
 * go-to-k/cdkd#5640: an identifier verify.sh derives from the run's region
 * (the cross-region source's, which the replica's ARN spells, or the
 * replica's), so runs in two regions never share one.
 */
function xrIdentifier(name: 'CDKD_TEST_XR_SOURCE_ID' | 'CDKD_TEST_XR_REPLICA_ID'): string {
  const value = process.env[name];
  if (value === undefined || value === '') {
    throw new Error(`${name} must be set with CDKD_TEST_XR_SOURCE_REGION`);
  }
  return value;
}

/**
 * go-to-k/cdkd#5640 (SourceRegion): the source of ReadReplicaCrossRegion, in
 * another region. A small PostgreSQL instance with backups on (a replica needs
 * them) and a literal, non-secret password (RDS refuses a replica of a
 * PostgreSQL source with a managed master password), unencrypted so the
 * cross-region replica needs no KMS key in its own region. Deleted plainly
 * (RemovalPolicy.DESTROY), after the replica.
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
