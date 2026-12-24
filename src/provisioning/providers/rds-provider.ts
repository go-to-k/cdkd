import { RDSClient } from '@aws-sdk/client-rds';
import { EC2Client } from '@aws-sdk/client-ec2';
import { type ConsoleLogger, getLogger } from '../../utils/logger.js';
import { ProvisioningError } from '../../utils/error-handler.js';
import { type DeleteProgress } from '../delete-started.js';
import type { GlobalClusterDetachOptions } from '../recorded-identity-read.js';
import { type DeleteContext } from '../region-check.js';
import type {
  ResourceProvider,
  CreateContext,
  ResourceCreateResult,
  ResourceUpdateResult,
  ResourceImportInput,
  ResourceImportResult,
  ResourceIdentityVerdict,
  ReadCurrentStateContext,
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
  ownUpdateInTransition,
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

export class RDSProvider extends RDSProviderBase implements ResourceProvider {
  private rdsClient?: RDSClient;

  private createClient?: RDSClient;

  private ec2Client?: EC2Client;

  private readonly providerRegion: string | undefined;

  logger: ConsoleLogger = getLogger().child('RDSProvider');

  readonly protectionFlips = new ProtectionFlipRegistry();

  /**
   * Intentionally empty: CloudFormation keeps most removed values, so nothing is sent; the few
   * resets live in `update*`.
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
        'ManageMasterUserPassword',
        'MasterUserSecret',
        'MonitoringRoleArn',
        'MonitoringInterval',
        'EnableIAMDatabaseAuthentication',
        'PubliclyAccessible',
        'DBClusterParameterGroupName',
        'PreferredBackupWindow',
        'PreferredMaintenanceWindow',
        'CopyTagsToSnapshot',
        'StorageType',
        'EnableCloudwatchLogsExports',
        'AutoMinorVersionUpgrade',
        'NetworkType',
        'PerformanceInsightsEnabled',
        'PerformanceInsightsKmsKeyId',
        'PerformanceInsightsRetentionPeriod',
        'EnableHttpEndpoint',
        'DatabaseInsightsMode',
        'EngineLifecycleSupport',
        'MasterUserAuthenticationType',
        'BacktrackWindow',
        'EnableLocalWriteForwarding',
        'ClusterScalabilityType',
        'AssociatedRoles',
        // AvailabilityZones and EngineMode are not read back: RDS reports EngineMode on every
        // cluster, which would read as a create-only removal.
        'EngineMode',
        'AvailabilityZones',
        'GlobalClusterIdentifier',
        'DBClusterInstanceClass',
        'AllocatedStorage',
        'Iops',
        'DBInstanceParameterGroupName',
        'WithExpressConfiguration',
        'SourceDBClusterIdentifier',
        'SourceDbClusterResourceId',
        'SnapshotIdentifier',
        'RestoreToTime',
        'RestoreType',
        'UseLatestRestorableTime',
        'EnableGlobalWriteForwarding',
        'ReplicationSourceIdentifier',
        'SourceRegion',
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
        'AllocatedStorage',
        'DeletionProtection',
        'EngineVersion',
        'MasterUsername',
        'MasterUserPassword',
        'Port',
        'StorageEncrypted',
        'VPCSecurityGroups',
        'KmsKeyId',
        'MasterUserSecret',
        'ManageMasterUserPassword',
        'MonitoringRoleArn',
        'MonitoringInterval',
        'EnableIAMDatabaseAuthentication',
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
        'NetworkType',
        'LicenseModel',
        'PromotionTier',
        'DatabaseInsightsMode',
        'DedicatedLogVolume',
        'AllowMajorVersionUpgrade',
        'CertificateRotationRestart',
        'DBParameterGroupName',
        'EnableCloudwatchLogsExports',
        // cfn-verdict: rds-instance-az-change-provider (dated in scripts/cfn-verdicts.ts, #8006)
        'DBName',
        'AvailabilityZone',
        'EngineLifecycleSupport',
        'MasterUserAuthenticationType',
        'AssociatedRoles',
        'SourceDBInstanceIdentifier',
        'SourceDBClusterIdentifier',
        'SourceRegion',
        'DBSnapshotIdentifier',
        'DBClusterSnapshotIdentifier',
        'RestoreTime',
        'UseLatestRestorableTime',
        'SourceDBInstanceAutomatedBackupsArn',
        'SourceDbiResourceId',
        'ProcessorFeatures',
        'AdditionalStorageVolumes',
        'UseDefaultProcessorFeatures',
        'AutomaticBackupReplicationRegion',
        'AutomaticBackupReplicationKmsKeyId',
        'AutomaticBackupReplicationRetentionPeriod',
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

  constructor(options?: { region?: string }) {
    super();
    this.providerRegion = options?.region ?? ambientRegion();
  }

  getClient(): RDSClient {
    if (!this.rdsClient) {
      // Build both clients together so they capture the same active identity.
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
   * Creates carry no idempotency token, so the SDK must not replay a 5xx; it goes to the engine's
   * retry.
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
    options: GlobalClusterDetachOptions,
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
  getDriftReadbackKeys(resourceType: string): readonly string[] {
    return rdsReadbackKeys(resourceType);
  }
  readCurrentState(
    physicalId: string,
    _logicalId: string,
    resourceType: string,
    properties?: Record<string, unknown>,
    context?: ReadCurrentStateContext
  ): Promise<Record<string, unknown> | ResourceNotFound | undefined> {
    return readCurrentState.call(this, physicalId, _logicalId, resourceType, properties, context);
  }
  ownUpdateInTransition(
    physicalId: string,
    resourceType: string,
    names: ReadonlySet<string>
  ): Promise<ReadonlySet<string>> {
    return ownUpdateInTransition.call(this, physicalId, resourceType, names);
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
    physicalId: string,
    properties?: Record<string, unknown>,
    context?: ReadCurrentStateContext
  ): Promise<Record<string, unknown> | ResourceNotFound | undefined> {
    return readCurrentStateDBInstance.call(this, physicalId, properties, context);
  }
  readCurrentStateDBCluster(
    physicalId: string,
    properties?: Record<string, unknown>,
    context?: ReadCurrentStateContext
  ): Promise<Record<string, unknown> | ResourceNotFound | undefined> {
    return readCurrentStateDBCluster.call(this, physicalId, properties, context);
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
