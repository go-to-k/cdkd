/**
 * go-to-k/cdkd#9140: a revert mints one more version of a versioned resource. The record keeps the
 * version its readers hold, so an unchanged template plans nothing for them. Every row of
 * `OWNER_VERSION_ATTRS` runs through each entry point that records a revert.
 */
import { describe, it, expect, vi } from 'vite-plus/test';
import fc from 'fast-check';
import { applyRevertUpdate } from '../../../src/cli/commands/drift/revert-apply.js';
import type { ApplyRevertUpdateArgs } from '../../../src/cli/commands/drift/revert-outcome.js';
import {
  replayRollback,
  replayFailedOperations,
  type CompletedOperation,
  type FailedOperation,
  type RollbackExecutorContext,
} from '../../../src/deployment/rollback-executor.js';
import { recordAfterRollbackUpdate } from '../../../src/deployment/rollback-executor/replay-retry.js';
import {
  OWNER_VERSION_ATTRS,
  derivedAttrRows,
  movedAttrLifetime,
} from '../../../src/analyzer/diff-calculator/moved-attr-lifetime.js';
import { UPDATABLE_IDENTIFIER_FIELDS } from '../../../src/provisioning/cloud-control/moved-identifier.js';
import type { ResourceState } from '../../../src/types/state.js';
import type { ResourceUpdateResult } from '../../../src/types/resource.js';

vi.mock('../../../src/deployment/retry.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../src/deployment/retry.js')>();
  return { ...actual, withRetry: vi.fn((fn: () => Promise<unknown>) => fn()) };
});

vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({}),
  setAwsClients: vi.fn(),
  AwsClients: vi.fn(),
}));

const logger = {
  debug: vi.fn(),
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  setLevel: vi.fn(),
  child: () => logger,
} as unknown as RollbackExecutorContext['logger'];

const ENTRY_POINTS = ['rollback', 'failed-update revert', 'drift --revert'] as const;
type EntryPoint = (typeof ENTRY_POINTS)[number];
type Attributes = Record<string, unknown>;

const record = (type: string, value: string, attributes: Attributes): ResourceState => ({
  physicalId: 'phys',
  resourceType: type,
  properties: { Setting: value },
  attributes,
  dependencies: [],
});

/** The attributes recorded after one revert that answered `result`. */
async function revertThrough(
  entry: EntryPoint,
  type: string,
  before: Attributes,
  forward: Attributes,
  result: ResourceUpdateResult
): Promise<Attributes | undefined> {
  const update = vi.fn(() => Promise.resolve(result));
  if (entry === 'drift --revert') {
    const reRecordedByLogicalId = new Map<string, { attributes?: Attributes }>();
    await applyRevertUpdate({
      logger,
      tally: { totalFailed: 0, totalUnsupported: 0, totalSucceeded: 0, totalUnresolvable: 0, reverted: [] },
      report: { stackName: 'S', region: 'us-east-1', state: { resources: {} } },
      narrowedByLogicalId: new Map(),
      reRecordedByLogicalId,
      settledByRevert: new Map(),
      outcome: {
        kind: 'drifted',
        logicalId: 'R',
        resourceType: type,
        changes: [],
        awsProperties: { Setting: 'drifted' },
        uncertifiedPaths: [],
      },
      stateResource: record(type, 'old', before),
      provider: { create: vi.fn(), update, delete: vi.fn() },
      secrets: new Map<string, string>(),
      revertBaseline: { Setting: 'old' },
      newProperties: { Setting: 'old' },
    } as unknown as ApplyRevertUpdateArgs);
    expect(update).toHaveBeenCalledOnce();
    return reRecordedByLogicalId.has('R') ? reRecordedByLogicalId.get('R')!.attributes : before;
  }
  const ctx: RollbackExecutorContext = {
    region: 'us-east-1',
    logger,
    providerRegistry: {
      getProviderFor: () => ({ provider: { update }, provisionedBy: 'sdk' }),
    } as unknown as RollbackExecutorContext['providerRegistry'],
  };
  const op = {
    logicalId: 'R',
    changeType: 'UPDATE',
    resourceType: type,
    physicalId: 'phys',
    previousState: record(type, 'old', before),
  };
  const state = { R: record(type, 'new', forward) };
  const outcome =
    entry === 'rollback'
      ? await replayRollback([op as unknown as CompletedOperation], state, 'S', ctx)
      : await replayFailedOperations([op as unknown as FailedOperation], state, 'S', ctx);
  expect(outcome.failures).toBe(0);
  expect(update).toHaveBeenCalledOnce();
  return state.R.attributes;
}

const SHAPES = ['flat', 'nested'] as const;
type Shape = (typeof SHAPES)[number];

function bagOf(attribute: string, shape: Shape, value: unknown): Attributes {
  if (shape === 'flat') return { [attribute]: value };
  return attribute
    .split('.')
    .reduceRight<unknown>((inner, key) => ({ [key]: inner }), value) as Attributes;
}

const ROWS = Object.entries(OWNER_VERSION_ATTRS).flatMap(([type, attributes]) =>
  attributes.flatMap((attribute) =>
    SHAPES.filter((shape) => shape === 'flat' || attribute.includes('.')).map((shape) => ({
      type,
      attribute,
      shape,
    }))
  )
);
const CASES = ROWS.flatMap((row) => ENTRY_POINTS.map((entry) => ({ ...row, entry })));

const inPlace = (attributes: Attributes): ResourceUpdateResult => ({
  physicalId: 'phys',
  wasReplaced: false,
  attributes,
});

describe('a revert keeps the version its readers hold (#9140)', () => {
  it('covers every row through every entry point', () => {
    expect(CASES.length).toBeGreaterThanOrEqual(100);
  });

  describe.each(CASES)('$type $attribute ($shape) by $entry', ({ type, attribute, shape, entry }) => {
    const bag = (value: unknown): Attributes => bagOf(attribute, shape, value);
    const through = (before: Attributes, result: ResourceUpdateResult) =>
      revertThrough(entry, type, before, bag('2'), result);

    it('keeps the held version, as text or a number', async () => {
      expect(await through(bag('1'), inPlace(bag('3')))).toEqual(bag('1'));
      expect(await through(bag(1), inPlace(bag(3)))).toEqual(bag(1));
    });

    it('takes the new version when the earlier record names none it can serve', async () => {
      expect(await through({}, inPlace(bag('3')))).toEqual(bag('3'));
      expect(await through(bag(''), inPlace(bag('3')))).toEqual(bag('3'));
    });

    it('takes the new version of a resource the revert replaced', async () => {
      expect(await through(bag('1'), { ...inPlace(bag('3')), wasReplaced: true })).toEqual(bag('3'));
    });

    it('keeps the other returned attributes', async () => {
      const after = await through({ ...bag('1'), Other: 'a' }, inPlace({ ...bag('3'), Other: 'b' }));
      expect(after).toEqual({ ...bag('1'), Other: 'b' });
    });
  });

  it('takes the new version when the earlier record describes another copy', () => {
    const restored = record('AWS::EC2::LaunchTemplate', 'old', { LatestVersionNumber: '1' });
    const result = inPlace({ LatestVersionNumber: '7' });
    const attributesOf = (sameCopy: boolean) =>
      recordAfterRollbackUpdate(restored, result, undefined, sameCopy).attributes;
    expect(attributesOf(true)).toEqual({ LatestVersionNumber: '1' });
    expect(attributesOf(false)).toEqual({ LatestVersionNumber: '7' });
  });

  it('takes the new version when the failed update runs on another copy than the journal names', async () => {
    const type = 'AWS::EC2::LaunchTemplate';
    const versions = (n: string): Attributes => ({ LatestVersionNumber: n });
    const state = { R: record(type, 'new', versions('2')) };
    const update = vi.fn(() => Promise.resolve(inPlace(versions('3'))));
    const op = {
      logicalId: 'R',
      changeType: 'UPDATE',
      resourceType: type,
      physicalId: 'phys',
      previousState: { ...record(type, 'old', versions('1')), physicalId: 'earlier' },
    };
    await replayFailedOperations([op as unknown as FailedOperation], state, 'S', {
      region: 'us-east-1',
      logger,
      providerRegistry: {
        getProviderFor: () => ({ provider: { update }, provisionedBy: 'sdk' }),
      } as unknown as RollbackExecutorContext['providerRegistry'],
    });
    expect(update).toHaveBeenCalledOnce();
    expect(state.R).toMatchObject({ physicalId: 'phys', attributes: versions('3') });
  });

  it('never keeps a masked version', () => {
    const restored = record('AWS::EC2::LaunchTemplate', 'old', { LatestVersionNumber: '***' });
    expect(
      recordAfterRollbackUpdate(restored, inPlace({ LatestVersionNumber: '3' })).attributes
    ).toEqual({ LatestVersionNumber: '3' });
  });

  // The property twin of UnmovedReaderKept and MovedReaderFollows in specs/tla/reverted-version.
  it('ends a reader on the version of the last applied change, over any run of deploys', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.array(fc.constantFrom('deploy', 'failed deploy', 'drift --revert'), { maxLength: 8 }),
        async (steps) => {
          const type = 'AWS::EC2::LaunchTemplate';
          const bag = (n: number): Attributes => ({ LatestVersionNumber: String(n) });
          let live = 1;
          let recorded = bag(1);
          let reader = '1';
          let applied = '1';
          for (const step of steps) {
            if (step === 'deploy') {
              recorded = bag(++live);
              applied = String(live);
              reader = applied;
              continue;
            }
            const entry = step === 'failed deploy' ? 'rollback' : 'drift --revert';
            const forward = bag(++live);
            recorded = (await revertThrough(entry, type, recorded, forward, inPlace(bag(++live))))!;
            expect(recorded['LatestVersionNumber']).toBe(reader);
          }
          expect(reader).toBe(applied);
        }
      ),
      { numRuns: 60 }
    );
  });
});

describe('the attributes a revert keeps (#9140)', () => {
  const staysUsable = derivedAttrRows().filter(
    (row) => movedAttrLifetime(row.type, row.attribute, row.source) === 'stays-usable'
  );
  const isKept = (type: string, attribute: string): boolean =>
    (OWNER_VERSION_ATTRS[type] ?? []).includes(attribute);

  it('names only attributes whose earlier value stays usable', () => {
    const known = new Set(staysUsable.map((row) => `${row.type}.${row.attribute}`));
    const kept = Object.entries(OWNER_VERSION_ATTRS).flatMap(([type, attributes]) =>
      attributes.map((attribute) => `${type}.${attribute}`)
    );
    expect(kept.filter((key) => !known.has(key))).toEqual([]);
  });

  it('names no type whose identifier an update can move', () => {
    expect(Object.keys(OWNER_VERSION_ATTRS).filter((type) => UPDATABLE_IDENTIFIER_FIELDS.has(type))).toEqual([]);
  });

  // A new row fails here until it is added to OWNER_VERSION_ATTRS or reviewed into this list: a
  // resource-wide token (StateMachineRevisionId: a publish accepts only the current one), a version
  // an update deletes (ManagedPolicy.DefaultVersionId), a value that is no version of the owner.
  it('leaves exactly the reviewed rows to the value the revert answers', () => {
    const left = staysUsable
      .filter((row) => !isKept(row.type, row.attribute))
      .map((row) => `${row.type}.${row.attribute}`)
      .sort();
    expect(left).toMatchInlineSnapshot(`
      [
        "AWS::ARCRegionSwitch::Plan.Version",
        "AWS::AmazonMQ::Broker.ConfigurationRevision",
        "AWS::AmazonMQ::Broker.EngineVersionCurrent",
        "AWS::AppConfig::Extension.VersionNumber",
        "AWS::AppTest::TestCase.LatestVersion",
        "AWS::AppTest::TestCase.TestCaseVersion",
        "AWS::Bedrock::Agent.AgentVersion",
        "AWS::Bedrock::AutomatedReasoningPolicy.Version",
        "AWS::Bedrock::Flow.Version",
        "AWS::Bedrock::Guardrail.Version",
        "AWS::Bedrock::Prompt.Version",
        "AWS::BedrockAgentCore::HarnessEndpoint.LiveVersion",
        "AWS::BedrockAgentCore::RuntimeEndpoint.LiveVersion",
        "AWS::BedrockAgentCore::RuntimeEndpoint.TargetVersion",
        "AWS::CloudExtensions::ProfileEntry.LatestVersion",
        "AWS::CloudExtensions::ProfileEntry.ResolvedVersion",
        "AWS::CloudTrail::Trail.SnsTopicArn",
        "AWS::CodePipeline::Pipeline.Version",
        "AWS::CodeStarConnections::SyncConfiguration.OwnerId",
        "AWS::CodeStarConnections::SyncConfiguration.ProviderType",
        "AWS::CodeStarConnections::SyncConfiguration.RepositoryName",
        "AWS::ComputeOptimizer::AutomationRule.RuleRevision",
        "AWS::Connect::DataTable.LockVersion",
        "AWS::Connect::DataTableAttribute.LockVersion",
        "AWS::DSQL::Cluster.PolicyVersion",
        "AWS::DataSync::LocationAzureBlob.LocationUri",
        "AWS::DataSync::LocationEFS.LocationUri",
        "AWS::DataSync::LocationFSxLustre.LocationUri",
        "AWS::DataSync::LocationFSxONTAP.LocationUri",
        "AWS::DataSync::LocationFSxOpenZFS.LocationUri",
        "AWS::DataSync::LocationFSxWindows.LocationUri",
        "AWS::DataSync::LocationHDFS.LocationUri",
        "AWS::DataSync::LocationNFS.LocationUri",
        "AWS::DataSync::LocationObjectStorage.LocationUri",
        "AWS::DataSync::LocationS3.LocationUri",
        "AWS::DataSync::LocationSMB.LocationUri",
        "AWS::DataZone::FormType.Revision",
        "AWS::DevOpsAgent::Asset.Version",
        "AWS::EC2::FcaPolicy.LatestVersion",
        "AWS::EC2::FcaPolicy.VersionExpectedEffectiveAt",
        "AWS::EC2::PrefixList.Version",
        "AWS::EKS::Capability.Version",
        "AWS::ElastiCache::ServerlessCache.FullEngineVersion",
        "AWS::EventSchemas::Schema.VersionCreatedDate",
        "AWS::FSx::FileSystem.OntapInterclusterIpAddresses",
        "AWS::IAM::ManagedPolicy.DefaultVersionId",
        "AWS::ImageBuilder::Image.LatestVersion",
        "AWS::ImageBuilder::Image.LatestVersion.Arn",
        "AWS::ImageBuilder::Image.LatestVersion.Major",
        "AWS::ImageBuilder::Image.LatestVersion.Minor",
        "AWS::ImageBuilder::Image.LatestVersion.Patch",
        "AWS::Invoicing::ProcurementPortalPreference.Version",
        "AWS::IoT::FleetMetric.Version",
        "AWS::IoT::Stream.StreamVersion",
        "AWS::Lambda::MicrovmImage.LatestFailedImageVersion",
        "AWS::Lambda::RuntimeAlias.RuntimeVersionArn",
        "AWS::LicenseManager::Grant.Version",
        "AWS::LicenseManager::License.Version",
        "AWS::Logs::DeliverySource.ResourceArns",
        "AWS::MSK::ClusterPolicy.CurrentVersion",
        "AWS::MSK::Replicator.CurrentVersion",
        "AWS::NetworkSecurityManager::Deployment.Version",
        "AWS::NetworkSecurityManager::Policy.Version",
        "AWS::NetworkSecurityManager::Rule.Version",
        "AWS::NetworkSecurityManager::Scope.Version",
        "AWS::NetworkSecurityManager::Template.Version",
        "AWS::ODB::AutonomousDatabaseBackup.DbVersion",
        "AWS::QuickSight::Brand.VersionStatus",
        "AWS::QuickSight::Dashboard.Version",
        "AWS::QuickSight::Dashboard.Version.CreatedTime",
        "AWS::QuickSight::Dashboard.Version.DataSetArns",
        "AWS::QuickSight::Dashboard.Version.Description",
        "AWS::QuickSight::Dashboard.Version.Errors",
        "AWS::QuickSight::Dashboard.Version.Sheets",
        "AWS::QuickSight::Dashboard.Version.SourceEntityArn",
        "AWS::QuickSight::Dashboard.Version.Status",
        "AWS::QuickSight::Dashboard.Version.ThemeArn",
        "AWS::QuickSight::Template.Version",
        "AWS::QuickSight::Template.Version.CreatedTime",
        "AWS::QuickSight::Template.Version.DataSetConfigurations",
        "AWS::QuickSight::Template.Version.Description",
        "AWS::QuickSight::Template.Version.Errors",
        "AWS::QuickSight::Template.Version.Sheets",
        "AWS::QuickSight::Template.Version.SourceEntityArn",
        "AWS::QuickSight::Template.Version.Status",
        "AWS::QuickSight::Template.Version.ThemeArn",
        "AWS::QuickSight::Theme.Version",
        "AWS::QuickSight::Theme.Version.BaseThemeId",
        "AWS::QuickSight::Theme.Version.Configuration",
        "AWS::QuickSight::Theme.Version.Configuration.DataColorPalette",
        "AWS::QuickSight::Theme.Version.Configuration.Sheet",
        "AWS::QuickSight::Theme.Version.Configuration.Typography",
        "AWS::QuickSight::Theme.Version.Configuration.UIColorPalette",
        "AWS::QuickSight::Theme.Version.CreatedTime",
        "AWS::QuickSight::Theme.Version.Description",
        "AWS::QuickSight::Theme.Version.Errors",
        "AWS::QuickSight::Theme.Version.Status",
        "AWS::RAM::PermissionAssociation.PermissionVersion",
        "AWS::RDS::DBInstance.CertificateDetails",
        "AWS::RDS::DBInstance.CertificateDetails.CAIdentifier",
        "AWS::S3::Bucket.MetadataConfiguration.AnnotationTableConfiguration.TableArn",
        "AWS::S3::Bucket.MetadataConfiguration.AnnotationTableConfiguration.TableName",
        "AWS::S3::Bucket.MetadataConfiguration.Destination",
        "AWS::S3::Bucket.MetadataConfiguration.InventoryTableConfiguration.TableArn",
        "AWS::S3::Bucket.MetadataConfiguration.InventoryTableConfiguration.TableName",
        "AWS::S3::Bucket.MetadataConfiguration.JournalTableConfiguration.TableArn",
        "AWS::S3::Bucket.MetadataConfiguration.JournalTableConfiguration.TableName",
        "AWS::S3::Bucket.MetadataTableConfiguration.S3TablesDestination.TableArn",
        "AWS::S3::Bucket.MetadataTableConfiguration.S3TablesDestination.TableNamespace",
        "AWS::SCN::Instance.VersionNumber",
        "AWS::SSM::OpsItem.Version",
        "AWS::SageMaker::ClusterSchedulerConfig.ClusterSchedulerConfigVersion",
        "AWS::SageMaker::ComputeQuota.ComputeQuotaVersion",
        "AWS::SageMaker::MlflowApp.MlflowVersion",
        "AWS::SageMaker::ModelCard.ModelCardVersion",
        "AWS::SageMaker::PartnerApp.CurrentVersionEolDate",
        "AWS::StepFunctions::StateMachine.StateMachineRevisionId",
        "AWS::WellArchitected::Profile.ProfileVersion",
        "AWS::WorkSpacesThinClient::Environment.PendingSoftwareSetVersion",
      ]
    `);
  });
});
