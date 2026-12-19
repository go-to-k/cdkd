import { canonicalizeRegion } from '../../utils/aws-partition.js';
import { ambientClientDefaults } from '../../utils/ambient-client-defaults.js';
import type { DeleteContext } from '../region-check.js';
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

/**
 * go-to-k/cdkd#7514 (recurrence of #5875): a WRITE-ONLY property that is a
 * parameter of the service's DELETE call. CloudFormation hands the delete
 * handler the resource model, write-only properties included; Cloud Control's
 * `DeleteResource` sends the identifier alone, so the handler never sees the
 * template's value and deletes with the service default.
 *
 * Every registry type whose committed write-only snapshot
 * (`write-only-snapshot.generated.ts`) holds a path whose last segment looks
 * like a delete option, or whose `@aws-cdk/aws-service-spec` documentation
 * mentions a delete or removal (go-to-k/cdkd#8241), has ONE row here, with its
 * verdict (`tests/unit/provisioning/cc-write-only-delete-parameters-7514.test.ts`
 * derives the candidates and fails on a missing row):
 *
 * - `forwarded`: the Cloud Control delete path sends it, through `forward`.
 * - `sdk-provider`: the type's SDK provider sends it, and every record of the
 *   type reaches that provider's delete (`note` says how). A delete routes
 *   with no template bag, so only a `cc-broken` sticky exemption or a Cloud
 *   Control delete hand-off gets a cc-api record there; an `sdk-coverage`
 *   exemption does not (go-to-k/cdkd#8640,
 *   `tests/unit/provisioning/write-only-delete-sdk-route-8640.test.ts`).
 * - `not-on-delete`: a create / update parameter that the delete does not read.
 * - `not-forwarded`: a value the delete reads that cdkd drops on the Cloud
 *   Control route (for some or all records, `note` says which), tracked in
 *   `issue`.
 */
export type WriteOnlyDeleteParameterVerdict =
  | { readonly kind: 'forwarded'; readonly forward: DirectDelete }
  | { readonly kind: 'sdk-provider'; readonly note: string }
  | { readonly kind: 'not-on-delete'; readonly note: string }
  | { readonly kind: 'not-forwarded'; readonly issue: number; readonly note: string };

/**
 * A delete this path sends to the service itself instead of `DeleteResource`,
 * because the record declares a write-only delete parameter.
 *
 * `applies` is pure (no I/O) and decides from the RECORDED properties (and
 * the delete's own context, go-to-k/cdkd#8667) alone, so a record that does not declare the parameter costs nothing and keeps the
 * Cloud Control delete exactly as before. `run` must resolve only once the
 * resource is gone (an asynchronous delete waits, and a wait that stops early
 * warns, as `waitForGoneAfterDelete` does), answer an already-gone resource
 * as success (the caller pins its client to the region the recorded-region
 * pre-flight vetted), and let every other service error propagate unchanged
 * to the caller's wrap. It answers `use-cloud-control` instead, having
 * deleted nothing, when a live read shows the parameter does not apply to
 * this resource after all (go-to-k/cdkd#7515's RDS replica row).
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
  }) => Promise<void | 'use-cloud-control'>;
}

/** The logger surface a {@link DirectDelete} writes its wait lines to. */
export type DirectDeleteLogger = { debug(message: string): void; warn(message: string): void };

/** A CloudFormation boolean the template declared `true` (`"true"` from a parameter). */
function declaredTrue(value: unknown): boolean {
  return value === true || (typeof value === 'string' && value.trim().toLowerCase() === 'true');
}

/**
 * `AWS::Athena::WorkGroup` `RecursiveDeleteOption`: without it, Athena refuses
 * to delete a workgroup holding named queries or prepared statements
 * (`WorkGroup ... is not empty`). The Cloud Control identifier is the
 * workgroup name. `DeleteWorkGroup` is synchronous, and answers success for a
 * workgroup that does not exist (measured), which is the already-gone case.
 * The client is loaded on demand: no command but this delete pays for it.
 */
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

/** go-to-k/cdkd#7547 (follow-up of #7515): the delete parameters still dropped on the Cloud Control route. */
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

/** One row per (type, write-only path joined with `/`). */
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
    // go-to-k/cdkd#8640: the type's 'sdk-coverage' exemption flips only with a
    // template bag, which no delete has, so a cc-api record is deleted here.
    type: 'AWS::ECR::Repository',
    path: 'EmptyOnDelete',
    verdict: { kind: 'forwarded', forward: ecrRepositoryEmptyOnDelete },
  },
  {
    // go-to-k/cdkd#8640: as the ECR row.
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
    // Every other DBInstance record reaching Cloud Control's delete is a
    // Delete-policy one RDSProvider takes (#3993), which sends the value.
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
    // Sent by the same delete as the name, which it needs.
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
    // go-to-k/cdkd#8241: reached by the documentation signal (its name says nothing).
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
  // go-to-k/cdkd#8241: reached by the documentation signal alone; each text
  // describes a create or update, never a parameter of the delete call.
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

/** The `forwarded` rows' direct deletes, per type: what the delete path consults. */
const FORWARDED_BY_TYPE: ReadonlyMap<string, readonly DirectDelete[]> = (() => {
  const byType = new Map<string, DirectDelete[]>();
  for (const row of WRITE_ONLY_DELETE_PARAMETERS) {
    if (row.verdict.kind !== 'forwarded') continue;
    byType.set(row.type, [...(byType.get(row.type) ?? []), row.verdict.forward]);
  }
  return byType;
})();

/**
 * The direct delete a Cloud Control-routed record needs because it declares a
 * forwarded write-only delete parameter, else `undefined` (the ordinary
 * `DeleteResource`). Pure: no AWS call either way.
 */
export function directDeleteForWriteOnlyParameter(
  resourceType: string,
  properties: Record<string, unknown> | undefined,
  context?: DeleteContext
): DirectDelete | undefined {
  return FORWARDED_BY_TYPE.get(resourceType)?.find((forward) =>
    forward.applies(properties, context)
  );
}

/**
 * The region a {@link DirectDelete} runs in: the Cloud Control client's, the
 * one the recorded-region pre-flight vetted. An unresolvable one is refused,
 * as `sdkDeleteDelegateInCcRegion` refuses it: a by-name delete elsewhere
 * would remove a same-named resource there, or answer success for nothing.
 */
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
