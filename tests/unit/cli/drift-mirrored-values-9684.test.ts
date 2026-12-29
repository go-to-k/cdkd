import { readFileSync } from 'node:fs';
import { MIRRORED_TOP_LEVEL_VALUES } from '../../../src/provisioning/mirrored-values.js';
import { describe, expect, it, vi } from 'vite-plus/test';
import {
  recordMirrorSources,
  stripDerivedEchoMembers,
} from '../../../src/cli/commands/drift/baseline-keys.js';
import { computeDriftChanges } from '../../../src/cli/commands/drift/compare-changes.js';
import { installExpectedBaseline } from '../../../src/deployment/deploy-engine/observed-capture-expected.js';
import { replayRollback, type RollbackExecutorContext } from '../../../src/deployment/rollback-executor.js';
import type { ResourceState } from '../../../src/types/state.js';

/**
 * go-to-k/cdkd#9684: AWS reads one value back under a top-level property and inside another one. A
 * deploy that changes it, declared only at the top, is not drift at the copy, and `--revert` does not
 * hold the copy apart. The last block keeps the class closed: every pair of the registry schemas that
 * could be such a copy is in the table or reviewed here.
 */

type Bag = Record<string, unknown>;
interface Row {
  type: string;
  parent: string;
  member: string;
  source: string;
}
const ROWS: Row[] = Object.entries(MIRRORED_TOP_LEVEL_VALUES).flatMap(([type, parents]) =>
  Object.entries(parents).flatMap(([parent, members]) =>
    Object.entries(members).map(([member, source]) => ({ type, parent, member, source }))
  )
);
const named = ROWS.map((row) => [`${row.type} ${row.source} ~ ${row.parent}.${row.member}`, row] as const);

const template = (row: Row, value: unknown, own: Bag = {}): Bag => ({
  ...(value === undefined ? {} : { [row.source]: value }),
  [row.parent]: { Kept: 'k', ...own },
});
/** What AWS holds: the copy always follows the source. */
const live = (row: Row, value: unknown): Bag =>
  value === undefined
    ? { [row.parent]: { Kept: 'k' } }
    : { [row.source]: value, [row.parent]: { Kept: 'k', [row.member]: value } };

const record = (row: Row, properties: Bag, observedProperties?: Bag): ResourceState => ({
  physicalId: 'p-1',
  resourceType: row.type,
  properties,
  attributes: {},
  dependencies: [],
  ...(observedProperties && { observedProperties }),
});
const drift = async (state: ResourceState, aws: Bag): Promise<string[]> =>
  (
    await computeDriftChanges({
      resource: state,
      logicalId: 'R',
      provider: {} as never,
      comparisonBaseline: state.observedProperties ?? state.properties,
      aws,
      againstTemplate: state.observedProperties === undefined,
      resolvePrincipalUniqueId: async () => undefined,
    })
  ).map((change) => change.path);

async function deploy(before: ResourceState, properties: Bag, read: Bag): Promise<ResourceState> {
  const target = record({ type: before.resourceType } as Row, properties);
  await installExpectedBaseline(
    {
      logger: { debug: vi.fn() },
      providerRegistry: { getProviderFor: () => ({ provider: {}, provisionedBy: 'sdk' }) } as never,
    },
    'R',
    target,
    read,
    { R: target },
    before
  );
  return target;
}

/** The rollback of a completed update that declared the copy too, from a record of `before`. */
async function rollBack(row: Row, before: ResourceState) {
  const properties = template(row, 'three', { [row.member]: 'three' });
  let aws = live(row, 'three');
  const update = vi.fn(async (..._args: unknown[]) => {
    aws = live(row, 'two');
    return { physicalId: 'p-1', wasReplaced: false };
  });
  const provider = { create: vi.fn(), delete: vi.fn(), update, readCurrentState: async () => structuredClone(aws) };
  const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), setLevel: vi.fn(), child: () => logger };
  const state = { R: record(row, properties, live(row, 'three')) };
  const op = { logicalId: 'R', changeType: 'UPDATE' as const, resourceType: row.type, physicalId: 'p-1' };
  const result = await replayRollback(
    [{ ...op, previousState: before, properties, oldResourceRetained: false }],
    state,
    'S',
    {
      region: 'us-east-1',
      logger,
      providerRegistry: { getProviderFor: () => ({ provider, provisionedBy: 'sdk' }) },
      recordEvent: () => {},
    } as unknown as RollbackExecutorContext
  );
  expect(result.failures).toBe(0);
  return { update, warnings: logger.warn.mock.calls.flat().join('\n'), after: state.R };
}

describe.each(named)('%s', (_name, row) => {
  it.each([
    ['changed', 'one', 'two'],
    ['added', undefined, 'two'],
  ])('a value the deploy %s is not drift at its copy', async (_how, from, to) => {
    const after = await deploy(
      record(row, template(row, from), live(row, from)),
      template(row, to),
      live(row, to)
    );
    expect(await drift(after, live(row, to))).toEqual([]);
    expect((after.observedProperties![row.parent] as Bag)[row.member]).toBe('two');
  });

  it.each([
    ['leaves out', {}],
    ['reads as empty', { [row.source]: '' }],
  ])('a value the deploy removed, which AWS %s, is not drift at its copy', async (_how, unset) => {
    const now = { ...live(row, undefined), ...unset };
    const after = await deploy(record(row, template(row, 'one'), live(row, 'one')), template(row, undefined), now);
    expect(after.observedProperties).toEqual(now);
    expect(await drift(after, now)).toEqual([]);
    expect(await drift(after, live(row, 'by hand'))).toContain(`${row.parent}.${row.member}`);
  });

  it('a value set by hand while a deploy removed it stays reported', async () => {
    const now = live(row, 'by hand');
    const after = await deploy(record(row, template(row, 'one'), live(row, 'one')), template(row, undefined), now);
    expect(await drift(after, now)).toContain(`${row.parent}.${row.member}`);
    expect((after.observedProperties![row.parent] as Bag)[row.member]).toBeUndefined();
  });

  it('an accepted copy is recorded with its source, so it stays compared', async () => {
    const baseline: Bag = { [row.parent]: { Kept: 'k', [row.member]: 'by hand' } };
    recordMirrorSources(row.type, baseline, [`${row.parent}.${row.member}`], live(row, 'by hand'));
    expect(baseline).toEqual(live(row, 'by hand'));
    const after = record(row, template(row, undefined), baseline);
    expect(await drift(after, live(row, 'by hand'))).toEqual([]);
    expect(await drift(after, live(row, undefined))).toContain(`${row.parent}.${row.member}`);
    const other: Bag = { [row.parent]: { Kept: 'k' } };
    recordMirrorSources(row.type, other, ['Other'], live(row, 'by hand'));
    expect(other).toEqual({ [row.parent]: { Kept: 'k' } });
  });

  it.each([
    ['leaves out', {}],
    ['reads as empty', { [row.source]: '' }],
  ])('an accepted copy removed by hand, which AWS %s, stays reported after a deploy of another setting', async (_how, unset) => {
    const before = record(row, { ...template(row, undefined), Other: 1 }, { ...live(row, 'by hand'), Other: 1 });
    const now = { ...live(row, undefined), ...unset, Other: 2 };
    const after = await deploy(before, { ...template(row, undefined), Other: 2 }, now);
    expect(await drift(after, now)).toContain(`${row.parent}.${row.member}`);
  });

  it.each([
    ['empty', { [row.source]: '' }],
    ['absent', {}],
  ])('a copy an older cdkd kept of a removed value is neither compared nor sent, its source %s', async (_how, top) => {
    const stored = { ...top, [row.parent]: { Kept: 'k', [row.member]: 'one' } };
    const now = { ...top, [row.parent]: { Kept: 'k' } };
    expect(await drift(record(row, template(row, undefined), stored), now)).toEqual([]);
    expect(stripDerivedEchoMembers(row.type, stored, template(row, undefined))).toEqual(now);
  });

  it('a value set by hand while a deploy sent another setting stays reported', async () => {
    const before = record(row, { ...template(row, undefined), Other: 1 }, { ...live(row, undefined), Other: 1 });
    const now = { ...live(row, 'by hand'), Other: 2 };
    const after = await deploy(before, { ...template(row, undefined), Other: 2 }, now);
    expect(await drift(after, now)).toContain(`${row.parent}.${row.member}`);
  });

  it.each([
    ['an earlier value', live(row, 'one')[row.parent]],
    ['no copy', { Kept: 'k' }],
  ])('a baseline an older cdkd stored with %s is clean, and a revert leaves the copy out', async (_how, stale) => {
    const stored = { [row.source]: 'two', [row.parent]: stale };
    expect(await drift(record(row, template(row, 'two'), stored), live(row, 'two'))).toEqual([]);
    expect(stripDerivedEchoMembers(row.type, stored, template(row, 'two'))).toEqual(template(row, 'two'));
  });

  it.each([
    ['this cdkd', 'two'],
    ['an older cdkd', 'one'],
  ])('a rollback to a record %s stored names no leftover and sends no copy', async (_who, copy) => {
    const stored = { [row.source]: 'two', [row.parent]: { Kept: 'k', [row.member]: copy } };
    const { update, warnings, after } = await rollBack(row, record(row, template(row, 'two'), stored));
    expect(warnings).toBe('');
    expect(update).toHaveBeenCalledTimes(1);
    expect((update.mock.calls[0]![3] as Bag)[row.parent]).toEqual({ Kept: 'k' });
    expect(await drift(after, live(row, 'two'))).toEqual([]);
  });

  it('a change made outside cdkd is reported where the template declares the value', async () => {
    const clean = record(row, template(row, 'two'), live(row, 'two'));
    expect(await drift(clean, live(row, 'by hand'))).toEqual([row.source]);
    expect(await drift({ ...clean, observedProperties: undefined }, live(row, 'by hand'))).toEqual([row.source]);
    const other = { ...live(row, 'two'), [row.parent]: { Kept: 'by hand', [row.member]: 'two' } };
    expect(await drift(clean, other)).toEqual([`${row.parent}.Kept`]);
  });

  it('the copy stays compared where the template declares it, or neither', async () => {
    const at = `${row.parent}.${row.member}`;
    const both = template(row, 'two', { [row.member]: 'two' });
    expect(await drift(record(row, both, live(row, 'two')), live(row, 'by hand'))).toEqual(
      expect.arrayContaining([row.source, at])
    );
    const inside = template(row, undefined, { [row.member]: 'two' });
    expect(await drift(record(row, inside, live(row, 'two')), live(row, 'by hand'))).toEqual([at]);
    expect(stripDerivedEchoMembers(row.type, live(row, 'by hand'), inside)).toEqual({
      [row.parent]: { Kept: 'k', [row.member]: 'by hand' },
    });
    // A revert lays the restored member over the live bag, which holds the other spelling too.
    const overlaid = { ...live(row, 'by hand'), [row.parent]: { Kept: 'k', [row.member]: 'two' } };
    expect(stripDerivedEchoMembers(row.type, overlaid, inside, { isSent: true })).toEqual(live(row, 'two'));
    expect(stripDerivedEchoMembers(row.type, inside, inside, { isSent: true })).toEqual(inside);
    expect(await drift(record(row, template(row, undefined), live(row, 'two')), live(row, 'by hand'))).toContain(at);
    for (const unset of [undefined, null, '']) {
      const bag = live(row, 'two');
      expect(stripDerivedEchoMembers(row.type, bag, { ...template(row, undefined), [row.source]: unset })).toBe(bag);
    }
  });
});

it('leaves another type, and a compare without a template, by identity', () => {
  const bag = live(ROWS[0]!, 'one');
  expect(stripDerivedEchoMembers('AWS::Other::Thing', bag, template(ROWS[0]!, 'one'))).toBe(bag);
  expect(stripDerivedEchoMembers(ROWS[0]!.type, bag)).toBe(bag);
});

/** Pairs whose names match but where the member is not a copy AWS makes of the top-level value. */
const REVIEWED: Record<string, readonly string[]> = {
  'a setting of its own': [
    'AWS::Amplify::App BuildSpec ~ AutoBranchCreationConfig.BuildSpec',
    'AWS::ApiGateway::Stage DeploymentId ~ CanarySetting.DeploymentId',
    'AWS::AppSync::FunctionConfiguration Name ~ Runtime.Name',
    'AWS::CodeBuild::Project ServiceRole ~ BuildBatchConfig.ServiceRole',
    'AWS::Cognito::UserPool EmailAuthenticationMessage ~ VerificationMessageTemplate.EmailMessage',
    'AWS::Cognito::UserPool EmailAuthenticationSubject ~ VerificationMessageTemplate.EmailSubject',
    'AWS::Cognito::UserPool SmsAuthenticationMessage ~ VerificationMessageTemplate.SmsMessage',
    'AWS::Cognito::UserPoolClient AccessTokenValidity ~ TokenValidityUnits.AccessToken',
    'AWS::Cognito::UserPoolClient IdTokenValidity ~ TokenValidityUnits.IdToken',
    'AWS::Cognito::UserPoolClient RefreshTokenValidity ~ TokenValidityUnits.RefreshToken',
    'AWS::Connect::EvaluationForm Status ~ ScoringStrategy.Status',
    'AWS::DMS::Endpoint CertificateArn ~ KafkaSettings.SslCaCertificateArn',
    'AWS::DMS::Endpoint CertificateArn ~ KafkaSettings.SslClientCertificateArn',
    'AWS::DMS::Endpoint CertificateArn ~ RedisSettings.SslCaCertificateArn',
    'AWS::DMS::Endpoint DatabaseName ~ PostgreSqlSettings.BabelfishDatabaseName',
    'AWS::EC2::ClientVpnEndpoint Description ~ AuthorizationPolicy.Description',
    'AWS::EKS::Nodegroup Version ~ LaunchTemplate.Version',
    'AWS::FraudDetector::Detector Description ~ EventType.Description',
    'AWS::ImageBuilder::Image ExecutionRole ~ DeletionSettings.ExecutionRole',
    'AWS::Invoicing::ProcurementPortalPreference ProcurementPortalInstanceEndpoint ~ TestEnvPreference.ProcurementPortalInstanceEndpoint',
    'AWS::Invoicing::ProcurementPortalPreference ProcurementPortalSharedSecret ~ TestEnvPreference.ProcurementPortalSharedSecret',
    'AWS::IoTSiteWise::Portal RoleArn ~ Alarms.AlarmRoleArn',
    'AWS::Kendra::DataSource RoleArn ~ CustomDocumentEnrichmentConfiguration.RoleArn',
    'AWS::Lambda::Function KmsKeyArn ~ Code.SourceKMSKeyArn',
    'AWS::Lambda::Function KmsKeyArn ~ DurableConfig.KMSKeyArn',
    'AWS::Lambda::Function MemorySize ~ AcceleratorConfig.AcceleratorMemorySize',
    'AWS::Lex::Bot Description ~ TestBotAliasSettings.Description',
    'AWS::MediaTailor::PlaybackConfiguration AdDecisionServerUrl ~ LivePreRollConfiguration.AdDecisionServerUrl',
    'AWS::ODB::AutonomousDatabase BackupRetentionPeriodInDays ~ LongTermBackupSchedule.RetentionPeriodInDays',
    'AWS::PaymentCryptography::Key DeriveKeyUsage ~ KeyAttributes.KeyUsage',
    'AWS::PaymentCryptography::Key KeyCheckValueAlgorithm ~ KeyAttributes.KeyAlgorithm',
    'AWS::QuickSight::DataSet UseAs ~ DataSetUsageConfiguration.DisableUseAsDirectQuerySource',
    'AWS::QuickSight::DataSet UseAs ~ DataSetUsageConfiguration.DisableUseAsImportedSource',
    'AWS::RDS::DBCluster PerformanceInsightsKmsKeyId ~ MasterUserSecret.KmsKeyId',
    'AWS::RDS::DBInstance AutomaticBackupReplicationKmsKeyId ~ MasterUserSecret.KmsKeyId',
    'AWS::RDS::DBInstance PerformanceInsightsKMSKeyId ~ MasterUserSecret.KmsKeyId',
    'AWS::RedshiftServerless::Namespace AdminPasswordSecretKmsKeyId ~ SystemTableIntegration.KmsKeyId',
    'AWS::RedshiftServerless::Namespace KmsKeyId ~ SystemTableIntegration.KmsKeyId',
    'AWS::SageMaker::InferenceComponent InferenceComponentName ~ Specification.BaseInferenceComponentName',
    'AWS::SecurityLake::DataLake MetaStoreManagerRoleArn ~ ReplicationConfiguration.RoleArn',
    'AWS::StepFunctions::StateMachineAlias StateMachineArn ~ DeploymentPreference.StateMachineVersionArn',
  ],
  'an input of the create or the update, not read back': [
    'AWS::ApiGateway::Deployment Description ~ StageDescription.Description',
    'AWS::ApiGateway::RestApi Version ~ BodyS3Location.Version',
    'AWS::ApiGatewayV2::Api Version ~ BodyS3Location.Version',
    'AWS::DMS::Endpoint Password ~ GcpMySQLSettings.Password',
    'AWS::DMS::Endpoint Password ~ MicrosoftSqlServerSettings.Password',
    'AWS::DMS::Endpoint Password ~ MongoDbSettings.Password',
    'AWS::SecretsManager::RotationSchedule ExternalSecretRotationRoleArn ~ HostedRotationLambda.RoleArn',
    'AWS::SecretsManager::Secret SecretString ~ GenerateSecretString.SecretStringTemplate',
  ],
  'Cloud Control reads no GcpMySQLSettings, measured on a MySQL endpoint': [
    'AWS::DMS::Endpoint DatabaseName ~ GcpMySQLSettings.DatabaseName',
    'AWS::DMS::Endpoint Port ~ GcpMySQLSettings.Port',
    'AWS::DMS::Endpoint ServerName ~ GcpMySQLSettings.ServerName',
    'AWS::DMS::Endpoint Username ~ GcpMySQLSettings.Username',
  ],
  'AWS takes one of the two, or the member in every template, or reads them in different forms': [
    'AWS::DLM::LifecyclePolicy CopyTags ~ PolicyDetails.CopyTags',
    'AWS::DLM::LifecyclePolicy CreateInterval ~ PolicyDetails.CreateInterval',
    'AWS::DLM::LifecyclePolicy ExtendDeletion ~ PolicyDetails.ExtendDeletion',
    'AWS::DLM::LifecyclePolicy RetainInterval ~ PolicyDetails.RetainInterval',
    'AWS::DMS::Endpoint Port ~ RedisSettings.Port',
    'AWS::DMS::Endpoint ServerName ~ RedisSettings.ServerName',
    'AWS::MediaLive::Multiplexprogram PreferredChannelPipeline ~ MultiplexProgramSettings.PreferredChannelPipeline',
    'AWS::S3::Bucket ObjectLockEnabled ~ ObjectLockConfiguration.ObjectLockEnabled',
    'AWS::XRay::SamplingRule RuleName ~ SamplingRule.RuleName',
    'AWS::XRay::SamplingRule RuleName ~ SamplingRuleUpdate.RuleName',
  ],
  'a report of the last run': [
    'AWS::SageMaker::MonitoringSchedule EndpointName ~ LastMonitoringExecutionSummary.EndpointName',
    'AWS::SageMaker::MonitoringSchedule FailureReason ~ LastMonitoringExecutionSummary.FailureReason',
  ],
};

const types = <T>(name: string): Record<string, T> =>
  (JSON.parse(readFileSync(new URL(`../../fixtures/cfn-registry-${name}.json`, import.meta.url), 'utf8')) as { types: Record<string, T> }).types;
const words = (name: string): string[] =>
  (name.match(/[A-Z]+(?![a-z])|[A-Z]?[a-z]+|\d+/g) ?? []).map((word) => word.toLowerCase());
const within = (a: string[], b: string[]): boolean => a.length >= 2 && a.every((word) => b.includes(word));

it('every schema pair that may be such a copy is in the table or reviewed', () => {
  const readOnly = types<string[][]>('read-only-paths');
  const createOnly = types<string[][]>('create-only-paths');
  const found: string[] = [];
  for (const [type, shape] of Object.entries(types<Bag>('scalar-types'))) {
    const fixed = new Set([...(readOnly[type] ?? []), ...(createOnly[type] ?? [])].map((path) => path.join('.')));
    const sources = Object.keys(shape).filter((key) => typeof shape[key] === 'string' && !fixed.has(key));
    for (const [parent, members] of Object.entries(shape)) {
      if (typeof members !== 'object' || members === null || '[]' in members || fixed.has(parent)) continue;
      for (const [member, kind] of Object.entries(members)) {
        if (typeof kind !== 'string' || fixed.has(`${parent}.${member}`)) continue;
        for (const source of sources) {
          const [a, b] = [words(member), words(source)];
          if (source === member || within(a, b) || within(b, a)) found.push(`${type} ${source} ~ ${parent}.${member}`);
        }
      }
    }
  }
  const listed = [...named.map(([name]) => name), ...Object.values(REVIEWED).flat()];
  expect(new Set(listed).size).toBe(listed.length);
  expect(found.sort()).toEqual(listed.sort());
});
