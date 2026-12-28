import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as rds from 'aws-cdk-lib/aws-rds';
import * as iam from 'aws-cdk-lib/aws-iam';

// covers: AWS::RDS::DBProxyEndpoint
/**
 * SecurityCluster is a separate L1 because one SDK-unwired prop routes a whole resource to Cloud
 * Control, and verify.sh asserts provisionedBy=sdk.
 */
export class RdsAuroraStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    // UPDATE phase drops DeletionProtection + IAM auth to test removal (absent fields), not a
    // value change; keep both set in phase 1.
    const isUpdate = process.env.CDKD_TEST_UPDATE === 'true';

    const vpc = new ec2.Vpc(this, 'AuroraVpc', {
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

    const securityGroup = new ec2.SecurityGroup(this, 'AuroraSecurityGroup', {
      vpc,
      description: 'Security group for Aurora Serverless v2 cluster',
      allowAllOutbound: true,
    });

    securityGroup.addIngressRule(
      securityGroup,
      ec2.Port.tcp(3306),
      'Allow MySQL access from within security group'
    );

    const cluster = new rds.DatabaseCluster(this, 'AuroraCluster', {
      engine: rds.DatabaseClusterEngine.auroraMysql({
        version: rds.AuroraMysqlEngineVersion.VER_3_10_0,
      }),
      serverlessV2MinCapacity: 0.5,
      serverlessV2MaxCapacity: 1,
      writer: rds.ClusterInstance.serverlessV2('Writer', {
        publiclyAccessible: false,
      }),
      vpc,
      vpcSubnets: {
        subnetType: ec2.SubnetType.PRIVATE_ISOLATED,
      },
      securityGroups: [securityGroup],
      defaultDatabaseName: 'appdb',
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });

    // ModifyDBProxy keeps an omitted setting, so dropped DebugLogging must stay true; phase 2 also
    // sets MaxConnectionsPercent.
    const proxy = new rds.DatabaseProxy(this, 'AuroraProxy', {
      proxyTarget: rds.ProxyTarget.fromCluster(cluster),
      secrets: [cluster.secret!],
      vpc,
      securityGroups: [securityGroup],
      requireTLS: false,
      ...(isUpdate ? { maxConnectionsPercent: 90 } : { debugLogging: true }),
    });
    // NONE / IPV4 suit an IPv4-only VPC with secret auth. Declare in every phase so no create-only
    // key changes.
    const cfnProxy = proxy.node.defaultChild as rds.CfnDBProxy;
    cfnProxy.addPropertyOverride('DefaultAuthScheme', 'NONE');
    cfnProxy.addPropertyOverride('EndpointNetworkType', 'IPV4');
    cfnProxy.addPropertyOverride('TargetConnectionNetworkType', 'IPV4');

    // CloudFormation keeps live pool settings when ConnectionPoolConfigurationInfo is removed, so
    // MaxConnectionsPercent must stay 90.
    if (process.env.CDKD_TEST_POOL_REMOVAL === 'true') {
      (proxy.node.findChild('ProxyTargetGroup') as rds.CfnDBProxyTargetGroup).addPropertyDeletionOverride(
        'ConnectionPoolConfigurationInfo'
      );
    }

    // aws-cdk-lib exposes no `tags` on CfnDBProxyTargetGroup, hence the override.
    const tgTags: Record<string, Array<{ Key: string; Value: string }>> = {
      v1: [
        { Key: 'cdkd-team', Value: 'db' },
        { Key: 'cdkd-drop', Value: 'me' },
      ],
      v2: [{ Key: 'cdkd-team', Value: 'platform' }],
    };
    const tgTagMode = process.env.CDKD_TEST_TG_TAGS;
    if (tgTagMode !== undefined && tgTagMode !== '') {
      const tagList = tgTags[tgTagMode];
      if (!tagList) throw new Error(`unknown CDKD_TEST_TG_TAGS mode: ${tgTagMode}`);
      (proxy.node.findChild('ProxyTargetGroup') as rds.CfnDBProxyTargetGroup).addPropertyOverride(
        'Tags',
        tagList
      );
    }

    const readerEndpoint = proxy.addEndpoint('ReaderEndpoint', {
      dbProxyEndpointName: `${cdk.Stack.of(this).stackName.toLowerCase()}-reader`,
      vpc,
      vpcSubnets: { subnetType: ec2.SubnetType.PRIVATE_ISOLATED },
      securityGroups: [securityGroup],
      targetRole: rds.ProxyEndpointTargetRole.READ_ONLY,
    });
    (readerEndpoint.node.defaultChild as rds.CfnDBProxyEndpoint).addPropertyOverride(
      'EndpointNetworkType',
      'IPV4'
    );

    const securitySubnetGroup = new rds.SubnetGroup(this, 'SecuritySubnetGroup', {
      vpc,
      vpcSubnets: { subnetType: ec2.SubnetType.PRIVATE_ISOLATED },
      description: 'Subnet group for the #609 security-backfill DBCluster',
    });

    const monitoringRole = new iam.Role(this, 'SecurityMonitoringRole', {
      assumedBy: new iam.ServicePrincipal('monitoring.rds.amazonaws.com'),
      managedPolicies: [
        iam.ManagedPolicy.fromAwsManagedPolicyName('service-role/AmazonRDSEnhancedMonitoringRole'),
      ],
    });

    // Phase 1 attaches the import role, 1b/1c swap to export, 2 drops it; both roles exist in
    // every phase. An association needs only trust.
    const s3ImportRole = new iam.Role(this, 'SecurityS3ImportRole', {
      assumedBy: new iam.ServicePrincipal('rds.amazonaws.com'),
    });
    const s3ExportRole = new iam.Role(this, 'SecurityS3ExportRole', {
      assumedBy: new iam.ServicePrincipal('rds.amazonaws.com'),
    });

    const securityClusterParams = new rds.CfnDBClusterParameterGroup(
      this,
      'SecurityClusterParams',
      {
        family: 'aurora-postgresql17',
        description: 'cdkd #2762 SecurityCluster parameter group',
        parameters: { log_min_duration_statement: '1000' },
      }
    );
    // Phase 2 changes PreferredMaintenanceWindow and drops the other four, which CloudFormation
    // keeps; verify.sh asserts the new window and the four kept values.
    const backfill2762 = isUpdate
      ? { preferredMaintenanceWindow: 'mon:06:00-mon:06:30' }
      : {
          dbClusterParameterGroupName: securityClusterParams.ref,
          preferredBackupWindow: '03:00-03:30',
          preferredMaintenanceWindow: 'sun:05:00-sun:05:30',
          copyTagsToSnapshot: true,
          storageType: 'aurora-iopt1',
        };
    const securityCluster = new rds.CfnDBCluster(this, 'SecurityCluster', {
      engine: 'aurora-postgresql',
      engineVersion: '17.9',
      masterUsername: 'postgres',
      ...backfill2762,
      ...(isUpdate
        ? {
            masterUserPassword: cluster
              .secret!.secretValueFromJson('password')
              .unsafeUnwrap(),
          }
        : {
            manageMasterUserPassword: true,
            masterUserSecret: { kmsKeyId: 'alias/aws/secretsmanager' },
            port: 5433,
          }),
      ...(isUpdate
        ? {}
        : { deletionProtection: true, enableIamDatabaseAuthentication: true }),
      // Retention 7 -> dropped resets to 1, proving ModifyDBCluster fired so the keep assertions
      // are not vacuous.
      ...(isUpdate ? {} : { backupRetentionPeriod: 7 }),
      ...(isUpdate ? {} : { monitoringInterval: 60, monitoringRoleArn: monitoringRole.roleArn }),
      dbSubnetGroupName: securitySubnetGroup.subnetGroupName,
      // CloudFormation moves the cluster to the VPC's default security group when this is removed.
      ...(isUpdate ? {} : { vpcSecurityGroupIds: [securityGroup.securityGroupId] }),
      // MinCapacity 0 enables auto-pause. Dropping SecondsUntilAutoPause must reset the live delay
      // to 300; RDS alone keeps it.
      serverlessV2ScalingConfiguration: {
        minCapacity: 0,
        maxCapacity: 1,
        ...(process.env.CDKD_TEST_AUTOPAUSE_DROP === 'true'
          ? {}
          : { secondsUntilAutoPause: isUpdate ? 1800 : 600 }),
      },
      enableCloudwatchLogsExports: isUpdate ? ['iam-db-auth-error'] : ['postgresql'],
      // 465-day PI retention goes with DatabaseInsightsMode advanced. NetworkType DUAL would need
      // IPv6 subnets.
      autoMinorVersionUpgrade: isUpdate,
      performanceInsightsEnabled: true,
      performanceInsightsRetentionPeriod: isUpdate ? 465 : 7,
      networkType: 'IPV4',
      ...(isUpdate ? {} : { enableHttpEndpoint: true }),
      databaseInsightsMode: isUpdate ? 'advanced' : 'standard',
      // No MasterUserAuthenticationType here: CreateDBCluster refuses any declared type, even
      // `password`, with the Data API (EnableHttpEndpoint).
      engineLifecycleSupport: 'open-source-rds-extended-support-disabled',
      ...(isUpdate
        ? {}
        : {
            associatedRoles: [
              process.env.CDKD_TEST_TG_TAGS
                ? { roleArn: s3ExportRole.roleArn, featureName: 's3Export' }
                : { roleArn: s3ImportRole.roleArn, featureName: 's3Import' },
            ],
          }),
    });
    // Keeps the security group deleted after the cluster that may still hold it once phase 2 drops
    // the Ref.
    securityCluster.node.addDependency(securityGroup);
    // Keeps the parameter group deleted after the cluster once phase 2 drops the Ref: RDS refuses
    // to delete a group a cluster still uses.
    securityCluster.node.addDependency(securityClusterParams);

    // No instance. Phase 2c swaps Engine, which replaces the cluster and needs
    // --force-stateful-recreation. Delete: no final snapshot.
    const engineCluster = new rds.CfnDBCluster(this, 'EngineCluster', {
      engine: process.env.CDKD_TEST_ENGINE_SWAP === 'true' ? 'aurora-postgresql' : 'aurora-mysql',
      masterUsername: 'cdkdadmin',
      manageMasterUserPassword: true,
      // MasterUserAuthenticationType `password` is accepted beside the managed password; no Data
      // API may be declared here.
      masterUserAuthenticationType: 'password',
      // BacktrackWindow and LocalWriteForwarding are aurora-mysql only, so not declared in the
      // Engine-swap phase. Disabling proves Modify ran.
      clusterScalabilityType: 'standard',
      // Kept in phase 2: CloudFormation replaces a DB cluster whose AvailabilityZones is removed.
      engineMode: 'provisioned',
      availabilityZones: vpc.availabilityZones,
      ...(isUpdate
        ? {}
        : {
            backtrackWindow: process.env.CDKD_TEST_TG_TAGS ? 7200 : 3600,
            enableLocalWriteForwarding: true,
          }),
      backupRetentionPeriod: 1,
      dbSubnetGroupName: securitySubnetGroup.subnetGroupName,
      serverlessV2ScalingConfiguration: { minCapacity: 0, maxCapacity: 1 },
      // verify.sh's cleanup sweep matches this run's clusters by this tag.
      ...(process.env.CDKD_TEST_RUN_ID
        ? { tags: [{ key: 'cdkd-integ-run', value: process.env.CDKD_TEST_RUN_ID }] }
        : {}),
    });
    engineCluster.cfnOptions.deletionPolicy = cdk.CfnDeletionPolicy.DELETE;
    engineCluster.cfnOptions.updateReplacePolicy = cdk.CfnDeletionPolicy.DELETE;

    // Neither other cluster can join a global cluster: backtrack is unsupported there and
    // SecurityCluster auto-pauses at 0 ACU.
    const globalClusterName = `rdsaurorastack-${process.env.CDKD_TEST_RUN_ID ?? 'global'}`;
    const globalCluster = new rds.CfnGlobalCluster(this, 'GlobalCluster', {
      globalClusterIdentifier: globalClusterName,
      engine: 'aurora-postgresql',
      engineVersion: '17.9',
      deletionProtection: false,
    });
    globalCluster.cfnOptions.deletionPolicy = cdk.CfnDeletionPolicy.DELETE;
    const globalMemberCluster = new rds.CfnDBCluster(this, 'GlobalMemberCluster', {
      engine: 'aurora-postgresql',
      engineVersion: '17.9',
      masterUsername: 'postgres',
      masterUserPassword: cluster.secret!.secretValueFromJson('password').unsafeUnwrap(),
      backupRetentionPeriod: 1,
      dbSubnetGroupName: securitySubnetGroup.subnetGroupName,
      serverlessV2ScalingConfiguration: { minCapacity: 0.5, maxCapacity: 1 },
      ...(isUpdate ? {} : { globalClusterIdentifier: globalCluster.ref }),
      enableGlobalWriteForwarding: true,
      ...(process.env.CDKD_TEST_RUN_ID
        ? { tags: [{ key: 'cdkd-integ-run', value: process.env.CDKD_TEST_RUN_ID }] }
        : {}),
    });
    globalMemberCluster.cfnOptions.deletionPolicy = cdk.CfnDeletionPolicy.DELETE;
    globalMemberCluster.cfnOptions.updateReplacePolicy = cdk.CfnDeletionPolicy.DELETE;
    // Keeps the global cluster deleted after the cluster, should it remain a member.
    globalMemberCluster.node.addDependency(globalCluster);

    // RDS refuses an engine upgrade without a writer instance. The upgrade leaves a manual
    // `preupgrade-*` snapshot that cleanup must delete.
    const upgradeParams16 = new rds.CfnDBParameterGroup(this, 'UpgradeInstanceParams16', {
      family: 'aurora-postgresql16',
      description: 'cdkd #5639 instance parameter group (16)',
      parameters: { log_min_duration_statement: '2000' },
    });
    const upgradeParams17 = new rds.CfnDBParameterGroup(this, 'UpgradeInstanceParams17', {
      family: 'aurora-postgresql17',
      description: 'cdkd #5639 instance parameter group (17)',
      parameters: { log_min_duration_statement: '2000' },
    });
    const upgradeCluster = new rds.CfnDBCluster(this, 'UpgradeCluster', {
      engine: 'aurora-postgresql',
      // RDS rolls back 16.13 -> 17.9 itself: pg_upgrade fails on `pg_attver`, under CloudFormation too.
      engineVersion: isUpdate ? '17.12' : '16.13',
      dbClusterParameterGroupName: isUpdate
        ? 'default.aurora-postgresql17'
        : 'default.aurora-postgresql16',
      dbInstanceParameterGroupName: isUpdate ? upgradeParams17.ref : upgradeParams16.ref,
      // Unchanged on purpose: RDS refuses any security group list in a major upgrade (#9635).
      vpcSecurityGroupIds: [securityGroup.securityGroupId],
      masterUsername: 'postgres',
      masterUserPassword: cluster.secret!.secretValueFromJson('password').unsafeUnwrap(),
      backupRetentionPeriod: 1,
      dbSubnetGroupName: securitySubnetGroup.subnetGroupName,
      ...(process.env.CDKD_TEST_RUN_ID
        ? { tags: [{ key: 'cdkd-integ-run', value: process.env.CDKD_TEST_RUN_ID }] }
        : {}),
    });
    upgradeCluster.cfnOptions.deletionPolicy = cdk.CfnDeletionPolicy.DELETE;
    upgradeCluster.cfnOptions.updateReplacePolicy = cdk.CfnDeletionPolicy.DELETE;
    // RDS refuses to delete a parameter group a cluster or instance still uses.
    upgradeCluster.node.addDependency(upgradeParams16);
    upgradeCluster.node.addDependency(upgradeParams17);
    const upgradeWriter = new rds.CfnDBInstance(this, 'UpgradeWriter', {
      engine: 'aurora-postgresql',
      dbClusterIdentifier: upgradeCluster.ref,
      // Not db.serverless: pg_upgrade fails on a Serverless v2 writer capped at 1 ACU, and RDS
      // rolls back.
      dbInstanceClass: 'db.t4g.medium',
    });
    upgradeWriter.cfnOptions.deletionPolicy = cdk.CfnDeletionPolicy.DELETE;
    upgradeWriter.cfnOptions.updateReplacePolicy = cdk.CfnDeletionPolicy.DELETE;

    // mysql 8.0.46 replicates into Aurora MySQL 3.14.0. A replica takes its master user from the
    // source, so declare none.
    const replicaSource = new rds.CfnDBInstance(this, 'ReplicaSourceInstance', {
      engine: 'mysql',
      engineVersion: '8.0.46',
      dbInstanceClass: 'db.t3.micro',
      allocatedStorage: '20',
      masterUsername: 'admin',
      masterUserPassword: cluster.secret!.secretValueFromJson('password').unsafeUnwrap(),
      // Binary logs, which the replica reads, need automated backups.
      backupRetentionPeriod: 1,
      dbSubnetGroupName: securitySubnetGroup.subnetGroupName,
      ...(process.env.CDKD_TEST_RUN_ID
        ? { tags: [{ key: 'cdkd-integ-run', value: process.env.CDKD_TEST_RUN_ID }] }
        : {}),
    });
    replicaSource.cfnOptions.deletionPolicy = cdk.CfnDeletionPolicy.DELETE;
    replicaSource.cfnOptions.updateReplacePolicy = cdk.CfnDeletionPolicy.DELETE;
    const replicaCluster = new rds.CfnDBCluster(this, 'ReplicaCluster', {
      engine: 'aurora-mysql',
      engineVersion: '8.0.mysql_aurora.3.14.0',
      replicationSourceIdentifier: replicaSource.attrDbInstanceArn,
      sourceRegion: this.region,
      dbSubnetGroupName: securitySubnetGroup.subnetGroupName,
      backupRetentionPeriod: 1,
      ...(process.env.CDKD_TEST_RUN_ID
        ? { tags: [{ key: 'cdkd-integ-run', value: process.env.CDKD_TEST_RUN_ID }] }
        : {}),
    });
    replicaCluster.cfnOptions.deletionPolicy = cdk.CfnDeletionPolicy.DELETE;
    replicaCluster.cfnOptions.updateReplacePolicy = cdk.CfnDeletionPolicy.DELETE;

    new cdk.CfnOutput(this, 'ProxyEndpoint', {
      value: proxy.endpoint,
      description: 'RDS Proxy endpoint',
    });

    new cdk.CfnOutput(this, 'ClusterEndpoint', {
      value: cluster.clusterEndpoint.hostname,
      description: 'Aurora cluster endpoint',
    });

    new cdk.CfnOutput(this, 'SecretArn', {
      value: cluster.secret?.secretArn ?? 'N/A',
      description: 'Secrets Manager secret ARN for database credentials',
    });

    new cdk.CfnOutput(this, 'VpcId', {
      value: vpc.vpcId,
      description: 'VPC ID',
    });
  }
}
