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
      'AWS::EC2::VPNConnection VpnTunnelOptionsSpecifications',
      'AWS::KinesisAnalyticsV2::Application ApplicationConfiguration',
      'AWS::Lambda::Function Code',
      'AWS::OpenSearchService::Domain AdvancedSecurityOptions',
      'AWS::S3::Bucket LifecycleConfiguration',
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
  | 'unmeasured';
type Entry = readonly [verdict: Verdict, category: Category, evidence: string];

const NEEDS_EXTERNAL = 'unmeasured: needs a resource or connection outside a throwaway account';
const LEDGER: ReadonlyMap<string, Entry> = new Map<string, Entry>([
  ['AWS::AmazonMQ::Broker LdapServerMetadata', ['unmeasured', 'secret', NEEDS_EXTERNAL]],
  ['AWS::AmplifyGen3::App PreviewEnvironment', ['unmeasured', 'secret', NEEDS_EXTERNAL]],
  ['AWS::AmplifyGen3::App ProductionEnvironment', ['unmeasured', 'secret', NEEDS_EXTERNAL]],
  ['AWS::AmplifyGen3::Environment EnvironmentVariables', ['unmeasured', 'secret', NEEDS_EXTERNAL]],
  ['AWS::AmplifyGen3::IntegrationConfiguration EnvironmentVariables', ['unmeasured', 'secret', NEEDS_EXTERNAL]],
  ['AWS::APIPortal::Portal EndpointConfiguration', ['unmeasured', 'config', '']],
  ['AWS::APIPortal::ProductApiPage DisplayContent', ['unmeasured', 'config', '']],
  ['AWS::ApplicationAutoScaling::ScalingPolicy TargetTrackingScalingPolicyConfiguration', ['unmeasured', 'config', '']],
  [
    'AWS::AppStream::DirectoryConfig ServiceAccountCredentials',
    ['resend-required', 'secret', '#8140: a patch without it is refused; the re-send matched CloudFormation (CloudTrail)'],
  ],
  ['AWS::Athena::WorkGroup WorkGroupConfiguration', ['unmeasured', 'config', '']],
  ['AWS::AuditManager::Assessment Delegations', ['unmeasured', 'config', '']],
  ['AWS::AuditManager::Assessment Scope', ['unmeasured', 'config', '']],
  ['AWS::Bedrock::Agent ActionGroups', ['unmeasured', 'delete-time', '']],
  ['AWS::Bedrock::Prompt Variants', ['unmeasured', 'one-shot', '']],
  ['AWS::BedrockAgentCore::Gateway AuthorizerConfiguration', ['unmeasured', 'config', '']],
  ['AWS::BedrockAgentCore::GatewayTarget PrivateEndpoint', ['unmeasured', 'config', '']],
  ['AWS::BedrockAgentCore::Memory MemoryStrategies', ['unmeasured', 'config', '']],
  ['AWS::CloudExtensions::Profile ExtensionDefaults', ['unmeasured', 'secret', '']],
  ['AWS::CloudExtensions::ProfileEntry Interfaces', ['unmeasured', 'secret', '']],
  ['AWS::CodePipeline::Webhook AuthenticationConfiguration', ['unmeasured', 'secret', NEEDS_EXTERNAL]],
  ['AWS::Config::ConfigRule Source', ['unmeasured', 'config', '']],
  ['AWS::Connect::Workspace Media', ['unmeasured', 'one-shot', '']],
  ['AWS::DataSync::LocationFSxONTAP Protocol', ['unmeasured', 'secret', '']],
  ['AWS::DevOpsAgent::Association Configuration', ['unmeasured', 'config', '']],
  ['AWS::DMS::Endpoint RedshiftSettings', ['unmeasured', 'config', 'CreateEndpoint needs a live Redshift cluster']],
  ['AWS::DMS::MigrationProject SourceDataProviderDescriptors', ['unmeasured', 'config', '']],
  ['AWS::DMS::MigrationProject TargetDataProviderDescriptors', ['unmeasured', 'config', '']],
  ['AWS::DynamoDB::GlobalTable GlobalSecondaryIndexes', ['unmeasured', 'one-shot', '']],
  ['AWS::DynamoDB::GlobalTable Replicas', ['unmeasured', 'one-shot', '']],
  ['AWS::DynamoDB::GlobalTable WriteProvisionedThroughputSettings', ['unmeasured', 'one-shot', '']],
  ['AWS::EC2::Instance BlockDeviceMappings', ['type-rule', 'delete-time', '#8482: ec2-instance-block-devices.ts']],
  ['AWS::EC2::SecurityGroup SecurityGroupIngress', ['unmeasured', 'config', '']],
  [
    'AWS::EC2::VerifiedAccessTrustProvider NativeApplicationOidcOptions',
    ['resend-idempotent', 'secret', 'ModifyVerifiedAccessTrustProvider carried the options on a Tags-only update either way'],
  ],
  ['AWS::EC2::Volume MultiAvailabilityZoneConfiguration', ['unmeasured', 'one-shot', '']],
  ['AWS::EFS::FileSystem ReplicationConfiguration', ['unmeasured', 'config', '']],
  [
    'AWS::ElasticLoadBalancingV2::Listener DefaultActions',
    ['resend-required', 'secret', 'an SslPolicy patch without it: "You must either specify a client secret or set UseExistingClientSecret"'],
  ],
  [
    'AWS::ElasticLoadBalancingV2::ListenerRule Actions',
    ['resend-required', 'secret', 'a patch without it (cdkd always sends Conditions, #6663): the same refusal from ModifyRule'],
  ],
  ['AWS::Elasticsearch::Domain AdvancedSecurityOptions', ['unmeasured', 'secret', '']],
  ['AWS::EMR::InstanceFleetConfig InstanceTypeConfigs', ['unmeasured', 'config', '']],
  ['AWS::EntityResolution::IdMappingWorkflow IdMappingTechniques', ['unmeasured', 'config', '']],
  [
    'AWS::Events::Connection AuthParameters',
    ['resend-required', 'secret', '#8111: a patch without it is refused; the re-send kept one secret version'],
  ],
  ['AWS::EventsV2::EventSource Configuration', ['unmeasured', 'secret', '']],
  ['AWS::FSx::StorageVirtualMachine ActiveDirectoryConfiguration', ['unmeasured', 'secret', NEEDS_EXTERNAL]],
  ['AWS::FSx::Volume OpenZFSConfiguration', ['unmeasured', 'delete-time', '']],
  ['AWS::GlobalAccelerator::CrossAccountAttachment Resources', ['unmeasured', 'config', '']],
  ['AWS::GlobalAccelerator::EndpointGroup EndpointConfigurations', ['unmeasured', 'config', '']],
  ['AWS::Glue::Catalog CatalogProperties', ['unmeasured', 'config', '']],
  ['AWS::Glue::Connection ConnectionInput', ['unmeasured', 'secret', '']],
  ['AWS::Glue::Table TableInput', ['unmeasured', 'config', '']],
  [
    'AWS::IAM::User LoginProfile',
    ['resend-required', 'secret', '#8111: a patch without it is refused, so the user stays on its SDK provider (#8141)'],
  ],
  [
    'AWS::IAM::WorkloadIdentityProvider OutboundSigners',
    ['unmeasured', 'config', 'unmeasured: us-east-1 does not recognise the type'],
  ],
  ['AWS::IoTSiteWise::AssetModel AssetModelCompositeModels', ['unmeasured', 'config', '']],
  ['AWS::IoTSiteWise::AssetModel AssetModelProperties', ['unmeasured', 'config', '']],
  ['AWS::IoTWireless::WirelessDeviceImportTask Sidewalk', ['unmeasured', 'one-shot', '']],
  ['AWS::KinesisFirehose::DeliveryStream ExtendedS3DestinationConfiguration', ['unmeasured', 'config', '']],
  ['AWS::KinesisFirehose::DeliveryStream HttpEndpointDestinationConfiguration', ['unmeasured', 'secret', '']],
  ['AWS::KinesisFirehose::DeliveryStream RedshiftDestinationConfiguration', ['unmeasured', 'secret', '']],
  ['AWS::KinesisFirehose::DeliveryStream SplunkDestinationConfiguration', ['unmeasured', 'config', '']],
  ['AWS::MediaLive::Input Destinations', ['unmeasured', 'config', '']],
  ['AWS::MSK::Cluster BrokerNodeGroupInfo', ['unmeasured', 'one-shot', '']],
  ['AWS::ObservabilityAdmin::OrganizationTelemetryRule Rule', ['unmeasured', 'config', '']],
  ['AWS::ObservabilityAdmin::TelemetryRule Rule', ['unmeasured', 'config', '']],
  ['AWS::OpenSearchServerless::Index Settings', ['unmeasured', 'config', '']],
  ['AWS::RedshiftServerless::ExpressConfiguration LoggingConfiguration', ['unmeasured', 'config', '']],
  ['AWS::RoboMaker::RobotApplication RobotSoftwareSuite', ['unmeasured', 'config', '']],
  ['AWS::RoboMaker::SimulationApplication RobotSoftwareSuite', ['unmeasured', 'config', '']],
  ['AWS::RoboMaker::SimulationApplication SimulationSoftwareSuite', ['unmeasured', 'config', '']],
  ['AWS::S3::Bucket MetadataConfiguration', ['unmeasured', 'config', '']],
  ['AWS::S3::Bucket ReplicationConfiguration', ['unmeasured', 'config', '']],
  ['AWS::SageMaker::Cluster InstanceGroups', ['unmeasured', 'one-shot', '']],
  ['AWS::SageMaker::InferenceComponent RuntimeConfig', ['unmeasured', 'config', '']],
  ['AWS::SageMaker::InferenceComponent Specification', ['unmeasured', 'config', '']],
  ['AWS::SageMaker::InferenceComponent Specifications', ['unmeasured', 'config', '']],
  ['AWS::SageMaker::Workforce OidcConfig', ['unmeasured', 'secret', '']],
  ['AWS::SecurityAgent::Pentest Assets', ['unmeasured', 'config', '']],
  ['AWS::SecurityLake::SubscriberNotification NotificationConfiguration', ['unmeasured', 'secret', '']],
  ['AWS::ServiceCatalog::CloudFormationProduct ProvisioningArtifactParameters', ['unmeasured', 'one-shot', '']],
  ['AWS::Synthetics::Canary Replicas', ['unmeasured', 'config', '']],
  ['AWS::Transfer::WebApp EndpointDetails', ['unmeasured', 'config', '']],
  ['AWS::WorkSpacesWeb::UserSettings BrandingConfiguration', ['unmeasured', 'one-shot', '']],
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
      row: 19,
      'create-only': 23,
      'cc-update-refused-member': 3,
      'resend-required': 5,
      'resend-idempotent': 1,
      'type-rule': 1,
      unmeasured: 73,
    });
  });

  it('a ledger verdict other than unmeasured names its evidence', () => {
    const bare = [...LEDGER].filter(([, [verdict, , evidence]]) => verdict !== 'unmeasured' && evidence === '');
    expect(bare).toEqual([]);
  });
});
