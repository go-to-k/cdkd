/**
 * The population of Cloud Control write-only top-level removals
 * (go-to-k/cdkd#8081): every write-only top-level key of every Cloud Control
 * type, each decided.
 *
 * - The population is derived from committed snapshots, never from the
 *   ledger: every Cloud Control-routed type (go-to-k/cdkd#8241, the reader
 *   `scripts/cc-update-population.ts` shares with the measured update table:
 *   tier 2, region-limited types, and SDK-provider types a record can route
 *   through Cloud Control, as the finder's route predicate does), and per type
 *   the first segment of every write-only path of `WRITE_ONLY_PATHS_SNAPSHOT`
 *   (the keys `CloudControlProvider.update` strips, a key holding a nested
 *   write-only member included), minus the top-level create-only and
 *   read-only ones. Nested members are folded into their top-level key, not
 *   enumerated: the update strips and re-adds the WHOLE key, so a nested
 *   member dropped from a key still declared reaches the handler inside the
 *   key's new value; only the key's own removal sends nothing.
 * - Every row is a write-only delete parameter, a measured row of
 *   `CC_WRITE_ONLY_REMOVALS` or of #8040's `CC_TOP_LEVEL_REMOVALS` (which then
 *   decides it), a removal the top-level required pre-flight decides
 *   (go-to-k/cdkd#8100), excluded from measurement, or named in {@link BASELINE_FILE} (refused,
 *   unmeasured), and nothing else is named there. A write-only property a
 *   snapshot refresh adds fails, naming the exact `<Type>.<Property>`, until
 *   it is decided.
 * - Every row is driven through the deploy's finder, which refuses exactly
 *   the refused ones, and only on a Cloud Control route.
 * - One ledger per (type, property): no `CC_TOP_LEVEL_REMOVALS` row (#8040)
 *   is a key this ledger owns.
 */
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { describe, it, expect, vi } from 'vite-plus/test';
import {
  CC_WRITE_ONLY_REMOVALS,
  ccWriteOnlyRemovalBlockingReason,
  ccWriteOnlyRemovalLedgerOwns,
  decideCcWriteOnlyRemoval,
  findCcWriteOnlyRemovalRefusals,
  renderCcWriteOnlyRemovalRefusal,
  swapKeyDeclared,
} from '../../../src/provisioning/cc-write-only-removals.js';
import {
  CC_TOP_LEVEL_REMOVALS,
  topLevelRequiredDecides,
} from '../../../src/provisioning/cc-top-level-removals.js';
import { WRITE_ONLY_PATHS_SNAPSHOT } from '../../../src/provisioning/write-only-snapshot.generated.js';
import { CC_WRITE_ONLY_REMOVAL_EXCLUSIONS } from '../../../scripts/cc-write-only-removal-exclusions.ts';
import { readCcRoutedTypes } from '../../../scripts/cc-update-population.ts';
import { PROPERTY_COVERAGE_BY_TYPE } from '../../../src/provisioning/property-coverage.generated.js';
import type { ResourceChange, ResourceState } from '../../../src/types/state.js';

const ROOT = resolve(__dirname, '../../..');
const BASELINE_FILE = 'scripts/cc-write-only-removal-refused-baseline.txt';

const readJson = (path: string): Record<string, unknown> =>
  JSON.parse(readFileSync(join(ROOT, path), 'utf8')) as Record<string, unknown>;
type Paths = Record<string, ReadonlyArray<readonly string[]>>;
/** Every Cloud Control-routed type (go-to-k/cdkd#8241): the reader #8244's update table uses. */
const ccRouted = readCcRoutedTypes(ROOT, PROPERTY_COVERAGE_BY_TYPE);
const pathSets = (file: string): Paths => readJson(`tests/fixtures/${file}`)['types'] as Paths;
const createOnly = pathSets('cfn-registry-create-only-paths.json');
const readOnly = pathSets('cfn-registry-read-only-paths.json');
const topLevelOnly = (paths: ReadonlyArray<readonly string[]> | undefined): Set<string> =>
  new Set((paths ?? []).filter((p) => p.length === 1).map((p) => p[0]!));

/** `Type.Property` keys of the population. */
const population: string[] = [];
for (const type of ccRouted) {
  const fixed = new Set([...topLevelOnly(createOnly[type]), ...topLevelOnly(readOnly[type])]);
  const keys = new Set((WRITE_ONLY_PATHS_SNAPSHOT.get(type) ?? []).map((p) => p[0]!));
  for (const key of [...keys].sort()) if (!fixed.has(key)) population.push(`${type}.${key}`);
}
const split = (key: string): [string, string] => {
  const dot = key.lastIndexOf('.');
  return [key.slice(0, dot), key.slice(dot + 1)];
};

function parseBaseline(text: string): { keys: Set<string>; body: string[]; ceiling: number } {
  const lines = text.split('\n');
  if (lines.at(-1) === '') lines.pop();
  const caps = lines.flatMap((line) => /^# Ceiling: (\d+)$/.exec(line)?.[1] ?? []);
  if (caps.length !== 1) throw new Error(`${BASELINE_FILE} needs exactly one \`# Ceiling: N\` line`);
  const body = lines.filter((line) => !line.startsWith('#'));
  const keys = new Set<string>();
  for (const line of body) {
    const [type, ...props] = line.split(' ');
    if (!/^[A-Za-z0-9]+(?:::[A-Za-z0-9]+)+$/.test(type ?? '') || props.length === 0) {
      throw new Error(`${BASELINE_FILE} is malformed: ${line}`);
    }
    for (const prop of props) keys.add(`${type}.${prop}`);
  }
  return { keys, body, ceiling: Number(caps[0]) };
}
const baseline = parseBaseline(readFileSync(join(ROOT, BASELINE_FILE), 'utf8'));

/** The finder's view of one row: an in-place update removing a recorded value. */
function refusedByFinder(type: string, property: string, viaCloudControl: boolean): boolean {
  const change: ResourceChange = {
    logicalId: 'R',
    resourceType: type,
    changeType: 'UPDATE',
    propertyChanges: [
      { path: property, oldValue: 'v', newValue: undefined, requiresReplacement: false },
    ],
  } as ResourceChange;
  const record = { resourceType: type, physicalId: 'p', properties: { [property]: 'v' } };
  return (
    findCcWriteOnlyRemovalRefusals({
      changes: new Map([['R', change]]),
      stateResources: { R: record as unknown as ResourceState },
      routesToCloudControl: () => viaCloudControl,
    }).length === 1
  );
}

describe('Cloud Control write-only removal population (#8081)', () => {
  it('reads a population of the size the snapshots carry (a floor, so a dead parser fails)', () => {
    expect(ccRouted.length).toBeGreaterThanOrEqual(1800);
    expect(population.length).toBeGreaterThanOrEqual(720);
    // A type the snapshot does not carry would add no row, silently (#8241).
    expect(ccRouted.filter((type) => !WRITE_ONLY_PATHS_SNAPSHOT.has(type))).toEqual([]);
    // The measured instance, and a key holding only a nested write-only member.
    expect(population).toContain('AWS::Cassandra::Table.ReplicaSpecifications');
    expect(population).toContain('AWS::Backup::BackupVault.LockConfiguration');
    // go-to-k/cdkd#8241: an SDK-provider type a record can route through Cloud
    // Control, and a region-limited type the us-east-1 tiers never list.
    expect(population).toContain('AWS::S3::Bucket.LifecycleConfiguration');
    expect(population).toContain('AWS::DeviceFarm::TestGridProject.VpcConfig');
  });

  it('decides every row: a delete parameter, a measurement, an exclusion or a refused baseline name', () => {
    const undecided: string[] = [];
    const refusedUnmeasured = new Set<string>();
    for (const key of population) {
      const [type, property] = split(key);
      const decision = decideCcWriteOnlyRemoval(type, property);
      const row = CC_TOP_LEVEL_REMOVALS.get(type)?.[property];
      const byOtherLedger =
        (row !== undefined && row.verdict !== 'reset') || topLevelRequiredDecides(type, property);
      expect(ccWriteOnlyRemovalLedgerOwns(type, property)).toBe(!byOtherLedger);
      const measured = CC_WRITE_ONLY_REMOVALS.get(type)?.[property] !== undefined;
      if (decision.refused && !measured) refusedUnmeasured.add(key);
      else if (!decision.refused && decision.why === 'not-owned' && !byOtherLedger) {
        undecided.push(key);
      }
    }
    expect(undecided).toEqual([]);
    // Count decisions before separating exclusions from the pending baseline.
    const decided = population.length - refusedUnmeasured.size;
    // Each exclusion must still be an owned, refused, unmeasured removal.
    // Subtracting it before the exact comparison rejects baseline overlap.
    for (const [key, reason] of Object.entries(CC_WRITE_ONLY_REMOVAL_EXCLUSIONS)) {
      const [type, property] = split(key);
      expect(reason.trim(), key).not.toBe('');
      expect(ccWriteOnlyRemovalLedgerOwns(type, property), key).toBe(true);
      expect(refusedUnmeasured.delete(key), key).toBe(true);
    }
    const missing = [...refusedUnmeasured].filter((key) => !baseline.keys.has(key)).sort();
    const stale = [...baseline.keys].filter((key) => !refusedUnmeasured.has(key)).sort();
    expect(
      missing,
      `Write-only removals cdkd refuses that ${BASELINE_FILE} does not name. Measure each against ` +
        `CloudFormation and add a row to CC_WRITE_ONLY_REMOVALS ` +
        `(src/provisioning/cc-write-only-removals.ts), or add it by name to the baseline:`
    ).toEqual([]);
    expect(stale, `${BASELINE_FILE} names rows that are decided otherwise or gone:`).toEqual([]);
    // go-to-k/cdkd#8241: exact, so a measured row lowers the ceiling and a
    // hand-added line exceeds it.
    expect(
      baseline.keys.size,
      `${BASELINE_FILE} must hold exactly its \`# Ceiling\`; lower the ceiling when a row leaves`
    ).toBe(baseline.ceiling);
    // #8310 shrinks the unmeasured set. Pin the decided population,
    // including delete parameters, instead of requiring undecided rows.
    expect(decided).toBeGreaterThanOrEqual(237);
  });

  it('refuses exactly the refused rows through the finder, only on a Cloud Control route', () => {
    const wrong: string[] = [];
    for (const key of population) {
      const [type, property] = split(key);
      const refused = decideCcWriteOnlyRemoval(type, property).refused;
      if (refusedByFinder(type, property, true) !== refused) wrong.push(`${key} (cc)`);
      if (refusedByFinder(type, property, false)) wrong.push(`${key} (sdk)`);
    }
    expect(wrong).toEqual([]);
  });

  it.each([
    ['AWS::ApiGateway::RestApi', 'CloneFrom', true],
    ['AWS::ApiGatewayV2::Authorizer', 'AuthorizerCredentialsArn', true],
    ['AWS::ApiGatewayV2::Authorizer', 'AuthorizerPayloadFormatVersion', true],
    ['AWS::ApiGatewayV2::Authorizer', 'AuthorizerResultTtlInSeconds', true],
    ['AWS::ApiGatewayV2::Authorizer', 'AuthorizerUri', true],
    ['AWS::ApiGatewayV2::Authorizer', 'EnableSimpleResponses', true],
    ['AWS::ApiGatewayV2::Api', 'RouteKey', true],
    ['AWS::ApiGatewayV2::Api', 'Target', true],
    ['AWS::OpenSearchService::Domain', 'AdvancedSecurityOptions', true],
    ['AWS::OpenSearchService::Domain', 'AcceptedWarnings', false],
    [
      'AWS::KinesisFirehose::DeliveryStream',
      'AmazonopensearchserviceDestinationConfiguration',
      true,
    ],
    ['AWS::Elasticsearch::Domain', 'AdvancedSecurityOptions', true],
    ['AWS::KinesisFirehose::DeliveryStream', 'ElasticsearchDestinationConfiguration', true],
    ['AWS::RDS::DBInstance', 'SourceDBInstanceIdentifier', true],
    ['AWS::RDS::DBInstance', 'SourceDBInstanceAutomatedBackupsArn', false],
    ['AWS::RDS::DBInstance', 'RestoreTime', false],
    ['AWS::RDS::DBInstance', 'UseDefaultProcessorFeatures', false],
    ['AWS::RDS::DBInstance', 'SourceDbiResourceId', false],
    ['AWS::RDS::DBInstance', 'UseLatestRestorableTime', false],
    ['AWS::Lambda::Function', 'PublishToLatestPublished', false],
    ['AWS::RDS::DBInstance', 'DBSnapshotIdentifier', false],
    ['AWS::RDS::DBInstance', 'ApplyImmediately', false],
    ['AWS::RDS::DBInstance', 'CertificateRotationRestart', false],
    ['AWS::RDS::DBInstance', 'MasterUserAuthenticationType', false],
    ['AWS::RDS::DBCluster', 'MasterUserAuthenticationType', false],
    ['AWS::RDS::DBCluster', 'DBInstanceParameterGroupName', true],
    ['AWS::CodePipeline::Webhook', 'TargetPipelineVersion', true],
    ['AWS::XRay::ResourcePolicy', 'BypassPolicyLockoutCheck', true],
    [
      'AWS::KinesisFirehose::DeliveryStream',
      'AmazonOpenSearchServerlessDestinationConfiguration',
      true,
    ],
    ['AWS::S3::Bucket', 'MetadataConfiguration', true],
    ['AWS::IAM::User', 'LoginProfile', true],
    ['AWS::RDS::DBInstance', 'AutomaticBackupReplicationKmsKeyId', true],
    ['AWS::DocDB::DBInstance', 'CertificateRotationRestart', false],
    ['AWS::Events::EventBusPolicy', 'Condition', true],
    ['AWS::RDS::DBCluster', 'MasterUserPassword', true],
    ['AWS::ECS::Cluster', 'ServiceConnectDefaults', true],
    ['AWS::ECS::Service', 'GatewayConnectors', false],
    ['AWS::ECS::Service', 'VolumeConfigurations', true],
    ['AWS::EKS::Cluster', 'Force', false],
    ['AWS::EKS::Cluster', 'RollbackConfig', false],
    ['AWS::EKS::Cluster', 'ActiveCertificateAuthorityId', false],
    ['AWS::EKS::Nodegroup', 'ForceUpdateEnabled', false],
    ['AWS::EKS::Addon', 'ResolveConflicts', false],
    ['AWS::EKS::Cluster', 'AccessConfig', true],
    ['AWS::EKS::Addon', 'PodIdentityAssociations', true],
    ['AWS::EFS::FileSystem', 'ReplicationConfiguration', true],
    ['AWS::AutoScaling::AutoScalingGroup', 'SkipZonalShiftValidation', false],
    ['AWS::BedrockAgentCore::Gateway', 'AuthorizerConfiguration', true],
    ['AWS::ECS::Service', 'Monitoring', true],
    ['AWS::ECS::Service', 'ServiceConnectConfiguration', true],
    ['AWS::Events::EventBusPolicy', 'Action', true],
    ['AWS::Events::EventBusPolicy', 'Principal', true],
    ['AWS::S3::Bucket', 'AccessControl', true],
    ['AWS::ApiGatewayV2::Api', 'CredentialsArn', true],
    ['AWS::ECS::Service', 'ForceNewDeployment', false],
    ['AWS::ApiGateway::RestApi', 'BodyS3Location', true],
    ['AWS::ApiGatewayV2::Api', 'BodyS3Location', true],
    ['AWS::StepFunctions::StateMachine', 'DefinitionS3Location', true],
    ['AWS::AppSync::FunctionConfiguration', 'RequestMappingTemplateS3Location', true],
    ['AWS::AppSync::FunctionConfiguration', 'ResponseMappingTemplateS3Location', true],
    ['AWS::AppSync::Resolver', 'RequestMappingTemplateS3Location', true],
    ['AWS::AppSync::Resolver', 'ResponseMappingTemplateS3Location', true],
    ['AWS::AppSync::Resolver', 'CodeS3Location', true],
    ['AWS::AppSync::ChannelNamespace', 'CodeS3Location', true],
    ['AWS::ApiGatewayV2::Route', 'AuthorizerId', true],
    ['AWS::ApiGatewayV2::Route', 'RequestParameters', true],
    ['AWS::Glue::Table', 'TableInput', true],
    ['AWS::Glue::Trigger', 'StartOnCreation', true],
    ['AWS::Logs::DeliverySource', 'ResourceArn', true],
    ['AWS::StepFunctions::StateMachine', 'Definition', true],
    ['AWS::Lambda::Function', 'SnapStart', true],
    ['AWS::EC2::NatGateway', 'MaxDrainDurationSeconds', true],
    ['AWS::EFS::FileSystem', 'BypassPolicyLockoutSafetyCheck', true],
    ['AWS::StepFunctions::StateMachine', 'DefinitionSubstitutions', true],
    ['AWS::Glue::DataQualityRuleset', 'ClientToken', false],
    ['AWS::SSM::Parameter', 'Policies', true],
    ['AWS::ApiGateway::RestApi', 'Body', true],
    ['AWS::ApiGateway::RestApi', 'FailOnWarnings', false],
    ['AWS::ApiGateway::RestApi', 'Mode', false],
    ['AWS::ApiGateway::RestApi', 'Parameters', false],
    ['AWS::ApiGatewayV2::Api', 'DisableSchemaValidation', true],
    ['AWS::ApiGatewayV2::Api', 'Body', true],
    ['AWS::ApiGatewayV2::Api', 'BasePath', true],
    ['AWS::ApiGatewayV2::Api', 'FailOnWarnings', true],
    ['AWS::EC2::SecurityGroup', 'SecurityGroupIngress', true],
    ['AWS::S3::Bucket', 'LifecycleConfiguration', true],
    ['AWS::SSM::Parameter', 'AllowedPattern', true],
    ['AWS::SSM::Parameter', 'Description', true],
    ['AWS::SSM::Parameter', 'Tier', true],
    ['AWS::Cognito::UserPool', 'EnabledMfas', true],
    ['AWS::BedrockAgentCore::Memory', 'MemoryStrategies', true],
    ['AWS::BedrockAgentCore::Policy', 'ValidationMode', true],
    ['AWS::BedrockAgentCore::ApiKeyCredentialProvider', 'ApiKey', true],
    ['AWS::BedrockAgentCore::ApiKeyCredentialProvider', 'ApiKeySecretConfig', true],
    ['AWS::BedrockAgentCore::ApiKeyCredentialProvider', 'ApiKeySecretSource', true],
    ['AWS::BedrockAgentCore::OAuth2CredentialProvider', 'Oauth2ProviderConfigInput', true],
    ['AWS::Route53::RecordSet', 'Comment', false],
    ['AWS::CodeCommit::Repository', 'Code', false],
    ['AWS::ElasticLoadBalancingV2::TrustStore', 'CaCertificatesBundleS3ObjectVersion', true],
  ] as const)(
    'classifies %s.%s with no sibling on the CC route (#8310)',
    (type, property, refused) => {
      const row = CC_WRITE_ONLY_REMOVALS.get(type)?.[property];
      expect(row?.evidence).toBe('#8310');
      expect(refusedByFinder(type, property, true)).toBe(refused);
      expect(refusedByFinder(type, property, false)).toBe(false);
    }
  );

  it.each([
    ['AWS::ApiGatewayV2::Api', 'BasePath', 'Body'],
    ['AWS::RDS::DBCluster', 'MasterUserPassword', 'ManageMasterUserPassword'],
    ['AWS::ApiGatewayV2::Api', 'FailOnWarnings', 'Body'],
  ])('only allows %s.%s with %s present (#8310)', (type, key, sibling) => {
    expect(decideCcWriteOnlyRemoval(type, key, undefined, (s) => s === sibling)).toEqual({
      refused: false,
      why: 'no-op-cfn-parity',
    });
    expect(decideCcWriteOnlyRemoval(type, key, undefined, (s) => s !== sibling).refused).toBe(true);
  });

  it.each([
    ['false', false],
    ['False', false],
    ['ca.pem', false],
    [null, true],
    [{ Ref: 'AWS::NoValue' }, true],
    [{ 'Fn::If': ['Keep', 'ca.pem', { Ref: 'AWS::NoValue' }] }, true],
    [{ 'Fn::FindInMap': ['Keys', 'Group', 'Key', { DefaultValue: { Ref: 'AWS::NoValue' } }] }, true],
    [{ 'Fn::FindInMap': ['Keys', 'Group', 'Key', { DefaultValue: 'false' }] }, false],
  ] as const)('checks the trust store source key %j without boolean coercion (#8310)', (value, refused) => {
    const type = 'AWS::ElasticLoadBalancingV2::TrustStore';
    const version = 'CaCertificatesBundleS3ObjectVersion';
    const source = { CaCertificatesBundleS3Bucket: 'bucket', CaCertificatesBundleS3Key: value };
    const record = { resourceType: type, physicalId: 'p', properties: { ...source, [version]: 'old' } };
    for (const desiredProperties of [source, undefined]) {
      const change = {
        logicalId: 'R', resourceType: type, changeType: 'UPDATE', desiredProperties,
        propertyChanges: [{ path: version, oldValue: 'old', newValue: undefined, requiresReplacement: false }],
      } as ResourceChange;
      const rows = findCcWriteOnlyRemovalRefusals({
        changes: new Map([['R', change]]),
        stateResources: { R: record as unknown as ResourceState },
        routesToCloudControl: () => true,
      });
      expect(rows).toHaveLength(refused ? 1 : 0);
    }
  });

  it.each([
    ['false', false, false],
    [undefined, false, true],
    ['false', true, true],
  ] as const)('checks a resolved trust store source %j (pending: %s)', (value, pending, refused) => {
    const type = 'AWS::ElasticLoadBalancingV2::TrustStore';
    const version = 'CaCertificatesBundleS3ObjectVersion';
    const key = 'CaCertificatesBundleS3Key';
    const previous = { CaCertificatesBundleS3Bucket: 'bucket', [key]: 'before.pem', [version]: 'old' };
    const change: ResourceChange = {
      logicalId: 'R', resourceType: type, changeType: 'UPDATE', currentProperties: previous,
      desiredProperties: {
        CaCertificatesBundleS3Bucket: 'bucket',
        [key]: { 'Fn::If': ['Keep', 'false', { Ref: 'AWS::NoValue' }] },
      },
      propertyChanges: [
        { path: version, oldValue: 'old', newValue: undefined, requiresReplacement: false },
        { path: key, oldValue: 'before.pem', newValue: value, requiresReplacement: false, newValueKnownAfterDeploy: pending },
      ],
    };
    const rows = findCcWriteOnlyRemovalRefusals({
      changes: new Map([['R', change]]),
      stateResources: { R: { resourceType: type, physicalId: 'p', properties: previous } as ResourceState },
      routesToCloudControl: () => true,
    });
    expect(rows.some((row) => row.property === version)).toBe(refused);
  });

  it('reapplies the latest CA bundle only with both source fields on the desired side (#8310)', () => {
    const type = 'AWS::ElasticLoadBalancingV2::TrustStore';
    const property = 'CaCertificatesBundleS3ObjectVersion';
    const bucket = 'CaCertificatesBundleS3Bucket';
    const key = 'CaCertificatesBundleS3Key';
    const removal = (...present: string[]) => decideCcWriteOnlyRemoval(type, property, undefined, (s) => present.includes(s));
    expect(removal(bucket, key)).toEqual({ refused: false, why: 'reapply-cfn-parity' });
    for (const present of [[], [bucket], [key]]) {
      expect(removal(...present).refused).toBe(true);
    }
  });

  it('holds every measured row to a key this ledger owns (a tier-1 type on a cc-api record included)', () => {
    const rows = [...CC_WRITE_ONLY_REMOVALS].flatMap(([type, props]) =>
      Object.keys(props).map((property) => [type, property] as const)
    );
    expect(rows.length).toBeGreaterThanOrEqual(11);
    expect(
      rows.filter(([type, property]) => !ccWriteOnlyRemovalLedgerOwns(type, property))
    ).toEqual([]);
  });

  it('leaves a write-only row #8040 measured as kept or refused to #8040 (one ledger per row)', () => {
    const writeOnlyRows = [...CC_TOP_LEVEL_REMOVALS].flatMap(([type, props]) =>
      Object.entries(props)
        .filter(([property]) => population.includes(`${type}.${property}`))
        .map(([property, m]) => [type, property, m.verdict] as const)
    );
    // #8040's batches measured these (EC2 LaunchTemplate and Synthetics rows among them).
    expect(writeOnlyRows.length).toBeGreaterThanOrEqual(17);
    for (const [type, property, verdict] of writeOnlyRows) {
      // A `reset` row rests on a `remove` cdkd never sends for a write-only key: moved here.
      expect(verdict).not.toBe('reset');
      expect(ccWriteOnlyRemovalLedgerOwns(type, property)).toBe(false);
    }
  });

  it('leaves a required row the top-level pre-flight decides to it, never to a ledger (#8100)', () => {
    const decided = population.filter((key) => topLevelRequiredDecides(...split(key)));
    // The two write-only rows #8040 had recorded as required, now folded.
    expect(decided).toEqual(
      expect.arrayContaining([
        'AWS::EC2::LaunchTemplate.LaunchTemplateData',
        'AWS::ElasticLoadBalancingV2::ListenerRule.Actions',
      ])
    );
    for (const key of decided) {
      const [type, property] = split(key);
      expect(ccWriteOnlyRemovalLedgerOwns(type, property), key).toBe(false);
      expect(CC_TOP_LEVEL_REMOVALS.get(type)?.[property], key).toBeUndefined();
      expect(refusedByFinder(type, property, true), key).toBe(false);
    }
  });

  it.each([
    ['AWS::EC2::LaunchTemplate', 'VersionDescription'],
    ['AWS::Synthetics::Canary', 'StartCanaryAfterCreation'],
  ])('the moved #8040 reset row %s.%s keeps the deploy\'s verdict: not refused', (type, property) => {
    const row = CC_WRITE_ONLY_REMOVALS.get(type)?.[property];
    expect(row).toMatchObject({ verdict: 'no-op-cfn-parity', evidence: '#8040' });
    expect(ccWriteOnlyRemovalLedgerOwns(type, property)).toBe(true);
    expect(refusedByFinder(type, property, true)).toBe(false);
    // #8040's finder never refuses a removal it does not hold as refuse-cfn-fails.
    expect(CC_TOP_LEVEL_REMOVALS.get(type)?.[property]).toBeUndefined();
  });

  it('keeps the baseline sorted and one line per type', () => {
    const byType = new Map<string, string[]>();
    for (const key of [...baseline.keys].sort()) {
      const [type, property] = split(key);
      byType.set(type, [...(byType.get(type) ?? []), property]);
    }
    const rendered = [...byType.keys()]
      .sort()
      .map((type) => `${type} ${byType.get(type)!.sort().join(' ')}`);
    expect(baseline.body).toEqual(rendered);
  });
});

describe('findCcWriteOnlyRemovalRefusals gates (#8081)', () => {
  const TYPE = 'AWS::Cassandra::Table';
  const change = (overrides: Partial<ResourceChange> = {}): ResourceChange =>
    ({
      logicalId: 'R',
      resourceType: TYPE,
      changeType: 'UPDATE',
      propertyChanges: [
        { path: 'ReplicaSpecifications', oldValue: 'v', newValue: undefined, requiresReplacement: false },
      ],
      ...overrides,
    }) as ResourceChange;
  const record = (overrides: Record<string, unknown> = {}): ResourceState =>
    ({
      resourceType: TYPE,
      physicalId: 'p',
      properties: { ReplicaSpecifications: [{ Region: 'us-west-2' }] },
      ...overrides,
    }) as unknown as ResourceState;
  const find = (c: ResourceChange, r: ResourceState | undefined, extra = {}) => {
    const route = vi.fn().mockReturnValue(true);
    const out = findCcWriteOnlyRemovalRefusals({
      changes: new Map([['R', c]]),
      stateResources: r === undefined ? {} : { R: r },
      routesToCloudControl: route,
      ...extra,
    });
    return { out, route };
  };

  it('refuses the removal, naming the measured row', () => {
    const { out, route } = find(change(), record());
    expect(out).toHaveLength(1);
    expect(out[0]!.measurement?.evidence).toBe('#8081');
    expect(route).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['a CREATE', change({ changeType: 'CREATE' }), record()],
    ['no record', change(), undefined],
    ['a record of another type', change(), record({ resourceType: 'AWS::Other::Type' })],
    ['an empty recorded value', change(), record({ properties: { ReplicaSpecifications: [] } })],
    ['a null recorded value', change(), record({ properties: { ReplicaSpecifications: null } })],
    [
      'a declared value',
      change({
        propertyChanges: [
          { path: 'ReplicaSpecifications', oldValue: 'v', newValue: [], requiresReplacement: false },
        ],
      }),
      record(),
    ],
    [
      'a certain replacement',
      change({
        propertyChanges: [
          ...change().propertyChanges!,
          { path: 'TableName', oldValue: 'a', newValue: 'b', requiresReplacement: true },
        ],
      }),
      record(),
    ],
  ])('does not refuse %s, and asks no route', (_label, c, r) => {
    const { out, route } = find(c, r);
    expect(out).toEqual([]);
    expect(route).not.toHaveBeenCalled();
  });

  it('does not refuse a --recreate-via-* target', () => {
    expect(find(change(), record(), { recreateTargetIds: new Set(['R']) }).out).toEqual([]);
  });

  it('renders names, never values', () => {
    const { out } = find(change(), record());
    const text = renderCcWriteOnlyRemovalRefusal(out, 'S');
    expect(text).toContain('Refusing to deploy S: a write-only property removal cannot be applied.');
    expect(text).not.toContain('us-west-2');
    expect(ccWriteOnlyRemovalBlockingReason(out[0]!)).toContain('before any AWS call');
  });
});

describe('a swap row is not refused only while its new key is declared (#8081)', () => {
  const TYPE = 'AWS::Redshift::Cluster';
  const table = new Map([
    [
      TYPE,
      {
        MasterUserPassword: {
          verdict: 'no-op-cfn-parity' as const,
          measuredOn: '2026-12-12',
          evidence: '#8081',
          onlyWhileDeclared: ['ManageMasterPassword'],
        },
      },
    ],
  ]);
  const run = (desired: Record<string, unknown>) =>
    findCcWriteOnlyRemovalRefusals({
      changes: new Map([
        [
          'R',
          {
            logicalId: 'R',
            resourceType: TYPE,
            changeType: 'UPDATE',
            desiredProperties: desired,
            propertyChanges: [
              { path: 'MasterUserPassword', oldValue: 'p', newValue: undefined, requiresReplacement: false },
            ],
          } as ResourceChange,
        ],
      ]),
      stateResources: {
        R: { resourceType: TYPE, physicalId: 'c', properties: { MasterUserPassword: 'p' } } as never,
      },
      routesToCloudControl: () => true,
      table,
    });

  it('passes beside the declared new key', () => {
    expect(run({ ManageMasterPassword: true })).toEqual([]);
  });

  it('is refused without it, as an unmeasured row', () => {
    expect(run({})).toHaveLength(1);
    expect(run({ ManageMasterPassword: null })).toHaveLength(1);
  });
});

describe('swapKeyDeclared (#8081)', () => {
  it.each([
    ['EventTypeId', 'EventTypeIds', 'Targets'],
    ['TargetAddress', 'Targets', 'EventTypeIds'],
  ])('requires the corresponding list to drop %s (#8310)', (key, list, other) => {
    const type = 'AWS::CodeStarNotifications::NotificationRule';
    const removal = (declared?: string) =>
      decideCcWriteOnlyRemoval(type, key, CC_WRITE_ONLY_REMOVALS, (sibling) => sibling === declared);
    expect(removal().refused).toBe(true);
    expect(removal(other).refused).toBe(true);
    expect(removal(list)).toEqual({ refused: false, why: 'no-op-cfn-parity' });
  });

  it.each([
    [{ ManageAdminPassword: true }, 'ManageAdminPassword', true],
    [{ ManageAdminPassword: false }, 'ManageAdminPassword', false],
    [{ ManageAdminPassword: 'false' }, 'ManageAdminPassword', false],
    [{ ManageAdminPassword: 'False' }, 'ManageAdminPassword', false],
    [{ ManageAdminPassword: null }, 'ManageAdminPassword', false],
    [{}, 'ManageAdminPassword', false],
    [{ PostgreSqlSettings: { SecretsManagerSecretId: 'arn' } }, 'PostgreSqlSettings.SecretsManagerSecretId', true],
    [{ PostgreSqlSettings: { DatabaseName: 'd' } }, 'PostgreSqlSettings.SecretsManagerSecretId', false],
    [{ PostgreSqlSettings: 'x' }, 'PostgreSqlSettings.SecretsManagerSecretId', false],
    [undefined, 'ManageAdminPassword', false],
  ])('%j at %s -> %s', (bag, path, expected) => {
    expect(swapKeyDeclared(bag as Record<string, unknown> | undefined, path)).toBe(expected);
  });

  it.each([
    ['ApplyImmediately', 'MasterUserAuthenticationType', 'password'],
    ['UseDefaultProcessorFeatures', 'ProcessorFeatures', [{ Name: 'coreCount', Value: '2' }]],
    ['CertificateRotationRestart', 'MasterUserAuthenticationType', 'password'],
    ['SourceDbiResourceId', 'UseLatestRestorableTime', true],
    ['SourceDbiResourceId', 'UseLatestRestorableTime', false],
    ['SourceDbiResourceId', 'RestoreTime', '2026-12-15T01:00:00Z'],
    ['UseLatestRestorableTime', 'SourceDbiResourceId', 'db-test'],
    ['SourceDBInstanceAutomatedBackupsArn', 'RestoreTime', '2026-12-15T01:00:00Z'],
    [
      'RestoreTime',
      'SourceDBInstanceAutomatedBackupsArn',
      'arn:aws:rds:us-east-1:example:auto-backup:ab-source',
    ],
    ['RestoreTime', 'SourceDbiResourceId', 'db-test'],
    ['RestoreTime', 'SourceDBInstanceIdentifier', 'source'],
  ] as const)('refuses DBInstance.%s while %s=%j stays declared', (key, sibling, value) => {
    const type = 'AWS::RDS::DBInstance';
    const previous = { [key]: 'old', [sibling]: value };
    const state = { resourceType: type, physicalId: 'id', properties: previous };
    const removed = (path: string) => ({
      path,
      oldValue: previous[path],
      newValue: undefined,
      requiresReplacement: false,
    });
    for (const retain of [true, false]) {
      const bag = retain ? { [sibling]: value } : {};
      for (const resolved of [true, false]) {
        const change: ResourceChange = {
          logicalId: 'R',
          resourceType: type,
          changeType: 'UPDATE',
          propertyChanges: retain ? [removed(key)] : [removed(key), removed(sibling)],
          ...(resolved ? { desiredProperties: bag } : {}),
        };
        const refusals = findCcWriteOnlyRemovalRefusals({
          changes: new Map([['R', change]]),
          stateResources: { R: state as ResourceState },
          routesToCloudControl: () => true,
        });
        // A sibling such as SourceDBInstanceIdentifier can have its own refusal.
        expect(refusals.some((item) => item.property === key)).toBe(retain);
      }
    }
  });

  it.each([
    ['AWS::RDS::DBCluster', 'MasterUserPassword', 'ManageMasterUserPassword'],
    ['AWS::RDS::DBInstance', 'MasterUserPassword', 'ManageMasterUserPassword'],
    ['AWS::Redshift::Cluster', 'MasterUserPassword', 'ManageMasterPassword'],
    ['AWS::RedshiftServerless::Namespace', 'AdminUserPassword', 'ManageAdminPassword'],
  ])('requires a proven switch to managed credentials on %s', (type, key, flag) => {
    const ref = { Ref: 'EnableManagement' };
    const conditional = { 'Fn::If': ['Manage', true, { Ref: 'AWS::NoValue' }] };
    for (const value of [false, 'false', '***', '', undefined, null, ref, conditional, true, 'True']) {
      const enabled = value === true || value === 'True';
      expect(swapKeyDeclared({ [flag]: value }, flag)).toBe(enabled);
      for (const raw of [value, ref, conditional, { 'Fn::GetAtt': ['Parameter', 'Value'] }]) {
        const pending = typeof raw === 'object' && raw !== null && 'Fn::GetAtt' in raw;
        const change: ResourceChange = {
          logicalId: 'R', resourceType: type, changeType: 'UPDATE',
          desiredProperties: { [flag]: raw },
          propertyChanges: [
            { path: key, oldValue: '***', newValue: undefined, requiresReplacement: false },
            { path: flag, oldValue: undefined, newValue: value, requiresReplacement: false, newValueKnownAfterDeploy: pending },
          ],
        };
        const refused = findCcWriteOnlyRemovalRefusals({
          changes: new Map([['R', change]]),
          stateResources: { R: { resourceType: type, physicalId: 'id', properties: { [key]: '***' } } as ResourceState },
          routesToCloudControl: () => true,
        });
        expect(refused.some((item) => item.property === key)).toBe(!enabled || pending);
      }
    }
  });

  it('uses resolved omissions even when the raw restore template contains conditions', () => {
    const type = 'AWS::RDS::DBInstance';
    const previous: Record<string, unknown> = { SourceDbiResourceId: 'db-original', UseLatestRestorableTime: true };
    const desiredProperties = Object.fromEntries(Object.entries(previous).map(([k, v]) =>
      [k, { 'Fn::If': ['Restore', v, { Ref: 'AWS::NoValue' }] }]));
    const change: ResourceChange = {
      logicalId: 'R', resourceType: type, changeType: 'UPDATE', desiredProperties,
      propertyChanges: Object.entries(previous).map(([path, oldValue]) =>
        ({ path, oldValue, newValue: undefined, requiresReplacement: false })),
    };
    const check = () => findCcWriteOnlyRemovalRefusals({
      changes: new Map([['R', change]]),
      stateResources: { R: { resourceType: type, physicalId: 'id', properties: previous } as ResourceState },
      routesToCloudControl: () => true,
    });
    expect(check()).toEqual([]);
    change.currentProperties = previous;
    desiredProperties['RestoreTime'] = { 'Fn::If': ['AtTime', '2026-12-10', { Ref: 'AWS::NoValue' }] };
    expect(check()).toEqual([]);
    previous['RestoreTime'] = '2026-12-10';
    expect(check().map((r) => r.property)).toContain('UseLatestRestorableTime');
    delete previous['RestoreTime'];
    const first = change.propertyChanges![0]!;
    for (const pending of ['newValueKnownAfterDeploy', 'inPlacePropagated', 'replacementPropagated', 'maskedExpressionChanged'] as const) {
      first[pending] = true;
      expect(check().map((r) => r.property)).toContain('UseLatestRestorableTime');
      delete first[pending];
    }
  });

  it('names a real top-level property in every measured row condition', () => {
    const conditioned = [...CC_WRITE_ONLY_REMOVALS].flatMap(([type, props]) =>
      Object.values(props).flatMap((m) =>
        (m.verdict === 'reapply-cfn-parity'
          ? m.reapplyWith
          : m.verdict === 'no-op-cfn-parity'
            ? [...(m.onlyWhileDeclared ?? []), ...(m.onlyWhileUndeclared ?? [])]
            : []
        ).map((p) => [type, p] as const)
      )
    );
    expect(conditioned.length).toBeGreaterThanOrEqual(3);
    const scalar = readJson('tests/fixtures/cfn-registry-scalar-types.json')['types'] as Record<
      string,
      Record<string, unknown>
    >;
    const unknown = conditioned.filter(([type, path]) => {
      const top = path.split('.')[0]!;
      return (
        scalar[type]?.[top] === undefined &&
        !(WRITE_ONLY_PATHS_SNAPSHOT.get(type) ?? []).some((p) => p[0] === top)
      );
    });
    expect(unknown).toEqual([]);
  });
});
