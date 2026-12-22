import { RDSClient } from '@aws-sdk/client-rds';
import { EC2Client } from '@aws-sdk/client-ec2';
import { type ConsoleLogger, getLogger } from '../../utils/logger.js';
import { ProvisioningError } from '../../utils/error-handler.js';
import { type DeleteProgress } from '../delete-started.js';
import { type DeleteContext } from '../region-check.js';
import type {
  ResourceProvider,
  CreateContext,
  ResourceCreateResult,
  ResourceUpdateResult,
  ResourceImportInput,
  ResourceImportResult,
  ResourceIdentityVerdict,
  ResourceNotFound,
  UpdateContext,
} from '../../types/resource.js';
import { ambientClientDefaults } from '../../utils/ambient-client-defaults.js';
import { ambientRegion } from '../../utils/stack-aws-scope.js';
import {
  ProtectionFlipRegistry,
  type ProtectionFlipRecord,
} from './deletion-protection-compensation.js';
import { withoutServerErrorRetries } from './ambiguous-create.js';
import { type AssociatedRole } from './db-associated-roles.js';
import { GlobalClusterDetachError } from './rds/shared.js';
import { create, refuseCreate, update, deleteImpl, importImpl } from './rds/dispatch.js';
import {
  createDBSubnetGroup,
  updateDBSubnetGroup,
  deleteDBSubnetGroup,
  readCurrentStateDBSubnetGroup,
  importDBSubnetGroup,
} from './rds/subnet-group.js';
import { createDBCluster } from './rds/cluster-create.js';
import { updateDBCluster } from './rds/cluster-update.js';
import {
  deleteDBCluster,
  deleteDBClusterOnce,
  partialClusterRetiring,
  wrapGlobalClusterDetachError,
  detachFromGlobalCluster,
  deleteAfterProtectionFlip,
} from './rds/cluster-delete.js';
import { createDBInstance } from './rds/instance-create.js';
import { updateDBInstance } from './rds/instance-update.js';
import {
  deleteDBInstance,
  deleteDBInstanceOnce,
  deleteInstanceAfterProtectionFlip,
} from './rds/instance-delete.js';
import {
  applyTagDiff,
  isNotFoundError,
  wrapCaughtError,
  wrapDeleteError,
  engineLifecycleSupportToSend,
  describeDBCluster,
  securityGroupsToSend,
  describeDBInstance,
  sendHttpEndpointChange,
  attachTags,
} from './rds/calls.js';
import { RDSProviderBase } from './rds/provider-base.js';
import { desiredAssociatedRoles, applyAssociatedRoles } from './rds/associated-roles.js';
import { automatedBackupResourceId, isAutomatedBackupsArn } from './rds/instance-pitr.js';
import {
  getDriftUnorderedPaths,
  getDriftUnknownPaths,
  canonicalizeDriftProperties,
  canonicalizeDriftPair,
  canonicalizeUnsettledProperties,
} from './rds/drift.js';
import {
  readUnsettled,
  readCurrentState,
  isSameResource,
  resourceIdentity,
  readDbResourceIdIfExists,
  readCurrentStateDBInstance,
  readCurrentStateDBCluster,
  importDBInstance,
  importDBCluster,
} from './rds/read-state.js';
import { rdsReadbackKeys } from './rds/readback-keys.js';
import { deadlineSleep } from '../../deployment/resource-deadline.js';

/**
 * AWS RDS Provider
 *
 * Implements AWS::RDS::DBSubnetGroup, AWS::RDS::DBCluster and AWS::RDS::DBInstance.
 *
 * WHY: RDS SDK calls are direct and avoid CC API polling overhead; DBCluster and
 * DBInstance creation can take time, so we poll with DescribeDB* until available.
 */
export class RDSProvider extends RDSProviderBase implements ResourceProvider {
  private rdsClient?: RDSClient;

  private createClient?: RDSClient;

  private ec2Client?: EC2Client;

  private readonly providerRegion: string | undefined;

  logger: ConsoleLogger = getLogger().child('RDSProvider');

  /**
   * What a `--remove-protection` flip did, per resource, across the outer
   * retry loop's re-entries (issue #2204; the mechanism is
   * `./deletion-protection-compensation.ts`).
   */
  readonly protectionFlips = new ProtectionFlipRegistry();

  /**
   * Issue #1160: empty. CloudFormation KEEPS most removed values (A/B on #5004,
   * #1160), so cdkd sends nothing; its few resets live in `update*`.
   */
  removalDefaults = new Map<string, ReadonlyMap<string, unknown>>();

  handledProperties = new Map<string, ReadonlySet<string>>([
    [
      'AWS::RDS::DBSubnetGroup',
      new Set(['DBSubnetGroupName', 'DBSubnetGroupDescription', 'SubnetIds', 'Tags']),
    ],
    [
      'AWS::RDS::DBCluster',
      new Set([
        'DBClusterIdentifier',
        'Engine',
        'EngineVersion',
        'MasterUsername',
        'MasterUserPassword',
        'DatabaseName',
        'Port',
        'VpcSecurityGroupIds',
        'DBSubnetGroupName',
        'StorageEncrypted',
        'KmsKeyId',
        'BackupRetentionPeriod',
        'DeletionProtection',
        'ServerlessV2ScalingConfiguration',
        'Tags',
        // #609: create and modify carry these (`PubliclyAccessible` create only). CFn
        // `MasterUserSecret` goes as `MasterUserSecretKmsKeyId`, `MonitoringInterval` as Number().
        'ManageMasterUserPassword',
        'MasterUserSecret',
        'MonitoringRoleArn',
        'MonitoringInterval',
        'EnableIAMDatabaseAuthentication',
        'PubliclyAccessible',
        // go-to-k/cdkd#2762: the parameter group, backup and maintenance
        // windows, snapshot tag copying and storage type. Each rides
        // CreateDBCluster and, when changed, ModifyDBCluster under the same
        // name (`clusterModifyBackfillMembers`).
        'DBClusterParameterGroupName',
        'PreferredBackupWindow',
        'PreferredMaintenanceWindow',
        'CopyTagsToSnapshot',
        'StorageType',
        // go-to-k/cdkd#5639: the list on CreateDBCluster, the
        // `CloudwatchLogsExportConfiguration` delta on ModifyDBCluster
        // (`logExportsDelta`).
        'EnableCloudwatchLogsExports',
        // go-to-k/cdkd#5639: ride CreateDBCluster and, when changed,
        // ModifyDBCluster (`clusterModifyScalarMembers`; the Performance
        // Insights trio is renamed on the wire). `EnableHttpEndpoint` rides
        // CreateDBCluster, and an update turns the Data API on or off with
        // EnableHttpEndpoint / DisableHttpEndpoint (`clusterHttpEndpointAction`).
        'AutoMinorVersionUpgrade',
        'NetworkType',
        'PerformanceInsightsEnabled',
        'PerformanceInsightsKmsKeyId',
        'PerformanceInsightsRetentionPeriod',
        'EnableHttpEndpoint',
        // go-to-k/cdkd#5639: ride CreateDBCluster and, when changed,
        // ModifyDBCluster under the same names (`clusterModifyScalarMembers`).
        'DatabaseInsightsMode',
        'EngineLifecycleSupport',
        'MasterUserAuthenticationType',
        // go-to-k/cdkd#5639: `BacktrackWindow` and `EnableLocalWriteForwarding`
        // ride CreateDBCluster and, when changed, ModifyDBCluster
        // (`clusterModifyScalarMembers`; a removed `EnableLocalWriteForwarding:
        // true` turns forwarding off). `ClusterScalabilityType` is create-only
        // and rides CreateDBCluster alone.
        'BacktrackWindow',
        'EnableLocalWriteForwarding',
        'ClusterScalabilityType',
        // go-to-k/cdkd#5639: AddRoleToDBCluster / RemoveRoleFromDBCluster once
        // the cluster is `available`, planned against the live list
        // (`applyAssociatedRoles`).
        'AssociatedRoles',
        // go-to-k/cdkd#5639: CreateDBCluster alone. `EngineMode` is create-only (a change
        // replaces). `AvailabilityZones` is schema-mutable, but ModifyDBCluster has no member
        // and CloudFormation's update sends none (`Translator.modifyDbClusterRequest`), so a
        // change or removal keeps the live zones. Neither is read back: no API changes them
        // after the create, and RDS reports an `EngineMode` on every cluster, which a record
        // that never declared one would read as a create-only removal.
        'EngineMode',
        'AvailabilityZones',
        // go-to-k/cdkd#5639: CreateDBCluster joins the named global cluster (as
        // its primary when it has no member yet). ModifyDBCluster has no member
        // for it; CloudFormation's update handler (`ImmutabilityHelper.
        // isGlobalClusterMutable`) detaches a removed one in place and fails an
        // add or change as immutable (`planGlobalClusterUpdate`).
        'GlobalClusterIdentifier',
        // go-to-k/cdkd#5639: Multi-AZ DB cluster members (`clusterModifyMultiAzMembers`),
        // and the instance group an upgrade applies (`clusterInstanceParameterGroupToSend`).
        'DBClusterInstanceClass',
        'AllocatedStorage',
        'Iops',
        'DBInstanceParameterGroupName',
        // go-to-k/cdkd#5984: create-only, CreateDBCluster alone; never read back. RDS
        // creates a writer with it, which the delete removes first (`./rds/express-writer.ts`).
        'WithExpressConfiguration',
        // go-to-k/cdkd#5639: create-only, a RestoreDBClusterToPointInTime or, for
        // `SnapshotIdentifier`, a RestoreDBClusterFromSnapshot (`./rds/cluster-restore.ts`).
        'SourceDBClusterIdentifier',
        'SourceDbClusterResourceId',
        'SnapshotIdentifier',
        'RestoreToTime',
        'RestoreType',
        'UseLatestRestorableTime',
        // go-to-k/cdkd#5639: `./rds/cluster-{create,update}.ts`; SourceRegion is never sent.
        'EnableGlobalWriteForwarding',
        'ReplicationSourceIdentifier',
        'SourceRegion',
        // go-to-k/cdkd#8475: CreateDBCluster, both restore calls and, when
        // either changed, ModifyDBCluster (`./rds/cluster-networking.ts`).
        'EnableVPCNetworking',
        'EnableInternetAccessGateway',
      ]),
    ],
    [
      'AWS::RDS::DBInstance',
      new Set([
        'DBInstanceIdentifier',
        'DBInstanceClass',
        'Engine',
        'DBClusterIdentifier',
        'DBSubnetGroupName',
        'PubliclyAccessible',
        'Tags',
        // #609 backfill. StorageEncrypted and MasterUsername are create-only (not
        // ModifyDBInstance members); the rest ride both calls. Renames: CFn `Port`
        // -> `DBPortNumber` on modify, `VPCSecurityGroups` -> `VpcSecurityGroupIds`.
        'AllocatedStorage',
        'DeletionProtection',
        'EngineVersion',
        'MasterUsername',
        'MasterUserPassword',
        'Port',
        'StorageEncrypted',
        'VPCSecurityGroups',
        // #609: `KmsKeyId` is create-only (not sent on update); the other 5 ride both calls
        // (`MasterUserSecret` as `MasterUserSecretKmsKeyId`, the monitoring values as numbers).
        'KmsKeyId',
        'MasterUserSecret',
        'ManageMasterUserPassword',
        'MonitoringRoleArn',
        'MonitoringInterval',
        'EnableIAMDatabaseAuthentication',
        // go-to-k/cdkd#2762: storage, backup, maintenance, option group,
        // certificate and Performance Insights settings. Each rides
        // CreateDBInstance and, when changed, ModifyDBInstance under the same
        // name (`instanceModifyBackfillMembers`).
        'BackupRetentionPeriod',
        'PreferredBackupWindow',
        'PreferredMaintenanceWindow',
        'StorageType',
        'MultiAZ',
        'MaxAllocatedStorage',
        'AutoMinorVersionUpgrade',
        'CopyTagsToSnapshot',
        'EnablePerformanceInsights',
        'PerformanceInsightsKMSKeyId',
        'PerformanceInsightsRetentionPeriod',
        'Iops',
        'StorageThroughput',
        'OptionGroupName',
        'CACertificateIdentifier',
        // go-to-k/cdkd#2762: CreateDBInstance and, when changed, ModifyDBInstance under the
        // same names; the last two are ModifyDBInstance-only flags RDS never reads back
        // (`instanceModifyBackfillMembers`).
        'NetworkType',
        'LicenseModel',
        'PromotionTier',
        'DatabaseInsightsMode',
        'DedicatedLogVolume',
        'AllowMajorVersionUpgrade',
        'CertificateRotationRestart',
        // go-to-k/cdkd#2762: CreateDBInstance / ModifyDBInstance; an update leaving it
        // `pending-reboot` reboots, as CloudFormation does (`rebootForPendingParameterGroup`).
        'DBParameterGroupName',
        // go-to-k/cdkd#5640: CreateDBInstance's list, ModifyDBInstance's delta (`logExportsDelta`).
        'EnableCloudwatchLogsExports',
        // cfn-verdict: rds-instance-az-change-provider (dated in scripts/cfn-verdicts.ts, #8006)
        // go-to-k/cdkd#5640: CreateDBInstance only. `DBName` is create-only; a changed
        // zone is refused as CloudFormation refuses it (`instanceAvailabilityZoneKept`).
        'DBName',
        'AvailabilityZone',
        // go-to-k/cdkd#5640: ride CreateDBInstance and, when changed,
        // ModifyDBInstance under the same names (`instanceModifyBackfillMembers`).
        'EngineLifecycleSupport',
        'MasterUserAuthenticationType',
        // go-to-k/cdkd#5640: attached / detached once `available` (`applyAssociatedRoles`).
        'AssociatedRoles',
        // go-to-k/cdkd#5640: `./rds/{read-replica,instance-restore,instance-pitr}.ts`.
        'SourceDBInstanceIdentifier',
        'SourceDBClusterIdentifier',
        'SourceRegion',
        'DBSnapshotIdentifier',
        'DBClusterSnapshotIdentifier',
        'RestoreTime',
        'UseLatestRestorableTime',
        'SourceDBInstanceAutomatedBackupsArn',
        'SourceDbiResourceId',
        // go-to-k/cdkd#5640: `instanceProcessorFeatureMembers`, `./rds/additional-storage-volumes.ts`.
        'ProcessorFeatures',
        'AdditionalStorageVolumes',
        'UseDefaultProcessorFeatures',
        // go-to-k/cdkd#5640: `backupReplicationPlan`, `applyBackupReplication` (`./rds/calls.ts`).
        'AutomaticBackupReplicationRegion',
        'AutomaticBackupReplicationKmsKeyId',
        'AutomaticBackupReplicationRetentionPeriod',
        // go-to-k/cdkd#5640: CreateDBInstance only; create-only, so a change replaces.
        'CharacterSetName',
        'NcharCharacterSetName',
        'Timezone',
      ]),
    ],
  ]);

  unhandledByDesign = new Map<string, ReadonlyMap<string, string>>([
    [
      'AWS::RDS::DBCluster',
      new Map<string, string>([
        [
          'DeleteAutomatedBackups',
          'delete-time flag, sent on the delete when the record carries it; kept unhandled so a template declaring it keeps its Cloud Control route. Final snapshots are governed by DeletionPolicy: Snapshot, which this flag does not control',
        ],
        [
          'ScalingConfiguration',
          'Aurora Serverless v1 only (EngineMode serverless), retired by AWS: no aurora-mysql or aurora-postgresql engine version supports the serverless engine mode (DescribeDBEngineVersions, us-east-1, 2026-11-06). Aurora Serverless v2 uses ServerlessV2ScalingConfiguration',
        ],
        [
          'DBSystemId',
          'reserved for future use, per the CloudFormation schema (cloudformation:DescribeType, us-east-1, 2026-11-07); no observable behaviour to wire. Kept unhandled so a template declaring it keeps its Cloud Control route',
        ],
        [
          'Domain',
          'joins the cluster to an AWS Directory Service for Microsoft Active Directory domain (Kerberos authentication); verifying it needs a provisioned directory, dedicated infrastructure the backfill campaign leaves out of scope by maintainer decision (go-to-k/cdkd#5639). Kept unhandled so a template declaring it keeps its Cloud Control route',
        ],
        [
          'DomainIAMRoleName',
          'the IAM role RDS uses to call AWS Directory Service for the Domain join; verifying it needs a provisioned directory, dedicated infrastructure the backfill campaign leaves out of scope by maintainer decision (go-to-k/cdkd#5639). Kept unhandled so a template declaring it keeps its Cloud Control route',
        ],
      ]),
    ],
    [
      'AWS::RDS::DBInstance',
      new Map<string, string>([
        [
          'DBSecurityGroups',
          'EC2-Classic-only feature retired by AWS (2022-08-15); new accounts cannot use this — use VPCSecurityGroups instead',
        ],
        [
          'ApplyImmediately',
          'cdkd always applies modifications immediately (rds:ModifyDBInstance.ApplyImmediately=true is hardcoded); users wanting maintenance-window deferral should run aws rds modify-db-instance directly',
        ],
        [
          'DeleteAutomatedBackups',
          'delete-time flag, sent on the delete when the record carries it; kept unhandled so a template declaring it keeps its Cloud Control route. Final snapshots are governed by DeletionPolicy: Snapshot, which this flag does not control',
        ],
        [
          'Domain',
          'joins the instance to an AWS Directory Service for Microsoft Active Directory domain (Kerberos authentication); verifying it needs a provisioned directory, dedicated infrastructure the backfill campaign leaves out of scope by maintainer decision (go-to-k/cdkd#5640). Kept unhandled so a template declaring it keeps its Cloud Control route',
        ],
        [
          'DomainIAMRoleName',
          'the IAM role RDS uses to call AWS Directory Service for the Domain join; verifying it needs a provisioned directory, dedicated infrastructure the backfill campaign leaves out of scope by maintainer decision (go-to-k/cdkd#5640). Kept unhandled so a template declaring it keeps its Cloud Control route',
        ],
        [
          'DomainAuthSecretArn',
          'the Secrets Manager secret holding the credentials that join the instance to a self-managed Active Directory domain; verifying it needs a reachable self-managed domain, dedicated infrastructure the backfill campaign leaves out of scope by maintainer decision (go-to-k/cdkd#5640). Kept unhandled so a template declaring it keeps its Cloud Control route',
        ],
        [
          'DomainDnsIps',
          'the DNS servers of the self-managed Active Directory domain the instance joins; verifying it needs a reachable self-managed domain, dedicated infrastructure the backfill campaign leaves out of scope by maintainer decision (go-to-k/cdkd#5640). Kept unhandled so a template declaring it keeps its Cloud Control route',
        ],
        [
          'DomainFqdn',
          'the fully qualified name of the self-managed Active Directory domain the instance joins; verifying it needs a reachable self-managed domain, dedicated infrastructure the backfill campaign leaves out of scope by maintainer decision (go-to-k/cdkd#5640). Kept unhandled so a template declaring it keeps its Cloud Control route',
        ],
        [
          'DomainOu',
          'the organizational unit the instance joins in a self-managed Active Directory domain; verifying it needs a reachable self-managed domain, dedicated infrastructure the backfill campaign leaves out of scope by maintainer decision (go-to-k/cdkd#5640). Kept unhandled so a template declaring it keeps its Cloud Control route',
        ],
        [
          'TdeCredentialArn',
          'the key store an Oracle instance uses for Transparent Data Encryption; verifying it needs an Oracle instance with an HSM key store, dedicated infrastructure the backfill campaign leaves out of scope by maintainer decision (go-to-k/cdkd#5640). Kept unhandled so a template declaring it keeps its Cloud Control route',
        ],
        [
          'TdeCredentialPassword',
          'the password of the TdeCredentialArn key store; verifying it needs an Oracle instance with an HSM key store, dedicated infrastructure the backfill campaign leaves out of scope by maintainer decision (go-to-k/cdkd#5640). Kept unhandled so a template declaring it keeps its Cloud Control route',
        ],
        [
          'ReplicaMode',
          'the mounted or open-read-only mode of an Oracle read replica; verifying it needs an Oracle Enterprise Edition (BYOL) source instance, dedicated infrastructure the backfill campaign leaves out of scope by maintainer decision (go-to-k/cdkd#5640). Kept unhandled so a template declaring it keeps its Cloud Control route',
        ],
        [
          'CustomIAMInstanceProfile',
          'the instance profile of an RDS Custom instance; verifying it needs an RDS Custom setup (a custom engine version and its IAM and network prerequisites), dedicated infrastructure the backfill campaign leaves out of scope by maintainer decision (go-to-k/cdkd#5640). Kept unhandled so a template declaring it keeps its Cloud Control route',
        ],
        [
          'DBSystemId',
          'the Oracle system identifier of an RDS Custom for Oracle instance; verifying it needs an RDS Custom setup, dedicated infrastructure the backfill campaign leaves out of scope by maintainer decision (go-to-k/cdkd#5640). Kept unhandled so a template declaring it keeps its Cloud Control route',
        ],
        [
          'BackupTarget',
          'where automated backups and manual snapshots are stored (the Region, an AWS Outposts rack, or a Dedicated Local Zone); verifying it needs RDS on Outposts or a Dedicated Local Zone, dedicated infrastructure the backfill campaign leaves out of scope by maintainer decision (go-to-k/cdkd#5640). Kept unhandled so a template declaring it keeps its Cloud Control route',
        ],
      ]),
    ],
  ]);

  /**
   * `region` pins the client instead of the ambient region: the Cloud Control
   * delete delegation (issue #3993) passes its OWN client's region, which is
   * the one its recorded-region pre-flight vetted.
   */
  constructor(options?: { region?: string }) {
    super();
    this.providerRegion = options?.region ?? ambientRegion();
  }

  getClient(): RDSClient {
    if (!this.rdsClient) {
      // Built together with the create client, so both capture the identity
      // active at this ONE call (issue #4639).
      this.rdsClient = new RDSClient({
        ...ambientClientDefaults(),
        ...(this.providerRegion ? { region: this.providerRegion } : {}),
      });
      this.createClient = withoutServerErrorRetries(
        new RDSClient({
          ...ambientClientDefaults(),
          ...(this.providerRegion ? { region: this.providerRegion } : {}),
        })
      );
    }
    return this.rdsClient;
  }

  /** Only a removed DBCluster `VpcSecurityGroupIds` reaches EC2 (issue #1160). */
  getEc2Client(): EC2Client {
    if (!this.ec2Client) {
      this.ec2Client = new EC2Client({
        ...ambientClientDefaults(),
        ...(this.providerRegion ? { region: this.providerRegion } : {}),
      });
    }
    return this.ec2Client;
  }

  /**
   * The client the creates (`CreateDBSubnetGroup` / `CreateDBCluster` /
   * `RestoreDBClusterToPointInTime` / `CreateDBInstance`) go through: SDK
   * retries on, except a 5xx (`withoutServerErrorRetries`, issue #4639). None
   * carries an idempotency token, so the SDK's replay of a 5xx that succeeded
   * would collide with what the first send made; the 5xx reaches the engine's
   * retry instead (`withRetry`, #3978), and nothing is adopted on a collision.
   */
  getCreateClient(): RDSClient {
    this.getClient();
    return this.createClient as RDSClient;
  }

  create(
    logicalId: string,
    resourceType: string,
    properties: Record<string, unknown>,
    context?: CreateContext
  ): Promise<ResourceCreateResult> {
    return create.call(this, logicalId, resourceType, properties, context);
  }
  /** `create()`'s pre-flight, run before a destroy-then-create replacement's delete (go-to-k/cdkd#7627). */
  refuseCreate(
    logicalId: string,
    resourceType: string,
    properties: Record<string, unknown>,
    context?: CreateContext
  ): void {
    return refuseCreate.call(this, logicalId, resourceType, properties, context);
  }
  update(
    logicalId: string,
    physicalId: string,
    resourceType: string,
    properties: Record<string, unknown>,
    previousProperties: Record<string, unknown>,
    context?: UpdateContext
  ): Promise<ResourceUpdateResult> {
    return update.call(
      this,
      logicalId,
      physicalId,
      resourceType,
      properties,
      previousProperties,
      context
    );
  }
  delete(
    logicalId: string,
    physicalId: string,
    resourceType: string,
    properties?: Record<string, unknown>,
    context?: DeleteContext
  ): Promise<void> {
    return deleteImpl.call(this, logicalId, physicalId, resourceType, properties, context);
  }
  createDBSubnetGroup(
    logicalId: string,
    resourceType: string,
    properties: Record<string, unknown>,
    mask: ((text: string) => string) | undefined
  ): Promise<ResourceCreateResult> {
    return createDBSubnetGroup.call(this, logicalId, resourceType, properties, mask);
  }
  updateDBSubnetGroup(
    logicalId: string,
    physicalId: string,
    resourceType: string,
    properties: Record<string, unknown>,
    previousProperties: Record<string, unknown>,
    mask: ((text: string) => string) | undefined
  ): Promise<ResourceUpdateResult> {
    return updateDBSubnetGroup.call(
      this,
      logicalId,
      physicalId,
      resourceType,
      properties,
      previousProperties,
      mask
    );
  }
  deleteDBSubnetGroup(
    logicalId: string,
    physicalId: string,
    resourceType: string,
    context?: DeleteContext
  ): Promise<void> {
    return deleteDBSubnetGroup.call(this, logicalId, physicalId, resourceType, context);
  }
  createDBCluster(
    logicalId: string,
    resourceType: string,
    properties: Record<string, unknown>,
    mask: ((text: string) => string) | undefined,
    replaying = false
  ): Promise<ResourceCreateResult> {
    return createDBCluster.call(this, logicalId, resourceType, properties, mask, replaying);
  }
  updateDBCluster(
    logicalId: string,
    physicalId: string,
    resourceType: string,
    properties: Record<string, unknown>,
    previousProperties: Record<string, unknown>,
    context?: UpdateContext
  ): Promise<ResourceUpdateResult> {
    return updateDBCluster.call(
      this,
      logicalId,
      physicalId,
      resourceType,
      properties,
      previousProperties,
      context
    );
  }
  deleteDBCluster(
    logicalId: string,
    physicalId: string,
    resourceType: string,
    properties: Record<string, unknown> | undefined,
    context?: DeleteContext
  ): Promise<void> {
    return deleteDBCluster.call(this, logicalId, physicalId, resourceType, properties, context);
  }
  deleteDBClusterOnce(
    logicalId: string,
    physicalId: string,
    resourceType: string,
    properties: Record<string, unknown> | undefined,
    context: DeleteContext | undefined,
    flip: ProtectionFlipRecord
  ): Promise<void> {
    return deleteDBClusterOnce.call(
      this,
      logicalId,
      physicalId,
      resourceType,
      properties,
      context,
      flip
    );
  }
  createDBInstance(
    logicalId: string,
    resourceType: string,
    properties: Record<string, unknown>,
    mask: ((text: string) => string) | undefined,
    replaying = false
  ): Promise<ResourceCreateResult> {
    return createDBInstance.call(this, logicalId, resourceType, properties, mask, replaying);
  }
  updateDBInstance(
    logicalId: string,
    physicalId: string,
    resourceType: string,
    properties: Record<string, unknown>,
    previousProperties: Record<string, unknown>,
    context?: UpdateContext
  ): Promise<ResourceUpdateResult> {
    return updateDBInstance.call(
      this,
      logicalId,
      physicalId,
      resourceType,
      properties,
      previousProperties,
      context
    );
  }
  deleteDBInstance(
    logicalId: string,
    physicalId: string,
    resourceType: string,
    properties?: Record<string, unknown>,
    context?: DeleteContext
  ): Promise<void> {
    return deleteDBInstance.call(this, logicalId, physicalId, resourceType, properties, context);
  }
  deleteDBInstanceOnce(
    logicalId: string,
    physicalId: string,
    resourceType: string,
    properties: Record<string, unknown> | undefined,
    context: DeleteContext | undefined,
    flip: ProtectionFlipRecord
  ): Promise<void> {
    return deleteDBInstanceOnce.call(
      this,
      logicalId,
      physicalId,
      resourceType,
      properties,
      context,
      flip
    );
  }
  applyTagDiff(
    arn: string,
    resourceType: string,
    logicalId: string,
    oldTagsRaw: unknown,
    newTagsRaw: unknown
  ): Promise<void> {
    return applyTagDiff.call(this, arn, resourceType, logicalId, oldTagsRaw, newTagsRaw);
  }
  partialClusterRetiring(dbClusterIdentifier: string): Promise<'gone' | 'deleting' | undefined> {
    return partialClusterRetiring.call(this, dbClusterIdentifier);
  }
  isNotFoundError(error: unknown, faultName: string): boolean {
    return isNotFoundError.call(this, error, faultName);
  }
  wrapCaughtError(
    mask: ((text: string) => string) | undefined,
    error: unknown,
    build: (text: string) => ProvisioningError
  ): ProvisioningError {
    return wrapCaughtError.call(this, mask, error, build);
  }
  wrapDeleteError(
    mask: ((text: string) => string) | undefined,
    error: unknown,
    build: (text: string) => ProvisioningError
  ): ProvisioningError {
    return wrapDeleteError.call(this, mask, error, build);
  }
  wrapGlobalClusterDetachError(
    error: unknown,
    mask: (text: string) => string,
    build: (text: string) => string
  ): GlobalClusterDetachError {
    return wrapGlobalClusterDetachError.call(this, error, mask, build);
  }
  detachFromGlobalCluster(
    logicalId: string,
    physicalId: string,
    globalClusterId: string,
    options: { beforeDelete: boolean; removeProtection: boolean },
    progress: DeleteProgress,
    mask: (text: string) => string
  ): Promise<boolean> {
    return detachFromGlobalCluster.call(
      this,
      logicalId,
      physicalId,
      globalClusterId,
      options,
      progress,
      mask
    );
  }
  engineLifecycleSupportToSend(
    kind: 'DB cluster' | 'DB instance',
    logicalId: string,
    physicalId: string,
    resourceType: string,
    properties: Record<string, unknown>,
    previousProperties: Record<string, unknown>,
    context: UpdateContext | undefined
  ): { readonly value: string | undefined; readonly warn: () => void } {
    return engineLifecycleSupportToSend.call(
      this,
      kind,
      logicalId,
      physicalId,
      resourceType,
      properties,
      previousProperties,
      context
    );
  }
  describeDBCluster(dbClusterIdentifier: string) {
    return describeDBCluster.call(this, dbClusterIdentifier);
  }
  securityGroupsToSend(
    target: 'DBCluster' | 'DBInstance',
    logicalId: string,
    physicalId: string,
    resourceType: string,
    properties: Record<string, unknown>,
    previousProperties: Record<string, unknown>,
    context: UpdateContext | undefined
  ): Promise<string[] | undefined> {
    return securityGroupsToSend.call(
      this,
      target,
      logicalId,
      physicalId,
      resourceType,
      properties,
      previousProperties,
      context
    );
  }
  describeDBInstance(dbInstanceIdentifier: string) {
    return describeDBInstance.call(this, dbInstanceIdentifier);
  }
  sendHttpEndpointChange(
    logicalId: string,
    physicalId: string,
    arn: string,
    enable: boolean
  ): Promise<void> {
    return sendHttpEndpointChange.call(this, logicalId, physicalId, arn, enable);
  }
  deleteAfterProtectionFlip(
    logicalId: string,
    physicalId: string,
    send: () => Promise<unknown>
  ): Promise<void> {
    return deleteAfterProtectionFlip.call(this, logicalId, physicalId, send);
  }
  deleteInstanceAfterProtectionFlip(
    logicalId: string,
    physicalId: string,
    send: () => Promise<unknown>
  ): Promise<void> {
    return deleteInstanceAfterProtectionFlip.call(this, logicalId, physicalId, send);
  }
  desiredAssociatedRoles(
    properties: Record<string, unknown>,
    resourceType: string,
    logicalId: string,
    physicalId: string | undefined,
    replayingCreate: false
  ): AssociatedRole[];
  desiredAssociatedRoles(
    properties: Record<string, unknown>,
    resourceType: string,
    logicalId: string,
    physicalId: string | undefined,
    replayingCreate: boolean
  ): AssociatedRole[] | 'skipped';
  desiredAssociatedRoles(
    properties: Record<string, unknown>,
    resourceType: string,
    logicalId: string,
    physicalId: string | undefined,
    replayingCreate: boolean
  ): AssociatedRole[] | 'skipped' {
    return desiredAssociatedRoles.call(
      this,
      properties,
      resourceType,
      logicalId,
      physicalId,
      replayingCreate
    );
  }
  applyAssociatedRoles(
    target: 'cluster' | 'instance',
    logicalId: string,
    physicalId: string,
    desired: readonly AssociatedRole[],
    previous: readonly AssociatedRole[],
    mask: ((text: string) => string) | undefined,
    marks: Pick<UpdateContext, 'markUnsettled' | 'markAttempted'> | undefined
  ): Promise<void> {
    return applyAssociatedRoles.call(
      this,
      target,
      logicalId,
      physicalId,
      desired,
      previous,
      mask,
      marks
    );
  }
  sleep(ms: number): Promise<void> {
    return deadlineSleep(ms);
  }

  import(input: ResourceImportInput): Promise<ResourceImportResult | null> {
    return importImpl.call(this, input);
  }
  getDriftUnorderedPaths(resourceType: string): string[] {
    return getDriftUnorderedPaths.call(this, resourceType);
  }
  getDriftUnknownPaths(resourceType: string, properties?: Record<string, unknown>): string[] {
    return getDriftUnknownPaths.call(this, resourceType, properties);
  }
  canonicalizeDriftProperties(
    resourceType: string,
    properties: Record<string, unknown>
  ): Record<string, unknown> {
    return canonicalizeDriftProperties.call(this, resourceType, properties);
  }
  canonicalizeDriftPair(
    resourceType: string,
    baseline: Record<string, unknown>,
    aws: Record<string, unknown>,
    properties?: Record<string, unknown>
  ): Promise<{ baseline: Record<string, unknown>; aws: Record<string, unknown> }> {
    return canonicalizeDriftPair.call(this, resourceType, baseline, aws, properties);
  }
  canonicalizeUnsettledProperties(
    resourceType: string,
    properties: Record<string, unknown>
  ): Record<string, unknown> {
    return canonicalizeUnsettledProperties.call(this, resourceType, properties);
  }
  readUnsettled(
    physicalId: string,
    logicalId: string,
    resourceType: string,
    names: ReadonlySet<string>,
    recordedProperties?: Record<string, unknown>,
    desiredProperties?: Record<string, unknown>,
    attemptedItems?: ReadonlyMap<string, ReadonlySet<string>>
  ): Promise<Record<string, unknown> | ResourceNotFound | undefined> {
    return readUnsettled.call(
      this,
      physicalId,
      logicalId,
      resourceType,
      names,
      recordedProperties,
      desiredProperties,
      attemptedItems
    );
  }
  /** go-to-k/cdkd#8234: the keys readCurrentState reports whenever set (see ResourceProvider.getDriftReadbackKeys). */
  getDriftReadbackKeys(resourceType: string): readonly string[] {
    return rdsReadbackKeys(resourceType);
  }
  readCurrentState(
    physicalId: string,
    _logicalId: string,
    resourceType: string
  ): Promise<Record<string, unknown> | ResourceNotFound | undefined> {
    return readCurrentState.call(this, physicalId, _logicalId, resourceType);
  }
  isSameResource(
    journaledPhysicalId: string,
    record: { physicalId: string },
    resourceType: string,
    context: { expectedRegion: string }
  ): Promise<ResourceIdentityVerdict> {
    return isSameResource.call(this, journaledPhysicalId, record, resourceType, context);
  }
  resourceIdentity(
    physicalId: string,
    resourceType: string,
    context: { expectedRegion: string }
  ): Promise<string | ResourceNotFound | undefined> {
    // go-to-k/cdkd#5640: an automated backups ARN answers with the instance it backs up.
    if (typeof physicalId === 'string' && isAutomatedBackupsArn(physicalId)) {
      return automatedBackupResourceId.call(this, physicalId, context.expectedRegion);
    }
    return resourceIdentity.call(this, physicalId, resourceType, context);
  }
  readDbResourceIdIfExists(
    resourceType: 'AWS::RDS::DBCluster' | 'AWS::RDS::DBInstance',
    identifier: string
  ): Promise<string | undefined> {
    return readDbResourceIdIfExists.call(this, resourceType, identifier);
  }
  readCurrentStateDBInstance(
    physicalId: string
  ): Promise<Record<string, unknown> | ResourceNotFound | undefined> {
    return readCurrentStateDBInstance.call(this, physicalId);
  }
  readCurrentStateDBCluster(
    physicalId: string
  ): Promise<Record<string, unknown> | ResourceNotFound | undefined> {
    return readCurrentStateDBCluster.call(this, physicalId);
  }
  readCurrentStateDBSubnetGroup(
    physicalId: string
  ): Promise<Record<string, unknown> | ResourceNotFound | undefined> {
    return readCurrentStateDBSubnetGroup.call(this, physicalId);
  }
  attachTags(result: Record<string, unknown>, arn: string): Promise<void> {
    return attachTags.call(this, result, arn);
  }
  importDBInstance(input: ResourceImportInput): Promise<ResourceImportResult | null> {
    return importDBInstance.call(this, input);
  }
  importDBCluster(input: ResourceImportInput): Promise<ResourceImportResult | null> {
    return importDBCluster.call(this, input);
  }
  importDBSubnetGroup(input: ResourceImportInput): Promise<ResourceImportResult | null> {
    return importDBSubnetGroup.call(this, input);
  }
}
