import { canonicalizeRegion } from '../../utils/aws-partition.js';
import { ambientClientDefaults } from '../../utils/ambient-client-defaults.js';
import type { DeleteContext } from '../region-check.js';
import type { MaskerFn } from '../masked-retry-logger.js';
import { markNonRetryable } from '../../deployment/retryable-errors.js';
import { ProvisioningError } from '../../utils/error-handler.js';
import {
  elastiCacheServerlessCacheFinalSnapshot,
  memoryDbClusterFinalSnapshot,
  redshiftServerlessNamespaceFinalSnapshot,
} from './write-only-delete-parameters/final-snapshot-deletes.js';
import { rdsDbInstanceKeepAutomatedBackups } from './write-only-delete-parameters/rds-automated-backups.js';
import {
  appConfigConfigurationProfileProtectionCheck,
  bedrockAgentSkipInUseCheck,
  codeBuildReportGroupDeleteReports,
  fsxOpenZfsVolumeDeleteOptions,
  eksAddonPreserveOnDelete,
  ecrRepositoryEmptyOnDelete,
  kmsKeyPendingWindow,
  kmsReplicaKeyPendingWindow,
  locationApiKeyForceDelete,
  bedrockAutomatedReasoningPolicyForceDelete,
  workspacesVolumeAssociationForceDisassociate,
  imageBuilderImageDeletionSettings,
} from './write-only-delete-parameters/force-deletes.js';
import { networkFirewallKeepNatGateways } from './write-only-delete-parameters/network-firewall.js';

export type WriteOnlyDeleteParameterVerdict =
  | { readonly kind: 'forwarded'; readonly forward: DirectDelete }
  | { readonly kind: 'sdk-provider'; readonly note: string }
  | { readonly kind: 'not-on-delete'; readonly note: string }
  | { readonly kind: 'not-forwarded'; readonly issue: number; readonly note: string };

/**
 * run resolves only once gone (already gone is success), or returns use-cloud-control having
 * deleted nothing.
 */
export interface DirectDelete {
  readonly applies: (
    properties: Record<string, unknown> | undefined,
    context?: DeleteContext
  ) => boolean;
  readonly run: (args: {
    region: string;
    physicalId: string;
    properties: Record<string, unknown> | undefined;
    logger: DirectDeleteLogger;
    mask: MaskerFn;
  }) => Promise<void | 'use-cloud-control'>;
}

export type DirectDeleteLogger = { debug(message: string): void; warn(message: string): void };

function declaredTrue(value: unknown): boolean {
  return value === true || (typeof value === 'string' && value.trim().toLowerCase() === 'true');
}

const athenaWorkGroupRecursiveDelete: DirectDelete = {
  applies: (properties) => declaredTrue(properties?.['RecursiveDeleteOption']),
  run: async ({ region, physicalId }) => {
    const { AthenaClient, DeleteWorkGroupCommand } = await import('@aws-sdk/client-athena');
    const client = new AthenaClient({ ...ambientClientDefaults(), region });
    try {
      await client.send(
        new DeleteWorkGroupCommand({ WorkGroup: physicalId, RecursiveDeleteOption: true })
      );
    } finally {
      client.destroy();
    }
  },
};

const NOT_FORWARDED_ISSUE = 7547;

const notForwarded = (type: string, path: string, note?: string): WriteOnlyDeleteParameterRow => ({
  type,
  path,
  verdict: {
    kind: 'not-forwarded',
    issue: NOT_FORWARDED_ISSUE,
    note: note ?? 'a parameter of the delete call, dropped by Cloud Control DeleteResource',
  },
});

const notOnDelete = (type: string, path: string, note?: string): WriteOnlyDeleteParameterRow => ({
  type,
  path,
  verdict: {
    kind: 'not-on-delete',
    note: note ?? 'a create / update parameter; the delete does not read it',
  },
});

const RDS_CLUSTER_NOTE =
  'RDSProvider sends it (rds/shared.ts); a Cloud Control record under a Delete policy is deleted ' +
  'by that provider (#3993), and one recording a non-string GlobalClusterIdentifier while ' +
  'declaring false reads its global cluster live and goes there too (#7547, rds-global-member.ts)';

export interface WriteOnlyDeleteParameterRow {
  readonly type: string;
  readonly path: string;
  readonly verdict: WriteOnlyDeleteParameterVerdict;
}

export const WRITE_ONLY_DELETE_PARAMETERS: readonly WriteOnlyDeleteParameterRow[] = [
  {
    type: 'AWS::Athena::WorkGroup',
    path: 'RecursiveDeleteOption',
    verdict: { kind: 'forwarded', forward: athenaWorkGroupRecursiveDelete },
  },
  {
    type: 'AWS::AppConfig::Environment',
    path: 'DeletionProtectionCheck',
    verdict: {
      kind: 'sdk-provider',
      note: 'AppConfigEnvironmentProvider sends it (#5875); STICKY_CC_MIGRATION_EXEMPT moves every cc-api record there',
    },
  },
  {
    type: 'AWS::ECR::Repository',
    path: 'EmptyOnDelete',
    verdict: { kind: 'forwarded', forward: ecrRepositoryEmptyOnDelete },
  },
  {
    type: 'AWS::KMS::Key',
    path: 'PendingWindowInDays',
    verdict: { kind: 'forwarded', forward: kmsKeyPendingWindow },
  },
  {
    type: 'AWS::RDS::DBCluster',
    path: 'DeleteAutomatedBackups',
    verdict: { kind: 'sdk-provider', note: RDS_CLUSTER_NOTE },
  },
  {
    type: 'AWS::RDS::DBInstance',
    path: 'DeleteAutomatedBackups',
    verdict: { kind: 'forwarded', forward: rdsDbInstanceKeepAutomatedBackups },
  },
  {
    type: 'AWS::ElastiCache::ServerlessCache',
    path: 'FinalSnapshotName',
    verdict: { kind: 'forwarded', forward: elastiCacheServerlessCacheFinalSnapshot },
  },
  {
    type: 'AWS::MemoryDB::Cluster',
    path: 'FinalSnapshotName',
    verdict: { kind: 'forwarded', forward: memoryDbClusterFinalSnapshot },
  },
  {
    type: 'AWS::RedshiftServerless::Namespace',
    path: 'FinalSnapshotName',
    verdict: { kind: 'forwarded', forward: redshiftServerlessNamespaceFinalSnapshot },
  },
  {
    type: 'AWS::RedshiftServerless::Namespace',
    path: 'FinalSnapshotRetentionPeriod',
    verdict: { kind: 'forwarded', forward: redshiftServerlessNamespaceFinalSnapshot },
  },
  {
    type: 'AWS::KMS::ReplicaKey',
    path: 'PendingWindowInDays',
    verdict: { kind: 'forwarded', forward: kmsReplicaKeyPendingWindow },
  },
  {
    type: 'AWS::WorkspacesInstances::VolumeAssociation',
    path: 'DisassociateMode',
    verdict: { kind: 'forwarded', forward: workspacesVolumeAssociationForceDisassociate },
  },
  {
    type: 'AWS::AppConfig::ConfigurationProfile',
    path: 'DeletionProtectionCheck',
    verdict: { kind: 'forwarded', forward: appConfigConfigurationProfileProtectionCheck },
  },
  {
    type: 'AWS::Bedrock::Agent',
    path: 'SkipResourceInUseCheckOnDelete',
    verdict: { kind: 'forwarded', forward: bedrockAgentSkipInUseCheck },
  },
  {
    type: 'AWS::Bedrock::AutomatedReasoningPolicy',
    path: 'ForceDelete',
    verdict: { kind: 'forwarded', forward: bedrockAutomatedReasoningPolicyForceDelete },
  },
  {
    type: 'AWS::CodeBuild::ReportGroup',
    path: 'DeleteReports',
    verdict: { kind: 'forwarded', forward: codeBuildReportGroupDeleteReports },
  },
  {
    type: 'AWS::EKS::Addon',
    path: 'PreserveOnDelete',
    verdict: { kind: 'forwarded', forward: eksAddonPreserveOnDelete },
  },
  notForwarded('AWS::FMS::Policy', 'DeleteAllPolicyResources'),
  {
    type: 'AWS::GameLift::GameServerGroup',
    path: 'DeleteOption',
    verdict: {
      kind: 'sdk-provider',
      note: 'GameLiftGameServerGroupProvider sends it (#7549); STICKY_CC_MIGRATION_EXEMPT (cc-broken) moves every cc-api record there',
    },
  },
  {
    type: 'AWS::FSx::Volume',
    path: 'OpenZFSConfiguration/Options',
    verdict: { kind: 'forwarded', forward: fsxOpenZfsVolumeDeleteOptions },
  },
  {
    type: 'AWS::ImageBuilder::Image',
    path: 'DeletionSettings',
    verdict: { kind: 'forwarded', forward: imageBuilderImageDeletionSettings },
  },
  {
    type: 'AWS::Location::APIKey',
    path: 'ForceDelete',
    verdict: { kind: 'forwarded', forward: locationApiKeyForceDelete },
  },
  {
    type: 'AWS::NetworkFirewall::Firewall',
    path: 'DeleteAssociatedNatGateways',
    verdict: { kind: 'forwarded', forward: networkFirewallKeepNatGateways },
  },
  notForwarded('AWS::ODB::OdbNetwork', 'DeleteAssociatedResources'),
  notForwarded('AWS::Redshift::EndpointAuthorization', 'Force'),
  notOnDelete(
    'AWS::Synthetics::Canary',
    'DeleteLambdaResourcesOnCanaryDeletion',
    'measured (#7515): the Cloud Control delete of a canary declaring it removes its Lambda function and layer already; CDK emits the stored ProvisionedResourceCleanup instead'
  ),
  notOnDelete('AWS::AppStream::Application', 'AttributesToDelete'),
  notOnDelete('AWS::AppStream::Fleet', 'AttributesToDelete'),
  notOnDelete('AWS::AppStream::Stack', 'AttributesToDelete'),
  notOnDelete('AWS::AppStream::Stack', 'DeleteStorageConnectors'),
  notOnDelete('AWS::AutoScaling::AutoScalingGroup', 'SkipZonalShiftValidation'),
  notOnDelete('AWS::Batch::JobDefinition', 'ResourceRetentionPolicy'),
  notOnDelete('AWS::Batch::JobDefinition', 'ResourceRetentionPolicy/SkipDeregisterOnUpdate'),
  notOnDelete(
    'AWS::Bedrock::Agent',
    'ActionGroups/*/SkipResourceInUseCheckOnDelete',
    'read when an update deletes the action group; the agent delete is its top-level row'
  ),
  notOnDelete('AWS::Cognito::UserPoolUser', 'ForceAliasCreation'),
  notOnDelete(
    'AWS::DSQL::Cluster',
    'Source',
    'the create-only cluster to copy from; DeleteCluster takes the identifier only'
  ),
  notOnDelete('AWS::EC2::CapacityReservationFleet', 'NoRemoveEndDate'),
  notOnDelete('AWS::EC2::CapacityReservationFleet', 'RemoveEndDate'),
  notOnDelete('AWS::EC2::TransitGatewayVpcAttachment', 'RemoveSubnetIds'),
  notOnDelete(
    'AWS::EC2::Volume',
    'MultiAvailabilityZoneConfiguration/ForceDetachStandby',
    'a ModifyVolume parameter (relocating the standby replica); DeleteVolume takes no such member'
  ),
  notOnDelete('AWS::ECS::Service', 'ForceNewDeployment'),
  notOnDelete('AWS::EFS::FileSystem', 'BypassPolicyLockoutSafetyCheck'),
  notOnDelete('AWS::EKS::Cluster', 'Force'),
  notOnDelete('AWS::EKS::Nodegroup', 'ForceUpdateEnabled'),
  notOnDelete('AWS::IAM::SAMLProvider', 'RemovePrivateKey'),
  notOnDelete('AWS::InternetMonitor::Monitor', 'ResourcesToRemove'),
  notOnDelete('AWS::IoT::CACertificate', 'RemoveAutoRegistration'),
  notOnDelete('AWS::KMS::Key', 'BypassPolicyLockoutSafetyCheck'),
  notOnDelete('AWS::Location::APIKey', 'ForceUpdate'),
  notOnDelete('AWS::MediaLive::SignalMap', 'ForceRediscovery'),
  notOnDelete('AWS::S3::Bucket', 'LifecycleConfiguration/Rules/*/ExpiredObjectDeleteMarker'),
  notOnDelete('AWS::SageMaker::Endpoint', 'ExcludeRetainedVariantProperties'),
  notOnDelete('AWS::SageMaker::Endpoint', 'RetainAllVariantProperties'),
  notOnDelete('AWS::SageMaker::Endpoint', 'RetainDeploymentConfig'),
  notOnDelete('AWS::Timestream::InfluxDBBackup', 'RetentionDays'),
  notOnDelete('AWS::XRay::ResourcePolicy', 'BypassPolicyLockoutCheck'),
  notOnDelete(
    'AWS::ACMPCA::CertificateAuthority',
    'ServiceAffiliation',
    'a create-only affiliation (#8865); DeleteCertificateAuthority takes the ARN and PermanentDeletionTimeInDays only, and the doc names Region replicas that block the delete'
  ),
  notOnDelete(
    'AWS::Cognito::ManagedLoginBranding',
    'ClientId',
    'the app client the style is assigned to at create; the doc mentions deleting the style'
  ),
  notOnDelete(
    'AWS::Backup::BackupVault',
    'LockConfiguration/ChangeableForDays',
    'a Vault Lock setting; the doc names DeleteBackupVaultLockConfiguration, not the vault delete'
  ),
  ...['Custom', 'Episodic', 'Semantic', 'Summary', 'UserPreference'].map((strategy) =>
    notOnDelete(
      'AWS::BedrockAgentCore::Memory',
      `MemoryStrategies/*/${strategy}MemoryStrategy/RecordExpirySpecification`,
      'a record expiry; the doc says an update derives its removal'
    )
  ),
  notOnDelete(
    'AWS::S3::Bucket',
    'LifecycleConfiguration/Rules/*/NoncurrentVersionExpirationInDays',
    'a lifecycle rule; the doc says expired versions are deleted, not the bucket'
  ),
  notOnDelete(
    'AWS::Cognito::UserPool',
    'EnabledMfas',
    'an MFA setting; the doc says how to remove it on update'
  ),
  notOnDelete(
    'AWS::DynamoDB::Table',
    'ImportSourceSpecification',
    'an import at create; the doc names DeletionProtectionEnabled'
  ),
  notOnDelete(
    'AWS::ECS::Service',
    'VolumeConfigurations',
    'a launch-time volume; the doc says how to remove it on update'
  ),
  notOnDelete(
    'AWS::ElastiCache::ReplicationGroup',
    'EngineVersion',
    'an engine version; the doc says a downgrade needs a delete and re-create'
  ),
  notOnDelete(
    'AWS::ElasticBeanstalk::Environment',
    'OptionSettings',
    'option settings; the doc covers options removed on update'
  ),
  notOnDelete(
    'AWS::IoTFleetWise::Campaign',
    'Action',
    'an update action (SUSPEND removes the campaign from vehicles, not the campaign)'
  ),
  notOnDelete(
    'AWS::Neptune::DBCluster',
    'SnapshotIdentifier',
    'a restore at create; the doc describes the replacement that deletes the old cluster'
  ),
  ...[
    'AWS::NetworkManager::ConnectAttachment',
    'AWS::NetworkManager::DirectConnectGatewayAttachment',
    'AWS::NetworkManager::SiteToSiteVpnAttachment',
    'AWS::NetworkManager::VpcAttachment',
  ].map((type) =>
    notOnDelete(
      type,
      'NatGatewayRules',
      'the rule set an update replaces; the doc covers rules it removes'
    )
  ),
  notOnDelete(
    'AWS::PaymentCryptography::Key',
    'ReplicationRegions',
    "Regions an update removes from the key's replication; the key delete takes no Region list"
  ),
  notOnDelete(
    'AWS::RDS::DBCluster',
    'ClusterScalabilityType',
    'a create-time mode; the doc says it forbids DeleteAutomatedBackups false, which has its own row'
  ),
  notOnDelete(
    'AWS::RDS::DBCluster',
    'SnapshotIdentifier',
    'a restore at create; the doc describes the replacement that deletes the old cluster'
  ),
  notOnDelete(
    'AWS::RDS::DBInstance',
    'DBSnapshotIdentifier',
    'a restore at create; the doc describes the replacement that deletes the old instance'
  ),
  notOnDelete(
    'AWS::RDS::DBInstance',
    'SourceDBInstanceIdentifier',
    'the read-replica source at create; the doc covers promotion on its removal and deletion policies'
  ),
  notOnDelete(
    'AWS::SecretsManager::RotationSchedule',
    'RotateImmediatelyOnUpdate',
    'an update-time rotation choice; the doc says the rotation test removes its AWSPENDING version'
  ),
];

const FORWARDED_BY_TYPE: ReadonlyMap<string, readonly DirectDelete[]> = (() => {
  const byType = new Map<string, DirectDelete[]>();
  for (const row of WRITE_ONLY_DELETE_PARAMETERS) {
    if (row.verdict.kind !== 'forwarded') continue;
    byType.set(row.type, [...(byType.get(row.type) ?? []), row.verdict.forward]);
  }
  return byType;
})();

export function directDeleteForWriteOnlyParameter(
  resourceType: string,
  properties: Record<string, unknown> | undefined,
  context?: DeleteContext
): DirectDelete | undefined {
  return FORWARDED_BY_TYPE.get(resourceType)?.find((forward) =>
    forward.applies(properties, context)
  );
}

/** Use the CC client's vetted region: a by-name delete elsewhere could hit a same-named resource. */
export async function directDeleteRegion(
  ccClient: { config: { region: () => Promise<string> } },
  resourceType: string,
  logicalId: string,
  physicalId: string
): Promise<string> {
  let region: string | undefined;
  try {
    region = canonicalizeRegion((await ccClient.config.region())?.trim());
  } catch {
    region = undefined;
  }
  if (region === undefined || region === '') {
    throw markNonRetryable(
      new ProvisioningError(
        `Refusing to delete ${logicalId} (${resourceType}, ${physicalId}): cdkd could not ` +
          `resolve the Cloud Control client's region, so it cannot show the delete ` +
          `would reach this resource. Re-run with --region set to the stack's region.`,
        resourceType,
        logicalId,
        physicalId
      )
    );
  }
  return region;
}
