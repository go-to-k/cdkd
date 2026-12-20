import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as kms from 'aws-cdk-lib/aws-kms';
import * as docdb from 'aws-cdk-lib/aws-docdb';
import * as neptune from 'aws-cdk-lib/aws-neptune';
import * as ssm from 'aws-cdk-lib/aws-ssm';

/**
 * cdkd DocDB + Neptune SDK provider E2E test stack.
 *
 * Verifies that the SDK providers added in PR #207 (DocDBProvider /
 * NeptuneProvider) work end-to-end against real AWS for create + destroy.
 * Pre-PR these types fell through to CC API which provided basic CRUD
 * but never ran in a unit test against the real shape of the
 * `Modify*Cluster` / `Describe*` / `Delete*` responses.
 *
 * Resources:
 *  - 1 VPC + 2 public subnets in 2 AZs (DocDB / Neptune both require ≥ 2
 *    subnets in distinct AZs via a DBSubnetGroup; no NAT keeps it cheap, and
 *    the IGW is what lets the Neptune instance start `PubliclyAccessible`
 *    for go-to-k/cdkd#2762).
 *  - 1 DocDB DBSubnetGroup
 *  - 1 DocDB DBCluster (1 instance, db.t3.medium, MasterUsername=admin,
 *    MasterUserPassword=TempPass1234! — chosen for AWS's accept rules:
 *    8–100 chars, no `/`, `"`, or `@`).
 *  - 1 DocDB DBInstance (db.r6g.large: Performance Insights needs more than a
 *    db.t3.medium)
 *  - 1 more DocDB DBCluster + DBInstance (db.r6g.large) on a dual-stack VPC of
 *    their own, whose password AWS manages under a KMS key the stack creates
 *    (go-to-k/cdkd#2762). The shared VPC stays IPv4, so Neptune is not disturbed.
 *  - 1 Neptune DBSubnetGroup
 *  - 1 Neptune DBCluster (Neptune uses IAM auth so no Master credentials)
 *  - 1 Neptune DBInstance (db.t3.medium)
 *  - 2 IAM roles, swapped on the Neptune cluster by the update redeploy
 *
 * go-to-k/cdkd#2762 (backfill): the Neptune cluster declares `AssociatedRoles`,
 * `AvailabilityZones`, `CopyTagsToSnapshot`, `EnableCloudwatchLogsExports`,
 * `NetworkType`, `ServerlessScalingConfiguration` and
 * `DBInstanceParameterGroupName`, the instance `AllowMajorVersionUpgrade` and
 * `PubliclyAccessible`. Before the backfill each one routed the resource
 * through Cloud Control, so verify.sh asserts the SDK route first. The
 * `CDKD_TEST_BACKFILL_UPDATE=true` redeploy CHANGES the updatable ones (a role
 * swap, a log type, the scaling cap). The `CDKD_TEST_REMOVAL=true` redeploy
 * DROPS them all: a real CloudFormation A/B resets `AssociatedRoles` and
 * `EnableCloudwatchLogsExports` and keeps `CopyTagsToSnapshot` and
 * `PubliclyAccessible`; `ServerlessScalingConfiguration` and `NetworkType` are
 * unmeasured and stay live. verify.sh reads each from AWS after every deploy.
 *
 * go-to-k/cdkd#2762 (DocDB backfill): `DocdbCluster` declares
 * `AvailabilityZones`, `CopyTagsToSnapshot`, `EnableCloudwatchLogsExports`,
 * `NetworkType`, `ServerlessV2ScalingConfiguration` and `StorageType`,
 * `DocdbInstance` `CACertificateIdentifier` and `EnablePerformanceInsights`,
 * and `DocdbManagedCluster` `ManageMasterUserPassword` and
 * `MasterUserSecretKmsKeyId`. `DocdbManagedCluster` / `DocdbManagedInstance`
 * declare, for the whole run, the values no default can stand in for on a create:
 * `CopyTagsToSnapshot: true`, `StorageType: iopt1`, `NetworkType: DUAL`,
 * `EnablePerformanceInsights: true`. `DocdbCluster` starts on the defaults so the
 * update can move them. The `CDKD_TEST_BACKFILL_UPDATE=true` redeploy
 * changes the updatable ones in the direction AWS allows right after a create
 * (a StorageType change is limited per 30 days, so `standard` -> `iopt1` once)
 * and adds `RotateMasterUserPassword` and `CertificateRotationRestart`. The
 * `CDKD_TEST_REMOVAL=true` redeploy drops all but `AvailabilityZones` and
 * `RotateMasterUserPassword`, which stays `true` so verify.sh can assert a
 * second rotation, as CloudFormation's update keeping it does (#8775): a real
 * CloudFormation A/B keeps every value; `NetworkType` is unmeasured and stays
 * live.
 *
 * #1160 / #5004 (removal) phases: the BASELINE deploy sets non-default
 * values for the removable ModifyDBCluster fields on both clusters
 * (`deletionProtection: true` + `backupRetentionPeriod: 7`, plus
 * `iamAuthEnabled: true` on Neptune) and `autoMinorVersionUpgrade: false`
 * on the Neptune instance; the `CDKD_TEST_REMOVAL=true` redeploy DROPS them
 * entirely (while moving PreferredMaintenanceWindow tue -> wed on each
 * modified resource as a companion change proving the Modify* call fired) so cdkd's Modify* calls see ABSENT fields (removal), not a value
 * change. A real CloudFormation A/B (#5004) showed CloudFormation KEEPS the
 * live value of every one of these on removal, so verify.sh asserts the
 * baseline values are still live after the removal redeploy (cdkd must not
 * reset them to false / 1 / false / true). Each cluster also starts on a
 * non-default port (DocDB 27018, Neptune 8183) that the removal drops: a real
 * CloudFormation A/B (#1160) resets the DocDB one to 27017 and keeps the
 * Neptune one, and verify.sh asserts both. The Neptune cluster also drops
 * its `engineVersion` (1.4.7.0), `preferredBackupWindow` and cluster
 * parameter group, and the Neptune instance its parameter group: a real
 * CloudFormation A/B (#5544) keeps every one, so verify.sh asserts them
 * still live and asserts cdkd's warning naming each kept removal.
 *
 * Both clusters have `RemovalPolicy: SNAPSHOT` and every other L1 resource
 * `RemovalPolicy: DESTROY`. verify.sh turns DeletionProtection back ON out
 * of band for its issue #2204 arm (a `--remove-protection` destroy that fails
 * terminally must restore it), so the final destroy passes
 * `--remove-protection`. That destroy turns the guard off and then deletes
 * each cluster with a final snapshot, which needs the cluster `available`
 * again (issue #5184); verify.sh asserts both snapshots and deletes them.
 *
 * AZ + subnet layout uses `maxAzs: 2` (deterministic — DocDB / Neptune
 * subnet groups need at least 2 AZs and CDK's lookup picks the lowest
 * 2 by default).
 */
export class DocdbNeptuneStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    // #1160 (reset-on-removal) phase switch: CDKD_TEST_REMOVAL=true DROPS
    // the reset-covered cluster fields set by the baseline deploy (see the
    // file header). `undefined` removes the property from the synthesized
    // template entirely — the removal shape, not a value change.
    const isRemoval = process.env.CDKD_TEST_REMOVAL === 'true';
    // Issue #2762: CHANGES the backfilled Neptune properties (see the header).
    const isBackfillUpdate = process.env.CDKD_TEST_BACKFILL_UPDATE === 'true';

    // VPC: 2 AZs, public subnets, no NAT. DocDB and Neptune are not reached
    // at all (a deploy-then-destroy test never connects). The IGW exists only
    // for the Neptune instance's PubliclyAccessible baseline (#2762): no
    // security group here admits traffic from the internet.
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

    // Single shared SG. allowAllOutbound default; ingress empty.
    const sg = new ec2.SecurityGroup(this, 'Sg', {
      vpc,
      description: 'docdb-neptune integ shared SG',
      allowAllOutbound: true,
    });

    const subnetIds = vpc.selectSubnets({
      subnetType: ec2.SubnetType.PUBLIC,
    }).subnetIds;

    // ── DocDB ─────────────────────────────────────────────────────────
    // Use L1 Cfn* directly so each removal policy is explicit rather than a
    // CDK L2 default. The L2 docdb.DatabaseCluster is opinionated and creates
    // additional resources (a SecretsManager secret, parameter groups);
    // staying at L1 keeps the integ surface focused on the provider.
    const docdbSubnetGroup = new docdb.CfnDBSubnetGroup(
      this,
      'DocdbSubnetGroup',
      {
        // Issue #2613: a changed description is an in-place
        // ModifyDBSubnetGroup, so the removal redeploy (step 3c) also reaches
        // the subnet group provider's update() and its recorded-region guard.
        dbSubnetGroupDescription: isRemoval
          ? 'cdkd integ docdb subnet group (updated)'
          : 'cdkd integ docdb subnet group',
        subnetIds,
      }
    );
    docdbSubnetGroup.applyRemovalPolicy(cdk.RemovalPolicy.DESTROY);

    // MasterUsername: DocDB reserves `admin`, `root`, etc. — picked
    // `cdkdadmin` to satisfy the engine's reserved-word check.
    // MasterUserPassword: 8-100 chars, no `/`, `"`, `@`.
    const docdbCluster = new docdb.CfnDBCluster(this, 'DocdbCluster', {
      masterUsername: 'cdkdadmin',
      masterUserPassword: 'TempPass1234!',
      dbSubnetGroupName: docdbSubnetGroup.ref,
      // Issue #1160: DROPPED in the CDKD_TEST_REMOVAL redeploy. CloudFormation
      // KEEPS a DocDB cluster's groups on removal (real A/B), so verify.sh
      // asserts the cluster is still on `Sg`.
      vpcSecurityGroupIds: isRemoval ? undefined : [sg.securityGroupId],
      // #1160 / #5004 removable fields: non-default in the baseline deploy,
      // DROPPED in the CDKD_TEST_REMOVAL redeploy. verify.sh asserts the
      // baseline values are RETAINED (CloudFormation keeps them).
      deletionProtection: isRemoval ? undefined : true,
      backupRetentionPeriod: isRemoval ? undefined : 7,
      // Companion change (#5004): an immediately-applied, read-back-at-once
      // property of the SAME ModifyDBCluster call, changed in the removal
      // deploy, so verify.sh can prove the Modify call FIRED before it
      // trusts the KEEP assertions (otherwise they pass vacuously).
      preferredMaintenanceWindow: isRemoval ? 'wed:05:00-wed:05:30' : 'tue:05:00-tue:05:30',
      // Issue #1160: a non-default port, DROPPED in the CDKD_TEST_REMOVAL
      // redeploy. CloudFormation resets a removed DocDB cluster Port to 27017
      // (real A/B), so verify.sh asserts 27017 after the removal.
      port: isRemoval ? undefined : 27018,
      storageEncrypted: true,
    });
    // Issue #5184: the final destroy takes a final snapshot after the
    // --remove-protection flip (see the file header).
    docdbCluster.applyRemovalPolicy(cdk.RemovalPolicy.SNAPSHOT);
    docdbCluster.addDependency(docdbSubnetGroup);
    // Issue #1160: once the removal drops the Ref, this keeps `Sg` deleted
    // AFTER the cluster that may still hold it (DependencyViolation otherwise).
    docdbCluster.node.addDependency(sg);
    // go-to-k/cdkd#2762: see the file header. Property overrides, so the fixture
    // does not depend on which of these the pinned L1 spells.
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

    // go-to-k/cdkd#2762: a VPC of its own, because `NetworkType: DUAL` needs a
    // dual-stack subnet group and Neptune shares the IPv4 one. DESTROY so the
    // snapshot assertions keep reading `DocdbCluster` alone.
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
    // go-to-k/cdkd#8510: the cluster declares the key by this alias's ARN, so
    // drift against the template baseline resolves it through KMS DescribeKey.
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
    // Keeps the key deleted AFTER the cluster once the removal drops the Ref.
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
    // go-to-k/cdkd#2762: see the file header.
    if (!isRemoval) {
      docdbInstance.addPropertyOverride(
        'CACertificateIdentifier',
        isBackfillUpdate ? 'rds-ca-rsa2048-g1' : 'rds-ca-rsa4096-g1'
      );
      docdbInstance.addPropertyOverride('EnablePerformanceInsights', isBackfillUpdate);
      if (isBackfillUpdate) docdbInstance.addPropertyOverride('CertificateRotationRestart', false);
    }

    // ── Neptune ───────────────────────────────────────────────────────
    // Neptune uses IAM auth — no MasterUsername / MasterUserPassword.
    const neptuneSubnetGroup = new neptune.CfnDBSubnetGroup(
      this,
      'NeptuneSubnetGroup',
      {
        dbSubnetGroupDescription: 'cdkd integ neptune subnet group',
        subnetIds,
      }
    );
    neptuneSubnetGroup.applyRemovalPolicy(cdk.RemovalPolicy.DESTROY);

    // Issue #5544: custom parameter groups, attached in the baseline and
    // DETACHED from the template by the CDKD_TEST_REMOVAL redeploy. A real
    // CloudFormation A/B keeps both attached (neither moves back to
    // `default.neptune1.4`). Present in both deploys, so the removal deletes
    // neither while it is still attached.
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

    // Issue #2762: both exist in both deploys, so the swap never deletes a
    // role a cluster still holds. Stable ids: verify.sh reads them from state.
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
      // Issue #2762: each one routed the cluster through Cloud Control before
      // the backfill. Changed by the update redeploy, dropped by the removal.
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
      // A per-call flag of a major upgrade, and this run has none: declared
      // only so the cluster keeps the SDK route. Dropped without a warning.
      dbInstanceParameterGroupName: isRemoval ? undefined : neptuneInstanceParams.ref,
      // Issue #1160: DROPPED in the CDKD_TEST_REMOVAL redeploy. CloudFormation
      // moves a Neptune cluster to the VPC's `default` security group on
      // removal (real A/B), so verify.sh asserts exactly that.
      vpcSecurityGroupIds: isRemoval ? undefined : [sg.securityGroupId],
      // #1160 / #5004 removable fields: non-default in the baseline deploy,
      // DROPPED in the CDKD_TEST_REMOVAL redeploy. verify.sh asserts the
      // baseline values are RETAINED (CloudFormation keeps them).
      // `iamAuthEnabled` is the CFn
      // spelling of ModifyDBCluster's EnableIAMDatabaseAuthentication.
      deletionProtection: isRemoval ? undefined : true,
      backupRetentionPeriod: isRemoval ? undefined : 7,
      iamAuthEnabled: isRemoval ? undefined : true,
      // Companion change (#5004): proves ModifyDBCluster fired (see DocDB).
      preferredMaintenanceWindow: isRemoval ? 'wed:05:00-wed:05:30' : 'tue:05:00-tue:05:30',
      // Issue #1160: a non-default port, DROPPED in the CDKD_TEST_REMOVAL
      // redeploy. CloudFormation KEEPS a removed Neptune DBPort (real A/B), so
      // verify.sh asserts 8183 is still live after the removal.
      dbPort: isRemoval ? undefined : 8183,
      // Issue #5544: an engine below the default (1.4.8.0 on 2026-10-30), a
      // backup window and the custom parameter group, DROPPED in the
      // CDKD_TEST_REMOVAL redeploy. CloudFormation KEEPS all three (real
      // A/B), so verify.sh asserts they are still live and that cdkd's
      // warning names them.
      engineVersion: isRemoval ? undefined : '1.4.7.0',
      preferredBackupWindow: isRemoval ? undefined : '03:00-03:30',
      dbClusterParameterGroupName: isRemoval ? undefined : neptuneClusterParams.ref,
      storageEncrypted: true,
    });
    // Issue #5184: the final destroy takes a final snapshot after the
    // --remove-protection flip (see the file header).
    neptuneCluster.applyRemovalPolicy(cdk.RemovalPolicy.SNAPSHOT);
    neptuneCluster.addDependency(neptuneSubnetGroup);
    // Issue #1160: see the DocDB cluster's dependency on `Sg`.
    neptuneCluster.node.addDependency(sg);
    // Issue #5544: as `Sg`, so the destroy after the removal still deletes
    // the cluster before its (still attached) parameter group.
    neptuneCluster.addDependency(neptuneClusterParams);
    // Issue #2762: as `Sg`: RoleA is unreferenced after the swap, and the
    // destroy must not reach either role before the cluster.
    neptuneCluster.node.addDependency(neptuneRoleA, neptuneRoleB);

    const neptuneInstance = new neptune.CfnDBInstance(this, 'NeptuneInstance', {
      dbClusterIdentifier: neptuneCluster.ref,
      dbInstanceClass: 'db.t3.medium',
      // #5004: non-default (the API default is true); dropped on removal and
      // expected to stay false.
      autoMinorVersionUpgrade: isRemoval ? undefined : false,
      // Companion change (#5004): proves ModifyDBInstance fired.
      preferredMaintenanceWindow: isRemoval ? 'wed:06:00-wed:06:30' : 'tue:06:00-tue:06:30',
      // Issue #5544: DROPPED in the CDKD_TEST_REMOVAL redeploy; CloudFormation
      // keeps it attached (real A/B), so verify.sh asserts it still is.
      dbParameterGroupName: isRemoval ? undefined : neptuneInstanceParams.ref,
      // Issue #2762: on from the create (needs IAM auth, on in the baseline).
      // DROPPED in the removal: CloudFormation keeps it on (real A/B).
      publiclyAccessible: isRemoval ? undefined : true,
      // Issue #2762: write-only, ModifyDBInstance only; nothing to read back.
      allowMajorVersionUpgrade: true,
    });
    neptuneInstance.applyRemovalPolicy(cdk.RemovalPolicy.DESTROY);
    neptuneInstance.addDependency(neptuneCluster);
    neptuneInstance.addDependency(neptuneInstanceParams);

    // Outputs for human-readable verification (verify.sh greps the
    // post-deploy state list, not these — but they are useful when
    // debugging a failed run from the CLI).
    new cdk.CfnOutput(this, 'DocdbClusterId', { value: docdbCluster.ref });
    new cdk.CfnOutput(this, 'DocdbInstanceId', { value: docdbInstance.ref });
    new cdk.CfnOutput(this, 'NeptuneClusterId', { value: neptuneCluster.ref });
    new cdk.CfnOutput(this, 'NeptuneInstanceId', { value: neptuneInstance.ref });

    // ── Issue #3650: endpoint Fn::GetAtt names ────────────────────────
    // DocDB / Neptune name these attributes `Endpoint` / `Port` /
    // `ReadEndpoint` (not RDS's dotted `Endpoint.Address`). cdkd recorded only
    // the dotted keys, so each of these resolved to the cluster / instance
    // IDENTIFIER. One SSM parameter per attribute carries the GetAtt;
    // verify.sh compares each against DescribeDBClusters / DescribeDBInstances.
    // Present in both deploys, so the CDKD_TEST_REMOVAL redeploy does not
    // delete them.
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
