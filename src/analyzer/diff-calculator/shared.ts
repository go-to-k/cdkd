import { isDeepStrictEqual } from 'node:util';
import type { PropertyChange, ResourceChange } from '../../types/state.js';
import type { ReplacementRulesRegistry, ReplacementSiblings } from '../replacement-rules.js';
import { isIntrinsicShaped } from '../../provisioning/create-only-properties.js';
import { SECRET_MASK } from '../../deployment/secret-redaction.js';
import { mentionsMask } from '../../deployment/secret-redaction/recorded-secrecy.js';
import { maskDeep, type MaskerFn } from '../../provisioning/masked-retry-logger.js';
import { CC_IN_PLACE_UPDATE_DERIVED_ATTRS } from './in-place-cc-derived-attrs.generated.js';
import { declaredIamPathMove } from '../../provisioning/providers/iam-user-group/shared.js';

export interface SyntheticCreateOnly {
  readonly whole: ReadonlySet<string>;
  readonly nested?: ReadonlyMap<string, ReadonlyArray<readonly string[]>>;
  readonly unconfirmable: ReadonlySet<string> | 'all';
}

export interface SyntheticReads {
  readonly value: unknown;
  readonly upstreams: readonly string[];
  readonly typeOf: (logicalId: string) => string | undefined;
  readonly isPublicParameter: (id: string) => boolean;
  /** Whether a leaf can move where the deploy, which sees only resolved values, can compare it. */
  readonly movesVisibly?: (leaf: unknown) => boolean;
  /** The recorded property, with `movesVisibly`: a leaf recorded masked is never compared. */
  readonly recorded?: unknown;
}

export type IntrinsicResolveFn = (value: unknown) => Promise<unknown>;

export const INTRINSIC_KEYS: ReadonlySet<string> = new Set([
  'Ref',
  'Fn::Sub',
  'Fn::GetAtt',
  'Fn::Join',
  'Fn::Select',
  'Fn::Split',
  'Fn::If',
  'Fn::ImportValue',
  'Fn::FindInMap',
  'Fn::Base64',
  'Fn::GetAZs',
  'Fn::Equals',
  'Fn::And',
  'Fn::Or',
  'Fn::Not',
]);

/**
 * Apply to BOTH sides (old records hold the wider bag), or create-only extras force replacement.
 * Must be pure and synchronous.
 */
export type CanonicalizePropertiesFn = (
  resourceType: string,
  properties: Record<string, unknown>
) => Record<string, unknown>;

export const HAND_IN_PLACE_UPDATE_DERIVED_ATTRS: Readonly<Record<string, ReadonlySet<string>>> =
  Object.freeze({
    'AWS::EC2::LaunchTemplate': new Set(['LatestVersionNumber', 'DefaultVersionNumber']),
    'AWS::EC2::Instance': new Set(['PublicIp', 'PublicDnsName', 'PrivateDnsName']),
    'AWS::BedrockAgentCore::Runtime': new Set(['AgentRuntimeVersion', 'LastUpdatedAt']),
  });

export const HAND_IN_PLACE_UPDATE_STATUS_ATTRS: Readonly<Record<string, ReadonlySet<string>>> =
  Object.freeze({
    'AWS::BackupExternal::Appliance': new Set(['ApplianceOperationMode']),
    'AWS::BackupExternal::ResourceProvider': new Set(['LastSyncStartedAt', 'LastSyncCompletedAt']),
    'AWS::BackupExternal::ResourceTarget': new Set(['LastSyncedAt']),
    'AWS::RDS::Integration': new Set([
      'Statistics',
      'Statistics.ReplicationLagMilliseconds',
      'Statistics.TablesDropped',
      'Statistics.TablesErrored',
      'Statistics.TablesReplicating',
    ]),
    'AWS::BedrockAgentCore::Browser': new Set(['Status']),
    'AWS::BedrockAgentCore::CodeInterpreter': new Set(['Status']),
    'AWS::BedrockAgentCore::Evaluator': new Set(['Status']),
    'AWS::BedrockAgentCore::Runtime': new Set(['Status', 'FailureReason']),
    'AWS::Connect::Instance': new Set(['InstanceStatus']),
    'AWS::EC2::Instance': new Set(['State']),
    'AWS::Kinesis::StreamConsumer': new Set(['ConsumerStatus']),
    'AWS::Lambda::MicrovmImage': new Set(['State']),
    'AWS::Lambda::NetworkConnector': new Set(['State']),
    'AWS::Lambda::WebFunctionEndpoint': new Set([
      'State',
      'StateReason',
      'UpdateStatus',
      'UpdateStatusReason',
    ]),
    'AWS::Lambda::WebFunctionRevision': new Set(['State', 'StateReason']),
    'AWS::Logs::DeliverySource': new Set(['Status', 'StatusReason']),
    'AWS::Pipes::Pipe': new Set(['StateReason']),
    // Keep DBInstanceStatus / PercentProgress / StorageOperation* out: a reader re-resolved
    // mid-modification would be refused.
    'AWS::RDS::DBInstance': new Set(['StatusInfos']),
  });

export const HAND_IN_PLACE_UPDATE_REVISION_ATTRS: Readonly<Record<string, ReadonlySet<string>>> =
  Object.freeze({
    'AWS::Batch::JobDefinition': new Set(['JobDefinitionArn']),
  });

export function refMovedByInPlaceUpdate(type: string): boolean {
  return Object.hasOwn(HAND_IN_PLACE_UPDATE_REVISION_ATTRS, type);
}

export const IN_PLACE_UPDATE_DERIVED_ATTRS: Readonly<Record<string, ReadonlySet<string>>> =
  Object.freeze(
    Object.fromEntries(
      [
        ...new Set([
          ...Object.keys(HAND_IN_PLACE_UPDATE_DERIVED_ATTRS),
          ...Object.keys(HAND_IN_PLACE_UPDATE_STATUS_ATTRS),
          ...Object.keys(HAND_IN_PLACE_UPDATE_REVISION_ATTRS),
          ...Object.keys(CC_IN_PLACE_UPDATE_DERIVED_ATTRS),
        ]),
      ].map((type) => [
        type,
        new Set([
          ...(HAND_IN_PLACE_UPDATE_DERIVED_ATTRS[type] ?? []),
          ...(HAND_IN_PLACE_UPDATE_STATUS_ATTRS[type] ?? []),
          ...(HAND_IN_PLACE_UPDATE_REVISION_ATTRS[type] ?? []),
          ...(CC_IN_PLACE_UPDATE_DERIVED_ATTRS[type] ?? []),
        ]),
      ])
    )
  );

/** Must match the provider's `BUILD_AFFECTING_CFN_KEYS`. */
const MICROVM_IMAGE_BUILD_KEYS = new Set([
  'BaseImageArn',
  'BaseImageVersion',
  'BuildRoleArn',
  'Description',
  'CodeArtifact',
  'Logging',
  'EgressNetworkConnectors',
  'CpuConfigurations',
  'Resources',
  'AdditionalOsCapabilities',
  'Hooks',
  'EnvironmentVariables',
  'KmsKeyIdentifier',
]);

/**
 * `DefinitionSubstitutions` / `DefinitionS3Location` also mint a revision: cdkd renders them into
 * the definition it sends.
 */
const STATE_MACHINE_REVISION_KEYS = new Set([
  'Definition',
  'DefinitionString',
  'DefinitionS3Location',
  'DefinitionSubstitutions',
  'RoleArn',
  'LoggingConfiguration',
  'TracingConfiguration',
  'EncryptionConfiguration',
]);

const PRODUCT_ARTIFACT_KEYS = new Set([
  'ProvisioningArtifactParameters',
  'ReplaceProvisioningArtifacts',
  'SourceConnection',
]);

const DLM_CROSS_REGION_COPY_KEYS = new Set(['PolicyDetails', 'CrossRegionCopyConfiguration']);
const IDENTITY_STORE_KEYS = new Set(['IdentityCenterInstanceArn', 'ContextProvider']);

/**
 * Keep apart from the any-edit derived table: the export guard would refuse cross-stack exports on
 * unrelated updates.
 */
export const IN_PLACE_UPDATE_ATTRS_MOVED_BY: Readonly<
  Record<string, Readonly<Record<string, ReadonlySet<string>>>>
> = Object.freeze({
  'AWS::ServiceCatalog::CloudFormationProduct': Object.freeze({
    ProvisioningArtifactIds: PRODUCT_ARTIFACT_KEYS,
    ProvisioningArtifactNames: new Set(['ProvisioningArtifactParameters', 'SourceConnection']),
    ProductName: new Set(['Name']),
  }),
  'AWS::RDS::DBCluster': Object.freeze({
    'MasterUserSecret.SecretArn': new Set(['ManageMasterUserPassword']),
    StorageThroughput: new Set(['StorageType', 'Iops', 'AllocatedStorage']),
    Endpoint: new Set(['Port']),
    'Endpoint.Port': new Set(['Port']),
  }),
  'AWS::RDS::DBInstance': Object.freeze({
    'MasterUserSecret.SecretArn': new Set(['ManageMasterUserPassword']),
    Endpoint: new Set(['Port']),
    'Endpoint.Port': new Set(['Port']),
    ListenerEndpoint: new Set(['Port']),
    'ListenerEndpoint.Port': new Set(['Port']),
    CertificateDetails: new Set(['CACertificateIdentifier']),
    'CertificateDetails.CAIdentifier': new Set(['CACertificateIdentifier']),
    'CertificateDetails.ValidTill': new Set(['CACertificateIdentifier']),
    SecondaryAvailabilityZone: new Set(['MultiAZ']),
  }),
  'AWS::CodeStarConnections::SyncConfiguration': Object.freeze({
    OwnerId: new Set(['RepositoryLinkId']),
    RepositoryName: new Set(['RepositoryLinkId']),
    ProviderType: new Set(['RepositoryLinkId']),
  }),
  'AWS::DataSync::LocationFSxWindows': Object.freeze({ LocationUri: new Set(['Subdirectory']) }),
  'AWS::DataSync::LocationS3': Object.freeze({ LocationUri: new Set(['Subdirectory']) }),
  'AWS::DataSync::LocationEFS': Object.freeze({ LocationUri: new Set(['Subdirectory']) }),
  'AWS::DataSync::LocationFSxLustre': Object.freeze({ LocationUri: new Set(['Subdirectory']) }),
  'AWS::DataSync::LocationFSxOpenZFS': Object.freeze({ LocationUri: new Set(['Subdirectory']) }),
  'AWS::DataSync::LocationFSxONTAP': Object.freeze({
    LocationUri: new Set(['Subdirectory', 'Protocol']),
  }),
  'AWS::DataSync::LocationNFS': Object.freeze({
    LocationUri: new Set(['Subdirectory', 'ServerHostname']),
  }),
  'AWS::DataSync::LocationSMB': Object.freeze({
    LocationUri: new Set(['Subdirectory', 'ServerHostname']),
  }),
  'AWS::DataSync::LocationHDFS': Object.freeze({
    LocationUri: new Set(['Subdirectory', 'NameNodes']),
  }),
  'AWS::DataSync::LocationObjectStorage': Object.freeze({
    LocationUri: new Set(['Subdirectory', 'ServerHostname']),
  }),
  'AWS::DataSync::LocationAzureBlob': Object.freeze({ LocationUri: new Set(['Subdirectory']) }),
  'AWS::Deadline::Monitor': Object.freeze({ Url: new Set(['Subdomain']) }),
  'AWS::EC2::GatewayRouteTableAssociation': Object.freeze({
    AssociationId: new Set(['RouteTableId']),
  }),
  'AWS::EC2::TransitGatewayMeteringPolicy': Object.freeze({
    UpdateEffectiveAt: new Set(['MiddleboxAttachmentIds']),
  }),
  'AWS::FraudDetector::Detector': Object.freeze({
    DetectorVersionId: new Set([
      'AssociatedModels',
      'Description',
      'DetectorVersionStatus',
      'RuleExecutionMode',
      'Rules',
    ]),
    LastUpdatedTime: new Set([
      'AssociatedModels',
      'Description',
      'DetectorVersionStatus',
      'RuleExecutionMode',
      'Rules',
      'Tags',
    ]),
    'EventType.LastUpdatedTime': new Set(['EventType']),
  }),
  'AWS::EC2::VPCEndpoint': Object.freeze({
    NetworkInterfaceIds: new Set(['SubnetIds']),
    DnsEntries: new Set(['SubnetIds', 'PrivateDnsEnabled', 'DnsOptions', 'IpAddressType']),
  }),
  'AWS::DynamoDB::Table': Object.freeze({
    StreamArn: new Set(['StreamSpecification']),
  }),
  'AWS::DynamoDB::GlobalTable': Object.freeze({
    StreamArn: new Set(['StreamSpecification']),
  }),
  'AWS::BedrockAgentCore::Evaluator': Object.freeze({
    EvaluatorType: new Set(['EvaluatorConfig']),
    Provider: new Set(['EvaluatorConfig']),
    UpdatedAt: new Set(['Description', 'EvaluatorConfig', 'Level', 'KmsKeyArn']),
  }),
  'AWS::CloudFormation::WaitCondition': Object.freeze({
    Data: new Set(['Handle', 'Count', 'Timeout']),
  }),
  'AWS::CloudTrail::Trail': Object.freeze({
    SnsTopicArn: new Set(['SnsTopicName']),
  }),
  'AWS::CodeCommit::Repository': Object.freeze({
    Arn: new Set(['RepositoryName']),
    Name: new Set(['RepositoryName']),
    CloneUrlHttp: new Set(['RepositoryName']),
    CloneUrlSsh: new Set(['RepositoryName']),
  }),
  'AWS::DocDB::DBCluster': Object.freeze({
    ServerlessV2PlatformVersion: new Set(['EngineVersion']),
    PortAsString: new Set(['Port']),
  }),
  'AWS::EC2::Subnet': Object.freeze({
    Ipv6CidrBlocks: new Set(['Ipv6CidrBlock']),
  }),
  'AWS::EC2::VPCGatewayAttachment': Object.freeze({
    AttachmentType: new Set(['InternetGatewayId', 'VpnGatewayId']),
  }),
  'AWS::FSx::FileSystem': Object.freeze({
    OntapInterclusterIpAddresses: new Set(['OntapConfiguration']),
  }),
  'AWS::IAM::Group': Object.freeze({ Arn: new Set(['Path']) }),
  'AWS::IAM::User': Object.freeze({ Arn: new Set(['Path']) }),
  'AWS::IAM::ManagedPolicy': Object.freeze({
    DefaultVersionId: new Set(['PolicyDocument']),
    UpdateDate: new Set(['PolicyDocument']),
    AttachmentCount: new Set(['Roles', 'Users', 'Groups']),
  }),
  'AWS::Kinesis::Stream': Object.freeze({
    WarmThroughputObject: new Set(['WarmThroughputMiBps', 'StreamModeDetails']),
  }),
  'AWS::Lambda::Function': Object.freeze({
    SnapStartResponse: new Set(['SnapStart']),
    'SnapStartResponse.ApplyOn': new Set(['SnapStart']),
    'SnapStartResponse.OptimizationStatus': new Set(['SnapStart']),
  }),
  'AWS::Lambda::MicrovmImage': Object.freeze({
    LatestActiveImageVersion: MICROVM_IMAGE_BUILD_KEYS,
    LatestFailedImageVersion: MICROVM_IMAGE_BUILD_KEYS,
    UpdatedAt: MICROVM_IMAGE_BUILD_KEYS,
  }),
  'AWS::Lambda::WebFunctionEndpoint': Object.freeze({
    UpdatedAt: new Set([
      'Description',
      'AuthType',
      'RevisionWeights',
      'ScalingConfig',
      'ThrottleConfig',
    ]),
  }),
  'AWS::Lambda::NetworkConnector': Object.freeze({
    LatestVersion: new Set(['Configuration', 'OperatorRole']),
    LatestVersionArn: new Set(['Configuration', 'OperatorRole']),
  }),
  'AWS::Logs::DeliverySource': Object.freeze({
    ResourceArns: new Set(['ResourceArn']),
    Service: new Set(['ResourceArn']),
  }),
  'AWS::Neptune::DBCluster': Object.freeze({
    Port: new Set(['DBPort']),
  }),
  'AWS::Pipes::Pipe': Object.freeze({
    CurrentState: new Set(['DesiredState']),
    LastModifiedTime: new Set([
      'Description',
      'DesiredState',
      'Enrichment',
      'EnrichmentParameters',
      'KmsKeyIdentifier',
      'LogConfiguration',
      'RoleArn',
      'SourceParameters',
      'Target',
      'TargetParameters',
    ]),
  }),
  'AWS::Route53::HostedZone': Object.freeze({
    'HostedZoneFeatures.ChangeHistory': new Set(['HostedZoneFeatures']),
  }),
  'AWS::S3::Bucket': Object.freeze({
    'MetadataTableConfiguration.S3TablesDestination.TableArn': new Set([
      'MetadataTableConfiguration',
    ]),
    'MetadataTableConfiguration.S3TablesDestination.TableNamespace': new Set([
      'MetadataTableConfiguration',
    ]),
    'MetadataConfiguration.Destination': new Set(['MetadataConfiguration']),
    'MetadataConfiguration.JournalTableConfiguration.TableName': new Set(['MetadataConfiguration']),
    'MetadataConfiguration.JournalTableConfiguration.TableArn': new Set(['MetadataConfiguration']),
    'MetadataConfiguration.InventoryTableConfiguration.TableName': new Set([
      'MetadataConfiguration',
    ]),
    'MetadataConfiguration.InventoryTableConfiguration.TableArn': new Set([
      'MetadataConfiguration',
    ]),
    'MetadataConfiguration.AnnotationTableConfiguration.TableName': new Set([
      'MetadataConfiguration',
    ]),
    'MetadataConfiguration.AnnotationTableConfiguration.TableArn': new Set([
      'MetadataConfiguration',
    ]),
  }),
  'AWS::StepFunctions::StateMachine': Object.freeze({
    StateMachineRevisionId: STATE_MACHINE_REVISION_KEYS,
  }),
  'AWS::WAFv2::WebACL': Object.freeze({
    Capacity: new Set(['Rules']),
  }),
  'AWS::DLM::LifecyclePolicy': Object.freeze({
    'PolicyDetails.CrossRegionCopyConfiguration': DLM_CROSS_REGION_COPY_KEYS,
    'PolicyDetails.CrossRegionCopyConfiguration.CopyInterval': DLM_CROSS_REGION_COPY_KEYS,
    'PolicyDetails.CrossRegionCopyConfiguration.CopyInterval.Interval': DLM_CROSS_REGION_COPY_KEYS,
    'PolicyDetails.CrossRegionCopyConfiguration.CopyInterval.IntervalUnit':
      DLM_CROSS_REGION_COPY_KEYS,
    'PolicyDetails.CrossRegionCopyConfiguration.Destinations': DLM_CROSS_REGION_COPY_KEYS,
  }),
  'AWS::IAM::OIDCProvider': Object.freeze({ IdentityStoreArn: IDENTITY_STORE_KEYS }),
  'AWS::IAM::SAMLProvider': Object.freeze({ IdentityStoreArn: IDENTITY_STORE_KEYS }),
  'AWS::RolesAnywhere::CRL': Object.freeze({ AliasArn: new Set(['AliasName']) }),
  'AWS::RolesAnywhere::Profile': Object.freeze({ AliasArn: new Set(['AliasName']) }),
  'AWS::RolesAnywhere::TrustAnchor': Object.freeze({ AliasArn: new Set(['AliasName']) }),
});

function streamViewTypeOf(spec: unknown): string | null | undefined {
  if (spec === undefined || spec === null) return null;
  if (typeof spec !== 'object' || Array.isArray(spec)) return undefined;
  const viewType = (spec as Record<string, unknown>)['StreamViewType'];
  return typeof viewType === 'string' ? viewType : undefined;
}

function streamSpecificationMovesStreamArn(oldValue: unknown, newValue: unknown): boolean {
  const before = streamViewTypeOf(oldValue);
  const after = streamViewTypeOf(newValue);
  if (before === undefined || after === undefined) return true;
  return before !== after;
}

function principalListLengthMoves(oldValue: unknown, newValue: unknown): boolean {
  const length = (v: unknown): number | undefined =>
    v === undefined || v === null ? 0 : Array.isArray(v) ? v.length : undefined;
  const before = length(oldValue);
  const after = length(newValue);
  return before === undefined || after === undefined || before !== after;
}

function bagOf(value: unknown): Record<string, unknown> | null | undefined {
  if (value === undefined || value === null) return null;
  return typeof value === 'object' && !Array.isArray(value) && !isIntrinsicShaped(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function ontapHaPairsChange(oldValue: unknown, newValue: unknown): boolean {
  const before = bagOf(oldValue);
  const after = bagOf(newValue);
  if (after === undefined) return true;
  // A removed `HAPairs` moves nothing: the provider leaves removed fields in place.
  const desired = after?.['HAPairs'];
  if (desired === undefined) return false;
  if (!before) return true;
  const previous = before['HAPairs'] ?? 1;
  const count = (value: unknown) =>
    typeof value === 'number' || typeof value === 'string' ? Number(value) : NaN;
  return count(previous) !== count(desired);
}

function bagAddedOrRemoved(oldValue: unknown, newValue: unknown): boolean {
  const before = bagOf(oldValue);
  const after = bagOf(newValue);
  if (before === undefined || after === undefined) return true;
  return (before === null) !== (after === null);
}

function metadataTableStateFlips(
  member: string
): (oldValue: unknown, newValue: unknown) => boolean {
  const stateOf = (bag: Record<string, unknown>): unknown => {
    const table = bagOf(bag[member]);
    if (table === undefined) return undefined;
    return table === null ? 'DISABLED' : (table['ConfigurationState'] ?? 'DISABLED');
  };
  return (oldValue, newValue) => {
    if (bagAddedOrRemoved(oldValue, newValue)) return true;
    const beforeBag = bagOf(oldValue);
    const afterBag = bagOf(newValue);
    if (beforeBag === null && afterBag === null) return false;
    const before = stateOf(beforeBag!);
    const after = stateOf(afterBag!);
    if (typeof before !== 'string' || typeof after !== 'string') return true;
    return before !== after;
  };
}

const INVENTORY_TABLE_STATE_FLIPS = metadataTableStateFlips('InventoryTableConfiguration');
const ANNOTATION_TABLE_STATE_FLIPS = metadataTableStateFlips('AnnotationTableConfiguration');

/**
 * A removed `Path` keeps the live one (as in CloudFormation), so only a declared desired path
 * moves the ARN.
 */
function declaredIamPathMovesArn(
  oldValue: unknown,
  newValue: unknown,
  recordedAttributes?: Readonly<Record<string, unknown>>
): boolean {
  const next = declaredIamPathMove(oldValue, newValue);
  if (next === undefined) return false;
  if (oldValue != null) return true;
  const recordedPath = iamPathOfArn(recordedAttributes?.['Arn']);
  return recordedPath === undefined || recordedPath !== next;
}

export function iamPathOfArn(arn: unknown): string | undefined {
  // A partly masked ARN can read as a shorter path.
  if (typeof arn !== 'string' || mentionsMask(arn)) return undefined;
  const parts = arn.split(':');
  if (parts.length < 6 || parts[0] !== 'arn' || parts[2] !== 'iam') return undefined;
  const resource = parts.slice(5).join(':');
  const slash = resource.indexOf('/');
  if (slash < 0) return undefined;
  const kind = resource.slice(0, slash);
  if (kind !== 'user' && kind !== 'group') return undefined;
  const rest = resource.slice(slash);
  const last = rest.lastIndexOf('/');
  if (last === rest.length - 1) return undefined;
  return rest.slice(0, last + 1);
}

type ValuesOf = (prop: string) => { oldValue: unknown; newValue: unknown } | undefined;

/** A product's artifacts as AWS tells them apart, or undefined when one is not known. */
function artifacts(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const out = value.map((entry) => {
    const bag = bagOf(entry);
    // AWS names an unnamed artifact itself.
    if (!bag || typeof bag['Name'] !== 'string' || containsIntrinsic(bag)) return undefined;
    return JSON.stringify([bag['Name'], bag['Info']]);
  });
  return out.includes(undefined) ? undefined : (out as string[]);
}

/** AWS matches a product's artifacts by name and template, so an edited description keeps the id. */
function artifactsMove(oldValue: unknown, newValue: unknown): boolean {
  const [before, after] = [oldValue, newValue].map((v) => artifacts(v));
  return before === undefined || after === undefined || !isDeepStrictEqual(before, after);
}

/** A reader can take one entry, so an artifact that stays leaves its move open. */
function noArtifactStays(valuesOf: ValuesOf): boolean {
  const values = valuesOf('ProvisioningArtifactParameters');
  const [before, after] = [values?.oldValue, values?.newValue].map((v) => artifacts(v));
  return (
    before !== undefined && after !== undefined && !before.some((entry) => after.includes(entry))
  );
}

/**
 * Attributes whose tests say when they may move, each with what makes it certain; short of that
 * only the read after the update tells.
 */
export const MOVES_JUDGED_AFTER_UPDATE: Readonly<
  Record<string, Readonly<Record<string, (valuesOf: ValuesOf) => boolean>>>
> = Object.freeze({
  'AWS::ServiceCatalog::CloudFormationProduct': Object.freeze({
    ProvisioningArtifactIds: (valuesOf: ValuesOf) =>
      /^true$/i.test(String(valuesOf('ReplaceProvisioningArtifacts')?.newValue)) ||
      noArtifactStays(valuesOf),
    // A reader can take a part of a name that stays, and an old name breaks nothing.
    ProvisioningArtifactNames: () => false,
  }),
  // An edit can leave the one setting a reader takes, so none is certain to move.
  'AWS::DLM::LifecyclePolicy': Object.freeze({
    'PolicyDetails.CrossRegionCopyConfiguration': () => false,
    'PolicyDetails.CrossRegionCopyConfiguration.CopyInterval': () => false,
    'PolicyDetails.CrossRegionCopyConfiguration.CopyInterval.Interval': () => false,
    'PolicyDetails.CrossRegionCopyConfiguration.CopyInterval.IntervalUnit': () => false,
    'PolicyDetails.CrossRegionCopyConfiguration.Destinations': () => false,
  }),
});

/** A removed or `false` flag keeps the ids; only a value known to be false proves it. */
function turnedOn(_oldValue: unknown, newValue: unknown): boolean {
  return !(newValue === undefined || newValue === null || /^false$/i.test(String(newValue)));
}

/** Attributes any in-place update moves while a property holds a value the test accepts. */
export const IN_PLACE_UPDATE_ATTRS_MOVED_WHILE: Readonly<
  Record<string, Readonly<Record<string, Readonly<Record<string, AttrMoveTest>>>>>
> = Object.freeze({
  'AWS::ServiceCatalog::CloudFormationProduct': Object.freeze({
    ProvisioningArtifactIds: Object.freeze({ ReplaceProvisioningArtifacts: turnedOn }),
    // A new id can come back in another place, and the names follow the ids.
    ProvisioningArtifactNames: Object.freeze({ ReplaceProvisioningArtifacts: turnedOn }),
  }),
});

export type AttrMoveTest = (
  oldValue: unknown,
  newValue: unknown,
  recordedAttributes?: Readonly<Record<string, unknown>>
) => boolean;

export const IN_PLACE_UPDATE_ATTR_MOVE_TESTS: Readonly<
  Record<string, Readonly<Record<string, Readonly<Record<string, AttrMoveTest>>>>>
> = Object.freeze({
  'AWS::ServiceCatalog::CloudFormationProduct': Object.freeze({
    ProvisioningArtifactIds: Object.freeze({
      ProvisioningArtifactParameters: artifactsMove,
      ReplaceProvisioningArtifacts: turnedOn,
    }),
    ProvisioningArtifactNames: Object.freeze({
      ProvisioningArtifactParameters: artifactsMove,
    }),
  }),
  'AWS::DynamoDB::Table': Object.freeze({
    StreamArn: Object.freeze({ StreamSpecification: streamSpecificationMovesStreamArn }),
  }),
  'AWS::DynamoDB::GlobalTable': Object.freeze({
    StreamArn: Object.freeze({ StreamSpecification: streamSpecificationMovesStreamArn }),
  }),
  'AWS::FSx::FileSystem': Object.freeze({
    OntapInterclusterIpAddresses: Object.freeze({ OntapConfiguration: ontapHaPairsChange }),
  }),
  // The store is the instance's; an edited claim mapping names no other one.
  'AWS::IAM::OIDCProvider': Object.freeze({
    IdentityStoreArn: Object.freeze({ ContextProvider: bagAddedOrRemoved }),
  }),
  'AWS::IAM::SAMLProvider': Object.freeze({
    IdentityStoreArn: Object.freeze({ ContextProvider: bagAddedOrRemoved }),
  }),
  'AWS::IAM::Group': Object.freeze({
    Arn: Object.freeze({ Path: declaredIamPathMovesArn }),
  }),
  'AWS::IAM::User': Object.freeze({
    Arn: Object.freeze({ Path: declaredIamPathMovesArn }),
  }),
  'AWS::IAM::ManagedPolicy': Object.freeze({
    AttachmentCount: Object.freeze({
      Roles: principalListLengthMoves,
      Users: principalListLengthMoves,
      Groups: principalListLengthMoves,
    }),
  }),
  'AWS::S3::Bucket': Object.freeze({
    'MetadataConfiguration.Destination': Object.freeze({
      MetadataConfiguration: bagAddedOrRemoved,
    }),
    'MetadataConfiguration.JournalTableConfiguration.TableName': Object.freeze({
      MetadataConfiguration: bagAddedOrRemoved,
    }),
    'MetadataConfiguration.JournalTableConfiguration.TableArn': Object.freeze({
      MetadataConfiguration: bagAddedOrRemoved,
    }),
    'MetadataConfiguration.InventoryTableConfiguration.TableName': Object.freeze({
      MetadataConfiguration: INVENTORY_TABLE_STATE_FLIPS,
    }),
    'MetadataConfiguration.InventoryTableConfiguration.TableArn': Object.freeze({
      MetadataConfiguration: INVENTORY_TABLE_STATE_FLIPS,
    }),
    'MetadataConfiguration.AnnotationTableConfiguration.TableName': Object.freeze({
      MetadataConfiguration: ANNOTATION_TABLE_STATE_FLIPS,
    }),
    'MetadataConfiguration.AnnotationTableConfiguration.TableArn': Object.freeze({
      MetadataConfiguration: ANNOTATION_TABLE_STATE_FLIPS,
    }),
  }),
});

export function attributeMovedByChangedProperty(
  type: string,
  attr: string,
  changed: ReadonlySet<string>,
  valuesOf?: (prop: string) => { oldValue: unknown; newValue: unknown } | undefined,
  recordedAttributes?: Readonly<Record<string, unknown>>
): boolean {
  const whiles = Object.hasOwn(IN_PLACE_UPDATE_ATTRS_MOVED_WHILE, type)
    ? IN_PLACE_UPDATE_ATTRS_MOVED_WHILE[type]!
    : {};
  if (changed.size > 0 && Object.hasOwn(whiles, attr)) {
    for (const [prop, test] of Object.entries(whiles[attr]!)) {
      const values = valuesOf?.(prop);
      if (values !== undefined && test(values.oldValue, values.newValue)) return true;
    }
  }
  if (!Object.hasOwn(IN_PLACE_UPDATE_ATTRS_MOVED_BY, type)) return false;
  const byAttr = IN_PLACE_UPDATE_ATTRS_MOVED_BY[type]!;
  if (!Object.hasOwn(byAttr, attr)) return false;
  const tests =
    Object.hasOwn(IN_PLACE_UPDATE_ATTR_MOVE_TESTS, type) &&
    Object.hasOwn(IN_PLACE_UPDATE_ATTR_MOVE_TESTS[type]!, attr)
      ? IN_PLACE_UPDATE_ATTR_MOVE_TESTS[type]![attr]!
      : undefined;
  return [...byAttr[attr]!].some((prop) => {
    if (!changed.has(prop)) return false;
    const test = tests !== undefined && Object.hasOwn(tests, prop) ? tests[prop] : undefined;
    const values = test !== undefined ? valuesOf?.(prop) : undefined;
    return (
      test === undefined ||
      values === undefined ||
      test(values.oldValue, values.newValue, recordedAttributes)
    );
  });
}

export const IN_PLACE_UPDATE_DERIVED_ATTR_PREFIXES: Readonly<Record<string, readonly string[]>> =
  Object.freeze({
    'AWS::CloudFormation::Stack': Object.freeze(['Outputs.']),
  });

export const REF_READ = '<Ref>';

export function containsIntrinsic(value: unknown, seen: Set<object> = new Set()): boolean {
  if (value === null || typeof value !== 'object') return false;
  if (seen.has(value)) return false;
  seen.add(value);
  if (!Array.isArray(value) && isIntrinsicShaped(value)) return true;
  return Object.values(value).some((child) => containsIntrinsic(child, seen));
}

function maskedJsonForLog(value: unknown, mask: MaskerFn): string {
  return (
    JSON.stringify(maskDeep(value, mask), (_key, leaf: unknown) =>
      (typeof leaf === 'number' || typeof leaf === 'boolean') && mask(String(leaf)) !== String(leaf)
        ? SECRET_MASK
        : leaf
    ) ?? 'undefined'
  );
}

/**
 * An older state record can hold a previous `NoEcho` value in the clear, and only current values are
 * needles: if the new side masks, withhold the old too. An unresolved new side cannot tell.
 */
export function replacementSidesForLog(
  oldValue: unknown,
  newValue: unknown,
  mask: MaskerFn
): [string, string] {
  const newText = maskedJsonForLog(newValue, mask);
  if (newText !== maskedJsonForLog(newValue, (text) => text) || containsIntrinsic(newValue))
    return [SECRET_MASK, newText];
  return [maskedJsonForLog(oldValue, mask), newText];
}

export type NoEchoCompareFn = (input: {
  logicalId: string;
  resourceType: string;
  templateProperties: Record<string, unknown>;
  desired: Record<string, unknown>;
  current: Record<string, unknown>;
}) =>
  | {
      desired: Record<string, unknown>;
      current: Record<string, unknown>;
      /** Keys whose equal masks prove nothing: each is re-checked against AWS. */
      rechecked?: readonly string[];
    }
  | undefined;

export function siblingsOf(change: {
  currentProperties?: Record<string, unknown> | undefined;
  desiredProperties?: Record<string, unknown> | undefined;
}): ReplacementSiblings | undefined {
  if (change.currentProperties === undefined || change.desiredProperties === undefined) {
    return undefined;
  }
  return { oldProperties: change.currentProperties, newProperties: change.desiredProperties };
}

/**
 * Gives a row an earlier round added for a hidden value the ceiling of a mover found later. Only
 * ever raises, so the fixpoint ends.
 */
export function raiseSyntheticRow(
  change: ResourceChange,
  path: string,
  ceiling: () => Pick<PropertyChange, 'requiresReplacement' | 'nestedCreateOnlyCeiling'>
): boolean {
  const row = change.propertyChanges?.find((pc) => pc.path === path);
  if (row?.inPlacePropagated !== true && row?.replacementPropagated !== true) return false;
  const recheckOnly = row.noEchoPromoted === true;
  if (row.requiresReplacement && !recheckOnly) return false;
  const raised = ceiling();
  if (!raised.requiresReplacement && !recheckOnly) return false;
  delete row.noEchoPromoted;
  delete row.nestedCreateOnlyCeiling;
  Object.assign(row, raised, { inPlacePropagated: true });
  return true;
}

/** Whether it marked a row that no earlier round had. */
export function markNewValueKnownAfterDeploy(
  change: ResourceChange,
  path: string,
  rules: ReplacementRulesRegistry
): boolean {
  let marked = false;
  const replacedWhenEmptied = rules.rules.get(change.resourceType)?.replacedWhenEmptied?.has(path);
  for (const pc of change.propertyChanges ?? []) {
    if (
      pc.path !== path ||
      pc.replacementPropagated === true ||
      pc.inPlacePropagated === true ||
      pc.noEchoPromoted === true ||
      pc.readProvenancePromoted === true ||
      pc.maskedExpressionChanged === true
    ) {
      continue;
    }
    marked ||= pc.newValueKnownAfterDeploy !== true;
    pc.newValueKnownAfterDeploy = true;
    pc.newValueTemplate = change.desiredProperties?.[path];
    // The empty string may become text in this deploy, which the rule may keep in place.
    if (replacedWhenEmptied === true && pc.requiresReplacement && pc.newValue === '') {
      pc.provisionalReplacement = true;
    }
  }
  return marked;
}
