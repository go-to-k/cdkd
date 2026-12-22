/**
 * Tier-2 stateful-candidate derivation (issue [#2553]).
 *
 * `STATEFUL_TYPES` (`src/provisioning/stateful-types.ts`) has two mechanical
 * lower bounds — the `DeletionPolicy: Snapshot`-capable union in
 * `src/provisioning/final-snapshot.ts`, and the providers whose `delete()`
 * consumes `DeleteContext.forceDataDelete`. BOTH can only see types cdkd has
 * an SDK provider for, because both are derived from
 * `src/provisioning/providers/**` and `register-providers.ts`. The larger
 * population by an order of magnitude — tier 2, the types with no SDK
 * provider that route through Cloud Control API — had no derivation at all,
 * and the hand passes that widened the guard list (PR #2519, issue #2548)
 * were both walks of the provider directory, so they could not have seen it.
 *
 * This script is the third bound, and the first one that reads tier 2. It
 * proposes CANDIDATES; it does not decide. For every tier-2 type it reads the
 * CloudFormation registry schema — the same artifact
 * `src/provisioning/create-only-properties.ts` resolves at diff time, via the
 * same `cloudformation:DescribeType` call — and keeps a type when BOTH hold:
 *
 *   1. The schema declares at least one `createOnlyProperties` entry. Without
 *      one, no property change can drive a replacement, so the guard has
 *      nothing to protect on a plain `cdkd deploy`: the type is unreachable by
 *      the paths issue #2514 is about. WITH one, a rename lands as a
 *      property-driven replacement that a plain deploy reaches with no flag —
 *      `src/analyzer/diff-calculator.ts` consults the hand-authored
 *      `ReplacementRulesRegistry` first and falls back to
 *      `create-only-properties.ts`'s schema resolution for every type the
 *      registry does not cover, which is all but a handful of tier 2 (the
 *      ones with a rule, such as `AWS::EC2::Volume` and
 *      `AWS::Lambda::Version`; the rest take the schema fallback). A registry rule is
 *      deliberately NOT an exemption here: it makes the replacement
 *      classification more certain, not less.
 *   2. At least one DATA-BEARING SIGNAL fires on the schema's own property
 *      names — see {@link STATEFUL_SIGNALS}. This is the "its delete is not
 *      obviously a pointer-drop" half of the issue's criterion, and it is a
 *      heuristic by construction: no AWS-published artifact states "deleting
 *      this destroys user data" for a CFn type. What makes it checkable rather
 *      than a hunch is that each signal is a property AWS only puts on a type
 *      that stores something (you do not give a pointer a backup retention
 *      period), the signals are calibrated against the real tier-2 corpus, and
 *      `tests/unit/scripts/stateful-candidates.test.ts` holds a floor AND a
 *      ceiling per signal so neither an inert signal nor one that fires on
 *      everything can pass as a derivation.
 *
 * The output is therefore a REVIEW QUEUE, and the fence is a disposition
 * requirement rather than a containment: every candidate must be either in
 * `STATEFUL_TYPES` or in {@link NOT_GUARDED} with a reason. A tier-2 type that
 * gains a createOnly property or a storage-shaped property in a future AWS
 * schema revision becomes a candidate, is dispositioned by neither, and reds
 * the fence — which is the property the issue asked for and the reason a hand
 * pass over the tier-2 population was the wrong deliverable.
 *
 * Outputs (atomic write via `.tmp` + rename, mirroring
 * `scripts/audit-provider-coverage.ts`):
 *   docs/_generated/stateful-candidates.json — machine-readable cache.
 *   docs/_generated/stateful-candidates.md   — human-readable review queue.
 *
 * Usage:
 *   node scripts/audit-stateful-candidates.ts              # offline: summary from cache
 *   node scripts/audit-stateful-candidates.ts --regenerate # call AWS; rewrite cache
 *   node scripts/audit-stateful-candidates.ts --check      # offline: cache vs guard list
 *
 * Regeneration issues a `cloudformation:DescribeType` per tier-2 type, so
 * budget the same 10-30 minutes as
 * `vp run audit:coverage:regenerate` and expect the same throttling. Raw
 * schemas are cached under the gitignored `.cache/cfn-tier2-schemas/` so a
 * re-derivation after a signal change costs no AWS calls (`--regenerate`
 * reuses a cached schema unless `--refetch` is passed).
 *
 * Deliberately NOT in `vp run gen:all-matrices` and NOT a CI staleness guard,
 * for the same reason `audit:coverage:regenerate` is excluded: it needs AWS
 * credentials and tens of minutes. `--check` is the offline half CI and
 * `/verify-pr` can afford, and it is what the unit fence duplicates. The
 * live half runs daily in `.github/workflows/coverage-refresh.yml`, whose bot
 * PR carries the regenerated report, so a schema revision that makes a type
 * a new candidate reds `--check` in that PR's CI (go-to-k/cdkd#8060). That
 * CI starts only once the PR is closed and reopened, and while one refresh PR
 * is open the next run opens none, so the catch waits on the open PR.
 * Deriving offline from the public schema bundle would be no faster (its
 * snapshot is refreshed by a daily bot PR too) and would miss the types the
 * bundle lacks.
 *
 * `--check` also runs the whole-registry layer (#8241, see
 * `registryPopulation`): every type with a create-only property in the
 * committed captures, any tier, signal or not, needs a verdict.
 */

import { mkdirSync, readFileSync, readdirSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DescribeTypeCommand } from '@aws-sdk/client-cloudformation';
import pLimit from 'p-limit';
// NOTE: Node 24 native TS strip resolves imports literally — it does NOT
// rewrite `.js` to `.ts`. See the same note in
// `scripts/audit-provider-coverage.ts`.
import { getAwsClients } from '../src/utils/aws-clients.ts';
import { STATEFUL_TYPES } from '../src/provisioning/stateful-types.ts';
import { isRetryableDescribeTypeError } from './audit-provider-coverage.ts';
import { escapeCell } from './markdown-table.ts';

const SCHEMA_VERSION = 1;

const DEFAULT_CONCURRENCY = 3;
const DEFAULT_RETRY_DELAYS_MS = [1000, 2000, 4000, 8000, 16000, 16000, 16000] as const;
/** Backoff for `fetchSchemaDocuments`'s serial re-read: at most ~10s a type. */
const SERIAL_RETRY_DELAYS_MS = [2000, 8000] as const;
/** More misses than this is an outage; the serial re-read is skipped. */
const SERIAL_RETRY_CAP = 25;

const __filename = fileURLToPath(import.meta.url);
const REPO_ROOT = resolve(dirname(__filename), '..');
const COVERAGE_JSON = resolve(REPO_ROOT, 'docs/_generated/provider-coverage.json');
const SCHEMA_CACHE_DIR = resolve(REPO_ROOT, '.cache/cfn-tier2-schemas');
const OUTPUT_JSON = resolve(REPO_ROOT, 'docs/_generated/stateful-candidates.json');
const OUTPUT_MARKDOWN = resolve(REPO_ROOT, 'docs/_generated/stateful-candidates.md');

/**
 * A data-bearing signal: a rule over either the resource type's TOP-LEVEL
 * registry schema property names, or the type name's own last segment.
 *
 * Property-name signals are top-level only, and that is a deliberate
 * under-approximation. Nested definitions carry the same words for unrelated
 * reasons — an `AWS::Something::Config` with a nested
 * `LogConfiguration.RetentionInDays` describes the LOGS it configures, not
 * itself — so matching them would fire on configuration types by the hundred
 * and the ceiling in the fence would go red. A type that stores something
 * declares the storage knob at the top level, where CloudFormation users set
 * it.
 *
 * The `type-name` scope exists because the property-name family has a MEASURED
 * blind spot, not as a shortcut: a type whose contents are entirely
 * out-of-band declares nothing about them. `AWS::Backup::BackupVault` — one of
 * the types issue #2553 names — has properties `AccessPolicy`,
 * `BackupVaultArn`, `BackupVaultName`, `BackupVaultTags`, `EncryptionKeyArn`,
 * `LockConfiguration` and `Notifications`, every one a pointer or a setting,
 * while the recovery points the vault holds appear nowhere in the schema. No
 * property-shaped rule can see that vault, and the same is true of a
 * repository, a collection and a bucket. The last name segment is the only
 * mechanical thing left that distinguishes them, so it is used with a tight
 * noun list and its false positives are dispositioned in {@link NOT_GUARDED}
 * rather than pattern-tuned away — a disposition is visible in the generated
 * review queue, a narrowed regex is not.
 */
export interface StatefulSignal {
  /** Stable key recorded per candidate in the JSON output. */
  readonly key: string;
  /** What the signal claims about a type it fires on. Rendered in the .md. */
  readonly rationale: string;
  /**
   * What {@link pattern} is tested against: every top-level property name, or
   * the LAST `::`-separated segment of the type name.
   */
  readonly scope: 'property-name' | 'type-name';
  readonly pattern: RegExp;
}

/**
 * The signal set, calibrated against the real tier-2 corpus (see the
 * per-signal counts in `docs/_generated/stateful-candidates.md`).
 *
 * Every pattern is anchored on a WHOLE property name rather than a substring,
 * because the substring spellings all over-fire: an unanchored `/Backup/`
 * matches `BackupPlanId` on `AWS::Backup::BackupSelection` (a pointer to a
 * plan, storing nothing), and an unanchored `/Retention/` matches every
 * type that configures retention SOMEWHERE ELSE.
 */
export const STATEFUL_SIGNALS: readonly StatefulSignal[] = [
  {
    key: 'snapshot-or-backup',
    scope: 'property-name',
    rationale:
      'The type declares a snapshot / backup / restore-from property. AWS adds ' +
      'those to a type whose contents survive independently of the resource, ' +
      'which is a statement that the resource has contents.',
    pattern:
      /^(SnapshotArns?|SnapshotName|SnapshotIdentifier|SnapshotWindow|SnapshotRetentionLimit|SourceSnapshotName|FinalSnapshotName|BackupRetentionPeriod|BackupWindow|BackupPolicy|BackupId|AutomaticBackupRetentionDays|DailyAutomaticBackupStartTime|PointInTimeRecoverySpecification|RestoreFrom|RestoreToTime|SourceBackupId)$/,
  },
  {
    key: 'retention-window',
    scope: 'property-name',
    rationale:
      'The type declares its own retention period. A retention window is a ' +
      'promise about how long WRITTEN DATA is kept, so the resource holds ' +
      'writes rather than pointing at them.',
    pattern:
      /^(RetentionPeriod|RetentionInDays|RetentionDays|RetentionProperties|MagneticStoreRetentionPeriodInDays|MemoryStoreRetentionPeriodInHours|DataRetentionInHours|MessageRetentionPeriod)$/,
  },
  {
    key: 'storage-capacity',
    scope: 'property-name',
    rationale:
      'The type declares provisioned storage. A resource you size in gibibytes ' +
      'or provisioned IOPS has a disk, and DELETE + CREATE hands back an empty one.',
    pattern:
      /^(AllocatedStorage|StorageCapacity|StorageType|StorageEncrypted|StorageConfiguration|VolumeSize|DataStorageSizeLimitGB|NumberOfNodes|NodeType|ShardConfiguration|NumShards)$/,
  },
  {
    key: 'deletion-protection',
    scope: 'property-name',
    rationale:
      'The type has a deletion-protection switch. AWS ships one where an ' +
      'accidental delete is expensive to undo, which is the same judgement ' +
      'this guard makes.',
    pattern:
      /^(DeletionProtection|DeletionProtectionEnabled|EnableDeletionProtection|DeletionPolicy|DeletionProtectionCheck)$/,
  },
  {
    key: 'encryption-at-rest',
    scope: 'property-name',
    rationale:
      'The type declares encryption AT REST specifically (not a generic ' +
      '`KmsKeyId`, which every type that encrypts anything in transit or in a ' +
      'log also carries). Data at rest is data the resource stores.',
    pattern:
      /^(EncryptionAtRest|EncryptionAtRestOptions|AtRestEncryptionEnabled|DataEncryption|EncryptionInfo|EncryptionConfiguration)$/,
  },
  {
    key: 'data-store-noun',
    scope: 'type-name',
    rationale:
      'The type name ends in a noun AWS uses for a thing that HOLDS things — ' +
      'the only mechanical signal left for a type whose contents are entirely ' +
      'out-of-band and therefore absent from its schema (a vault, a repository, ' +
      'a collection). Deliberately the noisiest signal: its false positives are ' +
      'dispositioned in `NOT_GUARDED`, not tuned out of the pattern.',
    // Anchored on the LAST segment, so `AWS::EC2::LocalGatewayRouteTable`
    // matches on `Table` and gets a disposition, while a type merely mentioning
    // a store in the middle of its name does not. Nouns AWS also uses for pure
    // configuration containers — `Group`, `Environment`, `Pool`, `Queue`,
    // `Namespace`, `Registry`, `Fleet`, `Instance` — are deliberately OUT: on
    // the corpus they contributed dozens of types with nothing to lose
    // (`AWS::CodeDeploy::DeploymentGroup`, `AWS::Batch::JobQueue`,
    // `AWS::AutoScaling::WarmPool`), and a signal whose hits are almost all
    // dispositions stops being read.
    pattern:
      /(Cluster|Database|Table|Vault|Bucket|FileSystem|Volume|Warehouse|Collection|Repository|DataStore|Datastore|Lake|Ledger|Journal|Archive|Index|KeyValueStore|Domain)$/,
  },
];

/** One tier-2 type the derivation proposes for review. */
export interface StatefulCandidate {
  readonly typeName: string;
  /** Raw `createOnlyProperties` paths from the registry schema, sorted. */
  readonly createOnlyProperties: readonly string[];
  /** Keys of the signals that fired, sorted. */
  readonly signals: readonly string[];
  /** Whether the type is currently in `STATEFUL_TYPES`. */
  readonly guarded: boolean;
}

/** Machine-readable output shape. */
export interface StatefulCandidateReport {
  readonly schemaVersion: number;
  readonly generatedAt: string;
  readonly summary: {
    readonly tier2Count: number;
    readonly schemasRead: number;
    readonly withCreateOnly: number;
    /**
     * Schemas that parsed but declare NO top-level properties.
     *
     * Measured 0 over the real corpus, and that is what makes the field
     * useful: a truncated or half-written cache file parses as `{}`, counts as
     * READ, contributes no createOnly and no signal, and is therefore
     * indistinguishable from a type honestly cleared. `unreadable` cannot see
     * it — the file exists and parses. This count can, and its ceiling is 0.
     */
    readonly schemasWithNoProperties: number;
    readonly candidateCount: number;
    readonly guardedCount: number;
    readonly unguardedCount: number;
    /** How many candidates each signal contributed to, by signal key. */
    readonly signalCounts: Readonly<Record<string, number>>;
  };
  readonly candidates: readonly StatefulCandidate[];
  /** Tier-2 types whose schema could not be read; excluded from the derivation. */
  readonly unreadable: readonly string[];
}

/**
 * The subset of a CloudFormation registry schema this derivation reads.
 * Everything else in the document is ignored.
 */
export interface RegistrySchema {
  readonly typeName?: string;
  readonly createOnlyProperties?: readonly string[];
  readonly properties?: Readonly<Record<string, unknown>>;
}

/**
 * Top-level property names, in schema order.
 *
 * `properties` is the object CloudFormation template authors write into, so
 * its KEYS are exactly the top-level property names. Every tier-2 schema
 * measured has one — `FLOORS.maxSchemasWithNoProperties` is 0 for that reason —
 * so a schema without one is not a quiet "contributes no signal" case: it is
 * either a truncated cache file or a genuinely new registry shape, and both
 * want a human. `deriveReport` COUNTS them rather than throwing — the count is
 * what `FLOORS.maxSchemasWithNoProperties` reads; the types themselves are not
 * recorded, so the remedy is to re-run with `--regenerate --refetch` rather
 * than to look one up in the report.
 */
export function topLevelPropertyNames(schema: RegistrySchema): string[] {
  return Object.keys(schema.properties ?? {});
}

/** The last `::`-separated segment of a CloudFormation type name. */
export function lastTypeSegment(typeName: string): string {
  const parts = typeName.split('::');
  return parts[parts.length - 1] ?? typeName;
}

/**
 * Signal keys that fire, sorted for diff-stable output.
 *
 * `typeName` is taken as an ARGUMENT rather than read off `schema.typeName`:
 * the derivation walks the tier-2 list from `provider-coverage.json`, and the
 * name it looked the type up BY is the one the guard list would have to
 * contain. A schema whose own `typeName` disagrees (a stale cache entry, a
 * hand-edited fixture) must not be able to move a signal onto a different type.
 */
export function signalsFor(typeName: string, schema: RegistrySchema): string[] {
  const names = topLevelPropertyNames(schema);
  const segment = lastTypeSegment(typeName);
  return STATEFUL_SIGNALS.filter((signal) =>
    signal.scope === 'type-name'
      ? signal.pattern.test(segment)
      : names.some((name) => signal.pattern.test(name))
  )
    .map((signal) => signal.key)
    .sort();
}

/**
 * Decide whether a tier-2 type is a candidate, and why.
 *
 * Returns `undefined` for a non-candidate so callers can distinguish "read the
 * schema, not a candidate" from "could not read the schema" (the latter lands
 * in `unreadable`, because a type whose schema never arrived has NOT been
 * cleared — treating an unread schema as a clean result is the failed-clean
 * shape this repo has been bitten by).
 */
export function classifyCandidate(
  typeName: string,
  schema: RegistrySchema,
  guardList: ReadonlySet<string> = STATEFUL_TYPES
): StatefulCandidate | undefined {
  const createOnlyProperties = [...(schema.createOnlyProperties ?? [])].sort();
  if (createOnlyProperties.length === 0) {
    return undefined;
  }
  const signals = signalsFor(typeName, schema);
  if (signals.length === 0) {
    return undefined;
  }
  return {
    typeName,
    createOnlyProperties,
    signals,
    guarded: guardList.has(typeName),
  };
}

/**
 * Tier-2 candidates this repo has REVIEWED and deliberately left unguarded,
 * each with the reason.
 *
 * This is the escape hatch that keeps the fence usable: the derivation is a
 * heuristic and will propose types whose delete really is a pointer-drop. An
 * entry here is a decision, not a suppression, so it carries the argument the
 * same way an entry in `STATEFUL_TYPES` does.
 *
 * `tests/unit/scripts/stateful-candidates.test.ts` fences BOTH directions:
 * every candidate must be guarded or listed here, AND every entry here must
 * still be a candidate or a type of the whole-registry population (a
 * create-only property, any tier; #8241) — an entry that is neither (renamed,
 * schema changed) is dead weight that would silently absorb a future type of
 * the same name.
 */
export const NOT_GUARDED: ReadonlyMap<string, string> = new Map([
  // The rule every entry below is decided by, stated once so a future entry
  // has something to be measured against. A candidate is left UNGUARDED only
  // when one of these holds, each checked against the type's own registry
  // schema rather than recalled:
  //
  //   (a) DECLARED CONTENT — everything the resource holds is written in the
  //       CloudFormation template, or in a sibling template resource, so
  //       DELETE + CREATE restores it. A route table whose routes are separate
  //       resources is the shape.
  //   (b) POINTER OR GROUPING — the resource references storage that OUTLIVES
  //       it. A global cluster over regional clusters, a storage config naming
  //       an S3 bucket.
  //   (c) NO CONTENT — the resource stores nothing at all; what it loses on a
  //       delete is in-flight or derived.
  //
  // Anything else is guarded, INCLUDING the cases where the answer is not
  // repo-derivable. That is the same fail-safe the `AWS::KMS::ReplicaKey` and
  // `AWS::Rbin::Rule` entries in `stateful-types.ts` are on: an
  // unprovable emptiness must not read as empty. The cost of being wrong in
  // that direction is one `--force-stateful-recreation` flag; the cost of
  // being wrong in the other is the user's data.
  // Replacement fixtures and L2 types (#8310), checked against the registry property,
  // create-only and read-only captures. Keep ambiguous cases guarded.
  [
    'AWS::EC2::DHCPOptions',
    '(a) DomainName, DNS, NetBIOS, NTP and lease settings define the options. The association and VPC are separate.',
  ],
  [
    'AWS::EC2::VPCDHCPOptionsAssociation',
    '(b) DhcpOptionsId and VpcId identify an existing options set and VPC. Both outlive the association.',
  ],
  [
    'AWS::IAM::GroupPolicy',
    '(a) PolicyDocument describes the inline policy on GroupName. Group membership is independent.',
  ],
  [
    'AWS::IoT::ThingType',
    '(a) ThingTypeProperties and DeprecateThingType describe the type. Things are separate resources.',
  ],
  [
    'AWS::Route53::RecordSetGroup',
    '(a) RecordSets declares the complete batch of records for a separate hosted zone.',
  ],
  [
    'AWS::Route53Resolver::ResolverRule',
    '(a) DomainName, RuleType, TargetIps and ResolverEndpointId define DNS routing. No query data is stored.',
  ],
  [
    'AWS::ApiGateway::Authorizer',
    '(a) AuthorizerUri, provider ARNs and identity settings define the authorizer. Only cached results expire.',
  ],
  [
    'AWS::ApiGateway::BasePathMapping',
    '(b) BasePath and DomainName route to a separate RestApiId and Stage.',
  ],
  [
    'AWS::ApiGateway::DomainName',
    '(b) The custom domain references ACM certificate ARNs. Both certificates and API resources are independent.',
  ],
  [
    'AWS::ApiGateway::GatewayResponse',
    '(a) ResponseType, StatusCode, ResponseTemplates and ResponseParameters describe the error response.',
  ],
  [
    'AWS::ApiGateway::Method',
    '(a) HttpMethod, integration, authorization and responses define one method. The integration target survives.',
  ],
  [
    'AWS::ApiGateway::Model',
    '(a) Schema and ContentType fully describe the model on RestApiId.',
  ],
  [
    'AWS::ApiGateway::RequestValidator',
    '(a) ValidateRequestBody and ValidateRequestParameters declare the validation rules.',
  ],
  [
    'AWS::ApiGateway::Resource',
    '(a) ParentId and PathPart define the path. Methods are separate resources.',
  ],
  [
    'AWS::ApiGateway::UsagePlanKey',
    '(b) Associates KeyId with UsagePlanId. Neither the API key nor the plan belongs to the association.',
  ],
  [
    'AWS::ApiGateway::VpcLink',
    '(b) TargetArns point to independent load balancers. The link holds no requests.',
  ],
  [
    'AWS::ApiGatewayV2::Api',
    '(a) Body or BodyS3Location supplies the API definition. Quick-create uses Target and RouteKey, otherwise routes and integrations are separate resources.',
  ],
  [
    'AWS::ApiGatewayV2::ApiMapping',
    '(b) ApiId and Stage select an independent API behind a custom DomainName.',
  ],
  [
    'AWS::ApiGatewayV2::Authorizer',
    '(a) AuthorizerUri, JwtConfiguration and identity settings define the authorizer. Cached decisions are derived.',
  ],
  [
    'AWS::ApiGatewayV2::DomainName',
    '(b) DomainNameConfigurations reference independent certificates. The API mappings are separate resources.',
  ],
  [
    'AWS::ApiGatewayV2::Integration',
    '(a) IntegrationUri, templates and parameter mappings configure calls to an independent backend.',
  ],
  [
    'AWS::ApiGatewayV2::Route',
    '(a) RouteKey, Target and authorization settings define the route. The integration survives.',
  ],
  [
    'AWS::ApiGatewayV2::RouteResponse',
    '(a) RouteResponseKey, models and parameters declare the response for RouteId.',
  ],
  [
    'AWS::ApiGatewayV2::VpcLink',
    '(a) SecurityGroupIds and SubnetIds define network access to separate targets.',
  ],
  [
    'AWS::AppConfig::Deployment',
    '(b) ConfigurationVersion selects a separate configuration. DeploymentNumber and State track rollout.',
  ],
  [
    'AWS::AppConfig::DeploymentStrategy',
    '(a) GrowthFactor, GrowthType and deployment and bake times describe the rollout strategy.',
  ],
  [
    'AWS::AppConfig::ExtensionAssociation',
    '(b) Links a version of ExtensionIdentifier to ResourceIdentifier with declared parameters.',
  ],
  [
    'AWS::AppConfig::HostedConfigurationVersion',
    '(a) Content and ContentType supply the complete payload of this one hosted version.',
  ],
  [
    'AWS::AppMesh::GatewayRoute',
    '(a) Spec supplies the gateway route on the named virtual gateway.',
  ],
  [
    'AWS::AppMesh::Mesh',
    '(a) Spec configures the mesh. Its virtual nodes, services and routes are separate resources.',
  ],
  [
    'AWS::AppMesh::Route',
    '(a) Spec supplies route matching and forwarding on VirtualRouterName.',
  ],
  [
    'AWS::AppMesh::VirtualGateway',
    '(a) Spec declares the gateway listeners and backends. Routes are separate resources.',
  ],
  [
    'AWS::AppMesh::VirtualNode',
    '(a) Spec defines the virtual node and service discovery settings. The workload runs elsewhere.',
  ],
  [
    'AWS::AppMesh::VirtualRouter',
    '(a) Spec declares listeners. Routes on the virtual router are separate resources.',
  ],
  [
    'AWS::AppMesh::VirtualService',
    '(a) Spec identifies the service provider. The workloads it routes to are independent.',
  ],
  [
    'AWS::AppSync::ChannelNamespace',
    '(a) HandlerConfigs, code or CodeS3Location and auth modes define the namespace. Published events are transient.',
  ],
  [
    'AWS::AppSync::DataSource',
    '(b) The data source config points at an independent backend such as a DynamoDB table or Lambda function.',
  ],
  [
    'AWS::AppSync::DomainName',
    '(b) DomainName selects a certificate by CertificateArn. The certificate and API survive.',
  ],
  [
    'AWS::AppSync::DomainNameApiAssociation',
    '(b) Associates DomainName and ApiId without owning either.',
  ],
  [
    'AWS::AppSync::FunctionConfiguration',
    '(a) Code, mapping templates or their S3 locations and DataSourceName define the function.',
  ],
  [
    'AWS::AppSync::SourceApiAssociation',
    '(b) Links SourceApiIdentifier to MergedApiIdentifier. Merge status and timestamps are derived.',
  ],
  [
    'AWS::AutoScaling::LaunchConfiguration',
    '(a) ImageId, UserData and block device mappings describe launches. Existing instances are separate.',
  ],
  [
    'AWS::AutoScaling::LifecycleHook',
    '(a) LifecycleTransition, notification target and timeout define the hook. Pending transitions are in flight.',
  ],
  [
    'AWS::AutoScaling::ScalingPolicy',
    '(a) Target tracking, scaling steps and adjustment settings configure the separate AutoScalingGroupName.',
  ],
  [
    'AWS::AutoScaling::ScheduledAction',
    '(a) Recurrence, time bounds and desired capacity define an action on a separate Auto Scaling group.',
  ],
  [
    'AWS::Backup::BackupSelection',
    '(b) BackupSelection identifies resources for BackupPlanId. Recovery points belong to vaults.',
  ],
  [
    'AWS::Batch::JobDefinition',
    '(a) ContainerProperties, EcsProperties, EksProperties or NodeProperties and parameters define a job revision. Job input and output live elsewhere.',
  ],
  [
    'AWS::Batch::SchedulingPolicy',
    '(a) FairsharePolicy and QuotaSharePolicy define scheduling rules for separate queues.',
  ],
  [
    'AWS::BedrockAgentCore::Policy',
    '(a) Definition, EnforcementMode and ValidationMode declare a policy in PolicyEngineId.',
  ],
  [
    'AWS::BedrockAgentCore::RuntimeEndpoint',
    '(b) AgentRuntimeId and AgentRuntimeVersion select the runtime. LiveVersion and TargetVersion describe routing.',
  ],
  [
    'AWS::Chatbot::SlackChannelConfiguration',
    '(b) SlackWorkspaceId, SlackChannelId and SnsTopicArns link independent channels and topics.',
  ],
  [
    'AWS::CloudFront::Function',
    '(a) FunctionCode and FunctionConfig supply the edge function. AutoPublish controls publication.',
  ],
  [
    'AWS::CloudFront::MonitoringSubscription',
    '(a) MonitoringSubscription declares monitoring on DistributionId. It holds no metric samples.',
  ],
  [
    'AWS::CloudFront::RealtimeLogConfig',
    '(b) Fields and SamplingRate select records sent to separate EndPoints.',
  ],
  [
    'AWS::CloudTrail::Trail',
    '(b) Trail selectors send events to S3BucketName and optionally CloudWatchLogsLogGroupArn. Both destinations outlive the trail.',
  ],
  [
    'AWS::CloudWatch::AlarmMuteRule',
    '(a) MuteTargets, Rule and dates describe muting. The alarms remain independent.',
  ],
  [
    'AWS::CloudWatch::Dashboard',
    '(a) DashboardBody describes the whole dashboard. Metrics are separate.',
  ],
  [
    'AWS::CodeBuild::Fleet',
    '(c) ComputeConfiguration and BaseCapacity specify build capacity. Workers are transient.',
  ],
  [
    'AWS::CodeBuild::Project',
    '(b) Source, Artifacts, LogsConfig and FileSystemLocations use independent storage. DeleteProject explicitly preserves builds.',
  ],
  [
    'AWS::CodeDeploy::DeploymentConfig',
    '(a) MinimumHealthyHosts, TrafficRoutingConfig and ZonalConfig describe deployment settings.',
  ],
  [
    'AWS::CodePipeline::CustomActionType',
    '(a) Provider, Version, configuration properties and artifact details declare an action type.',
  ],
  [
    'AWS::CodePipeline::Webhook',
    '(a) AuthenticationConfiguration, filters and pipeline target define a webhook. Deliveries are transient.',
  ],
  [
    'AWS::CodeStarNotifications::NotificationRule',
    '(b) EventTypeIds route notifications from Resource to separate Targets.',
  ],
  [
    'AWS::Cognito::IdentityPoolRoleAttachment',
    '(b) RoleMappings select independent IAM roles for IdentityPoolId.',
  ],
  [
    'AWS::Cognito::UserPoolResourceServer',
    '(a) Identifier and Scopes declare the resource server. The user pool owns the users.',
  ],
  [
    'AWS::DLM::LifecyclePolicy',
    '(a) PolicyDetails, schedules, retention and PolicyClass declare the policy. The snapshots and AMIs it creates outlive its deletion.',
  ],
  [
    'AWS::DocDB::DBClusterParameterGroup',
    '(a) Family and Parameters configure separate DocumentDB clusters.',
  ],
  [
    'AWS::DocDB::DBSubnetGroup',
    '(b) SubnetIds name independent subnets. The subnet group holds no database content.',
  ],
  [
    'AWS::EC2::ClientVpnAuthorizationRule',
    '(a) TargetNetworkCidr and group access settings declare one authorization rule.',
  ],
  [
    'AWS::EC2::ClientVpnEndpoint',
    '(c) AuthenticationOptions, routes and network settings govern connections. Session logs go to the ConnectionLogOptions destination.',
  ],
  [
    'AWS::EC2::ClientVpnRoute',
    '(a) DestinationCidrBlock and TargetVpcSubnetId declare a route on ClientVpnEndpointId.',
  ],
  [
    'AWS::EC2::ClientVpnTargetNetworkAssociation',
    '(b) Associates a subnet or availability zone with ClientVpnEndpointId. The endpoint survives.',
  ],
  [
    'AWS::EC2::CustomerGateway',
    '(a) IpAddress, BGP ASN and certificate reference describe the remote VPN device.',
  ],
  [
    'AWS::EC2::EgressOnlyInternetGateway',
    '(c) An outbound gateway for VpcId. It holds only connections in flight.',
  ],
  [
    'AWS::EC2::FlowLog',
    '(b) LogDestination or LogGroupName identifies a separate destination for the captured traffic.',
  ],
  [
    'AWS::EC2::NatGateway',
    '(c) Address allocations and network settings configure translation. Active connections are transient.',
  ],
  [
    'AWS::EC2::NetworkAcl',
    '(a) VpcId selects the network. Rules and subnet associations are separate resources.',
  ],
  [
    'AWS::EC2::NetworkAclEntry',
    '(a) RuleNumber, protocol, CIDR, port range and action declare one ACL rule.',
  ],
  [
    'AWS::EC2::PlacementGroup',
    '(a) Strategy, partition count and spread settings define placement. Instances are independent.',
  ],
  [
    'AWS::EC2::SecurityGroup',
    '(a) SecurityGroupIngress and SecurityGroupEgress declare the rules inline or as sibling resources. Interfaces are independent.',
  ],
  [
    'AWS::EC2::SecurityGroupEgress',
    '(a) Protocol, ports and destination define a single outbound rule on GroupId.',
  ],
  [
    'AWS::EC2::VPC',
    '(a) CIDR, DNS and tenancy settings configure a network. Subnets, route tables and workloads are separate resources.',
  ],
  [
    'AWS::EC2::VPCCidrBlock',
    '(a) CIDR or IPAM selection declares an address range on VpcId.',
  ],
  [
    'AWS::EC2::VPCEndpoint',
    '(b) Network and policy settings connect VpcId to an independent service or resource. DNS entries and interfaces are derived.',
  ],
  [
    'AWS::EC2::VPCEndpointServicePermissions',
    '(a) AllowedPrincipals and transit gateway permissions define access to a separate ServiceId.',
  ],
  [
    'AWS::EC2::VPNConnectionRoute',
    '(a) DestinationCidrBlock declares a route over VpnConnectionId.',
  ],
  [
    'AWS::EC2::VPNGateway',
    '(c) Type and AmazonSideAsn define a VPN gateway. Connections and routes are separate resources.',
  ],
  [
    'AWS::ECS::CapacityProvider',
    '(c) AutoScalingGroupProvider or ManagedInstancesProvider supplies task capacity. Running tasks are separate.',
  ],
  [
    'AWS::ECS::ClusterCapacityProviderAssociations',
    '(b) CapacityProviders and the default strategy link separate providers to Cluster.',
  ],
  [
    'AWS::EFS::MountTarget',
    '(b) FileSystemId selects the independent file system. The mount target supplies network access to its files.',
  ],
  [
    'AWS::EKS::AccessEntry',
    '(a) AccessPolicies, KubernetesGroups and PrincipalArn describe cluster access. Neither principal nor cluster is owned.',
  ],
  [
    'AWS::EKS::FargateProfile',
    '(a) Selectors, Subnets and PodExecutionRoleArn configure pod placement on a separate cluster.',
  ],
  [
    'AWS::EKS::PodIdentityAssociation',
    '(b) Maps a cluster, Namespace and ServiceAccount to RoleArn. Both identities remain independent.',
  ],
  [
    'AWS::ElasticLoadBalancing::LoadBalancer',
    '(c) Listeners and health checks route connections to separate Instances. AccessLoggingPolicy selects external storage.',
  ],
  [
    'AWS::ElasticLoadBalancingV2::ListenerCertificate',
    '(b) Attaches Certificates to ListenerArn. The listener and certificates are separate resources.',
  ],
  [
    'AWS::ElasticLoadBalancingV2::TrustStore',
    '(b) CaCertificatesBundleS3Bucket and key reference an independent object. Certificate count is derived.',
  ],
  [
    'AWS::ElasticLoadBalancingV2::TrustStoreRevocation',
    '(b) RevocationContents references external revocation lists for TrustStoreArn.',
  ],
  [
    'AWS::Events::ApiDestination',
    '(a) InvocationEndpoint, HttpMethod, ConnectionArn and rate limit define the destination. Calls are transient.',
  ],
  [
    'AWS::Events::EventBus',
    '(c) Events are in flight. DeadLetterConfig, log destinations and archives point to separate resources.',
  ],
  [
    'AWS::Events::EventBusPolicy',
    '(a) Statement or Action, Condition and Principal define one grant on EventBusName.',
  ],
  [
    'AWS::GlobalAccelerator::EndpointGroup',
    '(b) EndpointConfigurations identify separate endpoints. Health checks and traffic settings only route requests.',
  ],
  [
    'AWS::GlobalAccelerator::Listener',
    '(a) PortRanges, Protocol and ClientAffinity declare a listener on AcceleratorArn.',
  ],
  [
    'AWS::Glue::DataCatalogEncryptionSettings',
    '(a) DataCatalogEncryptionSettings defines encryption for CatalogId. The catalog and its metadata are separate.',
  ],
  [
    'AWS::Glue::DataQualityRuleset',
    '(a) Ruleset describes checks against TargetTable. The table and data are independent.',
  ],
  [
    'AWS::Glue::Trigger',
    '(a) Schedule, Predicate and Actions define a trigger. Jobs are separate.',
  ],
  [
    'AWS::IAM::Group',
    '(a) Policies and ManagedPolicyArns configure the group. Sibling resources declare membership and foreign members block deletion (#6808).',
  ],
  [
    'AWS::IAM::WorkloadIdentityTemplate',
    '(a) PathPattern, AttestationPolicy or TemplateDefinition define how identities render. The provider holds the identity root.',
  ],
  [
    'AWS::IAM::OIDCProvider',
    '(a) Url, ClientIdList and ThumbprintList register an independent identity provider.',
  ],
  [
    'AWS::Kinesis::ResourcePolicy',
    '(a) ResourcePolicy declares access on ResourceArn. The stream and records are independent.',
  ],
  [
    'AWS::Kinesis::StreamConsumer',
    '(b) ConsumerName registers a reader on StreamARN. The stream holds the records.',
  ],
  [
    'AWS::Lambda::Alias',
    '(b) FunctionName and FunctionVersion select a separate version. RoutingConfig only divides traffic.',
  ],
  [
    'AWS::Lambda::LayerVersionPermission',
    '(a) Action, Principal and OrganizationId declare one permission on LayerVersionArn.',
  ],
  [
    'AWS::Lambda::ResourcePolicy',
    '(a) PolicyDocument defines access on a separate ResourceArn.',
  ],
  [
    'AWS::Lambda::Url',
    '(b) TargetFunctionArn and Qualifier identify the independent function behind the URL.',
  ],
  [
    'AWS::Lambda::WebFunctionEndpoint',
    '(b) FunctionName and RevisionWeights select independent function revisions. Scaling and throttling affect traffic.',
  ],
  [
    'AWS::Logs::DeliveryDestination',
    '(b) DestinationResourceArn identifies external log storage. The destination sets format and access policy.',
  ],
  [
    'AWS::Logs::Destination',
    '(b) TargetArn identifies a separate log target. RoleArn and DestinationPolicy govern access.',
  ],
  [
    'AWS::Logs::MetricFilter',
    '(a) FilterPattern and MetricTransformations configure extraction from an independent LogGroupName.',
  ],
  [
    'AWS::Logs::ResourcePolicy',
    '(a) PolicyDocument declares the complete access policy. Log groups are independent.',
  ],
  [
    'AWS::Logs::SubscriptionFilter',
    '(b) FilterPattern selects records from LogGroupName for DestinationArn. Both endpoints are separate.',
  ],
  [
    'AWS::Logs::Transformer',
    '(a) TransformerConfig defines transformations for a separate LogGroupIdentifier.',
  ],
  [
    'AWS::RDS::DBClusterParameterGroup',
    '(a) Family and Parameters describe settings. Database content belongs to separate clusters.',
  ],
  [
    'AWS::RDS::DBParameterGroup',
    '(a) Family and Parameters describe settings for independent DB instances.',
  ],
  [
    'AWS::RDS::DBProxy',
    '(b) Auth and network settings configure database connections. Target groups refer to databases that outlive the proxy.',
  ],
  [
    'AWS::RDS::DBProxyEndpoint',
    '(b) DBProxyName and TargetRole direct connections to an independent proxy. Databases are separate.',
  ],
  [
    'AWS::RDS::DBProxyTargetGroup',
    '(b) DBClusterIdentifiers and DBInstanceIdentifiers name independent databases behind DBProxyName.',
  ],
  [
    'AWS::RDS::DBSubnetGroup',
    '(b) SubnetIds group existing subnets. Database content remains on separate databases.',
  ],
  [
    'AWS::RDS::OptionGroup',
    '(a) OptionConfigurations declare engine options. The group stores no database content.',
  ],
  [
    'AWS::Route53::DNSSEC',
    '(a) HostedZoneId selects where to enable signing. Zone records and signing keys are separate resources.',
  ],
  [
    'AWS::Route53::HealthCheck',
    '(c) HealthCheckConfig specifies the probe. Health is derived from observations of independent endpoints.',
  ],
  [
    'AWS::Route53::KeySigningKey',
    '(b) KeyManagementServiceArn references an independent KMS key for signing HostedZoneId.',
  ],
  [
    'AWS::Route53::RecordSet',
    '(a) ResourceRecords or AliasTarget, TTL and routing settings declare one record set on a separate zone.',
  ],
  [
    'AWS::S3::BucketPolicy',
    '(a) PolicyDocument defines access for Bucket. Its objects remain in the independent bucket.',
  ],
  [
    'AWS::SES::ConfigurationSetEventDestination',
    '(b) EventDestination identifies an independent target for events from ConfigurationSetName.',
  ],
  [
    'AWS::SES::ReceiptFilter',
    '(a) Filter declares the IP range and receipt policy.',
  ],
  [
    'AWS::SES::ReceiptRule',
    '(a) Rule and After declare the actions and position in RuleSetName. Mail destinations are independent.',
  ],
  [
    'AWS::SES::ReceiptRuleSet',
    '(a) RuleSetName declares the set. Receipt rules are separate resources, and the set holds no mail.',
  ],
  [
    'AWS::SecretsManager::ResourcePolicy',
    '(a) ResourcePolicy and BlockPublicPolicy declare access to a separate SecretId.',
  ],
  [
    'AWS::SecretsManager::RotationSchedule',
    '(b) RotationRules and rotation function references configure rotation. Secret versions belong to SecretId.',
  ],
  [
    'AWS::ServiceCatalog::LaunchNotificationConstraint',
    '(a) NotificationArns declare notification targets for PortfolioId and ProductId.',
  ],
  [
    'AWS::ServiceCatalog::LaunchRoleConstraint',
    '(a) RoleArn or LocalRoleName designates a separate role for the portfolio product.',
  ],
  [
    'AWS::ServiceCatalog::LaunchTemplateConstraint',
    '(a) The Rules property declares template constraints on the named portfolio product.',
  ],
  [
    'AWS::ServiceCatalog::PortfolioPrincipalAssociation',
    '(b) Associates PrincipalARN with PortfolioId without owning either.',
  ],
  [
    'AWS::ServiceCatalog::PortfolioProductAssociation',
    '(b) Associates ProductId with PortfolioId. Both resources are independent.',
  ],
  [
    'AWS::ServiceCatalog::PortfolioShare',
    '(b) Shares PortfolioId with AccountId. The portfolio and its products remain independent.',
  ],
  [
    'AWS::ServiceCatalog::ResourceUpdateConstraint',
    '(a) TagUpdateOnProvisionedProduct sets the update constraint for the portfolio product.',
  ],
  [
    'AWS::ServiceCatalog::StackSetConstraint',
    '(a) AccountList, RegionList, roles and StackInstanceControl declare the stack set constraint.',
  ],
  [
    'AWS::ServiceCatalog::TagOption',
    '(a) Key, Value and Active describe the tag option. Associations are separate resources.',
  ],
  [
    'AWS::ServiceCatalog::TagOptionAssociation',
    '(b) Links TagOptionId to ResourceId without owning the option or the target.',
  ],
  [
    'AWS::ServiceDiscovery::HttpNamespace',
    '(a) Name declares the HTTP namespace. Services and registrations are separate resources.',
  ],
  [
    'AWS::ServiceDiscovery::Instance',
    '(a) InstanceId and InstanceAttributes declare the registration under ServiceId. The workload is independent.',
  ],
  [
    'AWS::Synthetics::Group',
    '(b) ResourceArns group independent canaries. Their runs and artifacts are separate.',
  ],
  [
    'AWS::XRay::ResourcePolicy',
    '(a) PolicyDocument declares access. The traces are held outside the policy.',
  ],
  [
    'AWS::ApiGateway::Stage',
    '(a) DeploymentId and stage variables configure the API. The optional response cache is derived from requests.',
  ],
  [
    'AWS::ApiGatewayV2::Stage',
    '(a) Stage variables, deployment and route settings configure the API. Logs go to the separate access-log destination.',
  ],
  [
    'AWS::AppSync::Resolver',
    '(a) Field mapping, templates, pipeline and code are declared or sourced from S3. Responses are cached, data lives at the data source.',
  ],
  [
    'AWS::ApplicationAutoScaling::ScalableTarget',
    '(b) The scalable dimension, capacity limits and scheduled actions reference a separate ResourceId that outlives registration.',
  ],
  [
    'AWS::ApplicationAutoScaling::ScalingPolicy',
    '(a) The scaling criteria and target are declared. The scalable resource and its data survive the policy.',
  ],
  [
    'AWS::BedrockAgentCore::Evaluator',
    '(a) EvaluatorConfig and the evaluation level define the evaluator. The rest is identity, status, timestamps or metadata.',
  ],
  [
    'AWS::CloudWatch::Alarm',
    '(c) Alarm state is derived from metrics and the declared evaluation criteria. Deleting the alarm does not delete the metrics.',
  ],
  [
    'AWS::CloudWatch::CompositeAlarm',
    '(c) AlarmRule derives state from other alarms. They outlive the composite alarm.',
  ],
  [
    'AWS::DataSync::LocationS3',
    '(b) S3BucketArn and Subdirectory point at data in a separate bucket that outlives the location.',
  ],
  [
    'AWS::EC2::EIPAssociation',
    '(b) Links an address allocation to an interface or instance without owning either.',
  ],
  [
    'AWS::EC2::Route',
    '(a) A destination and a target in a separate route table, both supplied by the template.',
  ],
  [
    'AWS::EC2::SecurityGroupIngress',
    '(a) The source, protocol and port range define a single rule on a separate group.',
  ],
  [
    'AWS::EC2::Subnet',
    '(c) An address range and network settings. Interfaces using the subnet must be removed separately.',
  ],
  [
    'AWS::EC2::SubnetNetworkAclAssociation',
    '(b) Selects a network ACL for a subnet. Both outlive the association.',
  ],
  [
    'AWS::EC2::SubnetRouteTableAssociation',
    '(b) Selects a route table for a subnet. Its routes live on the table.',
  ],
  [
    'AWS::EC2::VPCGatewayAttachment',
    '(b) Attaches a gateway to a VPC. It stores neither routes nor gateway data.',
  ],
  [
    'AWS::ECS::TaskDefinition',
    '(a) A revision declares containers, resource limits, roles and volume references. It owns neither running tasks nor their volumes.',
  ],
  [
    'AWS::EFS::AccessPoint',
    '(b) FileSystemId and RootDirectory name a directory on an independent file system. Its files survive.',
  ],
  [
    'AWS::ElasticLoadBalancingV2::Listener',
    '(a) Protocol, port, certificates and actions configure a load balancer. The listener owns no target data.',
  ],
  [
    'AWS::ElasticLoadBalancingV2::ListenerRule',
    '(a) Priority, conditions, transforms and actions describe a routing rule on a separate listener.',
  ],
  [
    'AWS::ElasticLoadBalancingV2::LoadBalancer',
    '(c) Routes connections to independent targets. Connections are transient and access logs are stored elsewhere.',
  ],
  [
    'AWS::ElasticLoadBalancingV2::TargetGroup',
    '(b) Health checks and routing settings refer to targets that outlive registration.',
  ],
  [
    'AWS::Events::Rule',
    '(a) Event patterns, schedules and target bindings define routing. A rule does not own an event archive.',
  ],
  [
    'AWS::IAM::AccessKey',
    '(c) A credential for a separate user; UserName, Serial and Status are declared. The ' +
      'secret is minted at create, and a replacement (a Serial bump or `--replace`) is the ' +
      'documented rotation that hands every reader the new secret, as under CloudFormation (#8832).',
  ],
  [
    'AWS::IAM::InstanceProfile',
    '(b) A named container for separately provisioned roles. Removing the association leaves the roles intact.',
  ],
  [
    'AWS::IAM::ManagedPolicy',
    '(a) PolicyDocument and attachment references restore the declared policy. The principals exist independently.',
  ],
  [
    'AWS::IAM::RolePolicy',
    '(a) The inline PolicyDocument and its role and policy names are declared in full.',
  ],
  [
    'AWS::IAM::UserPolicy',
    '(a) The inline PolicyDocument and its user and policy names are declared in full.',
  ],
  [
    'AWS::Lambda::CapacityProvider',
    '(a) Scaling, permissions, network and instance requirements configure compute capacity. Workers are ephemeral.',
  ],
  [
    'AWS::Lambda::EventInvokeConfig',
    '(a) Retry limits, event age and destinations are settings on a function or qualifier. They hold no events.',
  ],
  [
    'AWS::Lambda::LayerVersion',
    '(b) Content points at the published artifact in S3. Replacing the layer version leaves that artifact alone.',
  ],
  [
    'AWS::Lambda::Permission',
    '(a) One function policy statement specified by action, principal and source restrictions.',
  ],
  [
    'AWS::Lambda::WebFunctionRevision',
    '(a) BuildConfig and ServiceConfig describe the revision of a separate function. The rest is status, identity and metadata.',
  ],
  [
    'AWS::Logs::Delivery',
    '(b) Routes selected fields from a delivery source to a separate destination that retains the logs.',
  ],
  [
    'AWS::Logs::DeliverySource',
    '(b) Names the source resource and log type. Stored logs belong to the destination.',
  ],
  [
    'AWS::Pipes::Pipe',
    '(b) Source, enrichment and target parameters configure a conduit. Source storage and destination data outlive the pipe.',
  ],
  [
    'AWS::Scheduler::Schedule',
    '(a) ScheduleExpression, window, dates and target define invocations. No invocation output is stored in the schedule.',
  ],
  [
    'AWS::SNS::Subscription',
    '(b) Links a topic and endpoint. Neither the topic archive nor the endpoint queue is part of the subscription.',
  ],
  [
    'AWS::AppSync::ApiCache',
    '(c) A response CACHE in front of a GraphQL API: everything it holds is derived ' +
      'from the resolvers and is rebuilt on the next request. A recreate starts it cold ' +
      'and loses nothing the API cannot serve again.',
  ],
  [
    'AWS::ECS::Gateway',
    '(a) DECLARED CONTENT: every property is configuration in the template (subnets, ' +
      'port, protocol, scheme, name) or read-only status; its one signal is a ' +
      'deletion-protection flag. Nothing a recreate loses is stored.',
  ],
  [
    'AWS::SageMaker::CodeRepository',
    '(b) A POINTER: it registers a Git repository URL (and a Secrets Manager secret ' +
      'for its credentials) with SageMaker. The repository and the secret outlive it; ' +
      'deleting the registration deletes no code.',
  ],
  [
    'AWS::Amplify::Domain',
    '(a) A domain ASSOCIATION, not a zone: the resource is a domain name plus the ' +
      '`SubDomainSettings` map, both written in the template. The DNS records live in ' +
      'whatever hosted zone the user points at, which the delete does not touch.',
  ],
  [
    'AWS::AppRunner::Service',
    '(c) A stateless container service. Its `SourceConfiguration` points at an image ' +
      'repository or a code repository that outlives the service, and the running ' +
      'instances hold nothing a recreate would not rebuild.',
  ],
  [
    'AWS::Cognito::UserPoolDomain',
    '(a) A domain NAME for the pool\'s hosted UI — `Domain` plus an optional ' +
      '`CustomDomainConfig` certificate ARN, both in the template. The users are in ' +
      '`AWS::Cognito::UserPool`, which is already on the guard list.',
  ],
  [
    'AWS::Connect::InstanceStorageConfig',
    '(b) A POINTER: it associates a Connect instance with an S3 bucket, a Kinesis ' +
      'stream, a Firehose or a Kinesis Video stream, every one of which is its own ' +
      'resource and outlives this association. Deleting the config stops the delivery; ' +
      'it deletes nothing already delivered.',
  ],
  [
    'AWS::DocDB::GlobalCluster',
    '(b) A GROUPING over regional `AWS::DocDB::DBCluster` resources, which hold the ' +
      'data and are themselves guarded. Deleting the global cluster detaches the ' +
      'members; it does not delete them.',
  ],
  [
    'AWS::EC2::LocalGatewayRouteTable',
    '(a) The table itself carries only `Mode` and tags — its routes and VIF-group / ' +
      'VPC associations are separate template resources, so a recreate restores them.',
  ],
  [
    'AWS::EC2::TransitGatewayMulticastDomain',
    '(a) The domain carries only `Options` and tags; its group members, sources and ' +
      'subnet associations are separate template resources.',
  ],
  [
    'AWS::EC2::TransitGatewayPolicyTable',
    '(a) The table carries only tags — the policy entries are ' +
      '`AWS::EC2::TransitGatewayPolicyTableEntry` resources in the template.',
  ],
  [
    'AWS::EC2::TransitGatewayRouteTable',
    '(a) The table carries only tags — the routes, associations and propagations are ' +
      'each their own template resource, so a recreate restores every one of them.',
  ],
  [
    'AWS::ECR::RepositoryCreationTemplate',
    '(c) A TEMPLATE applied to repositories created later under a `Prefix`. It stores ' +
      'no images; the repositories it templated keep existing after it is deleted, ' +
      'unchanged.',
  ],
  [
    'AWS::EMRContainers::VirtualCluster',
    '(b) A REGISTRATION of an existing EKS namespace with EMR: `ContainerProvider` ' +
      'names the EKS cluster, which outlives it. Deleting the virtual cluster ' +
      'deregisters; the namespace and everything in it stay.',
  ],
  [
    'AWS::Lightsail::Domain',
    '(a) A DNS zone whose records are the template\'s own `DomainEntries` list, so a ' +
      'recreate restores every record. (Contrast `AWS::Lightsail::Bucket` and ' +
      '`AWS::Lightsail::Database`, both guarded.)',
  ],
  [
    'AWS::Location::PlaceIndex',
    '(c) A configured POINTER at a geocoding data provider (`DataSource`); the place ' +
      'data belongs to the provider, not to this resource. Nothing the user wrote is ' +
      'stored in it. (Contrast `AWS::Location::GeofenceCollection`, whose geofences ' +
      'are written through the API and ARE guarded.)',
  ],
  [
    'AWS::MediaLive::Cluster',
    '(c) A POOL of on-premises nodes: `NetworkSettings`, an instance role and a ' +
      'read-only `ChannelIds` list. It has no storage, and the channels it lists are ' +
      'separate resources.',
  ],
  [
    'AWS::MWAAServerless::Workflow',
    '(a) The workflow IS its definition — `Code` inline or `DefinitionS3Location` — ' +
      'both written in the template, so a recreate restores it. Run history is ' +
      'operational output, not user-supplied content.',
  ],
  [
    'AWS::Neptune::GlobalCluster',
    '(b) A GROUPING over regional `AWS::Neptune::DBCluster` resources, which hold the ' +
      'graph and are themselves guarded.',
  ],
  [
    'AWS::Omics::Workflow',
    '(a) The workflow IS its definition, supplied by `DefinitionUri` / ' +
      '`DefinitionRepository` / `Main` — all in the template. Its `StorageCapacity` is ' +
      'the RUN-time scratch size, not a store that survives a run.',
  ],
  [
    'AWS::Omics::WorkflowVersion',
    '(a) Same as `AWS::Omics::Workflow`: a version is a definition supplied from the ' +
      'template or an S3 URI, and the run scratch space it sizes does not outlive a run.',
  ],
  [
    'AWS::ResilienceHubV2::TestTemplate',
    '(a) Name, TestBoundary, EvaluationCriteria and Actions define the template, all in ' +
      'the template; its read-only Version counts edits of that content. Tests and runs ' +
      'created from it are not stored on it.',
  ],
  [
    'AWS::PCS::Cluster',
    '(c) A Slurm scheduler plus networking. Job data lives on the file systems the ' +
      'compute node groups mount (FSx, EFS — their own resources); what a delete loses ' +
      'is queued job state, which is in-flight rather than stored.',
  ],
  [
    'AWS::RDS::GlobalCluster',
    '(b) A GROUPING over regional `AWS::RDS::DBCluster` resources, which hold the data ' +
      'and are themselves guarded. `SourceDBClusterIdentifier` names an existing ' +
      'cluster that outlives this resource.',
  ],
  [
    'AWS::RedshiftServerless::Workgroup',
    '(b) COMPUTE: base / max capacity, networking and config parameters. The databases ' +
      'live in `AWS::RedshiftServerless::Namespace`, which is guarded — a workgroup can ' +
      'be dropped and recreated against the same namespace with no data loss.',
  ],
  [
    'AWS::Route53::CidrCollection',
    '(a) The collection\'s `Locations` — every CIDR block in it — are written in the ' +
      'template, so a recreate restores the collection exactly.',
  ],
  [
    'AWS::Route53RecoveryControl::Cluster',
    '(c) A set of control-plane endpoints. The routing controls, control panels and ' +
      'safety rules that carry the actual state are separate template resources.',
  ],
  [
    'AWS::S3Files::FileSystem',
    '(b) A VIEW over an existing S3 bucket: `Bucket` plus `Prefix`. The files are ' +
      "objects in that bucket, which is its own resource and outlives the file system. " +
      'Deleting the file system removes the view, not the objects.',
  ],
  [
    'AWS::SecurityAgent::TargetDomain',
    '(c) A domain-ownership VERIFICATION record — the domain name plus its verification ' +
      'method and status. It stores nothing of the user\'s beyond what the template ' +
      'already declares.',
  ],
  [
    'AWS::StepFunctions::Activity',
    '(c) A poll endpoint: a name and an encryption configuration. Task tokens held ' +
      'against it are in-flight work, not stored content, and the state machines that ' +
      'schedule them are separate resources.',
  ],
  [
    'AWS::DAX::Cluster',
    '(c) A write-through CACHE in front of DynamoDB: every item it serves is written ' +
      'to the DynamoDB tables, which are separate resources. A recreate starts it cold ' +
      'and loses nothing the tables cannot serve again.',
  ],
  // L2 types #8310 left guarded although an entry here or a maintainer decision
  // already writes off the same kind of loss (#8530): source records and
  // checkpoints (`AWS::Pipes::Pipe`), temporary instance or task disks
  // (`AWS::EC2::Instance`), a transient backlog (`AWS::SQS::Queue`), and
  // execution history (`AWS::StepFunctions::StateMachine`).
  [
    'AWS::Lambda::EventSourceMapping',
    '(b) EventSourceArn names a stream, queue or topic that holds the records and outlives ' +
      'the mapping, as for `AWS::Pipes::Pipe`. The checkpoint is derived: the new mapping ' +
      'starts where its StartingPosition says, as under CloudFormation.',
  ],
  [
    'AWS::AutoScaling::WarmPool',
    '(c) Pre-initialized instances of an Auto Scaling group, launched from its launch ' +
      'template. As for `AWS::EC2::Instance`, their root volumes are temporary by design.',
  ],
  [
    'AWS::Batch::ComputeEnvironment',
    '(c) Managed capacity whose instances, as for `AWS::EC2::Instance`, keep nothing ' +
      'beyond temporary root volumes. Job queues and job definitions are separate resources.',
  ],
  [
    'AWS::EKS::Nodegroup',
    '(c) Worker instances launched from an AMI or launch template. As for ' +
      '`AWS::EC2::Instance`, node disks are temporary; persistent volumes are separate resources.',
  ],
  [
    'AWS::Batch::JobQueue',
    '(c) Holds submitted jobs, and DeleteJobQueue terminates the running ones: in-flight ' +
      'work and a transient backlog, the case decided for `AWS::SQS::Queue`. Job definitions ' +
      'and compute environments are separate.',
  ],
  [
    'AWS::KinesisFirehose::DeliveryStream',
    '(c) Buffers records, and retries a failed delivery for up to a day, before they reach ' +
      'a destination that outlives it. A stream or database source keeps its own records; ' +
      'with DirectPut the stream is their only holder, and a replacement drops them, as ' +
      "CloudFormation's does. Maintainer decision (#8531): #2548's `AWS::SQS::Queue` " +
      'backlog write-off covers this backlog too.',
  ],
  [
    'AWS::CodePipeline::Pipeline',
    '(a) Stages and actions are declared; artifacts live in the separate ArtifactStore ' +
      'bucket. Execution and approval history is operational output, as for ' +
      '`AWS::StepFunctions::StateMachine`.',
  ],
  [
    'AWS::Glue::Workflow',
    '(a) Description, DefaultRunProperties and MaxConcurrentRuns are declared; triggers ' +
      'and jobs are separate. Run history is operational output, as for ' +
      '`AWS::StepFunctions::StateMachine`.',
  ],
  [
    'AWS::Config::ConfigRule',
    '(a) The rule is declared, and the new rule evaluates the same resources again. Past ' +
      'compliance evaluations are operational output, as for `AWS::StepFunctions::StateMachine`.',
  ],
  [
    'AWS::CodeDeploy::DeploymentGroup',
    '(b) Targets, alarms, triggers and rollback settings are declared; every revision lives ' +
      'in S3 or GitHub and outlives the group, and the next deployment sets the last ' +
      'successful one again. Deployment history is operational output, as for ' +
      '`AWS::StepFunctions::StateMachine`.',
  ],
  [
    'AWS::ECS::Service',
    '(c) Tasks run from a separate task definition. Volumes from VolumeConfigurations are ' +
      'deleted when each task stops, so every rolling deploy already discards them, as for ' +
      '`AWS::EC2::Instance`; `AWS::ECS::Cluster` records that a task keeps data only on ' +
      'storage of its own.',
  ],
  [
    'AWS::Synthetics::Canary',
    '(b) Code and schedule are declared; run artifacts live in the separate ' +
      'ArtifactS3Location bucket. Run history is operational output, as for ' +
      '`AWS::StepFunctions::StateMachine`.',
  ],
  // Decided when the population widened to every registry type with a
  // create-only property (#8241): the types a signal fires on outside tier 2,
  // and the tier-1 types `docs/cli-deploy-safety.md` already lists as not guarded.
  [
    'AWS::AppConfig::Environment',
    '(a) DECLARED CONTENT: a name, description, monitors and tags under an application. ' +
      'Its one signal is `DeletionProtectionCheck`; the configuration it serves is held or ' +
      'pointed at by `AWS::AppConfig::ConfigurationProfile`, which is guarded.',
  ],
  [
    'AWS::AutoScaling::AutoScalingGroup',
    '(c) A fleet of interchangeable instances launched from a launch template. Its signal ' +
      'is `DeletionProtection`; persistent data belongs on volumes or stores of their own.',
  ],
  [
    'AWS::EC2::Instance',
    '(c) Maintainer decision (#2548, `docs/cli-deploy-safety.md`): the root volume is ' +
      'temporary by design, and persistent data belongs on an `AWS::EC2::Volume`, which is guarded.',
  ],
  [
    'AWS::EC2::RouteTable',
    '(a) The table carries only `VpcId` and tags — its routes and subnet associations are ' +
      'separate template resources, so a recreate restores them.',
  ],
  [
    'AWS::ECS::Cluster',
    '(c) A grouping of capacity and settings. Services and tasks are separate resources, ' +
      'and a task keeps data only on storage of its own.',
  ],
  [
    'AWS::Glue::DevEndpoint',
    '(c) An interactive development endpoint: compute sized by `NumberOfNodes`, with scripts ' +
      'and libraries read from S3 paths that outlive it.',
  ],
  [
    'AWS::Glue::SecurityConfiguration',
    '(a) The resource IS its `EncryptionConfiguration`, written in the template. It ' +
      'encrypts data stored elsewhere and stores none itself.',
  ],
  [
    'AWS::IAM::Role',
    '(a) A trust policy, inline and managed policies and settings, all in the template.',
  ],
  [
    'AWS::KMS::Alias',
    '(b) A POINTER at a key (`TargetKeyId`). Deleting an alias leaves the key material, ' +
      'and `AWS::KMS::Key` is guarded.',
  ],
  [
    'AWS::Lambda::Function',
    '(a) Code and configuration come from the template and its assets, so a recreate ' +
      'restores the function.',
  ],
  [
    'AWS::S3Tables::Namespace',
    '(b) A name inside a table bucket. AWS refuses to delete a namespace that still holds ' +
      'a table (#2539), so a replacement cannot take a table with it; the tables and the ' +
      'bucket are guarded.',
  ],
  [
    'AWS::Omics::ReferenceStore',
    '(b) HealthOmics refuses to delete a reference store that still holds a reference ' +
      '(each must be deleted first), so a replacement cannot take one with it: the delete ' +
      'fails instead, as with `AWS::S3Tables::Namespace`.',
  ],
  [
    'AWS::Omics::SequenceStore',
    '(b) HealthOmics refuses to delete a sequence store that still holds a read set ' +
      '(each must be deleted first), so a replacement cannot take one with it: the delete ' +
      'fails instead, as with `AWS::S3Tables::Namespace`.',
  ],
  [
    'AWS::SQS::Queue',
    '(c) Maintainer decision (#2548): a backlog is transient, and requiring the flag on ' +
      'every queue rename costs a dev/test workflow more than it protects.',
  ],
  [
    'AWS::StepFunctions::StateMachine',
    '(a) The state machine IS its definition, written in the template or an S3 location. ' +
      'Its signal is `EncryptionConfiguration`; execution history is operational output.',
  ],
  [
    'AWS::DMS::ReplicationInstance',
    '(c) Replication COMPUTE: its storage holds task logs and changes in flight between ' +
      'endpoints. The source and target databases hold the data, and the replication ' +
      'tasks are separate resources.',
  ],
  [
    'AWS::SSO::TrustedTokenIssuer',
    '(a) DECLARED CONTENT: an Identity Center trust in an external OIDC issuer — its ' +
      'name, type and `OidcJwtConfiguration` (issuer URL, claim and attribute paths, JWKS ' +
      'option) are all written in the template. Users and tokens stay with the issuer and ' +
      'the instance; a recreate loses only the minted ARN, so an application grant set up outside ' +
      'the template keeps pointing at the old one.',
  ],
]);

/**
 * Floors the derivation must clear, as literals.
 *
 * Two different collapses, and neither is detectable by the other. A derivation
 * that reads nothing (a moved cache directory, a `provider-coverage.json`
 * without a `tier2` key) reports zero candidates, zero undispositioned, and
 * exits 0 — a green that means "nothing was examined". A derivation whose
 * signals stopped matching does the same. The magnitudes below are measured
 * against the real corpus and pinned by
 * `tests/unit/scripts/stateful-candidates.test.ts`; they are deliberately well
 * under the measured values, since their job is total collapse, not drift.
 */
export const FLOORS = {
  /** Tier-2 types the coverage cache must list. Measured: see the report. */
  tier2: 1000,
  /** Registry schemas the run must have read. Measured: see the report. */
  schemasRead: 1000,
  /** Types declaring at least one createOnly property. Measured: see the report. */
  withCreateOnly: 700,
  /** Candidates proposed. Measured: see the report. */
  candidates: 30,
  /**
   * A CEILING, not a floor, and the only one in this object. Measured 0 over
   * the real corpus; see `schemasWithNoProperties`' own note for why 0 is the
   * right value rather than a slack bound.
   */
  maxSchemasWithNoProperties: 0,
} as const;

/**
 * A signal that fires on NOTHING disposes of nothing; a signal that fires on
 * EVERYTHING makes the review queue unreadable and the fence unusable. Both
 * are silent failures of a derivation, so both are bounded.
 *
 * The ceiling is a FRACTION of the types with a createOnly property — the
 * population a signal is choosing within — rather than of tier 2, so a future
 * AWS release that adds hundreds of pointer-only types cannot loosen it.
 */
export const SIGNAL_BOUNDS = {
  minCandidatesPerSignal: 1,
  /**
   * Measured worst case at introduction: `data-store-noun` fires on 63 of the
   * 1185 types with a createOnly property, 5.3%. At the first cut this was
   * 0.25, which review measured as fencing nothing — that signal could grow
   * 4.7x before tripping. 0.15 leaves roughly a 3x margin over the widest
   * signal while still refusing one that fires on a sixth of the population.
   */
  maxShareOfCreateOnlyTypes: 0.15,
} as const;

/**
 * A fixed corpus with known verdicts, analysed BEFORE the real tree is read.
 *
 * The floors above catch a derivation that collapses toward ZERO. They cannot
 * catch one that collapses toward GREEN: a `classifyCandidate` that returned a
 * candidate for everything, or a `signalsFor` that returned every key, would
 * leave the floors satisfied and the counts larger, not smaller. This is the
 * defence against that direction, and it is why several cases expect
 * `undefined`.
 *
 * Each case is a shape the real corpus either contains or was measured NOT to
 * contain; the negatives are the load-bearing half.
 */
export const SELF_PROBE_CASES: ReadonlyArray<{
  readonly label: string;
  readonly typeName: string;
  readonly schema: RegistrySchema;
  /** Expected signal keys, or `null` when the type must not be a candidate. */
  readonly expected: readonly string[] | null;
}> = [
  {
    label: 'createOnly + a snapshot property is a candidate',
    typeName: 'AWS::Probe::Widget',
    schema: {
      createOnlyProperties: ['/properties/Name'],
      properties: { Name: {}, SnapshotRetentionLimit: {} },
    },
    expected: ['snapshot-or-backup'],
  },
  {
    label: 'createOnly + a retention property is a candidate',
    typeName: 'AWS::Probe::Widget',
    schema: {
      createOnlyProperties: ['/properties/Name'],
      properties: { Name: {}, RetentionProperties: {} },
    },
    expected: ['retention-window'],
  },
  {
    label: 'createOnly + provisioned storage is a candidate',
    typeName: 'AWS::Probe::Widget',
    schema: {
      createOnlyProperties: ['/properties/Name'],
      properties: { Name: {}, AllocatedStorage: {} },
    },
    expected: ['storage-capacity'],
  },
  {
    label: 'createOnly + a deletion-protection switch is a candidate',
    typeName: 'AWS::Probe::Widget',
    schema: {
      createOnlyProperties: ['/properties/Name'],
      properties: { Name: {}, DeletionProtection: {} },
    },
    expected: ['deletion-protection'],
  },
  {
    label: 'createOnly + encryption AT REST is a candidate',
    typeName: 'AWS::Probe::Widget',
    schema: {
      createOnlyProperties: ['/properties/Name'],
      properties: { Name: {}, EncryptionAtRestOptions: {} },
    },
    expected: ['encryption-at-rest'],
  },
  {
    label:
      'a data-store noun is a candidate on the NAME alone — the AWS::Backup::BackupVault shape, ' +
      'whose every property is a pointer or a setting',
    typeName: 'AWS::Probe::ThingVault',
    schema: {
      createOnlyProperties: ['/properties/ThingVaultName'],
      properties: { ThingVaultName: {}, AccessPolicy: {}, Notifications: {} },
    },
    expected: ['data-store-noun'],
  },
  {
    label: 'no createOnly property means no replacement can be driven — not a candidate',
    typeName: 'AWS::Probe::ThingVault',
    schema: { properties: { SnapshotRetentionLimit: {}, RetentionPeriod: {} } },
    expected: null,
  },
  {
    label: 'createOnly with no signal at all is not a candidate',
    typeName: 'AWS::Probe::Widget',
    schema: {
      createOnlyProperties: ['/properties/Name'],
      properties: { Name: {}, Description: {}, RoleArn: {} },
    },
    expected: null,
  },
  {
    label:
      'a NESTED retention property does not fire — it describes what the type configures, ' +
      'not what the type holds',
    typeName: 'AWS::Probe::Widget',
    schema: {
      createOnlyProperties: ['/properties/Name'],
      properties: { Name: {}, LogConfiguration: {} },
    },
    expected: null,
  },
  {
    label:
      'an unanchored `Backup` substring does not fire — `BackupPlanId` is a pointer to a plan ' +
      '(the AWS::Backup::BackupSelection shape)',
    typeName: 'AWS::Probe::Widget',
    schema: {
      createOnlyProperties: ['/properties/Name'],
      properties: { Name: {}, BackupPlanId: {}, SourceBackupWindow: {} },
    },
    expected: null,
  },
  {
    label:
      'a generic `KmsKeyId` does not fire — every type that encrypts anything carries one, ' +
      'including types that store nothing',
    typeName: 'AWS::Probe::Widget',
    schema: {
      createOnlyProperties: ['/properties/Name'],
      properties: { Name: {}, KmsKeyId: {} },
    },
    expected: null,
  },
  {
    label:
      'a property name CONTAINING a signal word does not fire — the patterns are anchored on ' +
      'whole names, and without the anchors `MySnapshotWindowOverride` matches `SnapshotWindow`',
    typeName: 'AWS::Probe::Widget',
    schema: {
      createOnlyProperties: ['/properties/Name'],
      properties: {
        Name: {},
        MySnapshotWindowOverride: {},
        RetentionPeriodPolicyArn: {},
        // SUFFIX shape as well as prefix: a prefix-extended name only fences the
        // TRAILING anchor. Dropping the LEADING `^` needs a name the pattern
        // matches at its end.
        SourceSnapshotWindow: {},
        SnapshotWindowOverride: {},
        DefaultRetentionPeriod: {},
      },
    },
    expected: null,
  },
  {
    label:
      'a property name merely CONTAINING `AllocatedStorage` does not fire — anchoring is per ' +
      'signal, and three of the six patterns were still unfenced after the first anchor pass',
    typeName: 'AWS::Probe::Widget',
    schema: {
      createOnlyProperties: ['/properties/Name'],
      properties: {
        Name: {},
        PreAllocatedStorageHint: {},
        StorageTypeOverride: {},
        PreAllocatedStorage: {},
      },
    },
    expected: null,
  },
  {
    label: 'a property name merely CONTAINING `DeletionProtection` does not fire',
    typeName: 'AWS::Probe::Widget',
    schema: {
      createOnlyProperties: ['/properties/Name'],
      properties: { Name: {}, DeletionProtectionPolicyArn: {}, HasDeletionProtection: {} },
    },
    expected: null,
  },
  {
    label: 'a property name merely CONTAINING `EncryptionAtRest` does not fire',
    typeName: 'AWS::Probe::Widget',
    schema: {
      createOnlyProperties: ['/properties/Name'],
      properties: { Name: {}, EncryptionAtRestOptionsArn: {}, RequireEncryptionAtRest: {} },
    },
    expected: null,
  },
  {
    label:
      'a type name CONTAINING a data-store noun before its last segment does not fire — the ' +
      'noun pattern is anchored on the END, and without the `$` `TableViewer` matches `Table`',
    typeName: 'AWS::Probe::TableViewer',
    schema: { createOnlyProperties: ['/properties/Name'], properties: { Name: {} } },
    expected: null,
  },
  {
    label:
      'the noun signal reads the LAST segment, not the whole type name — a SERVICE called ' +
      '`Table` must not make every one of its types a candidate',
    typeName: 'AWS::Table::Widget',
    schema: { createOnlyProperties: ['/properties/Name'], properties: { Name: {} } },
    expected: null,
  },
  {
    label:
      'a schema firing several signals reports ALL of them, sorted — a classifier that kept ' +
      'only the first would pass every single-signal case here',
    typeName: 'AWS::Probe::ThingCluster',
    schema: {
      createOnlyProperties: ['/properties/Name'],
      properties: { Name: {}, SnapshotWindow: {}, AllocatedStorage: {}, RetentionPeriod: {} },
    },
    expected: ['data-store-noun', 'retention-window', 'snapshot-or-backup', 'storage-capacity'],
  },
  {
    label:
      'a configuration-container noun does not fire — `Group` / `Environment` / `Pool` / ' +
      '`Queue` are deliberately outside the noun list',
    typeName: 'AWS::Probe::DeploymentGroup',
    schema: {
      createOnlyProperties: ['/properties/Name'],
      properties: { Name: {}, ServiceRoleArn: {} },
    },
    expected: null,
  },
  {
    label:
      "the LOOKUP name decides the noun signal, not the schema's own `typeName` — a stale or " +
      'hand-edited cache entry must not move a signal onto a different type',
    typeName: 'AWS::Probe::DeploymentGroup',
    schema: {
      typeName: 'AWS::Probe::ThingVault',
      createOnlyProperties: ['/properties/Name'],
      properties: { Name: {} },
    },
    expected: null,
  },
];

/**
 * Run {@link SELF_PROBE_CASES}, returning the labels that disagreed with their
 * expected verdict. An empty array is the only acceptable result.
 *
 * Exported so the unit test can call it directly; `CDKD_SELF_PROBE_FORCE_FAIL=1`
 * is the seam proving the BINARY still consults it (a `main()` that dropped the
 * call would otherwise be unobservable from the unit test).
 */
export function runSelfProbe(): string[] {
  const failures: string[] = [];
  if (process.env.CDKD_SELF_PROBE_FORCE_FAIL === '1') {
    failures.push('forced failure via CDKD_SELF_PROBE_FORCE_FAIL');
  }
  // An EMPTY guard list, so a probe's verdict never depends on what
  // STATEFUL_TYPES happens to contain today.
  const empty = new Set<string>();
  for (const probe of SELF_PROBE_CASES) {
    const got = classifyCandidate(probe.typeName, probe.schema, empty);
    if (probe.expected === null) {
      if (got !== undefined) {
        failures.push(`${probe.label} — expected NOT a candidate, got [${got.signals.join(', ')}]`);
      }
      continue;
    }
    if (got === undefined) {
      failures.push(`${probe.label} — expected [${probe.expected.join(', ')}], got NOT a candidate`);
      continue;
    }
    if (got.signals.join(',') !== [...probe.expected].sort().join(',')) {
      failures.push(
        `${probe.label} — expected [${probe.expected.join(', ')}], got [${got.signals.join(', ')}]`
      );
    }
  }
  return failures;
}

/** Read the tier-2 list from the provider-coverage cache. */
export function loadTier2(path: string = COVERAGE_JSON): string[] {
  const parsed = JSON.parse(readFileSync(path, 'utf8')) as { tier2?: readonly string[] };
  // DEDUPED as defence in depth. `provider-coverage.json`'s `tier2` array used
  // to carry `AWS::Logs::LogStream` TWICE (1372 entries, 1371 distinct, with
  // its own `summary.tier2Count` reporting the inflated figure) because
  // `partitionCoverage` walked `ListTypes` output straight into the tier
  // arrays. Left as-is, the duplicate is described twice, counted twice in
  // `withCreateOnly`, and — if it were ever a candidate — proposed twice,
  // asking the disposition fence for the same decision twice. Issue [#2571]
  // fixed it at the producer, so this guard is now redundant rather than
  // load-bearing; it stays because a consumer that assumes its input is a set
  // should say so, and it costs one `Set` construction.
  const tier2 = [...new Set(parsed.tier2 ?? [])];
  if (tier2.length === 0) {
    throw new Error(
      `No tier2 entries found in ${path}. ` +
        `Regenerate the audit with \`vp run audit:coverage:regenerate\` first.`
    );
  }
  return [...tier2].sort();
}

/** Cache path for one type's raw registry schema. */
export function schemaCachePath(typeName: string, dir: string = SCHEMA_CACHE_DIR): string {
  return resolve(dir, `${typeName.replace(/::/g, '-')}.json`);
}

export type Sleep = (ms: number) => Promise<void>;
const defaultSleep: Sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Minimal CloudFormation client surface this script needs. */
export interface CfnClientLike {
  send(command: DescribeTypeCommand): Promise<{ Schema?: string }>;
}

/**
 * `DescribeType` for one type, returning the raw `Schema` document string,
 * retrying throttle- and transport-shaped failures with exponential backoff.
 * Mirrors `describeTypeWithRetry` in `scripts/audit-provider-coverage.ts` and
 * shares its classifier, so a `socket hang up` is retried here too (#2571);
 * kept separate because that one returns `ProvisioningType` and discards the
 * schema this derivation exists to read.
 */
export async function describeSchemaWithRetry(
  client: CfnClientLike,
  typeName: string,
  options: { retryDelaysMs?: readonly number[]; sleep?: Sleep } = {}
): Promise<string | undefined> {
  const delays = options.retryDelaysMs ?? DEFAULT_RETRY_DELAYS_MS;
  const sleep = options.sleep ?? defaultSleep;
  let attempt = 0;
  while (true) {
    try {
      const resp = await client.send(
        new DescribeTypeCommand({ Type: 'RESOURCE', TypeName: typeName })
      );
      return resp.Schema;
    } catch (err) {
      if (isRetryableDescribeTypeError(err) && attempt < delays.length) {
        const delayMs = delays[attempt] ?? 1000;
        await sleep(delayMs);
        attempt++;
        continue;
      }
      throw err;
    }
  }
}

/**
 * Build the report from schemas already on disk. Pure apart from the reads, so
 * a signal change is re-derivable offline in seconds against the cache.
 */
export function deriveReport(
  tier2: readonly string[],
  readSchema: (typeName: string) => RegistrySchema | undefined,
  guardList: ReadonlySet<string> = STATEFUL_TYPES
): StatefulCandidateReport {
  const candidates: StatefulCandidate[] = [];
  const unreadable: string[] = [];
  let schemasRead = 0;
  let withCreateOnly = 0;
  let schemasWithNoProperties = 0;
  for (const typeName of tier2) {
    const schema = readSchema(typeName);
    if (schema === undefined) {
      unreadable.push(typeName);
      continue;
    }
    schemasRead++;
    if (topLevelPropertyNames(schema).length === 0) {
      schemasWithNoProperties++;
    }
    if ((schema.createOnlyProperties ?? []).length > 0) {
      withCreateOnly++;
    }
    const candidate = classifyCandidate(typeName, schema, guardList);
    if (candidate !== undefined) {
      candidates.push(candidate);
    }
  }
  candidates.sort((a, b) => a.typeName.localeCompare(b.typeName));
  unreadable.sort();

  const signalCounts: Record<string, number> = {};
  for (const signal of STATEFUL_SIGNALS) {
    signalCounts[signal.key] = candidates.filter((c) => c.signals.includes(signal.key)).length;
  }

  return {
    schemaVersion: SCHEMA_VERSION,
    generatedAt: new Date().toISOString(),
    summary: {
      tier2Count: tier2.length,
      schemasRead,
      withCreateOnly,
      schemasWithNoProperties,
      candidateCount: candidates.length,
      guardedCount: candidates.filter((c) => c.guarded).length,
      unguardedCount: candidates.filter((c) => !c.guarded).length,
      signalCounts,
    },
    candidates,
    unreadable,
  };
}

/**
 * Undispositioned candidates: proposed by the derivation, absent from the
 * guard list, and absent from {@link NOT_GUARDED}. This is what `--check` and
 * the unit fence both fail on.
 */
export function undispositioned(
  report: StatefulCandidateReport,
  guardList: ReadonlySet<string> = STATEFUL_TYPES,
  notGuarded: ReadonlyMap<string, string> = NOT_GUARDED
): string[] {
  return report.candidates
    .filter((c) => !guardList.has(c.typeName) && !notGuarded.has(c.typeName))
    .map((c) => c.typeName)
    .sort();
}

/**
 * {@link NOT_GUARDED} entries the current derivation no longer proposes and
 * the whole-registry population (#8241) does not hold. Such an entry is
 * inert: it disposes of nothing, and it would silently absorb a future type of
 * the same name.
 */
export function staleNotGuardedEntries(
  report: StatefulCandidateReport,
  notGuarded: ReadonlyMap<string, string> = NOT_GUARDED,
  population: ReadonlyMap<string, readonly string[]> = new Map()
): string[] {
  const proposed = new Set(report.candidates.map((c) => c.typeName));
  return [...notGuarded.keys()].filter((t) => !proposed.has(t) && !population.has(t)).sort();
}

/*
 * The WHOLE-REGISTRY population (go-to-k/cdkd#8241).
 *
 * The candidate derivation above reads tier 2 only and keeps a type only when
 * a signal fires, so a tier-1 (SDK provider) type and a type the signals miss
 * were never asked the question (#8060 was the second shape). This layer asks
 * it of every registry type with at least one create-only property, from the
 * committed captures, offline: each must be in `STATEFUL_TYPES`, in
 * `NOT_GUARDED` with a reason, or in `UNREVIEWED_BASELINE`, a ratchet that only
 * shrinks. A type new to the capture, or one that gained its first create-only
 * property, fails `--check` until decided — never by adding it to the baseline.
 * The signals stay as a PRIORITY, not a filter: a type a signal fires on may
 * not sit in the baseline, so it is reviewed first.
 */
const CREATE_ONLY_CAPTURE = resolve(REPO_ROOT, 'tests/fixtures/cfn-registry-create-only-paths.json');
const TOP_LEVEL_CAPTURE = resolve(REPO_ROOT, 'tests/fixtures/cfn-registry-top-level-properties.json');
export const UNREVIEWED_BASELINE = resolve(REPO_ROOT, 'scripts/stateful-unreviewed-baseline.txt');

/** The ratchet's ceiling, a literal: lowered when a baseline line leaves. */
export const MAX_UNREVIEWED_BASELINE = 1338;

/** Floor on the population, a literal the derivation does not read. */
export const MIN_REGISTRY_POPULATION = 1700;

function captureTypes(json: string, label: string): Record<string, string[][]> {
  const types = (JSON.parse(json) as { types?: unknown }).types;
  if (typeof types !== 'object' || types === null || Object.keys(types).length === 0) {
    throw new Error(`${label}: no \`types\` map — refusing to read an empty population`);
  }
  // Every value a list of non-empty string paths: a malformed entry must not
  // read as "no create-only property" or "no signal".
  for (const [typeName, paths] of Object.entries(types)) {
    const ok =
      Array.isArray(paths) &&
      paths.every(
        (p: unknown) =>
          Array.isArray(p) && p.length > 0 && p.every((seg) => typeof seg === 'string' && seg !== '')
      );
    if (!ok) throw new Error(`${label}: ${typeName} is not a list of property paths`);
  }
  return types as Record<string, string[][]>;
}

/**
 * Every registry type with at least one create-only property (top-level or
 * nested), mapped to the signal keys that fire on it. A type the create-only
 * capture lists but the top-level capture lacks throws: its signals would read
 * as none.
 */
export function registryPopulation(
  createOnlyJson: string,
  topLevelJson: string
): Map<string, string[]> {
  const createOnly = captureTypes(createOnlyJson, 'create-only capture');
  const topLevel = captureTypes(topLevelJson, 'top-level capture');
  const out = new Map<string, string[]>();
  for (const typeName of Object.keys(createOnly).sort()) {
    if ((createOnly[typeName] ?? []).length === 0) continue;
    const names = topLevel[typeName];
    if (names !== undefined && (names.length === 0 || names.some((p) => p.length !== 1))) {
      throw new Error(`${typeName}: the top-level capture must list one-segment property paths`);
    }
    if (names === undefined) {
      throw new Error(
        `${typeName} has create-only properties but no top-level capture; refresh both captures`
      );
    }
    const properties = Object.fromEntries(names.map((path) => [path[0], {}]));
    out.set(typeName, signalsFor(typeName, { properties }));
  }
  return out;
}

export function loadRegistryPopulation(): Map<string, string[]> {
  return registryPopulation(
    readFileSync(CREATE_ONLY_CAPTURE, 'utf8'),
    readFileSync(TOP_LEVEL_CAPTURE, 'utf8')
  );
}

export function parseUnreviewedBaseline(text: string): string[] {
  return text
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l !== '' && !l.startsWith('#'));
}

/** Every way the population disagrees with the verdicts, as human-readable lines. */
export function populationViolations(
  population: ReadonlyMap<string, readonly string[]>,
  baseline: readonly string[],
  guardList: ReadonlySet<string> = STATEFUL_TYPES,
  notGuarded: ReadonlyMap<string, string> = NOT_GUARDED,
  maxBaseline: number = MAX_UNREVIEWED_BASELINE
): string[] {
  const out: string[] = [];
  const inBaseline = new Set(baseline);
  if (population.size < MIN_REGISTRY_POPULATION) {
    out.push(`registry population ${population.size} is below the floor ${MIN_REGISTRY_POPULATION}`);
  }
  const undecided = [...population.keys()].filter(
    (t) => !guardList.has(t) && !notGuarded.has(t) && !inBaseline.has(t)
  );
  if (undecided.length > 0) {
    out.push(
      `${undecided.length} type(s) with a create-only property have no verdict — add each to ` +
        `STATEFUL_TYPES or NOT_GUARDED with its reason, never to the baseline: ${undecided.join(', ')}`
    );
  }
  const signalled = baseline.filter((t) => (population.get(t) ?? []).length > 0);
  if (signalled.length > 0) {
    out.push(
      `${signalled.length} baselined type(s) fire a data-bearing signal and must be reviewed: ` +
        signalled.map((t) => `${t} [${(population.get(t) ?? []).join(', ')}]`).join(', ')
    );
  }
  const stale = baseline.filter((t) => !population.has(t) || guardList.has(t) || notGuarded.has(t));
  if (stale.length > 0) {
    out.push(
      `${stale.length} baseline line(s) are decided or outside the population; remove them: ` +
        stale.join(', ')
    );
  }
  if (inBaseline.size !== baseline.length) {
    out.push('the baseline repeats a type');
  }
  if (baseline.length > maxBaseline) {
    out.push(`the baseline holds ${baseline.length} types, over its ceiling ${maxBaseline}`);
  }
  const unargued = [...notGuarded].filter(
    ([, reason]) => reason.length <= 40 || !/^\((a|b|c)\)/.test(reason)
  );
  if (unargued.length > 0) {
    out.push(
      `NOT_GUARDED reason(s) name no (a)/(b)/(c) write-off arm or are too short: ` +
        unargued.map(([t]) => t).join(', ')
    );
  }
  const both = [...notGuarded.keys()].filter((t) => guardList.has(t));
  if (both.length > 0) {
    out.push(`in both STATEFUL_TYPES and NOT_GUARDED: ${both.join(', ')}`);
  }
  return out;
}

/**
 * Floor and signal-bound violations in a report, as human-readable lines.
 *
 * Checked on the REPORT rather than inside the derivation so `--check` applies
 * the same bounds to the committed artifact that `--regenerate` applied when it
 * was written: a hand-edited or truncated JSON is exactly the input a fence
 * reading only its `candidates` array would accept.
 */
export function floorViolations(report: StatefulCandidateReport): string[] {
  const out: string[] = [];
  const s = report.summary;
  // INTERNAL CONSISTENCY FIRST. Every floor below reads `summary`, so a report
  // whose `candidates` array was truncated while the summary was left alone
  // clears all of them — and `--check`'s disposition sweep walks the truncated
  // array, so it passes too. That is the exact hand-edit the floors claim to
  // defend against, and it was green until review measured it.
  if (report.candidates.length !== s.candidateCount) {
    out.push(
      `summary.candidateCount ${s.candidateCount} disagrees with the ${report.candidates.length} ` +
        `candidate(s) actually in the report`
    );
  }
  const guarded = report.candidates.filter((c) => c.guarded).length;
  if (guarded !== s.guardedCount || report.candidates.length - guarded !== s.unguardedCount) {
    out.push(
      `summary guarded/unguarded ${s.guardedCount}/${s.unguardedCount} disagrees with the ` +
        `candidates' own flags ${guarded}/${report.candidates.length - guarded}`
    );
  }
  if (s.tier2Count - s.schemasRead !== report.unreadable.length) {
    out.push(
      `tier2Count ${s.tier2Count} minus schemasRead ${s.schemasRead} is ` +
        `${s.tier2Count - s.schemasRead}, but ${report.unreadable.length} type(s) are listed ` +
        `unreadable — a type that is neither read nor listed has been dropped silently`
    );
  }
  if (s.schemasWithNoProperties > FLOORS.maxSchemasWithNoProperties) {
    out.push(
      `${s.schemasWithNoProperties} schema(s) parsed but declare no top-level properties, over ` +
        `the ceiling ${FLOORS.maxSchemasWithNoProperties} — a truncated cache file reads as a ` +
        `cleared type, so re-run with --regenerate --refetch`
    );
  }
  if (s.withCreateOnly > s.schemasRead) {
    out.push(`withCreateOnly ${s.withCreateOnly} exceeds schemasRead ${s.schemasRead}`);
  }
  if (s.candidateCount > s.withCreateOnly) {
    out.push(`candidateCount ${s.candidateCount} exceeds withCreateOnly ${s.withCreateOnly}`);
  }
  if (s.tier2Count < FLOORS.tier2) {
    out.push(`tier2Count ${s.tier2Count} is below the floor ${FLOORS.tier2}`);
  }
  if (s.schemasRead < FLOORS.schemasRead) {
    out.push(`schemasRead ${s.schemasRead} is below the floor ${FLOORS.schemasRead}`);
  }
  if (s.withCreateOnly < FLOORS.withCreateOnly) {
    out.push(`withCreateOnly ${s.withCreateOnly} is below the floor ${FLOORS.withCreateOnly}`);
  }
  if (s.candidateCount < FLOORS.candidates) {
    out.push(`candidateCount ${s.candidateCount} is below the floor ${FLOORS.candidates}`);
  }
  const ceiling = Math.floor(s.withCreateOnly * SIGNAL_BOUNDS.maxShareOfCreateOnlyTypes);
  for (const signal of STATEFUL_SIGNALS) {
    const count = s.signalCounts[signal.key] ?? 0;
    if (count < SIGNAL_BOUNDS.minCandidatesPerSignal) {
      out.push(
        `signal \`${signal.key}\` fired on ${count} types — it disposes of nothing and is inert`
      );
    }
    if (count > ceiling) {
      out.push(
        `signal \`${signal.key}\` fired on ${count} of ${s.withCreateOnly} types with a ` +
          `createOnly property, over the ceiling ${ceiling} — a signal that fires on ` +
          `everything makes the review queue unreadable`
      );
    }
  }
  return out;
}

export function renderMarkdown(report: StatefulCandidateReport): string {
  const lines: string[] = [];
  lines.push('---');
  lines.push('title: "Tier-2 stateful candidates"');
  lines.push('unlisted: true');
  lines.push('---');
  lines.push('');
  lines.push('# Tier-2 Stateful Candidates');
  lines.push('');
  lines.push(
    'Auto-generated by `scripts/audit-stateful-candidates.ts` (issue #2553). Do not ' +
      'edit by hand; re-run the script to regenerate.'
  );
  lines.push('');
  lines.push(
    'A **candidate** is a tier-2 CloudFormation resource type — no cdkd SDK provider, ' +
      'so a replacement routes through Cloud Control API — whose registry schema ' +
      'declares at least one `createOnlyProperties` entry (so a rename is a ' +
      'property-driven replacement a plain `cdkd deploy` reaches with no flag) AND on ' +
      'which at least one data-bearing signal fires. Candidacy is a proposal for ' +
      'review, not a verdict: each one must end up either in `STATEFUL_TYPES` or in ' +
      "the script's `NOT_GUARDED` map with a reason, and " +
      '`tests/unit/scripts/stateful-candidates.test.ts` fails on any that is in neither.'
  );
  lines.push('');
  lines.push(`- Generated: \`${report.generatedAt}\``);
  lines.push(`- Schema version: ${report.schemaVersion}`);
  lines.push('');
  lines.push('## Summary');
  lines.push('');
  lines.push('| Measure | Count |');
  lines.push('|---------|-------|');
  lines.push(`| Tier-2 types considered | ${report.summary.tier2Count} |`);
  lines.push(`| Registry schemas read | ${report.summary.schemasRead} |`);
  lines.push(`| ...of which declare a createOnly property | ${report.summary.withCreateOnly} |`);
  lines.push(
    `| Schemas declaring no top-level properties | ${report.summary.schemasWithNoProperties} |`
  );
  lines.push(`| ...and fire a data-bearing signal (**candidates**) | ${report.summary.candidateCount} |`);
  lines.push(`| Candidates already guarded | ${report.summary.guardedCount} |`);
  lines.push(`| Candidates not guarded | ${report.summary.unguardedCount} |`);
  lines.push(`| Schemas unreadable (excluded, NOT cleared) | ${report.unreadable.length} |`);
  lines.push('');
  lines.push('## Signals');
  lines.push('');
  lines.push('| Signal | Candidates | What firing claims |');
  lines.push('|--------|-----------:|--------------------|');
  for (const signal of STATEFUL_SIGNALS) {
    lines.push(
      `| \`${signal.key}\` | ${report.summary.signalCounts[signal.key] ?? 0} | ${escapeCell(signal.rationale)} |`
    );
  }
  lines.push('');
  lines.push('## Candidates');
  lines.push('');
  lines.push('| Type | Guarded | Signals | createOnly properties |');
  lines.push('|------|---------|---------|-----------------------|');
  for (const c of report.candidates) {
    const createOnly = c.createOnlyProperties
      .map((p) => `\`${p.replace(/^\/properties\//, '')}\``)
      .join(', ');
    // Escaped even though a type name and a JSON-pointer property name are
    // STRUCTURAL, not prose. The split that decides escaping is PROVENANCE, and
    // these two are the only cells in any generator whose value arrives from an
    // AWS API rather than from this repository: both are read off a
    // `cloudformation:DescribeType` response, which for a tier-2 type includes
    // THIRD-PARTY public-registry schemas. The only thing keeping a `|` out of
    // them is the provider meta-schema's `^[A-Za-z0-9]{1,64}$` on property
    // names — a constraint enforced remotely, by a service this repo does not
    // control and cannot re-check. `tests/unit/scripts/table-cell-escape.test.ts`
    // pins both sites by name for that reason.
    lines.push(
      `| \`${escapeCell(c.typeName)}\` | ${c.guarded ? 'yes' : '**no**'} | ${c.signals.join(', ')} | ${escapeCell(createOnly)} |`
    );
  }
  lines.push('');
  if (report.unreadable.length > 0) {
    lines.push('## Unreadable schemas');
    lines.push('');
    lines.push(
      '`DescribeType` did not return a schema for these. They are excluded from the ' +
        'derivation and are NOT a clean result — re-run the regeneration to settle them.'
    );
    lines.push('');
    for (const t of report.unreadable) {
      lines.push(`- \`${t}\``);
    }
    lines.push('');
  }
  return lines.join('\n');
}

export function atomicWriteFile(path: string, content: string): void {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.tmp`;
  try {
    writeFileSync(tmp, content);
    renameSync(tmp, path);
  } catch (err) {
    try {
      unlinkSync(tmp);
    } catch {
      // ignore — the original error is what the caller needs
    }
    throw err;
  }
}

export function loadCachedReport(path: string = OUTPUT_JSON): StatefulCandidateReport {
  const parsed = JSON.parse(readFileSync(path, 'utf8')) as StatefulCandidateReport;
  if (parsed.schemaVersion !== SCHEMA_VERSION) {
    throw new Error(
      `cached report schema version ${parsed.schemaVersion} does not match ` +
        `expected ${SCHEMA_VERSION}; re-run with --regenerate`
    );
  }
  return parsed;
}

export function renderSummaryToStdout(report: StatefulCandidateReport): string {
  const lines: string[] = [];
  lines.push(`Generated: ${report.generatedAt}`);
  lines.push(`Tier-2 types considered:      ${report.summary.tier2Count}`);
  lines.push(`Registry schemas read:        ${report.summary.schemasRead}`);
  lines.push(`With a createOnly property:   ${report.summary.withCreateOnly}`);
  lines.push(`Schemas with no properties:   ${report.summary.schemasWithNoProperties}`);
  lines.push(`Candidates:                   ${report.summary.candidateCount}`);
  lines.push(`  guarded:                    ${report.summary.guardedCount}`);
  lines.push(`  not guarded:                ${report.summary.unguardedCount}`);
  lines.push(`Unreadable schemas:           ${report.unreadable.length}`);
  return lines.join('\n');
}

/** Read a cached raw schema, or `undefined` if it is absent or unparseable. */
export function readCachedSchema(
  typeName: string,
  dir: string = SCHEMA_CACHE_DIR
): RegistrySchema | undefined {
  try {
    return coerceRegistrySchema(JSON.parse(readFileSync(schemaCachePath(typeName, dir), 'utf8')));
  } catch {
    return undefined;
  }
}

/**
 * Accept only the shapes this derivation can read, and return `undefined` for
 * anything else so the type lands in `unreadable` rather than in a verdict.
 *
 * The cast this replaces was load-bearing in the wrong direction: a cached
 * schema whose `createOnlyProperties` is a STRING spreads character by
 * character in {@link classifyCandidate}, manufacturing a non-empty createOnly
 * list out of a malformed document — a candidate proposed on nothing. A
 * truncated or half-written cache file is the realistic source, and it is
 * exactly what an interrupted `--regenerate` leaves behind.
 */
export function coerceRegistrySchema(value: unknown): RegistrySchema | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return undefined;
  }
  const raw = value as Record<string, unknown>;
  const createOnly = raw['createOnlyProperties'];
  if (createOnly !== undefined) {
    if (!Array.isArray(createOnly) || createOnly.some((e) => typeof e !== 'string')) {
      return undefined;
    }
  }
  const properties = raw['properties'];
  if (properties !== undefined) {
    if (typeof properties !== 'object' || properties === null || Array.isArray(properties)) {
      return undefined;
    }
  }
  const typeName = raw['typeName'];
  if (typeName !== undefined && typeof typeName !== 'string') {
    return undefined;
  }
  return raw as RegistrySchema;
}

async function fetchSchemas(tier2: readonly string[], refetch: boolean): Promise<void> {
  mkdirSync(SCHEMA_CACHE_DIR, { recursive: true });
  const cached = new Set(readdirSync(SCHEMA_CACHE_DIR));
  const pending = refetch
    ? [...tier2]
    : tier2.filter((t) => !cached.has(`${t.replace(/::/g, '-')}.json`));
  if (pending.length === 0) {
    console.error(`[stateful-candidates] all ${tier2.length} schemas already cached`);
    return;
  }
  console.error(
    `[stateful-candidates] fetching ${pending.length} registry schemas ` +
      `(${tier2.length - pending.length} already cached)...`
  );
  const client = getAwsClients().cloudFormation;
  try {
    // Write the raw document; the derivation parses it separately so a signal
    // change never needs another AWS call.
    const unread = await fetchSchemaDocuments(client, pending, (typeName, schema) =>
      atomicWriteFile(schemaCachePath(typeName), schema)
    );
    if (unread.length > 0) {
      console.error(`[stateful-candidates] ${unread.length} schema(s) still unread after retry`);
    }
  } finally {
    client.destroy();
  }
}

/**
 * `DescribeType` every type in `pending` at {@link DEFAULT_CONCURRENCY}, then
 * once more, ONE AT A TIME, for each type the first pass could not read, and
 * return the types still unread. A type the walk drops lands in the report's
 * `unreadable` list, which the daily refresh then opens as a PR whose only
 * change is that transient miss (go-to-k/cdkd#5353: three `socket hang up`
 * and one `Rate exceeded` past the whole backoff, every one readable minutes
 * later). The serial pass runs after the parallel one has stopped calling, so
 * the throttle that exhausted a type's budget is no longer competing with it.
 *
 * The serial pass is bounded so it cannot outrun the workflow's job timeout:
 * it uses the short {@link SERIAL_RETRY_DELAYS_MS} backoff, and it is skipped
 * when more than {@link SERIAL_RETRY_CAP} types were missed, which is an outage
 * rather than a blip and would not be cured by asking again.
 */
export async function fetchSchemaDocuments(
  client: CfnClientLike,
  pending: readonly string[],
  onSchema: (typeName: string, schema: string) => void,
  options: { retryDelaysMs?: readonly number[]; sleep?: Sleep; serialRetryCap?: number } = {}
): Promise<string[]> {
  const fetchOne = async (
    typeName: string,
    retryDelaysMs: readonly number[],
    logFailure: boolean
  ): Promise<boolean> => {
    let schema: string | undefined;
    try {
      schema = await describeSchemaWithRetry(client, typeName, { ...options, retryDelaysMs });
    } catch (err) {
      if (logFailure) {
        const msg = err instanceof Error ? err.message : String(err);
        console.error(`[stateful-candidates] DescribeType failed for ${typeName}: ${msg}`);
      }
      return false;
    }
    if (schema === undefined) {
      if (logFailure) console.error(`[stateful-candidates] no Schema returned for ${typeName}`);
      return false;
    }
    // Outside the `try`: a failed cache write is not a failed read, and must
    // neither be logged as one nor re-fetched.
    onSchema(typeName, schema);
    return true;
  };

  const limit = pLimit(DEFAULT_CONCURRENCY);
  const missed: string[] = [];
  let done = 0;
  await Promise.all(
    pending.map((typeName) =>
      limit(async () => {
        const read = await fetchOne(
          typeName,
          options.retryDelaysMs ?? DEFAULT_RETRY_DELAYS_MS,
          false
        );
        if (!read) missed.push(typeName);
        done++;
        if (done % 25 === 0 || done === pending.length) {
          console.error(`[stateful-candidates] DescribeType: ${done}/${pending.length}`);
        }
      })
    )
  );
  if (missed.length === 0) return [];

  missed.sort();
  const cap = options.serialRetryCap ?? SERIAL_RETRY_CAP;
  if (missed.length > cap) {
    console.error(
      `[stateful-candidates] ${missed.length} type(s) unread, more than the ${cap} a serial ` +
        're-read is bounded to; not retrying'
    );
    return missed;
  }
  console.error(`[stateful-candidates] retrying ${missed.length} unread type(s) serially...`);
  const unread: string[] = [];
  for (const typeName of missed) {
    const read = await fetchOne(typeName, options.retryDelaysMs ?? SERIAL_RETRY_DELAYS_MS, true);
    if (!read) unread.push(typeName);
  }
  return unread;
}

function writeReport(report: StatefulCandidateReport): void {
  atomicWriteFile(OUTPUT_JSON, JSON.stringify(report, null, 2) + '\n');
  atomicWriteFile(OUTPUT_MARKDOWN, renderMarkdown(report));
  console.error('[stateful-candidates] wrote:');
  console.error(`  ${OUTPUT_JSON}`);
  console.error(`  ${OUTPUT_MARKDOWN}`);
  console.error(renderSummaryToStdout(report));
}

async function regenerate(refetch: boolean): Promise<void> {
  const tier2 = loadTier2();
  await fetchSchemas(tier2, refetch);
  writeReport(deriveReport(tier2, readCachedSchema));
}

/** Offline re-derivation from the schema cache — no AWS calls. */
function rederive(): void {
  writeReport(deriveReport(loadTier2(), readCachedSchema));
}

export function check(
  jsonPath: string = OUTPUT_JSON,
  baselinePath: string = UNREVIEWED_BASELINE
): void {
  let report: StatefulCandidateReport;
  try {
    report = loadCachedReport(jsonPath);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error(`[stateful-candidates] cannot read cached report: ${msg}`);
    console.error(
      '[stateful-candidates] run `node scripts/audit-stateful-candidates.ts --regenerate` first'
    );
    process.exitCode = 1;
    return;
  }
  // `loadCachedReport` only validates `schemaVersion`, so a report missing
  // `summary` or `candidates` entirely reaches here and would crash out of
  // `floorViolations` with a raw TypeError — non-zero, but naming neither the
  // problem nor the remedy.
  if (
    typeof report.summary !== 'object' ||
    report.summary === null ||
    // `signalCounts` specifically: `floorViolations` indexes it per signal, so
    // a summary missing THAT field throws the exact raw TypeError this guard
    // exists to replace — measured, with the object check alone in place.
    typeof report.summary.signalCounts !== 'object' ||
    report.summary.signalCounts === null ||
    !Array.isArray(report.candidates) ||
    !Array.isArray(report.unreadable)
  ) {
    console.error(
      '[stateful-candidates] the cached report is missing `summary`, `candidates` or ' +
        '`unreadable`; re-run with --regenerate'
    );
    process.exitCode = 1;
    return;
  }
  const floors = floorViolations(report);
  let population: Map<string, string[]>;
  try {
    population = loadRegistryPopulation();
    floors.push(
      ...populationViolations(
        population,
        parseUnreviewedBaseline(readFileSync(baselinePath, 'utf8'))
      )
    );
  } catch (err) {
    population = new Map();
    floors.push(`cannot read the registry population: ${err instanceof Error ? err.message : String(err)}`);
  }
  for (const line of floors) {
    console.error(`[stateful-candidates] ${line}`);
  }
  const missing = undispositioned(report);
  const stale = staleNotGuardedEntries(report, NOT_GUARDED, population);
  if (missing.length > 0) {
    console.error(
      `[stateful-candidates] ${missing.length} candidate(s) are neither in STATEFUL_TYPES ` +
        `nor in NOT_GUARDED:`
    );
    for (const t of missing) {
      console.error(`  ${t}`);
    }
  }
  if (stale.length > 0) {
    console.error(
      `[stateful-candidates] ${stale.length} NOT_GUARDED entr(y|ies) are neither proposed by ` +
        `the derivation nor in the registry population, and dispose of nothing:`
    );
    for (const t of stale) {
      console.error(`  ${t}`);
    }
  }
  if (missing.length > 0 || stale.length > 0 || floors.length > 0) {
    process.exitCode = 1;
    return;
  }
  console.log(
    `[stateful-candidates] OK — all ${report.summary.candidateCount} candidates dispositioned, ` +
      `and all ${population.size} registry types with a create-only property have a verdict`
  );
}

const USAGE = `Usage: node scripts/audit-stateful-candidates.ts [MODE] [--refetch]

Modes (at most one):
  (none)        print the summary of the committed report
  --regenerate  fetch missing tier-2 registry schemas from AWS, then derive
  --rederive    re-derive offline from the cached schemas (no AWS calls)
  --check       fail if a candidate is undispositioned or an entry went stale
  --help        print this and exit 0

  --refetch     with --regenerate only: re-fetch every schema, ignoring the cache`;

/**
 * Reject anything outside the known argument set, and reject two modes at once.
 *
 * Not defensive tidiness: the sibling critics `refresh-cfn-schemas.mjs` and
 * `gen-nested-key-coverage.ts` both carry this guard because a `--chekc` typo
 * fell through to a NON-checking path and exited 0 — in one case rewriting the
 * committed matrix it was meant to validate. This script's `--check` is a CI
 * step, so the same typo in `vite.config.ts` or `ci.yml` would make the critic
 * a no-op that reports success. `--refetch` is rejected without `--regenerate`
 * for the same reason: alone it is a silent no-op that reads as a re-fetch.
 *
 * Returns the error text, or `undefined` when the arguments are usable.
 */
export function validateArgs(args: readonly string[]): string | undefined {
  const known = new Set(['--regenerate', '--rederive', '--check', '--refetch', '--help']);
  const unknown = args.filter((a) => !known.has(a));
  if (unknown.length > 0) {
    return `unknown argument(s): ${unknown.join(', ')}`;
  }
  // `--help` counts as a mode: `--check --help` printed usage and exited 0
  // WITHOUT checking anything, which is the guard's own failure class one
  // spelling over.
  const modes = args.filter((a) => a !== '--refetch');
  if (modes.length > 1) {
    return `at most one mode may be given, got: ${modes.join(', ')}`;
  }
  if (args.includes('--refetch') && !args.includes('--regenerate')) {
    return '--refetch is only meaningful with --regenerate';
  }
  return undefined;
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const argError = validateArgs(args);
  if (argError !== undefined) {
    console.error(`[stateful-candidates] ${argError}`);
    console.error(USAGE);
    process.exitCode = 2;
    return;
  }
  if (args.includes('--help')) {
    console.log(USAGE);
    return;
  }
  // Before anything reads the tree or the network: a classifier that has
  // collapsed toward "everything is a candidate" produces LARGER numbers, so no
  // floor can see it.
  const probeFailures = runSelfProbe();
  if (probeFailures.length > 0) {
    console.error('[stateful-candidates] self-probe FAILED — the classifier is not trustworthy:');
    for (const line of probeFailures) {
      console.error(`  ${line}`);
    }
    process.exitCode = 1;
    return;
  }
  if (args.includes('--regenerate')) {
    await regenerate(args.includes('--refetch'));
    return;
  }
  if (args.includes('--rederive')) {
    rederive();
    return;
  }
  if (args.includes('--check')) {
    check();
    return;
  }
  try {
    console.log(renderSummaryToStdout(loadCachedReport()));
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error(`[stateful-candidates] cannot read cached report: ${msg}`);
    console.error(
      '[stateful-candidates] run `node scripts/audit-stateful-candidates.ts --regenerate` first'
    );
    process.exitCode = 1;
  }
}

// Only run the CLI when invoked directly, so the unit test can import the
// pure functions above without triggering AWS calls or file writes.
if (process.argv[1] !== undefined && resolve(process.argv[1]) === resolve(__filename)) {
  await main();
}
