import { describe, it, expect } from 'vite-plus/test';
import { keysCarryingNoWriteOnlyValue } from '../../../src/provisioning/cloud-control/nested-write-only-keys.js';
import { WRITE_ONLY_PATHS_SNAPSHOT } from '../../../src/provisioning/write-only-snapshot.generated.js';
import {
  getTopLevelKeysHoldingUnreadableCreateOnly,
  writeOnlyKeysKeptWhenOmittedTable,
} from '../../../src/provisioning/write-only-properties.js';
import { CC_UPDATE_REFUSED_MEMBERS } from '../../../src/provisioning/cc-update-refused-members.js';

/**
 * go-to-k/cdkd#8485 over the whole committed snapshot: every type/key pair
 * write-only only through a nested member is left out exactly when its value
 * holds none of the key's write-only paths and the snapshot proves the read
 * model returns it; a top-level write-only key never is.
 */

type Bag = Record<string, unknown>;

/** A value holding a leaf at `path` (`*` an array element). */
function valueAt(path: readonly string[]): unknown {
  if (path.length === 0) return 'v';
  const [segment, ...rest] = path;
  return segment === '*' ? [valueAt(rest)] : { [segment!]: valueAt(rest) };
}

/** A value of the same shape as `path`'s first step, holding no write-only path. */
function readableValue(paths: ReadonlyArray<readonly string[]>): unknown {
  return paths[0]![1] === '*' ? [{ CdkdReadable: 'v' }] : { CdkdReadable: 'v' };
}

const nestedOnly: Array<{ type: string; key: string; paths: ReadonlyArray<readonly string[]> }> = [];
const topLevel: Array<{ type: string; key: string }> = [];
for (const [type, paths] of WRITE_ONLY_PATHS_SNAPSHOT) {
  for (const key of new Set(paths.map((p) => p[0]!))) {
    const under = paths.filter((p) => p[0] === key);
    if (under.some((p) => p.length === 1)) topLevel.push({ type, key });
    else nestedOnly.push({ type, key, paths: under });
  }
}

describe('keysCarryingNoWriteOnlyValue over the write-only snapshot (go-to-k/cdkd#8485)', () => {
  it('sees the population the issue counted', () => {
    expect(nestedOnly.length).toBe(129);
    expect(new Set(nestedOnly.map((p) => p.type)).size).toBe(100);
    expect(topLevel.length).toBeGreaterThan(500);
  });

  it('re-adds a key the kept-when-omitted table names, as #6788 / #8085 measured it', () => {
    const named = nestedOnly.filter(({ type, key }) => {
      const t = writeOnlyKeysKeptWhenOmittedTable().get(type);
      return t?.row.has(key) === true || t?.measuredBeside.has(key) === true;
    });
    expect(named.map(({ type, key }) => `${type} ${key}`).sort()).toEqual([
      'AWS::AmazonMQ::Broker LdapServerMetadata',
      'AWS::Backup::BackupVault LockConfiguration',
      'AWS::Batch::ComputeEnvironment ComputeResources',
      'AWS::Cassandra::Keyspace ReplicationSpecification',
      'AWS::Connect::Workspace Media',
      'AWS::DMS::Endpoint DocDbSettings',
      'AWS::DMS::Endpoint GcpMySQLSettings',
      'AWS::DMS::Endpoint KafkaSettings',
      'AWS::DMS::Endpoint MicrosoftSqlServerSettings',
      'AWS::DMS::Endpoint MongoDbSettings',
      'AWS::DMS::Endpoint OracleSettings',
      'AWS::DMS::Endpoint RedisSettings',
      'AWS::DMS::Endpoint RedshiftSettings',
      'AWS::DMS::Endpoint S3Settings',
      'AWS::DSQL::Cluster MultiRegionProperties',
      'AWS::DataSync::LocationFSxONTAP Protocol',
      'AWS::DynamoDB::GlobalTable GlobalSecondaryIndexes',
      'AWS::DynamoDB::GlobalTable Replicas',
      'AWS::DynamoDB::GlobalTable WriteProvisionedThroughputSettings',
      'AWS::EC2::SecurityGroup SecurityGroupIngress',
      'AWS::EC2::VPNConnection VpnTunnelOptionsSpecifications',
      'AWS::EFS::FileSystem ReplicationConfiguration',
      'AWS::Elasticsearch::Domain AdvancedSecurityOptions',
      'AWS::KinesisAnalyticsV2::Application ApplicationConfiguration',
      'AWS::Lambda::Function Code',
      'AWS::MediaLive::Input Destinations',
      'AWS::OpenSearchServerless::Index Settings',
      'AWS::OpenSearchService::Domain AdvancedSecurityOptions',
      'AWS::RedshiftServerless::ExpressConfiguration LoggingConfiguration',
      'AWS::S3::Bucket LifecycleConfiguration',
      'AWS::S3::Bucket MetadataConfiguration',
      'AWS::S3::Bucket ReplicationConfiguration',
      'AWS::SES::EmailIdentity DkimSigningAttributes',
      'AWS::SageMaker::InferenceComponent RuntimeConfig',
      'AWS::SageMaker::InferenceComponent Specifications',
      'AWS::Synthetics::Canary Code',
      'AWS::Synthetics::Canary RunConfig',
    ]);
    // A key travelling with every sibling still takes this file's rule.
    const everyKey = (type: string, key: string): boolean =>
      writeOnlyKeysKeptWhenOmittedTable().get(type)?.travelsWithEveryKey.has(key) === true;
    for (const { type, key, paths } of named.filter((n) => !everyKey(n.type, n.key))) {
      const properties: Bag = { [key]: readableValue(paths) };
      expect(keysCarryingNoWriteOnlyValue(type, properties, { observedBeforeUpdate: properties }).has(key)).toBe(false);
    }
  });

  it('leaves out each other nested-only key whose value holds no write-only member', () => {
    const missed = nestedOnly.filter(({ type, key, paths }) => {
      const t = writeOnlyKeysKeptWhenOmittedTable().get(type);
      const listRow = t?.row.has(key) === true && !t.travelsWithEveryKey.has(key);
      if (listRow || t?.measuredBeside.has(key) === true) return false;
      const value = readableValue(paths);
      const properties: Bag = { [key]: value };
      return !keysCarryingNoWriteOnlyValue(type, properties, { observedBeforeUpdate: { [key]: value } }).has(key);
    });
    expect(missed).toEqual([]);
  });

  it('re-adds each nested-only key holding any one of its write-only paths', () => {
    const leftOut = nestedOnly.flatMap(({ type, key, paths }) =>
      paths
        .filter((path) => {
          const properties: Bag = { [key]: valueAt(path.slice(1)) };
          const context = { observedBeforeUpdate: { [key]: properties[key] } };
          return keysCarryingNoWriteOnlyValue(type, properties, context).has(key);
        })
        .map((path) => `${type} ${path.join('.')}`)
    );
    expect(leftOut).toEqual([]);
  });

  it('re-adds every key without the snapshot, or with the read model proven to omit it', () => {
    for (const { type, key, paths } of nestedOnly) {
      const properties: Bag = { [key]: readableValue(paths) };
      expect(keysCarryingNoWriteOnlyValue(type, properties, undefined).size).toBe(0);
      expect(keysCarryingNoWriteOnlyValue(type, properties, { observedBeforeUpdate: {} }).size).toBe(0);
      const omitted = { observedBeforeUpdate: properties, readModelOmittedKeys: [key] };
      expect(keysCarryingNoWriteOnlyValue(type, properties, omitted).has(key)).toBe(false);
    }
  });

  it('never leaves out a top-level write-only key', () => {
    const leftOut = topLevel.filter(({ type, key }) => {
      const properties: Bag = { [key]: { CdkdReadable: 'v' } };
      return keysCarryingNoWriteOnlyValue(type, properties, { observedBeforeUpdate: properties }).has(key);
    });
    expect(leftOut).toEqual([]);
  });
});

/**
 * The residual of go-to-k/cdkd#8485 (a value that DOES set a nested
 * write-only member, re-sent on every Cloud Control update): every pair has
 * one verdict. Three are read off the code: a row of the kept-when-omitted
 * table (measured: the handler kept the value omitted and acted on the
 * re-send), every write-only path an unreadable create-only one (#4416: never
 * re-sent unchanged), or a `CC_UPDATE_REFUSED_MEMBERS` row (#8140). Every
 * other pair is in {@link LEDGER}; `unmeasured` is a ratchet that only
 * shrinks, a pair a snapshot refresh adds fails here until classified.
 */
type Category = 'secret' | 'delete-time' | 'one-shot' | 'config';
type Verdict =
  // Measured: a patch without the key is refused once the handler writes, so
  // the re-send stays.
  | 'resend-required'
  // Measured: the handler makes the same call whether or not the key is re-sent.
  | 'resend-idempotent'
  // A type rule (#8482) sends only what the deploy changed.
  | 'type-rule'
  // No in-place update can leave the key unchanged.
  | 'unreachable'
  // Measured: CloudFormation's own update acts the same way (parity).
  | 'cfn-parity'
  // Not measurable from a throwaway account; the evidence names why.
  | 'unmeasurable'
  | 'unmeasured';
type Entry = readonly [verdict: Verdict, category: Category, evidence: string];

const LEDGER: ReadonlyMap<string, Entry> = new Map<string, Entry>([
  ['AWS::AmplifyGen3::App PreviewEnvironment', ['unmeasurable', 'secret', "needs a connected Git account (#8140: 'The Git account is not connected')"]],
  ['AWS::AmplifyGen3::App ProductionEnvironment', ['unmeasurable', 'secret', 'needs a connected Git account (#8140)']],
  ['AWS::AmplifyGen3::Environment EnvironmentVariables', ['unmeasurable', 'secret', 'needs an AmplifyGen3 app, which needs a connected Git account (#8140)']],
  ['AWS::AmplifyGen3::IntegrationConfiguration EnvironmentVariables', ['unmeasurable', 'secret', 'needs an AmplifyGen3 app, which needs a connected Git account (#8140)']],
  ['AWS::APIPortal::Portal EndpointConfiguration', ['resend-idempotent', 'config', "Tags-only A/B: UpdatePortal either way (the read model's default-domain members carried)"]],
  ['AWS::APIPortal::ProductApiPage DisplayContent', ['unmeasurable', 'config', "a managed API was refused ('The provided API Signature does not match any API in your inventory'): needs account-level API discovery"]],
  ['AWS::ApplicationAutoScaling::ScalingPolicy TargetTrackingScalingPolicyConfiguration', ['unreachable', 'config', 'the policy types exclude each other: PolicyType, StepScaling and Predictive change in place, but each update that keeps TargetTracking unchanged changes nothing else']],
  ['AWS::AppStream::DirectoryConfig ServiceAccountCredentials', ['resend-required', 'secret', '#8140: a patch without it is refused; the re-send matched CloudFormation (CloudTrail)']],
  ['AWS::Athena::WorkGroup WorkGroupConfiguration', ['resend-idempotent', 'config', 'Spark work group, Tags-only A/B: UpdateWorkGroup either way (CloudTrail)']],
  ['AWS::AuditManager::Assessment Delegations', ['unmeasurable', 'config', 'needs Audit Manager registered for the account (an account-level change)']],
  ['AWS::AuditManager::Assessment Scope', ['unmeasurable', 'config', 'needs Audit Manager registered for the account (an account-level change)']],
  ['AWS::Bedrock::Agent ActionGroups', ['unmeasurable', 'delete-time', "CreateAgent refused: 'Bedrock Agents is in Maintenance Mode' for accounts without prior use"]],
  ['AWS::Bedrock::Prompt Variants', ['cfn-parity', 'one-shot', "CloudFormation's Tags-only stack update re-imported TextS3Location too (an out-of-band object edit landed), as the re-send does"]],
  ['AWS::BedrockAgentCore::Gateway AuthorizerConfiguration', ['resend-required', 'config', 'Tags-only A/B: UpdateGateway either way; without the key the private endpoint moved to a new resource gateway without the declared tags (CreateResourceGateway, CloudTrail), re-sent it kept the tagged one; all succeeded']],
  ['AWS::BedrockAgentCore::GatewayTarget PrivateEndpoint', ['resend-required', 'config', 'Description-only A/B (no Tags): UpdateGatewayTarget either way; without the key the private endpoint moved to a new resource gateway without the declared tags (CreateResourceGateway, CloudTrail), re-sent it kept the tagged one; all succeeded']],
  ['AWS::BedrockAgentCore::Memory MemoryStrategies', ['resend-required', 'config', 'Tags-only A/B: without the key UpdateMemory sent recordExpirySpecification action REMOVE (CloudTrail)']],
  ['AWS::CloudExtensions::Profile ExtensionDefaults', ['resend-idempotent', 'secret', "Tags-only A/B: the extension key's access key id unchanged either way"]],
  ['AWS::CloudExtensions::ProfileEntry Interfaces', ['unmeasurable', 'secret', 'needs a published extension to attach']],
  ['AWS::CodePipeline::Webhook AuthenticationConfiguration', ['unmeasurable', 'secret', 'needs a pipeline with a GitHub (OAuth) source']],
  ['AWS::Config::ConfigRule Source', ['unmeasurable', 'config', 'needs an AWS Config recorder (an account-level change)']],
  ['AWS::DevOpsAgent::Association Configuration', ['unmeasurable', 'config', 'needs a third-party integration (Dynatrace, GitLab, PagerDuty, ...)']],
  ['AWS::DMS::MigrationProject SourceDataProviderDescriptors', ['unmeasurable', 'config', "an instance profile's subnet group needs the account-level dms-vpc-role"]],
  ['AWS::DMS::MigrationProject TargetDataProviderDescriptors', ['unmeasurable', 'config', "an instance profile's subnet group needs the account-level dms-vpc-role"]],
  ['AWS::EC2::Instance BlockDeviceMappings', ['type-rule', 'delete-time', '#8482: ec2-instance-block-devices.ts']],
  ['AWS::ECR::PublicRepository RepositoryCatalogData', ['resend-idempotent', 'config', 'Tags-only A/B: PutRepositoryCatalogData either way (CloudTrail); without the key the logo stayed, with it the same logo was re-uploaded']],
  ['AWS::EC2::VerifiedAccessTrustProvider NativeApplicationOidcOptions', ['resend-idempotent', 'secret', 'ModifyVerifiedAccessTrustProvider carried the options on a Tags-only update either way']],
  ['AWS::EC2::Volume MultiAvailabilityZoneConfiguration', ['resend-idempotent', 'one-shot', 'multi-AZ io2 volume, Tags-only A/B: CreateTags only either way (CloudTrail)']],
  ['AWS::ElasticLoadBalancingV2::Listener DefaultActions', ['resend-required', 'secret', 'an SslPolicy patch without it: "You must either specify a client secret or set UseExistingClientSecret"']],
  ['AWS::ElasticLoadBalancingV2::ListenerRule Actions', ['resend-required', 'secret', 'a patch without it (cdkd always sends Conditions, #6663): the same refusal from ModifyRule']],
  ['AWS::EMR::InstanceFleetConfig InstanceTypeConfigs', ['resend-idempotent', 'config', 'task fleet, ResizeSpecifications-only A/B: ModifyInstanceFleet either way, the re-send adding the unchanged InstanceTypeConfigs (CloudTrail)']],
  ['AWS::EntityResolution::IdMappingWorkflow IdMappingTechniques', ['unmeasurable', 'config', 'needs a Glue input table, a schema mapping and a provider service subscription']],
  ['AWS::Events::Connection AuthParameters', ['resend-required', 'secret', '#8111: a patch without it is refused; the re-send kept one secret version']],
  ['AWS::EventsV2::EventSource Configuration', ['resend-idempotent', 'secret', 'webhook static token, Tags-only A/B: the webhook secret stayed on one version either way']],
  ['AWS::FSx::StorageVirtualMachine ActiveDirectoryConfiguration', ['resend-required', 'secret', "Tags-only A/B on an SVM joined to AWS Managed AD: without the key UpdateStorageVirtualMachine was refused ('In order to update the directory service account, both username and password values must be provided.')"]],
  ['AWS::FSx::Volume OpenZFSConfiguration', ['resend-idempotent', 'delete-time', 'OpenZFS child volume, Tags-only A/B: TagResource only either way, no UpdateVolume (CloudTrail)']],
  ['AWS::GlobalAccelerator::CrossAccountAttachment Resources', ['resend-idempotent', 'config', 'Tags-only A/B: UpdateCrossAccountAttachment with empty add/remove either way (CloudTrail)']],
  ['AWS::GlobalAccelerator::EndpointGroup EndpointConfigurations', ['unmeasurable', 'config', "an AttachmentArn needs a second account's cross-account attachment"]],
  ['AWS::Glue::Catalog CatalogProperties', ['unmeasurable', 'config', 'needs a Lake Formation federated catalog (account-level Lake Formation settings)']],
  ['AWS::Glue::Connection ConnectionInput', ['unreachable', 'secret', 'no in-place property outside the key (CatalogId is the only other)']],
  ['AWS::Glue::Table TableInput', ['unmeasurable', 'config', 'multi-dialect view definitions need Lake Formation administration (account-level)']],
  ['AWS::IAM::User LoginProfile', ['resend-required', 'secret', '#8111: a patch without it is refused, so the user stays on its SDK provider (#8141)']],
  [
    'AWS::IAM::WorkloadIdentityProvider OutboundSigners',
    [
      'resend-idempotent',
      'config',
      'X509 signer on a service-affiliated CA, Tags-only A/B: TagWorkloadIdentityProvider only either way, the signer unchanged (CloudTrail)',
    ],
  ],
  ['AWS::IoTSiteWise::AssetModel AssetModelCompositeModels', ['resend-idempotent', 'config', 'custom composite with a hierarchy-addressed metric, Tags-only A/B: UpdateAssetModel and UpdateAssetModelCompositeModel either way (CloudTrail)']],
  ['AWS::IoTSiteWise::AssetModel AssetModelProperties', ['resend-idempotent', 'config', 'hierarchy-addressed metric, Tags-only A/B: UpdateAssetModel either way, the hierarchy kept (CloudTrail)']],
  ['AWS::IoTWireless::WirelessDeviceImportTask Sidewalk', ['unmeasurable', 'one-shot', 'needs Amazon Sidewalk devices']],
  ['AWS::KinesisFirehose::DeliveryStream ExtendedS3DestinationConfiguration', ['resend-idempotent', 'config', 'Tags-only A/B: UpdateDestination either way, the omitted members kept (CloudTrail)']],
  ['AWS::KinesisFirehose::DeliveryStream HttpEndpointDestinationConfiguration', ['resend-idempotent', 'secret', 'Tags-only A/B: UpdateDestination either way, carrying the access key both times (CloudTrail)']],
  ['AWS::KinesisFirehose::DeliveryStream RedshiftDestinationConfiguration', ['resend-idempotent', 'secret', 'Tags-only A/B: UpdateDestination either way (CloudTrail)']],
  ['AWS::KinesisFirehose::DeliveryStream SplunkDestinationConfiguration', ['resend-required', 'config', "Tags-only A/B: without the key UpdateDestination was refused ('Exactly one of NoEncryptionConfig or KMSEncryptionConfig must be specified')"]],
  ['AWS::MSK::Cluster BrokerNodeGroupInfo', ['resend-idempotent', 'one-shot', 'Tags-only A/B on a Standard to Express migrated cluster (TopicReassignment declared): TagResource only either way (CloudTrail), both succeeded; the handler sends TopicReassignment only with an InstanceType change']],
  ['AWS::ObservabilityAdmin::OrganizationTelemetryRule Rule', ['unmeasurable', 'config', 'needs an AWS Organizations management account']],
  ['AWS::ObservabilityAdmin::TelemetryRule Rule', ['unmeasurable', 'config', 'needs telemetry config enabled for the account (an account-level change)']],
  ['AWS::RedshiftServerless::Namespace SystemTableIntegration', ['type-rule', 'config', "redshift-system-tables.ts: Tags-only A/B, a re-send of the same KmsKeyId is refused ('can't be changed after the S3 tables exist'), a patch without it succeeds; an added table then gets SSE-S3, so Redshift creates it with the key first"]],
  ['AWS::RoboMaker::RobotApplication RobotSoftwareSuite', ['unmeasurable', 'config', 'RoboMaker has reached end of support']],
  ['AWS::RoboMaker::SimulationApplication RobotSoftwareSuite', ['unmeasurable', 'config', 'RoboMaker has reached end of support']],
  ['AWS::RoboMaker::SimulationApplication SimulationSoftwareSuite', ['unmeasurable', 'config', 'RoboMaker has reached end of support']],
  ['AWS::SageMaker::Cluster InstanceGroups', ['resend-idempotent', 'one-shot', "HyperPod, Tags-only A/B: the re-send's UpdateCluster was refused as 'no changes' and the update succeeded; without it, no call"]],
  ['AWS::SageMaker::InferenceComponent Specification', ['resend-idempotent', 'config', 'Tags-only A/B on a two-instance endpoint: UpdateInferenceComponent (the specification) either way (CloudTrail), both succeeded']],
  ['AWS::SageMaker::Workforce OidcConfig', ['unmeasurable', 'secret', 'one workforce per account and region (an account-level change) and a real OIDC provider']],
  ['AWS::SecurityAgent::Pentest Assets', ['unmeasurable', 'config', 'needs a Security Agent agent space and verified target assets']],
  ['AWS::SecurityLake::SubscriberNotification NotificationConfiguration', ['unmeasurable', 'secret', 'needs Security Lake enabled (an account-level change)']],
  ['AWS::ServiceCatalog::CloudFormationProduct ProvisioningArtifactParameters', ['resend-idempotent', 'one-shot', 'Tags-only A/B: UpdateProduct (tags) only either way, no provisioning-artifact call (CloudTrail)']],
  ['AWS::Synthetics::Canary Replicas', ['resend-idempotent', 'config', 'multi-location canary, Tags-only A/B: UpdateCanary either way (CloudTrail)']],
  ['AWS::Transfer::WebApp EndpointDetails', ['unmeasurable', 'config', 'needs an IAM Identity Center instance']],
  ['AWS::WorkSpacesWeb::UserSettings BrandingConfiguration', ['unmeasurable', 'one-shot', "CreateUserSettings refused: 'WorkSpaces Secure Browser is in maintenance mode' for this account"]],
]);

/** How the code itself settles a pair, or `undefined` when the ledger must. */
function derivedVerdict(type: string, key: string, paths: ReadonlyArray<readonly string[]>): string | undefined {
  const t = writeOnlyKeysKeptWhenOmittedTable().get(type);
  if (t?.row.has(key) === true || t?.measuredBeside.has(key) === true) return 'row';
  const held = paths.every((path) =>
    getTopLevelKeysHoldingUnreadableCreateOnly(type, { [key]: valueAt(path.slice(1)) }).has(key)
  );
  if (held) return 'create-only';
  const refused = (CC_UPDATE_REFUSED_MEMBERS.get(type) ?? []).some((row) =>
    row.paths.some((p) => p[0] === key)
  );
  return refused ? 'cc-update-refused-member' : undefined;
}

describe('every residual nested write-only pair has one verdict (go-to-k/cdkd#8485)', () => {
  const derived = nestedOnly.map(({ type, key, paths }) => ({
    pair: `${type} ${key}`,
    verdict: derivedVerdict(type, key, paths),
  }));

  it('derives each code-settled pair and ledgers every other one, never both', () => {
    expect(derived.filter((d) => d.verdict === undefined && !LEDGER.has(d.pair))).toEqual([]);
    expect(derived.filter((d) => d.verdict !== undefined && LEDGER.has(d.pair))).toEqual([]);
    const pairs = new Set(derived.map((d) => d.pair));
    expect([...LEDGER.keys()].filter((pair) => !pairs.has(pair))).toEqual([]);
  });

  it('counts each verdict exactly; the unmeasured count only shrinks', () => {
    const tally: Record<string, number> = {};
    for (const { pair, verdict } of derived) {
      const v = verdict ?? LEDGER.get(pair)![0];
      tally[v] = (tally[v] ?? 0) + 1;
    }
    expect(tally).toEqual({
      row: 37,
      'create-only': 24,
      'cc-update-refused-member': 3,
      'resend-required': 10,
      'resend-idempotent': 21,
      'type-rule': 2,
      unreachable: 2,
      'cfn-parity': 1,
      unmeasurable: 29,
    });
  });

  it('every ledger verdict names its evidence', () => {
    const bare = [...LEDGER].filter(([, [, , evidence]]) => evidence === '');
    expect(bare).toEqual([]);
  });
});
