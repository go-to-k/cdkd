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
 * removal changes nothing CloudFormation would change:
 *
 * - the property is a write-only DELETE parameter
 *   (`WRITE_ONLY_DELETE_PARAMETERS`, go-to-k/cdkd#7514) the update does not
 *   read: the delete reads it from the record the removal rewrites, as
 *   CloudFormation's delete reads the last template;
 * - a measured row of {@link CC_WRITE_ONLY_REMOVALS} records the removal as a
 *   no-op under CloudFormation too;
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
    }
  | {
      /** The removal cannot be applied or recorded safely: refused with this cause. */
      readonly verdict: 'refuse';
      readonly measuredOn: string;
      readonly evidence: string;
      readonly cause: string;
      readonly nextStep: string;
    };

/**
 * A removal measured in go-to-k/cdkd#8081 to end in the same AWS state under
 * CloudFormation and under cdkd, which sends nothing for it (a CFn A/B
 * against a Cloud Control deploy of the same two templates).
 */
const MEASURED = {
  verdict: 'no-op-cfn-parity',
  measuredOn: '2026-12-12',
  evidence: '#8081',
} as const satisfies CcWriteOnlyRemovalMeasurement;

/**
 * A write-only row go-to-k/cdkd#8040 measured as `reset` (its A/B against a
 * Cloud Control deploy ended alike), moved here because no `remove` is ever
 * sent for a write-only key: one ledger per (type, property).
 */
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

// A bare removal kept the routes in both CloudFormation and Cloud Control.
// Dropping their definition from the record could lose dependencies on a
// VPC link or another integration target still in use. An actual switch
// to BodyS3Location is handled by the supersession check before this row.
const KEEP_IMPORTED_ROUTES = {
  verdict: 'refuse',
  measuredOn: '2026-12-15',
  evidence: '#8310',
  cause:
    'API Gateway keeps the imported routes and cdkd could lose the dependencies of their integrations',
  nextStep: 'keep Body declared or switch to a new definition with BodyS3Location',
} as const satisfies CcWriteOnlyRemovalMeasurement;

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
  [
    'AWS::ApiGatewayV2::Authorizer',
    {
      AuthorizerCredentialsArn: {
        ...OMISSION_8310,
        cause:
          'the authorizer keeps its invocation role, so dropping its reference can lose a live dependency',
        nextStep: 'keep AuthorizerCredentialsArn declared with the intended role',
      },
      AuthorizerPayloadFormatVersion: {
        ...OMISSION_8310,
        cause:
          'the authorizer keeps its payload format, which determines how the function interprets requests',
        nextStep: 'set AuthorizerPayloadFormatVersion explicitly',
      },
      AuthorizerResultTtlInSeconds: {
        ...OMISSION_8310,
        cause: 'the authorizer keeps the cache lifetime and can still reuse a cached decision',
        nextStep: 'set AuthorizerResultTtlInSeconds explicitly, using zero to disable caching',
      },
      AuthorizerUri: {
        ...OMISSION_8310,
        cause:
          'the authorizer keeps invoking the configured function and removing its reference can lose a live dependency',
        nextStep: 'keep AuthorizerUri declared with the intended target',
      },
      EnableSimpleResponses: {
        ...OMISSION_8310,
        cause: 'the authorizer keeps the response format used to decide access',
        nextStep: 'set EnableSimpleResponses explicitly',
      },
    },
  ],
  [
    'AWS::ApiGatewayV2::Route',
    {
      AuthorizerId: {
        ...OMISSION_8310,
        cause:
          'the route keeps its authorizer, so removing the reference can break deletion of that authorizer',
        nextStep: 'keep AuthorizerId declared while the route uses that authorizer',
      },
      RequestParameters: {
        ...OMISSION_8310,
        cause:
          'the route keeps the required request parameters and may still reject requests without them',
        nextStep: 'declare the intended RequestParameters explicitly',
      },
    },
  ],
  [
    'AWS::Glue::Table',
    {
      TableInput: {
        ...OMISSION_8310,
        cause:
          'CloudFormation requires table metadata, while Cloud Control can keep the table after its definition leaves the record',
        nextStep: 'keep TableInput declared with the intended table metadata',
      },
    },
  ],
  [
    'AWS::Glue::Trigger',
    {
      StartOnCreation: {
        ...OMISSION_8310,
        cause:
          'an active scheduled trigger stays active after omission on both paths, so dropping the flag could hide that jobs can still run',
        nextStep:
          'keep StartOnCreation declared and deactivate the trigger separately to stop scheduled runs',
      },
    },
  ],
  [
    'AWS::Logs::DeliverySource',
    {
      ResourceArn: {
        ...OMISSION_8310,
        cause:
          'CloudFormation requires the source ARN, while Cloud Control can keep the old resource attached',
        nextStep: 'keep ResourceArn declared with the intended source',
      },
    },
  ],
  [
    'AWS::StepFunctions::StateMachine',
    {
      Definition: {
        ...OMISSION_8310,
        cause:
          'the state machine keeps its definition and can still invoke resources referenced by its states',
        nextStep: 'keep Definition declared or supply a new DefinitionString',
      },
      DefinitionSubstitutions: {
        ...OMISSION_8310,
        cause:
          'removing substitutions can leave literal placeholders in the state machine definition',
        nextStep:
          'keep DefinitionSubstitutions declared even with a new definition and update the mapping to match',
      },
    },
  ],
  [
    'AWS::Lambda::Function',
    {
      SnapStart: {
        ...OMISSION_8310,
        cause:
          'removing SnapStart alone resets ApplyOn in CloudFormation, while Cloud Control can keep PublishedVersions unless another property changes',
        nextStep: 'set SnapStart.ApplyOn to None to disable it and keep that setting declared',
      },
    },
  ],
  [
    'AWS::EC2::NatGateway',
    {
      MaxDrainDurationSeconds: {
        ...OMISSION_8310,
        cause:
          'the gateway status does not confirm the drain interval used when an address is removed',
        nextStep: 'keep MaxDrainDurationSeconds declared with the intended interval',
      },
    },
  ],
  [
    'AWS::EFS::FileSystem',
    {
      BypassPolicyLockoutSafetyCheck: {
        ...OMISSION_8310,
        cause:
          'the file system read does not confirm how omitting the lockout check option affects later policy updates',
        nextStep: 'keep BypassPolicyLockoutSafetyCheck explicitly false to retain the safety check',
      },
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
      Body: KEEP_IMPORTED_ROUTES,
      FailOnWarnings: MEASURED_IN_8310,
      CloneFrom: {
        ...OMISSION_8310,
        cause:
          'CloudFormation rejects changes to CloneFrom, while Cloud Control can apply other changes and lose the source from the record',
        nextStep: 'keep CloneFrom declared for the cloned API',
      },
      Mode: MEASURED_IN_8310,
      Parameters: MEASURED_IN_8310,
    },
  ],
  [
    'AWS::ApiGatewayV2::Api',
    {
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
    { CodeS3Location: { ...MEASURED, onlyWhileDeclared: ['Code'] } },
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
  ['AWS::Synthetics::Canary', { StartCanaryAfterCreation: MEASURED_IN_8040 }],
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

/**
 * Whether a sibling top-level property is declared on this deploy: the
 * change's resolved desired bag when the diff carries it, else its diff row's
 * desired side, else the record's value, which an unchanged property keeps.
 */
function siblingDeclared(sibling: string, change: ResourceChange, record: ResourceState): boolean {
  const desired = change.desiredProperties;
  if (desired !== undefined) return swapKeyDeclared(desired, sibling);
  const top = sibling.split('.')[0]!;
  const pc = change.propertyChanges?.find((row) => row.path === top);
  const value = pc !== undefined ? pc.newValue : record.properties?.[top];
  return swapKeyDeclared({ [top]: value }, sibling);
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

/**
 * Whether `bag` declares the swap key at `path` (dot-separated, a nested
 * member such as `PostgreSqlSettings.SecretsManagerSecretId`): a value other
 * than absent, null or `false` (a managed-password flag set to false is no
 * swap). Shared with the rollback keep, whose bag is the restored record.
 */
export function swapKeyDeclared(bag: Record<string, unknown> | undefined, path: string): boolean {
  let value: unknown = bag;
  for (const segment of path.split('.')) {
    if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
    value = Object.hasOwn(value, segment) ? (value as Record<string, unknown>)[segment] : undefined;
  }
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
  /** Whether a sibling is declared on this deploy, for a row's `onlyWhileDeclared`. */
  declared: (sibling: string) => boolean = () => false
):
  | { refused: false; why: 'not-owned' | 'delete-parameter' | 'no-op-cfn-parity' }
  | { refused: true; measurement?: Extract<CcWriteOnlyRemovalMeasurement, { verdict: 'refuse' }> } {
  if (!ccWriteOnlyRemovalLedgerOwns(resourceType, property)) {
    return { refused: false, why: 'not-owned' };
  }
  const row = table.get(resourceType)?.[property];
  if (
    row?.verdict === 'no-op-cfn-parity' &&
    (row.onlyWhileDeclared === undefined || row.onlyWhileDeclared.some(declared))
  ) {
    return { refused: false, why: 'no-op-cfn-parity' };
  }
  if (row?.verdict === 'refuse') return { refused: true, measurement: row };
  if (isRemovableDeleteParameter(resourceType, property)) {
    return { refused: false, why: 'delete-parameter' };
  }
  return { refused: true };
}

/**
 * The plan's in-place updates through Cloud Control that remove a refused
 * write-only top-level property.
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
        (sibling) => siblingDeclared(sibling, change, record)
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
      measured?.nextStep ??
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
