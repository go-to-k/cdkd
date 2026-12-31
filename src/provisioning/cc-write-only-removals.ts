/**
 * Cloud Control patches the read model, which never holds write-only properties, so removing one
 * sends the handler nothing.
 */
import type { CloudFormationTemplate } from '../types/resource.js';
import type { PropertyChange, ResourceChange, ResourceState } from '../types/state.js';
import {
  planReplacesForCertain,
  type ReplacementCreatesWithSdk,
} from '../deployment/propagated-name-replacement.js';
import { displayIdent, displayStackName, safeMsg } from '../utils/display-safe.js';
import { WRITE_ONLY_PATHS_SNAPSHOT } from './write-only-snapshot.generated.js';
import { WRITE_ONLY_DELETE_PARAMETERS } from './cloud-control/write-only-delete-parameters.js';
import { CC_TOP_LEVEL_REMOVALS, topLevelRequiredDecides } from './cc-top-level-removals.js';
import { CC_SWITCHES } from './cc-switch-removals.js';
import { unsettledPropertiesOf } from '../state/unsettled-properties.js';
import { coerceCfnBoolean } from './config-shape.js';
import { isIntrinsicShaped } from './create-only-properties.js';
import { BATCH_2, RDS_INSTANCE_OMISSIONS } from './cc-write-only-removals-batch-2.js';
import { CC_READ_BACK_EXCLUSIVE_KEYS } from './cc-read-back-exclusive-keys.js';
import { supersedingAlternative } from './cc-write-only-alternatives.js';
import {
  ccReadbackOmittedRemovalText,
  decideCcReadbackOmittedRemoval,
} from './cc-readback-omitted-removals.js';

export type CcWriteOnlyRemovalMeasurement =
  | {
      readonly verdict: 'no-op-cfn-parity';
      readonly measuredOn: string;
      readonly evidence: string;
      readonly onlyWhileDeclared?: readonly string[];
      /**
       * Applies only beside onlyWhileDeclared: with none of those declared, also allowed when this
       * update removes every one of these recorded siblings.
       */
      readonly orWhileRemovedWith?: readonly string[];
      /** AWS keeps a live setting, not an option of the call: a revert removing it warns. */
      readonly keepsSetting?: true;
      readonly onlyWhileUndeclared?: readonly string[];
    }
  | {
      /** The default is reapplied only when ALL of these inputs are resent. */
      readonly verdict: 'reapply-cfn-parity';
      readonly reapplyWith: readonly [string, ...string[]];
      readonly measuredOn: string;
      readonly evidence: string;
    }
  | {
      /**
       * cdkd's own step around the Cloud Control send applies the removal: as CloudFormation does,
       * or (`update-step`) beyond what CloudFormation can do.
       */
      readonly verdict: 'update-step-cfn-parity' | 'update-step';
      readonly measuredOn: string;
      readonly evidence: string;
    }
  | {
      readonly verdict: 'refuse';
      readonly measuredOn: string;
      readonly evidence: string;
      readonly cause: string;
      readonly nextStep: string;
      readonly completesRemovedWith?: readonly string[];
    };

const MEASURED = {
  verdict: 'no-op-cfn-parity',
  measuredOn: '2026-12-12',
  evidence: '#8081',
} as const satisfies CcWriteOnlyRemovalMeasurement;

/** DataSync drops the secret it held once the location names a customer-managed one. */
const MOVED_TO_CUSTOM_SECRET = {
  verdict: 'no-op-cfn-parity',
  measuredOn: '2026-12-23',
  evidence: '#8907',
  onlyWhileDeclared: ['CustomSecretConfig'],
} as const satisfies CcWriteOnlyRemovalMeasurement;

/** Reset rows for write-only keys live here, as those keys never send a remove. */
const MEASURED_IN_8040 = {
  verdict: 'no-op-cfn-parity',
  measuredOn: '2026-12-11',
  evidence: '#8040',
} as const satisfies CcWriteOnlyRemovalMeasurement;

/** `list-entry-removals.ts` takes every entry out. */
const LIST_ENTRY_STEP = {
  verdict: 'update-step-cfn-parity',
  measuredOn: '2026-12-30',
  evidence: '#9761',
} as const satisfies CcWriteOnlyRemovalMeasurement;

/** `deployment-stage.ts` takes the settings out. */
const STAGE_STEP = {
  verdict: 'update-step-cfn-parity',
  measuredOn: '2026-12-30',
  evidence: '#9832',
} as const satisfies CcWriteOnlyRemovalMeasurement;

/** RTB Fabric takes an empty list. CloudFormation's own handler fails on this removal. */
const LINK_MODULES_STEP = {
  verdict: 'update-step',
  measuredOn: '2026-12-31',
  evidence: '#9816',
} as const satisfies CcWriteOnlyRemovalMeasurement;

const MEASURED_IN_9373 = {
  verdict: 'no-op-cfn-parity',
  measuredOn: '2026-12-26',
  evidence: '#9373',
} as const satisfies CcWriteOnlyRemovalMeasurement;

const MEASURED_IN_9830 = {
  verdict: 'no-op-cfn-parity',
  measuredOn: '2026-12-30',
  evidence: '#9830',
} as const satisfies CcWriteOnlyRemovalMeasurement;

const MEASURED_IN_9856 = {
  verdict: 'no-op-cfn-parity',
  measuredOn: '2026-12-31',
  evidence: '#9856',
} as const satisfies CcWriteOnlyRemovalMeasurement;

const KEPT_IN_9856 = {
  ...MEASURED_IN_9856,
  keepsSetting: true,
} as const satisfies CcWriteOnlyRemovalMeasurement;

const MEASURED_IN_8310 = {
  verdict: 'no-op-cfn-parity',
  measuredOn: '2026-12-15',
  evidence: '#8310',
} as const satisfies CcWriteOnlyRemovalMeasurement;

const OMISSION_8310 = {
  verdict: 'refuse',
  measuredOn: '2026-12-15',
  evidence: '#8310',
} as const;

function refuseOmission(cause: string, nextStep: string) {
  return { ...OMISSION_8310, cause, nextStep };
}

// Refused although routes are kept: dropping the definition from the record could lose
// dependencies still in use.
const KEEP_IMPORTED_ROUTES = {
  verdict: 'refuse',
  measuredOn: '2026-12-15',
  evidence: '#8310',
  cause:
    'API Gateway keeps the imported routes and cdkd could lose the dependencies of their integrations',
  nextStep: 'keep Body declared or switch to a new definition with BodyS3Location',
} as const satisfies CcWriteOnlyRemovalMeasurement;

const KEEP_S3_ROUTES = {
  ...KEEP_IMPORTED_ROUTES,
  nextStep: 'keep BodyS3Location declared or provide a new Body',
} as const;

const MAPPING_TEMPLATES = {
  RequestMappingTemplateS3Location: refuseOmission(
    'AppSync needs the request template in a mapping pair, and cdkd cannot verify a switch to code',
    'keep RequestMappingTemplateS3Location, send a new RequestMappingTemplate or for a top-level resource, preview replacement using the diff command with --replace-resource <LogicalId>'
  ),
  ResponseMappingTemplateS3Location: refuseOmission(
    'AppSync needs the response template in a mapping pair, and cdkd cannot verify a switch to code',
    'keep ResponseMappingTemplateS3Location, send a new ResponseMappingTemplate or for a top-level resource, preview replacement using the diff command with --replace-resource <LogicalId>'
  ),
} as const;

/** cfn-verdict: cc-write-only-removal-rows (CloudFormation A/Bs in #8081, #8040, #8047, #8310, #9373 and #9856) */
export const CC_WRITE_ONLY_REMOVALS: ReadonlyMap<
  string,
  Readonly<Record<string, CcWriteOnlyRemovalMeasurement>>
> = new Map<string, Readonly<Record<string, CcWriteOnlyRemovalMeasurement>>>([
  ...BATCH_2,
  [
    'AWS::Lambda::Function',
    {
      PublishToLatestPublished: MEASURED_IN_8310,
      SnapStart: refuseOmission(
        'removing SnapStart alone resets ApplyOn in CloudFormation, while Cloud Control can keep PublishedVersions unless another property changes',
        'set SnapStart.ApplyOn to None to disable it and keep that setting declared'
      ),
    },
  ],
  [
    'AWS::EC2::NatGateway',
    {
      MaxDrainDurationSeconds: refuseOmission(
        'the gateway status does not confirm the drain interval used when an address is removed',
        'keep MaxDrainDurationSeconds declared with the intended interval'
      ),
    },
  ],
  ['AWS::Glue::DataQualityRuleset', { ClientToken: MEASURED_IN_8310 }],
  [
    'AWS::SSM::Parameter',
    {
      Policies: {
        verdict: 'refuse',
        measuredOn: '2026-12-15',
        evidence: '#8310',
        cause:
          'AWS keeps the policies when the key is omitted, so an expiration can still delete the parameter after cdkd loses the record of it',
        nextStep: 'keep Policies declared and explicitly configure the policies you want',
      },
      AllowedPattern: {
        verdict: 'refuse',
        measuredOn: '2026-12-15',
        evidence: '#8310',
        cause:
          'CloudFormation keeps AllowedPattern and writes a new parameter version, while a Cloud Control update can skip the write entirely',
        nextStep: 'keep AllowedPattern declared with the intended value',
      },
      Description: {
        verdict: 'refuse',
        measuredOn: '2026-12-15',
        evidence: '#8310',
        cause:
          'CloudFormation keeps Description and writes a new parameter version, while a Cloud Control update can skip the write entirely',
        nextStep: 'keep Description declared with the intended value',
      },
      Tier: {
        verdict: 'refuse',
        measuredOn: '2026-12-15',
        evidence: '#8310',
        cause:
          'CloudFormation keeps Tier and writes a new parameter version, while a Cloud Control update can skip the write entirely',
        nextStep: 'keep Tier declared with the intended value',
      },
    },
  ],
  [
    'AWS::ApiGateway::RestApi',
    {
      BodyS3Location: KEEP_S3_ROUTES,
      Body: KEEP_IMPORTED_ROUTES,
      FailOnWarnings: MEASURED_IN_8310,
      CloneFrom: refuseOmission(
        'CloudFormation rejects changes to CloneFrom, while Cloud Control can apply other changes and lose the source from the record',
        'keep CloneFrom declared for the cloned API'
      ),
      Mode: MEASURED_IN_8310,
      Parameters: MEASURED_IN_8310,
    },
  ],
  [
    'AWS::ApiGatewayV2::Api',
    {
      BodyS3Location: KEEP_S3_ROUTES,
      RouteKey: refuseOmission(
        'API Gateway keeps the quick-create route active after RouteKey is removed',
        'keep RouteKey declared or for a top-level resource, preview replacement using the diff command with --replace-resource <LogicalId>'
      ),
      Target: refuseOmission(
        'API Gateway keeps the quick-create integration, so dropping Target can lose a live dependency',
        'keep Target declared or for a top-level resource, preview replacement using the diff command with --replace-resource <LogicalId>'
      ),
      CredentialsArn: refuseOmission(
        'CloudFormation clears the integration role, while Cloud Control can keep using it',
        'keep CredentialsArn declared or for a top-level resource, preview replacement using the diff command with --replace-resource <LogicalId>'
      ),
      Body: KEEP_IMPORTED_ROUTES,
      DisableSchemaValidation: {
        verdict: 'refuse',
        measuredOn: '2026-12-15',
        evidence: '#8310',
        cause:
          'API Gateway does not report the validation setting, so cdkd cannot verify that omitting it restores validation',
        nextStep: 'keep DisableSchemaValidation declared with the intended value',
      },
      BasePath: {
        verdict: 'no-op-cfn-parity',
        measuredOn: '2026-12-15',
        evidence: '#8310',
        onlyWhileDeclared: ['Body'],
      },
      FailOnWarnings: {
        verdict: 'no-op-cfn-parity',
        measuredOn: '2026-12-15',
        evidence: '#8310',
        onlyWhileDeclared: ['Body'],
      },
    },
  ],
  [
    'AWS::EC2::SecurityGroup',
    {
      SecurityGroupIngress: {
        verdict: 'refuse',
        measuredOn: '2026-12-15',
        evidence: '#8310',
        cause:
          'CloudFormation removes the declared ingress rules, while Cloud Control can leave them active',
        nextStep: 'keep SecurityGroupIngress declared and explicitly set the list of allowed rules',
      },
    },
  ],
  [
    'AWS::S3::Bucket',
    {
      MetadataConfiguration: refuseOmission(
        'CloudFormation removes the metadata configuration, while Cloud Control can leave the journal active',
        'keep MetadataConfiguration declared until the journal is no longer needed, then remove the configuration through S3 and verify the remaining tables'
      ),
      ReplicationConfiguration: refuseOmission(
        'CloudFormation removed the replication configuration, while Cloud Control kept the rule',
        'keep ReplicationConfiguration declared and set each unwanted rule to Disabled'
      ),
      // Applied by resetRemovedBucketAcl: Private, as CloudFormation.
      AccessControl: {
        verdict: 'update-step-cfn-parity',
        measuredOn: '2026-12-25',
        evidence: '#9323',
      },
      LifecycleConfiguration: {
        verdict: 'refuse',
        measuredOn: '2026-12-15',
        evidence: '#8310',
        cause:
          'CloudFormation removes the lifecycle configuration, while Cloud Control can leave the rules active',
        nextStep:
          'keep LifecycleConfiguration declared and disable rules that should no longer run',
      },
    },
  ],
  [
    'AWS::Cognito::UserPool',
    {
      // cfn-verdict: cc-write-only-removal-rows (#8310, optional MFA with only software tokens)
      EnabledMfas: {
        verdict: 'refuse',
        measuredOn: '2026-12-15',
        evidence: '#8310',
        cause:
          'CloudFormation rejects the removal when MFA still requires an enabled method, while Cloud Control can leave the old methods enabled',
        nextStep: 'keep EnabledMfas declared with the methods that the pool should support',
        completesRemovedWith: ['MfaConfiguration'],
      },
    },
  ],
  [
    'AWS::Backup::BackupVault',
    {
      LockConfiguration: {
        verdict: 'refuse',
        measuredOn: '2026-12-11',
        evidence: '#8081',
        cause:
          'CloudFormation removes a governance lock, while Cloud Control leaves the lock in place',
        nextStep: 'keep LockConfiguration declared with the intended retention settings',
      },
    },
  ],
  [
    'AWS::SES::ReceiptRule',
    {
      // Applied by moveReceiptRuleToHead: the head of the rule set, as CloudFormation.
      After: {
        verdict: 'update-step-cfn-parity',
        measuredOn: '2026-12-23',
        evidence: '#8917',
      },
    },
  ],
  [
    'AWS::CloudFront::KeyValueStore',
    {
      ImportSource: {
        verdict: 'refuse',
        measuredOn: '2026-12-11',
        evidence: '#8047',
        cause:
          'CloudFormation requires a replacement and cannot reuse the store name, while Cloud Control keeps the existing store',
        nextStep: 'keep ImportSource declared, or use a new Name for a replacement store',
      },
    },
  ],
  ['AWS::DataSync::LocationAzureBlob', { AzureBlobSasConfiguration: MOVED_TO_CUSTOM_SECRET }],
  [
    'AWS::DataSync::LocationFSxWindows',
    { Password: { ...MOVED_TO_CUSTOM_SECRET, evidence: '#8937' } },
  ],
  ['AWS::DataSync::LocationObjectStorage', { SecretKey: MOVED_TO_CUSTOM_SECRET }],
  [
    'AWS::DMS::Endpoint',
    { Password: { ...MEASURED, onlyWhileDeclared: ['PostgreSqlSettings.SecretsManagerSecretId'] } },
  ],
  ['AWS::EC2::LaunchTemplate', { VersionDescription: MEASURED_IN_8040 }],
  ['AWS::Route53Resolver::FirewallDomainList', { Domains: MEASURED_IN_9373 }],
  ['AWS::Route53Resolver::ResolverEndpoint', { UpdateIpAddresses: MEASURED_IN_9830 }],
  [
    'AWS::ElastiCache::ReplicationGroup',
    {
      EngineVersion: { verdict: 'no-op-cfn-parity', measuredOn: '2026-12-20', evidence: '#8743' },
      AuthToken: {
        verdict: 'refuse',
        measuredOn: '2026-12-12',
        evidence: '#8081',
        cause:
          'CloudFormation replaces the replication group to remove AuthToken (and fails the ' +
          'update on a named group), while Cloud Control never reads it back and keeps the token',
        nextStep:
          'keep AuthToken declared, or replace the replication group to create it without one',
      },
    },
  ],
  [
    'AWS::RDS::DBInstance',
    {
      ...RDS_INSTANCE_OMISSIONS,
      MasterUserPassword: { ...MEASURED, onlyWhileDeclared: ['ManageMasterUserPassword'] },
      AllowMajorVersionUpgrade: MEASURED,
    },
  ],
  [
    'AWS::Redshift::Cluster',
    { MasterUserPassword: { ...MEASURED, onlyWhileDeclared: ['ManageMasterPassword'] } },
  ],
  [
    'AWS::RedshiftServerless::Namespace',
    {
      AdminUserPassword: {
        ...MEASURED,
        onlyWhileDeclared: ['ManageAdminPassword'],
        orWhileRemovedWith: ['AdminUsername'],
      },
      // Applied by stopSystemTablePublishing.
      SystemTableIntegration: {
        verdict: 'update-step-cfn-parity',
        measuredOn: '2026-12-23',
        evidence: '#9015',
      },
    },
  ],
  [
    'AWS::AppSync::FunctionConfiguration',
    { ...MAPPING_TEMPLATES, CodeS3Location: { ...MEASURED, onlyWhileDeclared: ['Code'] } },
  ],
  [
    'AWS::AppSync::Resolver',
    {
      ...MAPPING_TEMPLATES,
      CodeS3Location: refuseOmission(
        'CloudFormation needs code with a runtime, and cdkd cannot verify a switch to mapping templates',
        'keep CodeS3Location, provide new Code or for a top-level resource, preview replacement using the diff command with --replace-resource <LogicalId>'
      ),
    },
  ],
  [
    'AWS::AppSync::ChannelNamespace',
    {
      CodeS3Location: refuseOmission(
        'CloudFormation clears the namespace handlers, while Cloud Control can keep running the old code',
        'keep CodeS3Location declared or provide new CodeHandlers'
      ),
    },
  ],
  ['AWS::CodePipeline::Pipeline', { RestartExecutionOnUpdate: MEASURED }],
  ['AWS::SecretsManager::RotationSchedule', { RotateImmediatelyOnUpdate: MEASURED }],
  [
    'AWS::Synthetics::Canary',
    {
      DeleteLambdaResourcesOnCanaryDeletion: refuseOmission(
        'both paths kept automatic Lambda cleanup when the flag was true, but that does not establish what happens when it was false',
        'keep DeleteLambdaResourcesOnCanaryDeletion explicit to preserve the intended cleanup behavior'
      ),
      DryRunAndUpdate: refuseOmission(
        'both canaries stayed ready, but that does not verify whether an update ran a dry run',
        'set DryRunAndUpdate explicitly to choose whether to test the update first'
      ),
      ResourcesToReplicateTags: refuseOmission(
        'the tags stayed on the canary, but the service read did not show whether later changes would reach the Lambda function',
        'keep ResourcesToReplicateTags declared to specify which resources receive tag changes'
      ),
      VisualReference: refuseOmission(
        'neither path exposed a stored baseline for the next run, so removing VisualReference cannot be verified',
        'keep VisualReference declared with the intended baseline'
      ),
      VisualReferences: refuseOmission(
        'neither path exposed a stored baseline for the next run, so removing VisualReferences cannot be verified',
        'keep VisualReferences declared with the intended baseline'
      ),
      Replicas: refuseOmission(
        'CloudFormation removed the replica, while Cloud Control left it active in the other Region',
        'keep Replicas declared with the intended locations'
      ),
      StartCanaryAfterCreation: MEASURED_IN_8040,
    },
  ],
  ['AWS::ServiceCatalog::Portfolio', { AcceptLanguage: MEASURED }],
  ['AWS::ServiceCatalog::ServiceAction', { AcceptLanguage: MEASURED_IN_9856 }],
  ['AWS::Amplify::App', { AutoBranchCreationConfig: KEPT_IN_9856, BasicAuthConfig: KEPT_IN_9856 }],
  ['AWS::Amplify::Branch', { BasicAuthConfig: KEPT_IN_9856 }],
  ['AWS::CloudFormation::StackSet', { OperationPreferences: MEASURED_IN_9856 }],
  ['AWS::Cognito::ManagedLoginBranding', { ReturnMergedResources: MEASURED_IN_9856 }],
  ['AWS::Location::APIKey', { ForceUpdate: MEASURED_IN_9856, NoExpiry: KEPT_IN_9856 }],
  ['AWS::ApiGateway::Deployment', { StageDescription: STAGE_STEP }],
  ['AWS::RTBFabric::Link', { ModuleConfigurationList: LINK_MODULES_STEP }],
  ['AWS::RAM::ResourceShare', { ResourceArns: LIST_ENTRY_STEP }],
  ['AWS::Lex::Bot', { TestBotAliasTags: { ...LIST_ENTRY_STEP, evidence: '#9774' } }],
  ['AWS::PaymentCryptography::Key', { ReplicationRegions: LIST_ENTRY_STEP }],
  [
    'AWS::Cassandra::Table',
    {
      ReplicaSpecifications: {
        verdict: 'refuse',
        measuredOn: '2026-12-12',
        evidence: '#8081',
        cause:
          'CloudFormation resets each replica region to the table capacity when ' +
          'ReplicaSpecifications is removed, while Cloud Control never reads it back and keeps ' +
          'the replica settings last sent',
        nextStep:
          'keep ReplicaSpecifications declared, setting each region to the capacity it should have',
      },
    },
  ],
]);

function isRemovableDeleteParameter(resourceType: string, property: string): boolean {
  return WRITE_ONLY_DELETE_PARAMETERS.some(
    (row) =>
      row.type === resourceType && row.path === property && row.verdict.kind !== 'not-on-delete'
  );
}

export function snapshotWriteOnlyTopLevelKeys(resourceType: string): ReadonlySet<string> {
  return new Set((WRITE_ONLY_PATHS_SNAPSHOT.get(resourceType) ?? []).map((path) => path[0]!));
}

export function ccWriteOnlyRemovalLedgerOwns(resourceType: string, property: string): boolean {
  const row = CC_TOP_LEVEL_REMOVALS.get(resourceType)?.[property];
  return (
    snapshotWriteOnlyTopLevelKeys(resourceType).has(property) &&
    (row === undefined || row.verdict === 'reset') &&
    !topLevelRequiredDecides(resourceType, property)
  );
}

export interface CcWriteOnlyRemovalRefusal {
  readonly logicalId: string;
  readonly resourceType: string;
  readonly property: string;
  readonly measurement?: Extract<CcWriteOnlyRemovalMeasurement, { verdict: 'refuse' }>;
  readonly readbackOmitted?: true;
}

function nothingRecorded(value: unknown): boolean {
  return value === undefined || value === null || (Array.isArray(value) && value.length === 0);
}

const MANAGED_PASSWORD_FLAGS: ReadonlySet<string> = new Set([
  'ManageMasterUserPassword',
  'ManageMasterPassword',
  'ManageAdminPassword',
]);

function isObjectLiteral(value: unknown): boolean {
  return (
    typeof value === 'object' &&
    value !== null &&
    !Array.isArray(value) &&
    Object.keys(value).length > 0 &&
    !isIntrinsicShaped(value)
  );
}

type SiblingKind = 'swap' | 'source' | 'present';

function siblingDeclared(
  sibling: string,
  kind: SiblingKind,
  change: ResourceChange,
  record: ResourceState
): boolean {
  const desired = change.desiredProperties;
  const top = sibling.split('.')[0]!;
  const pc = change.propertyChanges?.find((row) => row.path === top);
  // The template spells the object out, so only its members wait for the producer.
  if (
    kind === 'swap' &&
    sibling === top &&
    !MANAGED_PASSWORD_FLAGS.has(top) &&
    isObjectLiteral(pc?.newValueTemplate)
  ) {
    return true;
  }
  // A changing producer may still expose its old value, which proves neither presence nor absence.
  if (
    pc?.newValueKnownAfterDeploy ||
    pc?.inPlacePropagated ||
    pc?.replacementPropagated ||
    pc?.maskedExpressionChanged
  )
    return kind === 'present';
  const raw = desired?.[top];
  // A full comparison with no diff row means the recorded value is kept, even an absent one.
  const compared = pc !== undefined || change.currentProperties !== undefined;
  if (
    desired !== undefined &&
    !(compared && raw && typeof raw === 'object' && isIntrinsicShaped(raw))
  )
    return swapKeyDeclared(desired, sibling, kind);
  const value = pc !== undefined ? pc.newValue : record.properties?.[top];
  return swapKeyDeclared({ [top]: value }, sibling, kind);
}

function siblingSent(sibling: string, change: ResourceChange): boolean {
  const pc = change.propertyChanges?.find((row) => row.path === sibling);
  if (pc === undefined || mayVanish(pc.newValue)) return false;
  const desired = change.desiredProperties;
  return desired === undefined || !mayVanish(desired[sibling]);
}

function mayVanish(value: unknown): boolean {
  if (value === undefined || value === null) return true;
  if (typeof value !== 'object' || Array.isArray(value)) return false;
  const keys = Object.keys(value);
  if (keys.length !== 1) return false;
  const key = keys[0]!;
  const inner = (value as Record<string, unknown>)[key];
  if (key === 'Ref') return inner === 'AWS::NoValue';
  if (key === 'Fn::If') {
    return !Array.isArray(inner) || inner.length !== 3 || inner.slice(1).some(mayVanish);
  }
  if (key === 'Fn::FindInMap') {
    if (!Array.isArray(inner)) return true;
    const options = inner[3];
    if (options === undefined) return false;
    if (options === null || typeof options !== 'object' || Array.isArray(options)) return true;
    return (
      Object.hasOwn(options, 'DefaultValue') &&
      mayVanish((options as Record<string, unknown>)['DefaultValue'])
    );
  }
  return false;
}

function keyDeclared(key: string, change: ResourceChange, record: ResourceState): boolean {
  const desired = change.desiredProperties;
  const pc = change.propertyChanges?.find((row) => row.path === key);
  const value =
    desired !== undefined
      ? desired[key]
      : pc !== undefined
        ? pc.newValue
        : record.properties?.[key];
  return !isNoValue(value);
}

function desiredValue(key: string, change: ResourceChange, record: ResourceState): unknown {
  const desired = change.desiredProperties;
  if (desired !== undefined) return desired[key];
  const pc = change.propertyChanges?.find((row) => row.path === key);
  return pc !== undefined ? pc.newValue : record.properties?.[key];
}

function isNoValue(value: unknown): boolean {
  if (value === undefined || value === null) return true;
  if (typeof value !== 'object' || Array.isArray(value)) return false;
  const keys = Object.keys(value);
  return (
    keys.length === 1 &&
    keys[0] === 'Ref' &&
    (value as Record<string, unknown>)['Ref'] === 'AWS::NoValue'
  );
}

export function swapKeyDeclared(
  bag: Record<string, unknown> | undefined,
  path: string,
  kind: SiblingKind = 'swap'
): boolean {
  let value: unknown = bag;
  for (const segment of path.split('.')) {
    if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
    value = Object.hasOwn(value, segment) ? (value as Record<string, unknown>)[segment] : undefined;
  }
  if (kind === 'present') return !isNoValue(value);
  if (kind === 'source') return !mayVanish(value);
  if (MANAGED_PASSWORD_FLAGS.has(path)) return coerceCfnBoolean(value) === true;
  return value !== undefined && value !== null && coerceCfnBoolean(value) !== false;
}

export function decideCcWriteOnlyRemoval(
  resourceType: string,
  property: string,
  table: ReadonlyMap<
    string,
    Readonly<Record<string, CcWriteOnlyRemovalMeasurement>>
  > = CC_WRITE_ONLY_REMOVALS,
  declared: (sibling: string, kind: SiblingKind) => boolean = () => false,
  removedTogether: (sibling: string) => boolean = () => false
):
  | {
      refused: false;
      why:
        | 'not-owned'
        | 'delete-parameter'
        | 'no-op-cfn-parity'
        | 'reapply-cfn-parity'
        | 'update-step-cfn-parity'
        | 'update-step'
        | 'completes-without-sibling';
    }
  | { refused: true; measurement?: Extract<CcWriteOnlyRemovalMeasurement, { verdict: 'refuse' }> } {
  if (!ccWriteOnlyRemovalLedgerOwns(resourceType, property)) {
    return { refused: false, why: 'not-owned' };
  }
  const row = table.get(resourceType)?.[property];
  if (
    row?.verdict === 'no-op-cfn-parity' &&
    (row.onlyWhileDeclared === undefined ||
      row.onlyWhileDeclared.some((key) => declared(key, 'swap')) ||
      row.orWhileRemovedWith?.every(removedTogether) === true) &&
    !row.onlyWhileUndeclared?.some((key) => declared(key, 'present'))
  ) {
    return { refused: false, why: 'no-op-cfn-parity' };
  }
  if (
    row?.verdict === 'reapply-cfn-parity' &&
    row.reapplyWith.every((key) => declared(key, 'source'))
  ) {
    return { refused: false, why: row.verdict };
  }
  if (row?.verdict === 'update-step-cfn-parity' || row?.verdict === 'update-step') {
    return { refused: false, why: row.verdict };
  }
  if (row?.verdict === 'refuse') {
    if (row.completesRemovedWith?.every(removedTogether) === true) {
      return { refused: false, why: 'completes-without-sibling' };
    }
    return { refused: true, measurement: row };
  }
  if (isRemovableDeleteParameter(resourceType, property)) {
    return { refused: false, why: 'delete-parameter' };
  }
  return { refused: true };
}

export function removalKeepsSetting(resourceType: string, property: string): boolean {
  const row = CC_WRITE_ONLY_REMOVALS.get(resourceType)?.[property];
  return row?.verdict === 'no-op-cfn-parity' && row.keepsSetting === true;
}

export function findCcWriteOnlyRemovalRefusals(input: {
  changes: ReadonlyMap<string, ResourceChange>;
  stateResources: Record<string, ResourceState>;
  /** Without it, a replacement that only propagates from a renamed resource stays refused. */
  template?: CloudFormationTemplate | undefined;
  stackName?: string | undefined;
  createsWithSdk?: ReplacementCreatesWithSdk | undefined;
  routesToCloudControl: (
    logicalId: string,
    change: ResourceChange,
    record: ResourceState
  ) => boolean;
  recreateTargetIds?: ReadonlySet<string> | undefined;
  table?: ReadonlyMap<string, Readonly<Record<string, CcWriteOnlyRemovalMeasurement>>>;
  onUnprovenReadbackOmission?: (row: CcWriteOnlyRemovalRefusal) => void;
}): CcWriteOnlyRemovalRefusal[] {
  const refused: CcWriteOnlyRemovalRefusal[] = [];
  for (const [logicalId, change] of input.changes) {
    if (change.changeType !== 'UPDATE') continue;
    if (!Object.hasOwn(input.stateResources, logicalId)) continue;
    const record = input.stateResources[logicalId];
    if (record === undefined) continue;
    if (
      planReplacesForCertain(logicalId, {
        changes: input.changes,
        resources: input.stateResources,
        template: input.template,
        stackName: input.stackName,
        createsWithSdk: input.createsWithSdk,
      })
    ) {
      continue;
    }
    if (input.recreateTargetIds?.has(logicalId) === true) continue;
    const propertyChanges: readonly PropertyChange[] = change.propertyChanges ?? [];
    const candidates: CcWriteOnlyRemovalRefusal[] = [];
    const warned: CcWriteOnlyRemovalRefusal[] = [];
    // A failed update can have left the switch on AWS with no record.
    const switched = CC_SWITCHES.get(change.resourceType)?.property;
    for (const pc of propertyChanges) {
      if (pc.newValue !== undefined) continue;
      if (nothingRecorded(record.properties?.[pc.path])) continue;
      const sent = (sibling: string): boolean => siblingSent(sibling, change);
      const declared = (key: string): boolean => keyDeclared(key, change, record);
      if (supersedingAlternative(change.resourceType, pc.path, sent, declared) !== undefined) {
        continue;
      }
      const decision = decideCcWriteOnlyRemoval(
        change.resourceType,
        pc.path,
        input.table,
        (sibling, kind) => siblingDeclared(sibling, kind, change, record),
        (sibling) =>
          (!nothingRecorded(record.properties?.[sibling]) ||
            (sibling === switched && unsettledPropertiesOf(record).has(sibling))) &&
          !siblingDeclared(sibling, 'present', change, record)
      );
      if (!decision.refused) {
        if (decision.why === 'not-owned') {
          const omitted = decideCcReadbackOmittedRemoval(
            change.resourceType,
            pc.path,
            record,
            (key) => desiredValue(key, change, record)
          );
          const row = {
            logicalId,
            resourceType: change.resourceType,
            property: pc.path,
            readbackOmitted: true as const,
          };
          if (omitted.refused) candidates.push(row);
          else if (omitted.warned) warned.push(row);
        }
        continue;
      }
      candidates.push({
        logicalId,
        resourceType: change.resourceType,
        property: pc.path,
        ...(decision.measurement !== undefined && { measurement: decision.measurement }),
      });
    }
    if (candidates.length === 0 && warned.length === 0) continue;
    if (!input.routesToCloudControl(logicalId, change, record)) continue;
    refused.push(...candidates);
    for (const row of warned) input.onUnprovenReadbackOmission?.(row);
  }
  return refused;
}

export const CC_WRITE_ONLY_REMOVAL_REFUSED = 'CC_WRITE_ONLY_REMOVAL_REFUSED';

export function ccWriteOnlyRemovalText(
  logicalId: string,
  resourceType: string,
  property: string
): { cause: string; nextStep: string } {
  const row = CC_WRITE_ONLY_REMOVALS.get(resourceType)?.[property];
  const measured = row?.verdict === 'refuse' ? row : undefined;
  const name = displayIdent(property);
  const respelled = Object.hasOwn(CC_READ_BACK_EXCLUSIVE_KEYS, resourceType)
    ? CC_READ_BACK_EXCLUSIVE_KEYS[resourceType]!.find((pair) => pair.writtenAs.includes(property))
    : undefined;
  return {
    cause:
      measured?.cause ??
      `${name} is write-only, so Cloud Control never reads it back and cdkd cannot send its ` +
        `removal: AWS would keep the value last sent while the record drops it, where ` +
        `CloudFormation hands the handler the previous value to act on` +
        (row === undefined
          ? `, and cdkd has not measured what CloudFormation does with this removal`
          : ''),
    nextStep:
      measured?.nextStep.replace('<LogicalId>', () => displayIdent(logicalId)) ??
      `keep ${name} declared with the value AWS should hold` +
        (row?.verdict === 'no-op-cfn-parity' && row.onlyWhileDeclared !== undefined
          ? `, declare ${row.onlyWhileDeclared.map((key) => displayIdent(key) + (MANAGED_PASSWORD_FLAGS.has(key) ? ': true' : '')).join(' or ')} in its place`
          : respelled !== undefined
            ? `, declare ${displayIdent(respelled.readBack)} in its place`
            : '') +
        `, or replace the resource ` +
        `(--replace-resource ${displayIdent(logicalId)}, with --force-stateful-recreation ` +
        `where cdkd refuses that as stateful) to create it without ${name}`,
  };
}

function rowText(refusal: CcWriteOnlyRemovalRefusal): string {
  const { cause, nextStep } = (
    refusal.readbackOmitted === true ? ccReadbackOmittedRemovalText : ccWriteOnlyRemovalText
  )(refusal.logicalId, refusal.resourceType, refusal.property);
  return (
    `${displayIdent(refusal.logicalId)} (${displayIdent(refusal.resourceType)}): ` +
    `${displayIdent(refusal.property)} is removed from the template, but ${cause}. ` +
    `Instead: ${nextStep}.`
  );
}

export function renderCcWriteOnlyRemovalRefusal(
  refusals: readonly CcWriteOnlyRemovalRefusal[],
  stackName: string
): string {
  const kind = refusals.some((refusal) => refusal.readbackOmitted === true)
    ? 'Cloud Control property removal'
    : 'write-only property removal';
  return (
    safeMsg`Refusing to deploy ${displayStackName(stackName)}: ` +
    (refusals.length === 1
      ? `a ${kind} cannot be applied`
      : `${refusals.length} ${kind}s cannot be applied`) +
    `. No resource was changed.\n` +
    refusals.map((refusal) => `  - ${rowText(refusal)}`).join('\n')
  );
}

export function ccWriteOnlyRemovalBlockingReason(refusal: CcWriteOnlyRemovalRefusal): string {
  return `${rowText(refusal)} cdkd deploy refuses this removal before any AWS call that changes a resource.`;
}
