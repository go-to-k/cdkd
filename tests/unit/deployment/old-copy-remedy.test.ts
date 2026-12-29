/**
 * Another resource holds the name of a replaced copy: what cdkd prints and what it keeps in state,
 * on every path that deletes an old copy, for every type compared before a delete.
 */
import { beforeEach, describe, expect, it, vi } from 'vite-plus/test';

const printed = vi.hoisted(() => [] as string[]);
vi.mock('../../../src/utils/logger.js', () => {
  const sink = (message: unknown): void => void printed.push(String(message));
  const fns = { setLevel: vi.fn(), debug: vi.fn(), info: vi.fn(), warn: sink, error: sink, child: (): unknown => fns };
  return { getLogger: () => fns };
});
vi.mock('../../../src/utils/aws-clients.js', () => ({ getAwsClients: () => ({}), setAwsClients: vi.fn(), AwsClients: vi.fn() }));

import { DeployEngine } from '../../../src/deployment/deploy-engine.js';
import { deleteReplacedAfterCreate, retryDeferredReplacedDeletes } from '../../../src/deployment/deploy-engine/replacement.js';
import { retryCarriedSupersededResources } from '../../../src/deployment/deploy-engine/superseded-retry.js';
import { assertRecordedIdentity } from '../../../src/provisioning/recorded-identity.js';
import { runMovedIdCleanups } from '../../../src/deployment/rollback-executor/replay-moved-id-cleanup.js';
import { runDestroyForStack } from '../../../src/cli/commands/destroy-runner.js';
import { replayFailedOperations, replayRollback } from '../../../src/deployment/rollback-executor.js';
import { DELETE_IDENTITY_ATTRIBUTES } from '../../../src/deployment/recorded-identity-attributes.js';
import { deniedIdentityReadRefusal } from '../../../src/provisioning/identity-read-denied.js';
import { confirmTableForRetry } from '../../../src/provisioning/dynamodb-retry-identity.js';
import { isMarkedNameTaken, markNameTaken } from '../../../src/provisioning/name-taken.js';
import { markCreatedBeforeFailure } from '../../../src/provisioning/auxiliary-failure.js';
import { ProviderRegistry } from '../../../src/provisioning/provider-registry.js';
import { stateOrphanRecordRemedy, orphanRecordRemedy } from '../../../src/provisioning/state-orphan-remedy.js';
import { loadProviderClasses, registerAllProviders } from '../../../src/provisioning/register-providers.js';
import type { DeleteContext } from '../../../src/provisioning/region-check.js';
import type { ResourceProvider } from '../../../src/types/resource.js';
import type { ResourceState, StackState } from '../../../src/types/state.js';

const classes = await loadProviderClasses();

const RECORDED = '2026-01-02T03:04:05Z';
const LIVE = '2026-05-06T07:08:09Z';
/** The old copy can still exist while another one answers to its name, or that was not checked. */
const KEPT = new Set([
  'AWS::AccessAnalyzer::ArchiveRule',
  'AWS::AmplifyGen3::App',
  'AWS::AmplifyGen3::IntegrationConfiguration',
  'AWS::AppStream::AppBlock',
  'AWS::AppStream::AppBlockBuilder',
  'AWS::AppStream::Application',
  'AWS::AppStream::Entitlement',
  'AWS::ApplicationSignals::ServiceLevelObjective',
  'AWS::Backup::BackupAccessPoint',
  'AWS::Backup::RestoreTestingPlan',
  'AWS::Backup::TieringConfiguration',
  'AWS::Batch::ConsumableResource',
  'AWS::BedrockAgentCore::ApiKeyCredentialProvider',
  'AWS::BedrockAgentCore::GatewayRateLimit',
  'AWS::BedrockAgentCore::HarnessEndpoint',
  'AWS::BedrockAgentCore::OAuth2CredentialProvider',
  'AWS::BedrockAgentCore::PaymentCredentialProvider',
  'AWS::BedrockAgentCore::WorkloadIdentity',
  'AWS::CloudWatch::MetricStream',
  'AWS::CloudWatch::View',
  'AWS::Config::ConfigurationAggregator',
  'AWS::Config::StoredQuery',
  'AWS::CustomerProfiles::CalculatedAttributeDefinition',
  'AWS::CustomerProfiles::DomainObjectType',
  'AWS::CustomerProfiles::EventStream',
  'AWS::CustomerProfiles::EventTrigger',
  'AWS::CustomerProfiles::Integration',
  'AWS::CustomerProfiles::IntentDefinition',
  'AWS::CustomerProfiles::SegmentDefinition',
  'AWS::DocDB::DBCluster',
  'AWS::DocDB::GlobalCluster',
  'AWS::DynamoDB::GlobalTable',
  'AWS::DynamoDB::Table',
  'AWS::EC2::KeyPair',
  'AWS::ECR::RepositoryCreationTemplate',
  'AWS::ECS::Daemon',
  'AWS::ECS::ExpressGatewayService',
  'AWS::EKS::AccessEntry',
  'AWS::EKS::Addon',
  'AWS::EKS::Cluster',
  'AWS::EKS::FargateProfile',
  'AWS::EKS::IdentityProviderConfig',
  'AWS::ElasticLoadBalancing::LoadBalancer',
  'AWS::EntityResolution::IdMappingWorkflow',
  'AWS::EntityResolution::IdNamespace',
  'AWS::EntityResolution::MatchingWorkflow',
  'AWS::EntityResolution::SchemaMapping',
  'AWS::Events::ApiDestination',
  'AWS::Events::Connection',
  'AWS::Events::Endpoint',
  'AWS::FraudDetector::Detector',
  'AWS::FraudDetector::EntityType',
  'AWS::FraudDetector::EventType',
  'AWS::FraudDetector::Label',
  'AWS::FraudDetector::List',
  'AWS::FraudDetector::Outcome',
  'AWS::FraudDetector::Variable',
  'AWS::GameLift::GameServerGroup',
  'AWS::GameLift::MatchmakingRuleSet',
  'AWS::Glue::UsageProfile',
  'AWS::IAM::Group',
  'AWS::IAM::User',
  'AWS::InternetMonitor::Monitor',
  'AWS::IoT::BillingGroup',
  'AWS::IoT::Job',
  'AWS::IoT::MitigationAction',
  'AWS::IoT::OTAUpdate',
  'AWS::IoT::Stream',
  'AWS::IoT::Thing',
  'AWS::IoT::ThingGroup',
  'AWS::IoT::ThingType',
  'AWS::IoTTwinMaker::ComponentType',
  'AWS::IoTTwinMaker::Entity',
  'AWS::IoTTwinMaker::Scene',
  'AWS::IoTTwinMaker::SyncJob',
  'AWS::IoTTwinMaker::Workspace',
  'AWS::KinesisAnalyticsV2::Snapshot',
  'AWS::KinesisVideo::SignalingChannel',
  'AWS::KinesisVideo::Stream',
  'AWS::Lambda::MicrovmImage',
  'AWS::Lambda::WebFunction',
  'AWS::Lambda::WebFunctionEndpoint',
  'AWS::Lightsail::Bucket',
  'AWS::Lightsail::Certificate',
  'AWS::Lightsail::Container',
  'AWS::Lightsail::Database',
  'AWS::Lightsail::Disk',
  'AWS::Lightsail::Distribution',
  'AWS::Lightsail::Domain',
  'AWS::Lightsail::Instance',
  'AWS::Lightsail::InstanceSnapshot',
  'AWS::Lightsail::KeyPair',
  'AWS::Lightsail::LoadBalancer',
  'AWS::Lightsail::LoadBalancerTlsCertificate',
  'AWS::Lightsail::StaticIp',
  'AWS::Location::APIKey',
  'AWS::Location::Map',
  'AWS::Location::RouteCalculator',
  'AWS::Logs::LogGroup',
  'AWS::MediaPackage::Asset',
  'AWS::MediaPackage::Channel',
  'AWS::MediaPackage::OriginEndpoint',
  'AWS::MediaPackage::PackagingGroup',
  'AWS::MediaPackageV2::Channel',
  'AWS::MediaPackageV2::ChannelGroup',
  'AWS::MediaPackageV2::OriginEndpoint',
  'AWS::MediaTailor::PlaybackConfiguration',
  'AWS::MediaTailor::Program',
  'AWS::Neptune::DBCluster',
  'AWS::NetworkFlowMonitor::Monitor',
  'AWS::NetworkFlowMonitor::PerformanceMonitor',
  'AWS::NetworkMonitor::Monitor',
  'AWS::NovaAct::WorkflowDefinition',
  'AWS::Omics::Configuration',
  'AWS::OpenSearchServerless::Index',
  'AWS::OpenSearchService::Application',
  'AWS::Personalize::Filter',
  'AWS::RDS::DBCluster',
  'AWS::RDS::DBInstance',
  'AWS::RDS::DBProxy',
  'AWS::RDS::DBProxyEndpoint',
  'AWS::RDS::DBShardGroup',
  'AWS::RDS::DBSnapshot',
  'AWS::RUM::AppMonitor',
  'AWS::Redshift::Cluster',
  'AWS::Redshift::EventSubscription',
  'AWS::Rekognition::Project',
  'AWS::S3::AccessPoint',
  'AWS::S3::MultiRegionAccessPoint',
  'AWS::S3Tables::Table',
  'AWS::SCN::DataIntegrationFlow',
  'AWS::SCN::Namespace',
  'AWS::SES::Tenant',
  'AWS::SageMaker::AIWorkloadConfig',
  'AWS::SageMaker::Action',
  'AWS::SageMaker::Algorithm',
  'AWS::SageMaker::Artifact',
  'AWS::SageMaker::Context',
  'AWS::SageMaker::Experiment',
  'AWS::SageMaker::FeatureGroup',
  'AWS::SageMaker::Hub',
  'AWS::SageMaker::InferenceComponent',
  'AWS::SageMaker::InferenceExperiment',
  'AWS::SageMaker::InferenceRouter',
  'AWS::SageMaker::ModelCard',
  'AWS::SageMaker::ModelPackage',
  'AWS::SageMaker::ModelPackageGroup',
  'AWS::SageMaker::ProcessingJob',
  'AWS::SageMaker::TrialComponent',
  'AWS::Scheduler::Schedule',
  'AWS::Scheduler::ScheduleGroup',
  'AWS::Synthetics::Canary',
  'AWS::Synthetics::Group',
  'AWS::Transcribe::CallAnalyticsCategory',
  'AWS::Translate::ParallelData',
  'AWS::Translate::Terminology',
]);
const TYPES = Object.keys(DELETE_IDENTITY_ATTRIBUTES).sort();
const WG = 'AWS::Athena::WorkGroup';

type Refusal = 'mismatch' | 'restored' | 're-created' | 'denied';

const record = (resourceType: string, physicalId: string, identity: string): ResourceState =>
  ({
    physicalId,
    resourceType,
    properties: { Name: physicalId },
    attributes: { [DELETE_IDENTITY_ATTRIBUTES[resourceType]!]: identity },
    dependencies: [],
    provisionedBy: 'cc-api',
  }) as unknown as ResourceState;

function providerFor(refusal: Refusal): ResourceProvider {
  return {
    disableOuterRetry: true,
    create: vi.fn(async () => ({ physicalId: 'x-re-created', attributes: {} })),
    update: vi.fn(),
    getAttribute: vi.fn(),
    delete: async (logicalId: string, physicalId: string, resourceType: string, _p: unknown, context: DeleteContext) => {
      const common = { label: resourceType, resourceType, logicalId, physicalId, context };
      if (refusal === 'denied') {
        throw deniedIdentityReadRefusal(Object.assign(new Error('no'), { name: 'AccessDeniedException' }), { ...common, permission: 'x:Get' });
      }
      await assertRecordedIdentity({
        ...common,
        liveId: LIVE,
        reread: async () => LIVE,
        ...(refusal === 'restored' && { replacedBy: 'a restore under the same name' }),
        ...(refusal === 're-created' && { recreatedBy: 'a service writing to it' }),
      });
    },
  } as unknown as ResourceProvider;
}

interface Outcome {
  text: string;
  rows: number | undefined;
}
type Path = (type: string, refusal: Refusal) => Promise<number | undefined>;

const registry = (provider: ResourceProvider): never =>
  ({ getProvider: () => provider, getProviderFor: () => ({ provider, provisionedBy: 'cc-api' }) }) as never;
function engineFor(provider: ResourceProvider): DeployEngine {
  return new DeployEngine({} as never, {} as never, {} as never, {} as never, registry(provider), { concurrency: 1 } as never, 'us-east-1');
}
const entry = (state: ResourceState) => ({ logicalId: 'X', supersededAt: 1, state });
const logger = { warn: (m: string) => printed.push(m), info: vi.fn(), debug: vi.fn(), error: (m: string) => printed.push(m) };

/** Reverses a replacement whose old copy is gone; `rows` is what the save keeps of the new one. */
async function recreate(provider: ResourceProvider, current: ResourceState): Promise<number> {
  let rows = 0;
  await replayRollback(
    [{ logicalId: 'X', changeType: 'UPDATE', resourceType: current.resourceType, physicalId: 'x-new', previousState: record(current.resourceType, 'x-old', 'before') }],
    { X: current },
    'S',
    { region: 'us-east-1', logger, providerRegistry: registry(provider), recordEvent: () => undefined } as never,
    {
      onSuperseded: () => rows++,
      onSupersededSettled: () => rows-- > 0,
    } as never
  );
  return rows;
}

const PATHS: Record<string, Path> = {
  'the end of the deploy that replaced it': async (type, refusal) => {
    const provider = providerFor(refusal);
    const engine = engineFor(provider);
    const run = engine.replacementRun;
    run.deferredReplacedDeletes = new Map();
    run.supersededHost = {};
    const old = record(type, 'x-old', RECORDED);
    await deleteReplacedAfterCreate(run, engine.replacementDeps(), 'X', type, old, provider, old.properties, undefined, undefined, new Map(), 'cc-api');
    await retryDeferredReplacedDeletes(run, engine.replacementDeps(), 'S', { updated: 1, updatePartial: 0 });
    return run.supersededHost.supersededResources?.length ?? 0;
  },
  'a later deploy': async (type, refusal) => {
    const host: Pick<StackState, 'supersededResources'> = { supersededResources: [entry(record(type, 'x-old', RECORDED))] };
    await retryCarriedSupersededResources(engineFor(providerFor(refusal)), host, host.supersededResources!, { X: record(type, 'x-new', LIVE) });
    return host.supersededResources?.length ?? 0;
  },
  'a destroy': async (type, refusal) => {
    const provider = providerFor(refusal);
    const state = { version: 8, stackName: 'S', region: 'us-east-1', resources: {}, outputs: {}, lastModified: 1, supersededResources: [entry(record(type, 'x-old', RECORDED))] } as unknown as StackState;
    const drop = vi.fn();
    const result = await runDestroyForStack('S', state, {
      stateBackend: { saveState: vi.fn(async () => '"e"'), loadCreateTokenLedger: async () => null, loadRollbackJournal: async () => null, deleteState: drop, ensureRetainedTombstone: async () => undefined, getState: async () => ({ state, etag: 'e' }), listStacks: async () => [] },
      lockManager: { acquireLock: async () => true, releaseLock: vi.fn() },
      providerRegistry: registry(provider),
      exportIndexStore: { removeStack: async () => ({ ok: true, heldIn: [] }) },
      baseAwsClients: {}, baseRegion: 'us-east-1', stateBucket: 'b', skipConfirmation: true, stackDestroy: true,
    } as never);
    expect(drop.mock.calls.length > 0).toBe(result.errorCount === 0);
    return result.errorCount;
  },
  'a rollback that moved off its id': async (type, refusal) => {
    const provider = providerFor(refusal);
    let rows = 1;
    const sent = record(type, 'x-old', RECORDED);
    await runMovedIdCleanups(
      { pending: [{ logicalId: 'X', sent, provider, provisionedBy: 'cc-api', superseded: entry(sent), secrets: new Map(), mask: (t: string) => t }], leftLiveReaders: [], onSupersededSettled: () => rows-- } as never,
      { stateResources: { X: record(type, 'x-new', LIVE) }, stackName: 'S', ctx: { region: 'us-east-1', logger } as never, result: { warnings: 0 } as never, afterOp: undefined, interrupted: false }
    );
    return rows;
  },
  'a rollback that re-created the old one': (type, refusal) => recreate(providerFor(refusal), record(type, 'x-new', RECORDED)),
};

async function run(path: Path, type: string, refusal: Refusal): Promise<Outcome> {
  printed.length = 0;
  vi.useFakeTimers({ toFake: ['setTimeout'] });
  try {
    let done = false;
    const all = path(type, refusal).finally(() => (done = true));
    all.catch(() => undefined);
    while (!done) await vi.advanceTimersByTimeAsync(1000);
    return { rows: await all, text: printed.join('\n') };
  } finally {
    vi.useRealTimers();
  }
}

/** The whole-stack form is right only after a destroy; `--resource` and `import` never are. */
function namesNoHarmfulCommand(text: string): void {
  expect(text).not.toContain('--resource');
  expect(text).not.toContain('cdkd import');
  expect(text).not.toContain('cdkd orphan');
  expect(text).not.toContain(RECORDED);
  expect(text).not.toContain(LIVE);
}

describe.each(Object.entries(PATHS))('another resource holds the name of a replaced copy: %s', (_name, path) => {
  it('covers every type a delete compares', () => {
    expect(TYPES.length).toBeGreaterThan(35);
    expect([...KEPT].filter((t) => !TYPES.includes(t))).toEqual([]);
  });

  it.each(TYPES)('%s', async (type) => {
    const { text, rows } = await run(path, type, 'mismatch');
    const kept = KEPT.has(type);
    namesNoHarmfulCommand(text);
    expect(text).toContain(`its ${DELETE_IDENTITY_ATTRIBUTES[type]} differs from the recorded one`);
    if (kept) {
      expect(text).toMatch(/cannot tell whether (it|the old copy) still exists/);
      expect(text).not.toContain('Nothing needs to be done');
    } else {
      expect(text).toContain('cdkd no longer tracks it in state');
      expect(text).toContain(`Nothing needs to be done if that ${type} belongs to somebody else`);
      expect(text).not.toContain('state orphan');
    }
    expect(text).not.toContain('`cdkd destroy` deletes it');
    expect(text).not.toContain('Delete it manually');
    if (rows !== undefined) expect(rows).toBe(kept ? 1 : 0);
  });

  it.each(['restored', 're-created', 'denied'] as const)('keeps the entry when the old copy may be there: %s', async (refusal) => {
    const { text, rows } = await run(path, WG, refusal);
    namesNoHarmfulCommand(text);
    expect(text).not.toContain('no longer tracks it');
    if (rows !== undefined) expect(rows).toBe(1);
  });
});

describe('the record-dropping advice', () => {
  it.each([{ supersededCopy: true }, { recordNamesAnother: true }, { supersededCopy: true, stackDestroy: true }] as DeleteContext[])(
    'never names one record while the logical id names another resource: %o',
    (context) => {
      for (const text of [stateOrphanRecordRemedy(context, 'X'), orphanRecordRemedy(context, 'X')]) {
        expect(text).not.toContain('--resource');
        expect(text).not.toContain('cdkd orphan');
        expect(text).toContain("only if cdkd says it keeps this old copy in state");
        expect(text).toContain("holds no resource and no other supersededResources entry");
      }
    }
  );

  it('names it for the live record', () => {
    expect(stateOrphanRecordRemedy({}, 'X')).toContain('--resource X');
    expect(orphanRecordRemedy({}, 'X')).toContain('cdkd orphan');
  });
});

describe('a rollback delete of a copy beside the live record', () => {
  const TYPE = 'AWS::SQS::Queue';
  const live = (): Record<string, ResourceState> => ({
    X: { physicalId: 'x-new', resourceType: TYPE, properties: {}, attributes: {}, dependencies: [] } as unknown as ResourceState,
  });
  const ctx = (provider: Partial<ResourceProvider>) =>
    ({ region: 'us-east-1', logger, providerRegistry: registry(provider as ResourceProvider), recordEvent: () => undefined }) as never;

  it('a failed re-create made it', async () => {
    const del = vi.fn(async () => undefined);
    const create = vi.fn(async () => {
      throw markCreatedBeforeFailure(new Error('tagging failed'), 'X', TYPE, 'x-made');
    });
    await replayRollback(
      [{ logicalId: 'X', changeType: 'UPDATE', resourceType: TYPE, physicalId: 'x-new', previousState: { ...live().X!, physicalId: 'x-old', properties: { a: 1 } } }],
      live(),
      'S',
      ctx({ create: create as never, delete: del as never })
    );
    expect(del).toHaveBeenCalledWith('X', 'x-made', TYPE, expect.anything(), expect.objectContaining({ recordNamesAnother: true }));
  });

  it.each([true, false])('advises deleting it by hand only when the name is not taken: taken %s', async (taken) => {
    printed.length = 0;
    const create = vi.fn(async () => {
      throw markCreatedBeforeFailure(new Error('tagging failed'), 'X', TYPE, 'x-made');
    });
    const refusal = Object.assign(new Error('refused'), { name: 'InvalidRequestException' });
    await replayRollback(
      [{ logicalId: 'X', changeType: 'UPDATE', resourceType: TYPE, physicalId: 'x-new', previousState: { ...live().X!, physicalId: 'x-old', properties: { a: 1 } } }],
      live(),
      'S',
      ctx({ create: create as never, delete: vi.fn(async () => { throw taken ? markNameTaken(refusal) : refusal; }) as never })
    );
    const text = printed.join('\n');
    expect(text.includes('delete it yourself')).toBe(!taken);
    expect(text.includes('Leave the resource holding that name alone')).toBe(taken);
  });

  it.each([['other-id', true], [undefined, false]])('marks a DynamoDB re-read that finds another table: %s', async (TableId, marked) => {
    const client = { send: async () => ({ Table: { TableId } }) } as never;
    const error = await confirmTableForRetry(client, 't', 'X', 'AWS::DynamoDB::Table', 'own-id')().catch((e: unknown) => e);
    expect(error).toBeInstanceOf(Error);
    expect(isMarkedNameTaken(error)).toBe(marked);
  });

  it('a failed replacement made it', async () => {
    const del = vi.fn(async () => undefined);
    await replayFailedOperations(
      [{ logicalId: 'X', changeType: 'CREATE', physicalIdRecoveredFromError: true, replacedPhysicalId: 'x-new', replacedResourceType: TYPE, resourceType: TYPE, physicalId: 'x-made', attemptedProperties: { a: 1 } } as never],
      live(),
      'S',
      ctx({ delete: del as never }),
      {}
    );
    expect(del).toHaveBeenCalledWith('X', 'x-made', TYPE, expect.anything(), expect.objectContaining({ recordNamesAnother: true }));
  });
});

describe('a skipped delete of an old copy whose recorded address cannot be used', () => {
  const providers = new ProviderRegistry();
  registerAllProviders(providers, classes);
  const MASK = '***';
  it.each([
    ['AWS::Scheduler::Schedule', 's', { GroupName: MASK }],
    ['AWS::Route53::RecordSet', 'a.example.com.', { HostedZoneId: 'Z1', Name: 'a.example.com.', Type: 'TXT', TTL: '60', ResourceRecords: [MASK] }],
    ['AWS::Route53::RecordSet', 'a.example.com.', { HostedZoneName: MASK, Name: 'a.example.com.', Type: 'TXT', TTL: '60', ResourceRecords: ['"x"'] }],
    ['AWS::Route53::RecordSetGroup', 'g', { HostedZoneName: MASK, RecordSets: [{ Name: 'a.example.com.', Type: 'TXT', TTL: '60', ResourceRecords: ['"x"'] }] }],
    ['AWS::Route53::RecordSetGroup', 'g', { HostedZoneId: 'Z1', RecordSets: [{ Name: MASK, Type: 'TXT', TTL: '60', ResourceRecords: ['"x"'] }] }],
    ['AWS::Glue::Connection', 'c', { CatalogId: MASK, ConnectionInput: { Name: 'c' } }],
    ['AWS::Glue::Database', 'd', { CatalogId: MASK, DatabaseInput: { Name: 'd' } }],
    ['AWS::Glue::Table', 'd|t', { CatalogId: MASK, DatabaseName: 'd', TableInput: { Name: 't' } }],
    ['AWS::Glue::Table', 't', { DatabaseName: 'd', TableInput: { Name: 't' } }],
    ['AWS::ECS::Service', 'svc', { Cluster: MASK }],
    ['AWS::RDS::DBProxyTargetGroup', 'tg', { DBProxyName: MASK }],
    ['AWS::ApiGateway::Resource', 'r', { RestApiId: MASK }],
    ['AWS::ApiGatewayV2::Route', 'r', { ApiId: MASK }],
    ['AWS::AppSync::DataSource', 'd', {}],
    ['AWS::AppSync::Resolver', 'r', {}],
    ['AWS::AppSync::ApiKey', 'k', {}],
    ['AWS::EC2::VPNGatewayRoutePropagation', 'p', {}],
    ['AWS::ElasticLoadBalancingV2::ListenerCertificate', 'l', {}],
  ])('%s %s %o', async (type, id, properties) => {
    printed.length = 0;
    vi.stubEnv('AWS_REGION', 'us-east-1');
    const result = await providers.getProvider(type).delete('X', id, type, properties, { supersededCopy: true, expectedRegion: 'us-east-1' });
    const text = printed.join('\n');
    expect(result).toMatchObject({ outcome: 'skipped' });
    expect(text).toMatch(/remove that copy by hand/);
    expect(text).not.toMatch(/record is kept|state\.json/i);
    namesNoHarmfulCommand(text);
  });

  it.each(['AWS::EC2::VPNGatewayRoutePropagation', 'AWS::ElasticLoadBalancingV2::ListenerCertificate'])(
    'says that the live record is kept: %s',
    async (type) => {
      printed.length = 0;
      await providers.getProvider(type).delete('X', 'id', type, {}, { expectedRegion: 'us-east-1' });
      expect(printed.join('\n')).toContain('The record is kept.');
      expect(printed.join('\n')).toContain('--resource X');
    }
  );
});
