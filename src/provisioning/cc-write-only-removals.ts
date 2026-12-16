/**
 * go-to-k/cdkd#8081: a template that REMOVES a write-only top-level property
 * of a resource updated through Cloud Control.
 *
 * CloudFormation hands the type's update handler the previous template
 * properties, so the handler sees the property go away and can act on it
 * (an `AWS::Cassandra::Table`'s `ReplicaSpecifications` removed: both
 * regions' replica capacity goes back to the table's). Cloud Control applies
 * the patch to the type's READ model, which never holds a write-only
 * property, so `CloudControlProvider.update` strips write-only keys from the
 * previous side and a removal sends nothing the handler can see: the deploy
 * exits 0, the record drops the property, and AWS keeps the last value sent.
 * Neither `cdkd drift` nor `cdkd diff` can show it, as AWS never returns the
 * value.
 *
 * So such a removal is refused before any AWS call of the deploy
 * ({@link findCcWriteOnlyRemovalRefusals}), unless one of these says the
 * removal agrees with CloudFormation:
 *
 * - the property is a write-only DELETE parameter
 *   (`WRITE_ONLY_DELETE_PARAMETERS`, go-to-k/cdkd#7514) the update does not
 *   read: the delete reads it from the record the removal rewrites, as
 *   CloudFormation's delete reads the last template;
 * - a measured row of {@link CC_WRITE_ONLY_REMOVALS} records the removal as a
 *   no-op under CloudFormation too, or the retained inputs reapply the same default;
 * - go-to-k/cdkd#8040's `CC_TOP_LEVEL_REMOVALS` measured the row live: its
 *   verdict decides, there ({@link ccWriteOnlyRemovalLedgerOwns}).
 *
 * A measured row may also be a refusal with its own cause and next step.
 *
 * Nor is a SUPERSEDED removal refused (go-to-k/cdkd#8196): one whose
 * alternative sibling (`Body` / `BodyS3Location`, see
 * `cc-write-only-alternatives.ts`) the same update declares with a new value,
 * which carries the whole new definition to the handler. A bare removal
 * uses its own verdict.
 *
 * Which properties are write-only comes from cdkd's committed registry
 * snapshot (`write-only-snapshot.generated.ts`), the plan having no
 * DescribeType answer; whether the update goes through Cloud Control comes
 * from the caller's route predicate, so a type with an SDK provider is
 * covered while a record routes it through Cloud Control.
 * `tests/unit/provisioning/cc-write-only-removals-population.test.ts` derives
 * every write-only top-level property of every Cloud Control-routed type
 * (go-to-k/cdkd#8241: SDK-provider types a record can route there included)
 * and accounts for delete parameters, measured rows, exclusions from
 * measurement (`scripts/cc-write-only-removal-exclusions.ts`) and rows in
 * `scripts/cc-write-only-removal-refused-baseline.txt` (exact, shrink-only
 * ceiling), so a new write-only property fails until it is decided.
 *
 * Plan-time only: a rollback replay never passes the plan checks
 * (`.claude/rules/provider-replay-and-refusals.md`).
 */
import type { PropertyChange, ResourceChange, ResourceState } from '../types/state.js';
import { isCertainReplacement } from '../analyzer/replacement-certainty.js';
import { displayIdent, displayStackName, safeMsg } from '../utils/display-safe.js';
import { WRITE_ONLY_PATHS_SNAPSHOT } from './write-only-snapshot.generated.js';
import { WRITE_ONLY_DELETE_PARAMETERS } from './cloud-control/write-only-delete-parameters.js';
import { CC_TOP_LEVEL_REMOVALS, topLevelRequiredDecides } from './cc-top-level-removals.js';
import { coerceCfnBoolean } from './config-shape.js';
import { isIntrinsicShaped } from './create-only-properties.js';
import { BATCH_2, RDS_INSTANCE_OMISSIONS } from './cc-write-only-removals-batch-2.js';
import { supersedingAlternative } from './cc-write-only-alternatives.js';
import {
  ccReadbackOmittedRemovalText,
  decideCcReadbackOmittedRemoval,
} from './cc-readback-omitted-removals.js';

/** A measured write-only removal. */
export type CcWriteOnlyRemovalMeasurement =
  | {
      /** CloudFormation's removal changes nothing in AWS either. */
      readonly verdict: 'no-op-cfn-parity';
      readonly measuredOn: string;
      readonly evidence: string;
      /**
       * Not refused only while at least one of these sibling properties is
       * declared on this deploy: a SWAP to another key (a managed password
       * in place of a literal one), which the update sends as an `add` the
       * handler acts on. Measured with the sibling declared; without it the
       * removal is refused like any unmeasured row.
       */
      readonly onlyWhileDeclared?: readonly string[];
      /** An omission measured only when none of these inputs remains in the desired bag. */
      readonly onlyWhileUndeclared?: readonly string[];
    }
  | {
      /** The handler reapplies the default only when ALL of these inputs are resent. */
      readonly verdict: 'reapply-cfn-parity';
      readonly reapplyWith: readonly [string, ...string[]];
      readonly measuredOn: string;
      readonly evidence: string;
    }
  | {
      /** The removal cannot be applied or recorded safely: refused with this cause. */
      readonly verdict: 'refuse';
      readonly measuredOn: string;
      readonly evidence: string;
      readonly cause: string;
      readonly nextStep: string;
    };

/** #8081: omitting this input leaves the same service state on both paths. */
const MEASURED = {
  verdict: 'no-op-cfn-parity',
  measuredOn: '2026-12-12',
  evidence: '#8081',
} as const satisfies CcWriteOnlyRemovalMeasurement;

/** #8040 reset rows live here because write-only keys never send a remove. */
const MEASURED_IN_8040 = {
  verdict: 'no-op-cfn-parity',
  measuredOn: '2026-12-11',
  evidence: '#8040',
} as const satisfies CcWriteOnlyRemovalMeasurement;

/**
 * In-place removals measured in #8310. Both arms kept the REST API
 * routes and applied the accompanying description change. The HTTP API
 * import options were measured only with Body still present. Glue kept
 * the ruleset after dropping its idempotency token.
 */
const MEASURED_IN_8310 = {
  verdict: 'no-op-cfn-parity',
  measuredOn: '2026-12-15',
  evidence: '#8310',
} as const satisfies CcWriteOnlyRemovalMeasurement;

// The measured removal either differs from CloudFormation, leaves a live
// dependency or setting behind, or loses a setting the service cannot verify.
const OMISSION_8310 = {
  verdict: 'refuse',
  measuredOn: '2026-12-15',
  evidence: '#8310',
} as const;

function refuseOmission(cause: string, nextStep: string) {
  return { ...OMISSION_8310, cause, nextStep };
}

// Both inline and S3 imports kept the routes after a bare removal.
// Dropping their definition from the record could lose dependencies on a
// VPC link or another integration target still in use. An actual switch
// between Body and BodyS3Location is handled by the supersession check first.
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

// CloudFormation requires the other half of an AppSync mapping pair.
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

/**
 * The measured rows, by resource type then top-level property. A row moves
 * its property out of the refused baseline.
 *
 * cfn-verdict: cc-write-only-removal-rows (CloudFormation A/Bs in #8081, #8040, #8047 and #8310)
 */
export const CC_WRITE_ONLY_REMOVALS: ReadonlyMap<
  string,
  Readonly<Record<string, CcWriteOnlyRemovalMeasurement>>
> = new Map<string, Readonly<Record<string, CcWriteOnlyRemovalMeasurement>>>([
  ...BATCH_2,
  [
    'AWS::ECS::Cluster',
    {
      ServiceConnectDefaults: refuseOmission(
        'the cluster keeps its default namespace, which new services can still use',
        'keep ServiceConnectDefaults declared or for a top-level resource, preview replacement using the diff command with --replace-resource <LogicalId>'
      ),
    },
  ],
  [
    'AWS::Events::EventBusPolicy',
    {
      Condition: refuseOmission(
        'EventBridge requires a wildcard principal with Condition, so removing the condition can grant access outside the organization',
        'keep Condition declared or use a new StatementId with a Statement that limits access to the intended principals'
      ),
      Action: refuseOmission(
        'EventBridge requires an action without a Statement, and cdkd cannot verify a switch to Statement',
        'keep Action without Statement, or use a new StatementId to replace the policy with a Statement'
      ),
      Principal: refuseOmission(
        'EventBridge requires a principal without a Statement, and cdkd cannot verify a switch to Statement',
        'keep Principal without Statement, or use a new StatementId to replace the policy with a Statement'
      ),
    },
  ],
  [
    'AWS::ApiGatewayV2::Authorizer',
    {
      AuthorizerCredentialsArn: refuseOmission(
        'the authorizer keeps its invocation role, so dropping its reference can lose a live dependency',
        'keep AuthorizerCredentialsArn declared with the intended role'
      ),
      AuthorizerPayloadFormatVersion: refuseOmission(
        'the authorizer keeps its payload format, which determines how the function interprets requests',
        'set AuthorizerPayloadFormatVersion explicitly'
      ),
      AuthorizerResultTtlInSeconds: refuseOmission(
        'the authorizer keeps the cache lifetime and can still reuse a cached decision',
        'set AuthorizerResultTtlInSeconds explicitly, using zero to disable caching'
      ),
      AuthorizerUri: refuseOmission(
        'the authorizer keeps invoking the configured function and removing its reference can lose a live dependency',
        'keep AuthorizerUri declared with the intended target'
      ),
      EnableSimpleResponses: refuseOmission(
        'the authorizer keeps the response format used to decide access',
        'set EnableSimpleResponses explicitly'
      ),
    },
  ],
  [
    'AWS::ApiGatewayV2::Route',
    {
      AuthorizerId: refuseOmission(
        'the route keeps its authorizer, so removing the reference can break deletion of that authorizer',
        'keep AuthorizerId declared while the route uses that authorizer'
      ),
      RequestParameters: refuseOmission(
        'the route keeps the required request parameters and may still reject requests without them',
        'declare the intended RequestParameters explicitly'
      ),
    },
  ],
  [
    'AWS::Glue::Table',
    {
      OpenTableFormatInput: refuseOmission(
        'both update paths removed the Iceberg metadata reference from the table',
        'keep OpenTableFormatInput declared to preserve the Iceberg table'
      ),
      TableInput: refuseOmission(
        'CloudFormation requires table metadata, while Cloud Control can keep the table after its definition leaves the record',
        'keep TableInput declared with the intended table metadata'
      ),
    },
  ],
  [
    'AWS::Glue::Trigger',
    {
      StartOnCreation: refuseOmission(
        'an active scheduled trigger stays active after omission on both paths, so dropping the flag could hide that jobs can still run',
        'keep StartOnCreation declared and deactivate the trigger separately to stop scheduled runs'
      ),
    },
  ],
  [
    'AWS::Logs::DeliverySource',
    {
      ResourceArn: refuseOmission(
        'CloudFormation requires the source ARN, while Cloud Control can keep the old resource attached',
        'keep ResourceArn declared with the intended source'
      ),
    },
  ],
  [
    'AWS::StepFunctions::StateMachine',
    {
      Definition: refuseOmission(
        'the state machine keeps its definition and can still invoke resources referenced by its states',
        'keep Definition declared or supply a new DefinitionString'
      ),
      DefinitionS3Location: refuseOmission(
        'the state machine keeps its definition and can still invoke resources referenced by its states',
        'keep DefinitionS3Location declared or supply a new DefinitionString'
      ),
      DefinitionSubstitutions: refuseOmission(
        'removing substitutions can leave literal placeholders in the state machine definition',
        'keep DefinitionSubstitutions declared even with a new definition and update the mapping to match'
      ),
    },
  ],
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
      // Both arms applied a description edit, but GetApi omitted the flag.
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
      AccessControl: refuseOmission(
        'omitting AccessControl does not prove that S3 removed earlier ACL grants',
        'keep AccessControl declared or for a top-level resource, preview replacement using the diff command with --replace-resource <LogicalId>'
      ),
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
      After: {
        verdict: 'refuse',
        measuredOn: '2026-12-11',
        evidence: '#8040',
        cause:
          'CloudFormation moves the rule to the head of the rule set, while Cloud Control keeps its position',
        nextStep: 'keep After declared with the name of the preceding rule',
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
  [
    'AWS::DMS::Endpoint',
    // Both arms end with the endpoint reading its credentials from the
    // secret and no password (`describe-endpoints`). Measured on PostgreSQL.
    { Password: { ...MEASURED, onlyWhileDeclared: ['PostgreSqlSettings.SecretsManagerSecretId'] } },
  ],
  ['AWS::EC2::LaunchTemplate', { VersionDescription: MEASURED_IN_8040 }],
  [
    'AWS::ElastiCache::ReplicationGroup',
    {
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
    // A type with an SDK provider: these rows apply to a record on the Cloud
    // Control route (`provisionedBy: 'cc-api'`, `--pin-cc-api`), as measured.
    'AWS::RDS::DBInstance',
    {
      ...RDS_INSTANCE_OMISSIONS,
      // Both arms end with a managed master user secret (`describe-db-instances`).
      MasterUserPassword: { ...MEASURED, onlyWhileDeclared: ['ManageMasterUserPassword'] },
      // A request flag: the engine version stays, beside a tag change, on both arms.
      AllowMajorVersionUpgrade: MEASURED,
    },
  ],
  [
    'AWS::Redshift::Cluster',
    // Both arms end with a managed master password secret (`describe-clusters`).
    { MasterUserPassword: { ...MEASURED, onlyWhileDeclared: ['ManageMasterPassword'] } },
  ],
  [
    'AWS::RedshiftServerless::Namespace',
    // Both arms end with a managed admin password secret (`get-namespace`).
    { AdminUserPassword: { ...MEASURED, onlyWhileDeclared: ['ManageAdminPassword'] } },
  ],
  [
    'AWS::AppSync::FunctionConfiguration',
    // Both arms end with the inline code (`get-function`).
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
  [
    'AWS::CodePipeline::Pipeline',
    // A request flag: both arms apply the update beside it alike.
    { RestartExecutionOnUpdate: MEASURED },
  ],
  [
    'AWS::SecretsManager::RotationSchedule',
    // Removed from `false`: both arms fall back to rotating on the update.
    { RotateImmediatelyOnUpdate: MEASURED },
  ],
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
  [
    'AWS::ServiceCatalog::Portfolio',
    // A request flag: `describe-portfolio` is the same on both arms.
    { AcceptLanguage: MEASURED },
  ],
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

/**
 * The top-level write-only delete parameters (go-to-k/cdkd#7514) a removal
 * may drop: every row but a `not-on-delete` one, which the update reads.
 */
function isRemovableDeleteParameter(resourceType: string, property: string): boolean {
  return WRITE_ONLY_DELETE_PARAMETERS.some(
    (row) =>
      row.type === resourceType && row.path === property && row.verdict.kind !== 'not-on-delete'
  );
}

/**
 * The top-level keys `CloudControlProvider.update` strips as write-only, per
 * the committed snapshot: the first segment of every write-only path (a key
 * holding a nested write-only member is stripped whole). Empty for a type the
 * snapshot does not carry.
 */
export function snapshotWriteOnlyTopLevelKeys(resourceType: string): ReadonlySet<string> {
  return new Set((WRITE_ONLY_PATHS_SNAPSHOT.get(resourceType) ?? []).map((path) => path[0]!));
}

/**
 * Whether this ledger, not `CC_TOP_LEVEL_REMOVALS` (go-to-k/cdkd#8040),
 * decides the removal of `property` of `resourceType`: a top-level key the
 * update strips as write-only, for which no Cloud Control `remove` is ever
 * sent. A row #8040 measured live as kept or refused keeps its verdict
 * there. A `reset` row on such a key does not: its premise, that the plain
 * `remove` is right, cannot hold where no `remove` is sent (a lone removal
 * skips the update), so this ledger decides it and #8040's row is to go.
 * A property the top-level required pre-flight decides is neither ledger's
 * (go-to-k/cdkd#8100): the deploy refuses its removal first.
 */
export function ccWriteOnlyRemovalLedgerOwns(resourceType: string, property: string): boolean {
  const row = CC_TOP_LEVEL_REMOVALS.get(resourceType)?.[property];
  return (
    snapshotWriteOnlyTopLevelKeys(resourceType).has(property) &&
    (row === undefined || row.verdict === 'reset') &&
    !topLevelRequiredDecides(resourceType, property)
  );
}

/** One removal refused before any AWS call. */
export interface CcWriteOnlyRemovalRefusal {
  readonly logicalId: string;
  readonly resourceType: string;
  readonly property: string;
  /** The measured refusal row, when there is one; else the generic cause applies. */
  readonly measurement?: Extract<CcWriteOnlyRemovalMeasurement, { verdict: 'refuse' }>;
  /**
   * go-to-k/cdkd#8171: set when the property is not schema write-only but the
   * record's last Cloud Control read-back lacks it
   * (`cc-readback-omitted-removals.ts`), which words the refusal.
   */
  readonly readbackOmitted?: true;
}

/** A recorded value whose removal changes nothing: absent, null, or an empty array. */
function nothingRecorded(value: unknown): boolean {
  return value === undefined || value === null || (Array.isArray(value) && value.length === 0);
}

type SiblingKind = 'swap' | 'source' | 'present';

// calculateDiff keeps the raw template in desiredProperties, but compares
// resolved values. A resolved change can prove an intrinsic true or absent.
function siblingDeclared(
  sibling: string,
  kind: SiblingKind,
  change: ResourceChange,
  record: ResourceState
): boolean {
  const desired = change.desiredProperties;
  const top = sibling.split('.')[0]!;
  const pc = change.propertyChanges?.find((row) => row.path === top);
  // A changing producer may still expose its old value. That proves
  // neither a replacement input nor that a conflicting input is gone.
  if (
    pc?.newValueKnownAfterDeploy ||
    pc?.inPlacePropagated ||
    pc?.replacementPropagated ||
    pc?.maskedExpressionChanged
  )
    return kind === 'present';
  const raw = desired?.[top];
  // A full comparison with no row kept the recorded value, including an
  // absent restore option behind a condition that stayed false.
  const compared = pc !== undefined || change.currentProperties !== undefined;
  if (
    desired !== undefined &&
    !(compared && raw && typeof raw === 'object' && isIntrinsicShaped(raw))
  )
    return swapKeyDeclared(desired, sibling, kind);
  const value = pc !== undefined ? pc.newValue : record.properties?.[top];
  return swapKeyDeclared({ [top]: value }, sibling, kind);
}

/**
 * Whether this update sends a new value for the top-level `sibling`: its diff
 * row declares one, and so does the change's resolved desired bag when the
 * diff carries it (go-to-k/cdkd#8196). An unchanged sibling sends nothing a
 * handler can act on, so it supersedes no removal; nor does one whose whole
 * value is an intrinsic that may resolve to `AWS::NoValue` at deploy time
 * (an `Fn::If`, an `Fn::FindInMap` with a `DefaultValue`, the plan's diff
 * leaving both unresolved), which may send nothing after all.
 */
function siblingSent(sibling: string, change: ResourceChange): boolean {
  const pc = change.propertyChanges?.find((row) => row.path === sibling);
  if (pc === undefined || mayVanish(pc.newValue)) return false;
  const desired = change.desiredProperties;
  return desired === undefined || !mayVanish(desired[sibling]);
}

/**
 * Absent, null, or an intrinsic that may resolve to `AWS::NoValue`: a
 * `Ref: AWS::NoValue`, an `Fn::If` either branch of which may, or an
 * `Fn::FindInMap` whose `DefaultValue` may. Two concrete branches, or a
 * lookup with no such default, always resolve to a value.
 */
function mayVanish(value: unknown): boolean {
  if (value === undefined || value === null) return true;
  if (typeof value !== 'object' || Array.isArray(value)) return false;
  const keys = Object.keys(value);
  if (keys.length !== 1) return false;
  const key = keys[0]!;
  const inner = (value as Record<string, unknown>)[key];
  if (key === 'Ref') return inner === 'AWS::NoValue';
  if (key === 'Fn::If') {
    // An unexpected shape is treated as one that may vanish.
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

/**
 * Whether the change's resolved desired bag (else its diff rows) declares
 * `key`: a `Ref: AWS::NoValue` declares nothing, while any other intrinsic
 * counts as declared, so a key that may hold a value blocks.
 */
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

/** Absent, null, or a literal `Ref: AWS::NoValue`. */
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

/** Dot-separated path. A password swap requires proof of management. */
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
  if (
    path === 'ManageMasterUserPassword' ||
    path === 'ManageMasterPassword' ||
    path === 'ManageAdminPassword'
  )
    return coerceCfnBoolean(value) === true;
  return value !== undefined && value !== null && coerceCfnBoolean(value) !== false;
}

/** Whether a removal of `property` of `resourceType` is refused, and the measured row if any. */
export function decideCcWriteOnlyRemoval(
  resourceType: string,
  property: string,
  table: ReadonlyMap<
    string,
    Readonly<Record<string, CcWriteOnlyRemovalMeasurement>>
  > = CC_WRITE_ONLY_REMOVALS,
  /** Whether a sibling is declared on this deploy, for a conditional row. */
  declared: (sibling: string, kind: SiblingKind) => boolean = () => false
):
  | {
      refused: false;
      why: 'not-owned' | 'delete-parameter' | 'no-op-cfn-parity' | 'reapply-cfn-parity';
    }
  | { refused: true; measurement?: Extract<CcWriteOnlyRemovalMeasurement, { verdict: 'refuse' }> } {
  if (!ccWriteOnlyRemovalLedgerOwns(resourceType, property)) {
    return { refused: false, why: 'not-owned' };
  }
  const row = table.get(resourceType)?.[property];
  if (
    row?.verdict === 'no-op-cfn-parity' &&
    (row.onlyWhileDeclared === undefined ||
      row.onlyWhileDeclared.some((key) => declared(key, 'swap'))) &&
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
  if (row?.verdict === 'refuse') return { refused: true, measurement: row };
  if (isRemovableDeleteParameter(resourceType, property)) {
    return { refused: false, why: 'delete-parameter' };
  }
  return { refused: true };
}

/**
 * In-place Cloud Control updates that remove a refused write-only property.
 *
 * A row is judged from the diff's own property change (its resolved desired
 * side is `undefined`, so a condition-collapsed `AWS::NoValue` counts) and
 * the RECORD's value, which must hold something to remove. Not refused: a
 * resource this deploy CERTAINLY replaces (the new resource is created
 * without the property), a `--recreate-via-*` target, a record of another
 * type, and an update `routesToCloudControl` sends to an SDK provider, which
 * is handed the previous properties as CloudFormation's handler is. The
 * predicate is asked only for a resource with a candidate removal.
 */
export function findCcWriteOnlyRemovalRefusals(input: {
  changes: ReadonlyMap<string, ResourceChange>;
  stateResources: Record<string, ResourceState>;
  /** Whether this resource's update goes through Cloud Control. */
  routesToCloudControl: (
    logicalId: string,
    change: ResourceChange,
    record: ResourceState
  ) => boolean;
  /** This stack's `--recreate-via-*` targets, which are re-created rather than updated. */
  recreateTargetIds?: ReadonlySet<string> | undefined;
  /** The measured rows; tests pass their own. */
  table?: ReadonlyMap<string, Readonly<Record<string, CcWriteOnlyRemovalMeasurement>>>;
  /**
   * go-to-k/cdkd#8171: receives each removal whose read-back omission is
   * UNPROVEN (`cc-readback-omitted-removals.ts`): it deploys, with a warning.
   */
  onUnprovenReadbackOmission?: (row: CcWriteOnlyRemovalRefusal) => void;
}): CcWriteOnlyRemovalRefusal[] {
  const refused: CcWriteOnlyRemovalRefusal[] = [];
  for (const [logicalId, change] of input.changes) {
    if (change.changeType !== 'UPDATE') continue;
    if (!Object.hasOwn(input.stateResources, logicalId)) continue;
    const record = input.stateResources[logicalId];
    if (record === undefined || record.resourceType !== change.resourceType) continue;
    if (input.recreateTargetIds?.has(logicalId) === true) continue;
    const propertyChanges: readonly PropertyChange[] = change.propertyChanges ?? [];
    if (propertyChanges.some(isCertainReplacement)) continue;
    const candidates: CcWriteOnlyRemovalRefusal[] = [];
    const warned: CcWriteOnlyRemovalRefusal[] = [];
    for (const pc of propertyChanges) {
      if (pc.newValue !== undefined) continue;
      if (nothingRecorded(record.properties?.[pc.path])) continue;
      // go-to-k/cdkd#8196: a declared alternative carries the new definition.
      const sent = (sibling: string): boolean => siblingSent(sibling, change);
      const declared = (key: string): boolean => keyDeclared(key, change, record);
      if (supersedingAlternative(change.resourceType, pc.path, sent, declared) !== undefined) {
        continue;
      }
      const decision = decideCcWriteOnlyRemoval(
        change.resourceType,
        pc.path,
        input.table,
        (sibling, kind) => siblingDeclared(sibling, kind, change, record)
      );
      if (!decision.refused) {
        // go-to-k/cdkd#8171: not schema write-only, but the record's last
        // Cloud Control read-back lacks it; see the module.
        if (decision.why === 'not-owned') {
          const omitted = decideCcReadbackOmittedRemoval(change.resourceType, pc.path, record);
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

/** The error code of the deploy's refusal. */
export const CC_WRITE_ONLY_REMOVAL_REFUSED = 'CC_WRITE_ONLY_REMOVAL_REFUSED';

/**
 * Why a write-only removal cannot be applied, and what to do instead: the
 * measured row's words, else the class's. Shared with the rollback keep
 * (`replay-cc-removal-keep.ts`). Names properties only, never values.
 */
export function ccWriteOnlyRemovalText(
  logicalId: string,
  resourceType: string,
  property: string
): { cause: string; nextStep: string } {
  const row = CC_WRITE_ONLY_REMOVALS.get(resourceType)?.[property];
  const measured = row?.verdict === 'refuse' ? row : undefined;
  const name = displayIdent(property);
  return {
    cause:
      measured?.cause ??
      `${name} is write-only, so Cloud Control never reads it back and cdkd cannot send its ` +
        `removal: AWS would keep the value last sent while the record drops it, where ` +
        `CloudFormation hands the handler the previous value to act on`,
    nextStep:
      measured?.nextStep.replace('<LogicalId>', () => displayIdent(logicalId)) ??
      `keep ${name} declared with the value AWS should hold, or replace the resource ` +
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

/** The deploy's refusal message. Names properties only, never their values. */
export function renderCcWriteOnlyRemovalRefusal(
  refusals: readonly CcWriteOnlyRemovalRefusal[],
  stackName: string
): string {
  // go-to-k/cdkd#8171: a read-back-omitted row is no write-only property.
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

/** One `cdkd diff` `blocking` line per refused removal. */
export function ccWriteOnlyRemovalBlockingReason(refusal: CcWriteOnlyRemovalRefusal): string {
  return `${rowText(refusal)} cdkd deploy refuses this removal before any AWS call.`;
}
