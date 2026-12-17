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
    expect(nestedOnly.length).toBe(125);
    expect(new Set(nestedOnly.map((p) => p.type)).size).toBe(96);
    expect(topLevel.length).toBeGreaterThan(500);
  });

  it('re-adds a key the kept-when-omitted table names, as #6788 / #8085 measured it', () => {
    const named = nestedOnly.filter(({ type, key }) => {
      const t = writeOnlyKeysKeptWhenOmittedTable().get(type);
      return t?.row.has(key) === true || t?.measuredBeside.has(key) === true;
    });
    expect(named.map(({ type, key }) => `${type} ${key}`).sort()).toEqual([
      'AWS::Backup::BackupVault LockConfiguration',
      'AWS::Batch::ComputeEnvironment ComputeResources',
      'AWS::Cassandra::Keyspace ReplicationSpecification',
      'AWS::DMS::Endpoint DocDbSettings',
      'AWS::DMS::Endpoint GcpMySQLSettings',
      'AWS::DMS::Endpoint KafkaSettings',
      'AWS::DMS::Endpoint MicrosoftSqlServerSettings',
      'AWS::DMS::Endpoint MongoDbSettings',
      'AWS::DMS::Endpoint OracleSettings',
      'AWS::DMS::Endpoint RedisSettings',
      'AWS::DMS::Endpoint S3Settings',
      'AWS::DynamoDB::GlobalTable GlobalSecondaryIndexes',
      'AWS::DynamoDB::GlobalTable Replicas',
      'AWS::DynamoDB::GlobalTable WriteProvisionedThroughputSettings',
      'AWS::EC2::SecurityGroup SecurityGroupIngress',
      'AWS::EC2::VPNConnection VpnTunnelOptionsSpecifications',
      'AWS::EFS::FileSystem ReplicationConfiguration',
      'AWS::Elasticsearch::Domain AdvancedSecurityOptions',
      'AWS::KinesisAnalyticsV2::Application ApplicationConfiguration',
      'AWS::Lambda::Function Code',
      'AWS::OpenSearchService::Domain AdvancedSecurityOptions',
      'AWS::S3::Bucket LifecycleConfiguration',
      'AWS::S3::Bucket ReplicationConfiguration',
      'AWS::SES::EmailIdentity DkimSigningAttributes',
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
  // Measured on Cloud Control; the row needs CloudFormation's side too.
  | 'cfn-unmeasured'
  // Not measurable from a throwaway account; the evidence names why.
  | 'unmeasurable'
  | 'unmeasured';
type Entry = readonly [verdict: Verdict, category: Category, evidence: string];

const LEDGER: ReadonlyMap<string, Entry> = new Map<string, Entry>([
  ['AWS::AmazonMQ::Broker LdapServerMetadata', ['unmeasurable', 'secret', 'needs a reachable LDAP directory']],
  ['AWS::AmplifyGen3::App PreviewEnvironment', ['unmeasurable', 'secret', "needs a connected Git account (#8140: 'The Git account is not connected')"]],
  ['AWS::AmplifyGen3::App ProductionEnvironment', ['unmeasurable', 'secret', 'needs a connected Git account (#8140)']],
  ['AWS::AmplifyGen3::Environment EnvironmentVariables', ['unmeasurable', 'secret', 'needs an AmplifyGen3 app, which needs a connected Git account (#8140)']],
  ['AWS::AmplifyGen3::IntegrationConfiguration EnvironmentVariables', ['unmeasurable', 'secret', 'needs an AmplifyGen3 app, which needs a connected Git account (#8140)']],
  ['AWS::APIPortal::Portal EndpointConfiguration', ['resend-idempotent', 'config', "Tags-only A/B: UpdatePortal either way (the read model's default-domain members carried)"]],
  ['AWS::APIPortal::ProductApiPage DisplayContent', ['unmeasured', 'config', 'needs a portal product with a REST API stage (buildable, not yet measured)']],
  ['AWS::ApplicationAutoScaling::ScalingPolicy TargetTrackingScalingPolicyConfiguration', ['unreachable', 'config', 'the policy types exclude each other: PolicyType, StepScaling and Predictive change in place, but each update that keeps TargetTracking unchanged changes nothing else']],
  ['AWS::AppStream::DirectoryConfig ServiceAccountCredentials', ['resend-required', 'secret', '#8140: a patch without it is refused; the re-send matched CloudFormation (CloudTrail)']],
  ['AWS::Athena::WorkGroup WorkGroupConfiguration', ['resend-idempotent', 'config', 'Spark work group, Tags-only A/B: UpdateWorkGroup either way (CloudTrail)']],
  ['AWS::AuditManager::Assessment Delegations', ['unmeasurable', 'config', 'needs Audit Manager registered for the account (an account-level change)']],
  ['AWS::AuditManager::Assessment Scope', ['unmeasurable', 'config', 'needs Audit Manager registered for the account (an account-level change)']],
  ['AWS::Bedrock::Agent ActionGroups', ['unmeasurable', 'delete-time', "CreateAgent refused: 'Bedrock Agents is in Maintenance Mode' for accounts without prior use"]],
  ['AWS::Bedrock::Prompt Variants', ['cfn-unmeasured', 'one-shot', "Tags-only A/B: the re-send re-imported TextS3Location (an out-of-band object edit landed), the omission kept the stored text; CloudFormation's side needs a stack A/B"]],
  ['AWS::BedrockAgentCore::Gateway AuthorizerConfiguration', ['unmeasurable', 'config', 'needs a private endpoint over a managed VPC resource (VPC Lattice resource gateway)']],
  ['AWS::BedrockAgentCore::GatewayTarget PrivateEndpoint', ['unmeasurable', 'config', 'needs a gateway with a private endpoint over a managed VPC resource']],
  ['AWS::BedrockAgentCore::Memory MemoryStrategies', ['resend-required', 'config', 'Tags-only A/B: without the key UpdateMemory sent recordExpirySpecification action REMOVE (CloudTrail)']],
  ['AWS::CloudExtensions::Profile ExtensionDefaults', ['unmeasured', 'secret', 'a secret literal; judged a re-store only, not measured']],
  ['AWS::CloudExtensions::ProfileEntry Interfaces', ['unmeasured', 'secret', 'a secret literal; judged a re-store only, not measured']],
  ['AWS::CodePipeline::Webhook AuthenticationConfiguration', ['unmeasurable', 'secret', 'needs a pipeline with a GitHub (OAuth) source']],
  ['AWS::Config::ConfigRule Source', ['unmeasurable', 'config', 'needs an AWS Config recorder (an account-level change)']],
  ['AWS::Connect::Workspace Media', ['unmeasured', 'one-shot', 'needs an Amazon Connect instance (buildable, not yet measured)']],
  ['AWS::DataSync::LocationFSxONTAP Protocol', ['unmeasured', 'secret', 'needs an FSx for ONTAP file system and SVM (buildable, not yet measured)']],
  ['AWS::DevOpsAgent::Association Configuration', ['unmeasurable', 'config', 'needs a third-party integration (Dynatrace, GitLab, PagerDuty, ...)']],
  ['AWS::DMS::Endpoint RedshiftSettings', ['unmeasured', 'config', 'needs a Redshift cluster or Serverless workgroup (buildable, not yet measured)']],
  ['AWS::DMS::MigrationProject SourceDataProviderDescriptors', ['unmeasured', 'config', 'needs data providers, an instance profile and a subnet group (buildable, not yet measured)']],
  ['AWS::DMS::MigrationProject TargetDataProviderDescriptors', ['unmeasured', 'config', 'needs data providers, an instance profile and a subnet group (buildable, not yet measured)']],
  ['AWS::EC2::Instance BlockDeviceMappings', ['type-rule', 'delete-time', '#8482: ec2-instance-block-devices.ts']],
  ['AWS::EC2::VerifiedAccessTrustProvider NativeApplicationOidcOptions', ['resend-idempotent', 'secret', 'ModifyVerifiedAccessTrustProvider carried the options on a Tags-only update either way']],
  ['AWS::EC2::Volume MultiAvailabilityZoneConfiguration', ['resend-idempotent', 'one-shot', 'multi-AZ io2 volume, Tags-only A/B: CreateTags only either way (CloudTrail)']],
  ['AWS::ElasticLoadBalancingV2::Listener DefaultActions', ['resend-required', 'secret', 'an SslPolicy patch without it: "You must either specify a client secret or set UseExistingClientSecret"']],
  ['AWS::ElasticLoadBalancingV2::ListenerRule Actions', ['resend-required', 'secret', 'a patch without it (cdkd always sends Conditions, #6663): the same refusal from ModifyRule']],
  ['AWS::EMR::InstanceFleetConfig InstanceTypeConfigs', ['unmeasured', 'config', 'needs an EMR cluster with instance fleets (buildable, not yet measured)']],
  ['AWS::EntityResolution::IdMappingWorkflow IdMappingTechniques', ['unmeasurable', 'config', 'needs a Glue input table, a schema mapping and a provider service subscription']],
  ['AWS::Events::Connection AuthParameters', ['resend-required', 'secret', '#8111: a patch without it is refused; the re-send kept one secret version']],
  ['AWS::EventsV2::EventSource Configuration', ['unmeasured', 'secret', 'a secret literal; judged a re-store only, not measured']],
  ['AWS::FSx::StorageVirtualMachine ActiveDirectoryConfiguration', ['unmeasurable', 'secret', 'needs a self-managed Active Directory']],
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
      'unmeasurable',
      'config',
      'an X509 signer needs an AWS Private CA in IAM\'s signing Region (a CA bills about 400 USD a month); the type is listed in us-east-1 only',
    ],
  ],
  ['AWS::IoTSiteWise::AssetModel AssetModelCompositeModels', ['unmeasured', 'config', 'a path-addressed variable was refused; needs an asset-model hierarchy (buildable, not yet measured)']],
  ['AWS::IoTSiteWise::AssetModel AssetModelProperties', ['unmeasured', 'config', 'a path-addressed variable was refused; needs an asset-model hierarchy (buildable, not yet measured)']],
  ['AWS::IoTWireless::WirelessDeviceImportTask Sidewalk', ['unmeasurable', 'one-shot', 'needs Amazon Sidewalk devices']],
  ['AWS::KinesisFirehose::DeliveryStream ExtendedS3DestinationConfiguration', ['resend-idempotent', 'config', 'Tags-only A/B: UpdateDestination either way, the omitted members kept (CloudTrail)']],
  ['AWS::KinesisFirehose::DeliveryStream HttpEndpointDestinationConfiguration', ['resend-idempotent', 'secret', 'Tags-only A/B: UpdateDestination either way, carrying the access key both times (CloudTrail)']],
  ['AWS::KinesisFirehose::DeliveryStream RedshiftDestinationConfiguration', ['unmeasured', 'secret', 'needs a Redshift cluster (buildable, not yet measured)']],
  ['AWS::KinesisFirehose::DeliveryStream SplunkDestinationConfiguration', ['unmeasured', 'config', 'needs a Splunk HEC endpoint URL (buildable, not yet measured)']],
  ['AWS::MediaLive::Input Destinations', ['unmeasurable', 'config', 'a StaticIpAddress needs a MediaLive input network (reserved IP pool)']],
  ['AWS::MSK::Cluster BrokerNodeGroupInfo', ['unmeasured', 'one-shot', 'needs an MSK provisioned cluster (buildable, not yet measured)']],
  ['AWS::ObservabilityAdmin::OrganizationTelemetryRule Rule', ['unmeasurable', 'config', 'needs an AWS Organizations management account']],
  ['AWS::ObservabilityAdmin::TelemetryRule Rule', ['unmeasurable', 'config', 'needs telemetry config enabled for the account (an account-level change)']],
  ['AWS::OpenSearchServerless::Index Settings', ['unmeasured', 'config', 'a settings write of the same values; judged harmless, not measured']],
  ['AWS::RedshiftServerless::ExpressConfiguration LoggingConfiguration', ['unmeasurable', 'config', 'needs a Redshift Serverless express setup with S3 table logging']],
  ['AWS::RoboMaker::RobotApplication RobotSoftwareSuite', ['unmeasurable', 'config', 'RoboMaker has reached end of support']],
  ['AWS::RoboMaker::SimulationApplication RobotSoftwareSuite', ['unmeasurable', 'config', 'RoboMaker has reached end of support']],
  ['AWS::RoboMaker::SimulationApplication SimulationSoftwareSuite', ['unmeasurable', 'config', 'RoboMaker has reached end of support']],
  ['AWS::S3::Bucket MetadataConfiguration', ['unmeasurable', 'config', 'needs S3 Metadata tables (a table bucket with the Lake Formation integration)']],
  ['AWS::SageMaker::Cluster InstanceGroups', ['unmeasured', 'one-shot', 'needs a HyperPod cluster (buildable, not yet measured)']],
  ['AWS::SageMaker::InferenceComponent RuntimeConfig', ['unmeasured', 'config', 'needs a real-time endpoint with instances (buildable, not yet measured)']],
  ['AWS::SageMaker::InferenceComponent Specification', ['unmeasured', 'config', 'needs a real-time endpoint with instances (buildable, not yet measured)']],
  ['AWS::SageMaker::InferenceComponent Specifications', ['unmeasured', 'config', 'needs a real-time endpoint with instances (buildable, not yet measured)']],
  ['AWS::SageMaker::Workforce OidcConfig', ['unmeasurable', 'secret', 'one workforce per account and region (an account-level change) and a real OIDC provider']],
  ['AWS::SecurityAgent::Pentest Assets', ['unmeasurable', 'config', 'needs a Security Agent agent space and verified target assets']],
  ['AWS::SecurityLake::SubscriberNotification NotificationConfiguration', ['unmeasurable', 'secret', 'needs Security Lake enabled (an account-level change)']],
  ['AWS::ServiceCatalog::CloudFormationProduct ProvisioningArtifactParameters', ['resend-idempotent', 'one-shot', 'Tags-only A/B: UpdateProduct (tags) only either way, no provisioning-artifact call (CloudTrail)']],
  ['AWS::Synthetics::Canary Replicas', ['unmeasured', 'config', 'needs canaries in two regions (buildable, not yet measured)']],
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
      row: 26,
      'create-only': 23,
      'cc-update-refused-member': 3,
      'resend-required': 6,
      'resend-idempotent': 9,
      'type-rule': 1,
      unreachable: 2,
      'cfn-unmeasured': 1,
      unmeasurable: 33,
      unmeasured: 21,
    });
  });

  it('every ledger verdict names its evidence', () => {
    const bare = [...LEDGER].filter(([, [, , evidence]]) => evidence === '');
    expect(bare).toEqual([]);
  });
});
