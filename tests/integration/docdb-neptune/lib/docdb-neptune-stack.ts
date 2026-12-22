import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as kms from 'aws-cdk-lib/aws-kms';
import * as docdb from 'aws-cdk-lib/aws-docdb';
import * as neptune from 'aws-cdk-lib/aws-neptune';
import * as ssm from 'aws-cdk-lib/aws-ssm';

/**
 * AWS limits StorageType changes per 30 days (`standard` -> `iopt1` once). Removal keeps
 * RotateMasterUserPassword true to assert a second rotation.
 */
export class DocdbNeptuneStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const isRemoval = process.env.CDKD_TEST_REMOVAL === 'true';
    const isBackfillUpdate = process.env.CDKD_TEST_BACKFILL_UPDATE === 'true';

    // The IGW exists only so the Neptune instance can be PubliclyAccessible.
    const vpc = new ec2.Vpc(this, 'Vpc', {
      maxAzs: 2,
      natGateways: 0,
      subnetConfiguration: [
        {
          cidrMask: 24,
          name: 'Public',
          subnetType: ec2.SubnetType.PUBLIC,
        },
      ],
    });

    const sg = new ec2.SecurityGroup(this, 'Sg', {
      vpc,
      description: 'docdb-neptune integ shared SG',
      allowAllOutbound: true,
    });

    const subnetIds = vpc.selectSubnets({
      subnetType: ec2.SubnetType.PUBLIC,
    }).subnetIds;

    const docdbSubnetGroup = new docdb.CfnDBSubnetGroup(
      this,
      'DocdbSubnetGroup',
      {
        // Changed on removal on purpose: an in-place ModifyDBSubnetGroup exercises the subnet
        // group provider's update().
        dbSubnetGroupDescription: isRemoval
          ? 'cdkd integ docdb subnet group (updated)'
          : 'cdkd integ docdb subnet group',
        subnetIds,
      }
    );
    docdbSubnetGroup.applyRemovalPolicy(cdk.RemovalPolicy.DESTROY);

    // DocDB reserves `admin` and `root`; the password must be 8-100 chars with no `/`, `"` or `@`.
    const docdbCluster = new docdb.CfnDBCluster(this, 'DocdbCluster', {
      masterUsername: 'cdkdadmin',
      masterUserPassword: 'TempPass1234!',
      dbSubnetGroupName: docdbSubnetGroup.ref,
      vpcSecurityGroupIds: isRemoval ? undefined : [sg.securityGroupId],
      deletionProtection: isRemoval ? undefined : true,
      backupRetentionPeriod: isRemoval ? undefined : 7,
      // Changed on removal to prove ModifyDBCluster fired; otherwise the kept-value assertions
      // pass vacuously.
      preferredMaintenanceWindow: isRemoval ? 'wed:05:00-wed:05:30' : 'tue:05:00-tue:05:30',
      // Non-default on purpose: CloudFormation resets a removed DocDB cluster Port to 27017.
      port: isRemoval ? undefined : 27018,
      storageEncrypted: true,
    });
    docdbCluster.applyRemovalPolicy(cdk.RemovalPolicy.SNAPSHOT);
    docdbCluster.addDependency(docdbSubnetGroup);
    // Keeps `Sg` deleted after the cluster once the removal drops the Ref (else
    // DependencyViolation).
    docdbCluster.node.addDependency(sg);
    docdbCluster.addPropertyOverride('AvailabilityZones', vpc.availabilityZones);
    if (!isRemoval) {
      docdbCluster.addPropertyOverride('CopyTagsToSnapshot', isBackfillUpdate);
      docdbCluster.addPropertyOverride(
        'EnableCloudwatchLogsExports',
        isBackfillUpdate ? ['audit', 'profiler'] : ['audit']
      );
      docdbCluster.addPropertyOverride('NetworkType', 'IPV4');
      docdbCluster.addPropertyOverride('StorageType', isBackfillUpdate ? 'iopt1' : 'standard');
      docdbCluster.addPropertyOverride('ServerlessV2ScalingConfiguration', {
        MinCapacity: isBackfillUpdate ? 1 : 0.5,
        MaxCapacity: isBackfillUpdate ? 4 : 2,
      });
    }

    // Own VPC: `NetworkType: DUAL` needs a dual-stack subnet group, and the shared IPv4 VPC must
    // not disturb Neptune.
    const docdbDualVpc = new ec2.Vpc(this, 'DocdbDualVpc', {
      ipProtocol: ec2.IpProtocol.DUAL_STACK,
      maxAzs: 2,
      natGateways: 0,
      subnetConfiguration: [
        {
          cidrMask: 24,
          name: 'Public',
          subnetType: ec2.SubnetType.PUBLIC,
        },
      ],
    });
    const docdbDualSubnetGroup = new docdb.CfnDBSubnetGroup(this, 'DocdbDualSubnetGroup', {
      dbSubnetGroupDescription: 'cdkd integ docdb dual-stack subnet group',
      subnetIds: docdbDualVpc.selectSubnets({ subnetType: ec2.SubnetType.PUBLIC }).subnetIds,
    });
    docdbDualSubnetGroup.applyRemovalPolicy(cdk.RemovalPolicy.DESTROY);
    const docdbSecretKey = new kms.Key(this, 'DocdbSecretKey', {
      description: 'cdkd integ docdb managed master password',
      pendingWindow: cdk.Duration.days(7),
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });
    // Alias ARN on purpose: drift resolves it through KMS DescribeKey.
    const docdbSecretAlias = new kms.Alias(this, 'DocdbSecretAlias', {
      aliasName: `alias/${this.stackName}-docdb-secret-8510`,
      targetKey: docdbSecretKey,
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });
    const docdbManagedCluster = new docdb.CfnDBCluster(this, 'DocdbManagedCluster', {
      masterUsername: 'cdkdadmin',
      dbSubnetGroupName: docdbDualSubnetGroup.ref,
      storageEncrypted: true,
      preferredMaintenanceWindow: isRemoval ? 'wed:05:00-wed:05:30' : 'tue:05:00-tue:05:30',
    });
    docdbManagedCluster.applyRemovalPolicy(cdk.RemovalPolicy.DESTROY);
    docdbManagedCluster.addDependency(docdbDualSubnetGroup);
    // Keeps the key deleted after the cluster once the removal drops the Ref.
    docdbManagedCluster.node.addDependency(docdbSecretKey);
    docdbManagedCluster.node.addDependency(docdbSecretAlias);
    docdbManagedCluster.addPropertyOverride('ManageMasterUserPassword', true);
    docdbManagedCluster.addPropertyOverride('CopyTagsToSnapshot', true);
    docdbManagedCluster.addPropertyOverride('NetworkType', 'DUAL');
    docdbManagedCluster.addPropertyOverride('StorageType', 'iopt1');
    if (!isRemoval) {
      docdbManagedCluster.addPropertyOverride('MasterUserSecretKmsKeyId', docdbSecretAlias.aliasArn);
    }
    if (isBackfillUpdate || isRemoval) {
      docdbManagedCluster.addPropertyOverride('RotateMasterUserPassword', true);
    }
    const docdbManagedInstance = new docdb.CfnDBInstance(this, 'DocdbManagedInstance', {
      dbClusterIdentifier: docdbManagedCluster.ref,
      dbInstanceClass: 'db.r6g.large',
    });
    docdbManagedInstance.applyRemovalPolicy(cdk.RemovalPolicy.DESTROY);
    docdbManagedInstance.addDependency(docdbManagedCluster);
    docdbManagedInstance.addPropertyOverride('EnablePerformanceInsights', true);

    const docdbInstance = new docdb.CfnDBInstance(this, 'DocdbInstance', {
      dbClusterIdentifier: docdbCluster.ref,
      dbInstanceClass: 'db.r6g.large',
    });
    docdbInstance.applyRemovalPolicy(cdk.RemovalPolicy.DESTROY);
    docdbInstance.addDependency(docdbCluster);
    if (!isRemoval) {
      docdbInstance.addPropertyOverride(
        'CACertificateIdentifier',
        isBackfillUpdate ? 'rds-ca-rsa2048-g1' : 'rds-ca-rsa4096-g1'
      );
      docdbInstance.addPropertyOverride('EnablePerformanceInsights', isBackfillUpdate);
      if (isBackfillUpdate) docdbInstance.addPropertyOverride('CertificateRotationRestart', false);
    }

    const neptuneSubnetGroup = new neptune.CfnDBSubnetGroup(
      this,
      'NeptuneSubnetGroup',
      {
        dbSubnetGroupDescription: 'cdkd integ neptune subnet group',
        subnetIds,
      }
    );
    neptuneSubnetGroup.applyRemovalPolicy(cdk.RemovalPolicy.DESTROY);

    // Present in both deploys, so the removal never deletes a parameter group that is still
    // attached.
    const neptuneClusterParams = new neptune.CfnDBClusterParameterGroup(
      this,
      'NeptuneClusterParams',
      {
        family: 'neptune1.4',
        description: 'cdkd integ neptune cluster parameter group (#5544)',
        parameters: { neptune_enable_audit_log: 1 },
      }
    );
    neptuneClusterParams.applyRemovalPolicy(cdk.RemovalPolicy.DESTROY);
    const neptuneInstanceParams = new neptune.CfnDBParameterGroup(
      this,
      'NeptuneInstanceParams',
      {
        family: 'neptune1.4',
        description: 'cdkd integ neptune instance parameter group (#5544)',
        parameters: { neptune_query_timeout: 120001 },
      }
    );
    neptuneInstanceParams.applyRemovalPolicy(cdk.RemovalPolicy.DESTROY);

    // Both roles exist in both deploys so the swap never deletes one still held; verify.sh reads
    // these ids from state.
    const neptuneRole = (id: string): iam.Role => {
      const role = new iam.Role(this, id, {
        assumedBy: new iam.ServicePrincipal('rds.amazonaws.com'),
      });
      (role.node.defaultChild as cdk.CfnResource).overrideLogicalId(id);
      return role;
    };
    const neptuneRoleA = neptuneRole('NeptuneRoleA');
    const neptuneRoleB = neptuneRole('NeptuneRoleB');

    const neptuneCluster = new neptune.CfnDBCluster(this, 'NeptuneCluster', {
      dbSubnetGroupName: neptuneSubnetGroup.ref,
      associatedRoles: isRemoval
        ? undefined
        : [{ roleArn: (isBackfillUpdate ? neptuneRoleB : neptuneRoleA).roleArn }],
      availabilityZones: vpc.availabilityZones,
      copyTagsToSnapshot: isRemoval ? undefined : true,
      enableCloudwatchLogsExports: isRemoval
        ? undefined
        : isBackfillUpdate
          ? ['slowquery']
          : ['audit'],
      networkType: isRemoval ? undefined : 'IPV4',
      serverlessScalingConfiguration: isRemoval
        ? undefined
        : { minCapacity: 1, maxCapacity: isBackfillUpdate ? 16 : 8 },
      // Takes effect only on a major upgrade, which this run never does; declared only to check
      // that the cluster stays on the SDK route.
      dbInstanceParameterGroupName: isRemoval ? undefined : neptuneInstanceParams.ref,
      vpcSecurityGroupIds: isRemoval ? undefined : [sg.securityGroupId],
      deletionProtection: isRemoval ? undefined : true,
      backupRetentionPeriod: isRemoval ? undefined : 7,
      iamAuthEnabled: isRemoval ? undefined : true,
      // Changed on removal to prove ModifyDBCluster fired.
      preferredMaintenanceWindow: isRemoval ? 'wed:05:00-wed:05:30' : 'tue:05:00-tue:05:30',
      // Non-default on purpose: CloudFormation keeps a removed Neptune DBPort.
      dbPort: isRemoval ? undefined : 8183,
      // Engine version deliberately below the default: CloudFormation keeps it, the backup window
      // and the parameter group on removal.
      engineVersion: isRemoval ? undefined : '1.4.7.0',
      preferredBackupWindow: isRemoval ? undefined : '03:00-03:30',
      dbClusterParameterGroupName: isRemoval ? undefined : neptuneClusterParams.ref,
      storageEncrypted: true,
    });
    neptuneCluster.applyRemovalPolicy(cdk.RemovalPolicy.SNAPSHOT);
    neptuneCluster.addDependency(neptuneSubnetGroup);
    neptuneCluster.node.addDependency(sg);
    // As for `Sg`: the destroy after removal must delete the cluster before its still-attached
    // parameter group.
    neptuneCluster.addDependency(neptuneClusterParams);
    // RoleA is unreferenced after the swap; destroy must not delete either role before the
    // cluster.
    neptuneCluster.node.addDependency(neptuneRoleA, neptuneRoleB);

    const neptuneInstance = new neptune.CfnDBInstance(this, 'NeptuneInstance', {
      dbClusterIdentifier: neptuneCluster.ref,
      dbInstanceClass: 'db.t3.medium',
      // Non-default on purpose (the API default is true).
      autoMinorVersionUpgrade: isRemoval ? undefined : false,
      preferredMaintenanceWindow: isRemoval ? 'wed:06:00-wed:06:30' : 'tue:06:00-tue:06:30',
      dbParameterGroupName: isRemoval ? undefined : neptuneInstanceParams.ref,
      // PubliclyAccessible needs IAM auth, which the baseline turns on.
      publiclyAccessible: isRemoval ? undefined : true,
      allowMajorVersionUpgrade: true,
    });
    neptuneInstance.applyRemovalPolicy(cdk.RemovalPolicy.DESTROY);
    neptuneInstance.addDependency(neptuneCluster);
    neptuneInstance.addDependency(neptuneInstanceParams);

    new cdk.CfnOutput(this, 'DocdbClusterId', { value: docdbCluster.ref });
    new cdk.CfnOutput(this, 'DocdbInstanceId', { value: docdbInstance.ref });
    new cdk.CfnOutput(this, 'NeptuneClusterId', { value: neptuneCluster.ref });
    new cdk.CfnOutput(this, 'NeptuneInstanceId', { value: neptuneInstance.ref });

    const endpointParams: Record<string, string> = {
      DocdbClusterEndpointParam: docdbCluster.attrEndpoint,
      DocdbClusterPortParam: docdbCluster.attrPort,
      DocdbClusterReadEndpointParam: docdbCluster.attrReadEndpoint,
      DocdbInstanceEndpointParam: docdbInstance.attrEndpoint,
      NeptuneClusterEndpointParam: neptuneCluster.attrEndpoint,
      NeptuneClusterPortParam: neptuneCluster.attrPort,
      NeptuneClusterReadEndpointParam: neptuneCluster.attrReadEndpoint,
      NeptuneInstanceEndpointParam: neptuneInstance.attrEndpoint,
    };
    for (const [logicalId, value] of Object.entries(endpointParams)) {
      const param = new ssm.StringParameter(this, logicalId, { stringValue: value });
      (param.node.defaultChild as cdk.CfnResource).overrideLogicalId(logicalId);
    }
  }
}
