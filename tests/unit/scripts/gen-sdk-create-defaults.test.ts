/**
 * go-to-k/cdkd#7366: the SDK create-defaults audit. The real report must have
 * no unmapped site and match the committed files; the classifier's failure
 * verdicts are driven on synthetic input.
 */
import { describe, it, expect } from 'vite-plus/test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  DEFAULT_VALUE_PHRASE,
  createOperationsFor,
  buildReport,
  cfnDocumentedDefault,
  loadInputShape,
  loadReport,
  renderMarkdown,
  type CfnSchema,
  type InputShape,
  type ProviderUnit,
  type SiteClassification,
} from '../../../scripts/gen-sdk-create-defaults.ts';
import { CONTENDED_CASE_TIMEOUT_MS } from '../../contended-case-timeout.ts';

const repoRoot = join(import.meta.dirname, '..', '..', '..');

/** {@link createOperationsFor} on synthetic units: no repo extras or follow-ups unless passed. */
const ops = (
  units: readonly ProviderUnit[],
  overrides: Parameters<typeof createOperationsFor>[1] = new Map(),
  extras: Parameters<typeof createOperationsFor>[2] = new Map(),
  notCreate: Parameters<typeof createOperationsFor>[3] = new Map()
) => createOperationsFor(units, overrides, extras, notCreate);

/**
 * The sites no documentation settles: the provider sends nothing (or refuses
 * before any call) and only a CloudFormation A/B can say what CloudFormation
 * sends. Frozen: a new `unmeasured` row is a decision to review here, never a
 * way to pass the check. Remove a row once its A/B settles it.
 */
const UNMEASURED: string[] = [];

/**
 * The sites a CloudFormation A/B settled (each row's note has its date): each was
 * `unmeasured` until then. A move out of these sets is a reviewed decision too.
 */
const CFN_REFUSES = [
  'AWS::ApiGateway::Stage CreateStage.deploymentId',
  'AWS::AppSync::GraphQLSchema StartSchemaCreation.definition',
  'AWS::DLM::LifecyclePolicy CreateLifecyclePolicy.Description',
  'AWS::DLM::LifecyclePolicy CreateLifecyclePolicy.ExecutionRoleArn',
  'AWS::DLM::LifecyclePolicy CreateLifecyclePolicy.State',
  'AWS::ECS::TaskDefinition RegisterTaskDefinition.containerDefinitions',
  'AWS::FraudDetector::Detector CreateRule.expression',
  'AWS::FraudDetector::Detector CreateRule.language',
  'AWS::FraudDetector::Detector CreateRule.outcomes',
  'AWS::FraudDetector::Detector CreateRule.ruleId',
  'AWS::FraudDetector::Detector CreateVariable.dataSource',
  'AWS::FraudDetector::Detector CreateVariable.dataType',
  'AWS::FraudDetector::Detector CreateVariable.defaultValue',
  'AWS::FraudDetector::Detector CreateVariable.name',
  'AWS::FraudDetector::Detector PutDetector.eventTypeName',
  'AWS::GameLift::GameServerGroup CreateGameServerGroup.LaunchTemplate',
  'AWS::Logs::DeliverySource PutDeliverySource.logType',
  'AWS::Logs::DeliverySource PutDeliverySource.resourceArn',
  'AWS::Neptune::DBInstance CreateDBInstance.DBClusterIdentifier',
  'AWS::RDS::DBCluster CreateDBCluster.Engine',
  'AWS::RDS::DBCluster RestoreDBClusterFromSnapshot.Engine',
  'AWS::RDS::DBInstance CreateDBInstance.DBInstanceClass',
  'AWS::Route53::HostedZone CreateHostedZone.Name',
  'AWS::ServiceDiscovery::PrivateDnsNamespace CreatePrivateDnsNamespace.Vpc',
];
const CFN_SAME = ['AWS::ApiGatewayV2::Authorizer CreateAuthorizer.IdentitySource'];

describe('the real report', () => {
  const { report, errors } = loadReport();

  it('has no unmapped site and no finding', () => {
    expect(errors).toEqual([]);
    expect(report.summary.unmapped).toBe(0);
  });

  it('sees its input: a floor per population and per classification', () => {
    // Floors, not counts: they prove the SDK models, providers and spec parsed.
    expect(report.summary.types).toBeGreaterThanOrEqual(140);
    expect(report.summary.createOperations).toBeGreaterThanOrEqual(140);
    expect(report.summary.requiredMembersCfnRequired).toBeGreaterThanOrEqual(150);
    expect(report.summary.sites).toBeGreaterThanOrEqual(100);
    expect(report.summary.candidates).toBeGreaterThanOrEqual(150);
    expect(report.summary.constant).toBeGreaterThanOrEqual(5);
    expect(report.summary.derived).toBeGreaterThanOrEqual(50);
    expect(report.summary.cfnRequired).toBeGreaterThanOrEqual(15);
    expect(report.types.filter((t) => t.mapping === 'auto').length).toBeGreaterThanOrEqual(100);
    expect(report.types.filter((t) => t.mapping === 'override').length).toBeGreaterThanOrEqual(25);
  });

  it('the unmeasured set is frozen', () => {
    expect(report.sites.filter((s) => s.classification === 'unmeasured').map((s) => s.key)).toEqual(
      UNMEASURED
    );
  });

  it('the measured sets are frozen', () => {
    const keysOf = (kind: string) => report.sites.filter((s) => s.classification === kind).map((s) => s.key);
    expect(keysOf('cfn-refuses')).toEqual(CFN_REFUSES);
    expect(keysOf('cfn-same')).toEqual(CFN_SAME);
  });

  it('the API Gateway stage name is derived (#7366: CloudFormation generates one)', () => {
    const stage = report.sites.find((s) => s.key === 'AWS::ApiGateway::Stage CreateStage.stageName');
    expect(stage?.classification).toBe('derived');
  });

  it('the measured-equal candidates are settled', () => {
    const settled = (key: string) => report.candidates.find((c) => c.key === key)?.settled;
    for (const key of [
      'AWS::Glue::Job CreateJob.Timeout',
      'AWS::Glue::Job CreateJob.GlueVersion',
      'AWS::Glue::Job CreateJob.MaxCapacity',
      'AWS::Lambda::EventSourceMapping CreateEventSourceMapping.ParallelizationFactor',
      'AWS::Lambda::EventSourceMapping CreateEventSourceMapping.BisectBatchOnFunctionError',
      'AWS::Lambda::EventSourceMapping CreateEventSourceMapping.MaximumRetryAttempts',
      'AWS::RDS::DBCluster RestoreDBClusterFromSnapshot.Port',
      'AWS::RDS::DBCluster RestoreDBClusterFromSnapshot.BackupRetentionPeriod',
    ]) {
      expect(settled(key), key).toMatch(/^#7366: not an instance; measured equal in a CloudFormation A\/B 2026-11-30/);
    }
    for (const key of [
      'AWS::RDS::DBInstance CreateDBInstanceReadReplica.Port',
      'AWS::RDS::DBInstance RestoreDBInstanceFromDBSnapshot.Port',
      'AWS::RDS::DBInstance RestoreDBInstanceFromDBSnapshot.BackupRetentionPeriod',
      'AWS::RDS::DBInstance RestoreDBInstanceToPointInTime.Port',
      'AWS::RDS::DBInstance RestoreDBInstanceToPointInTime.BackupRetentionPeriod',
      'AWS::RDS::DBCluster RestoreDBClusterToPointInTime.Port',
      'AWS::RDS::DBCluster RestoreDBClusterToPointInTime.BackupRetentionPeriod',
      'AWS::FSx::FileSystem CreateFileSystemFromBackup.FileSystemTypeVersion',
    ]) {
      expect(settled(key), key).toMatch(/^#7366: not an instance; measured equal in a CloudFormation A\/B 2026-12-01/);
    }
  });

  it('names the known instance #7365, the fixed Glue workflow and the settled EMR candidate', () => {
    const candidate = (key: string) => report.candidates.find((c) => c.key === key);
    expect(candidate('AWS::ECS::Service CreateService.desiredCount')?.settled).toMatch(/#7365/);
    expect(candidate('AWS::EMR::Cluster RunJobFlow.VisibleToAllUsers')?.settled).toMatch(/#7366/);
    const workflow = report.sites.find((s) => s.key === 'AWS::Glue::Workflow CreateWorkflow.Name');
    expect(workflow?.classification).toBe('derived');
  });

  it(
    'matches the committed files',
    () => {
      expect(
        readFileSync(join(repoRoot, 'docs/_generated/sdk-create-defaults.json'), 'utf8')
      ).toBe(`${JSON.stringify(report, null, 2)}\n`);
      expect(readFileSync(join(repoRoot, 'docs/_generated/sdk-create-defaults.md'), 'utf8')).toBe(
        `${renderMarkdown(report)}\n`
      );
    },
    CONTENDED_CASE_TIMEOUT_MS
  );
});

describe('loadInputShape reads the SDK model', () => {
  it('ECS CreateService requires serviceName only; desiredCount is optional', () => {
    const shape = loadInputShape('ecs', 'CreateService');
    expect(shape.required).toEqual(['serviceName']);
    expect(shape.members).toContain('desiredCount');
  });

  it('S3 PutBucketPolicy requires Bucket and Policy', () => {
    expect(loadInputShape('s3', 'PutBucketPolicy').required).toEqual(['Bucket', 'Policy']);
  });

  it('refuses an operation the client does not export', () => {
    expect(() => loadInputShape('ecs', 'CreateNothing')).toThrow(/no operation schema/);
  });
});

// ---------------------------------------------------------------------------
// Synthetic input
// ---------------------------------------------------------------------------

const unit = (source: string, sends: Record<string, string>, types = ['AWS::Svc::Thing']): ProviderUnit => ({
  unit: 'src/provisioning/providers/thing-provider.ts',
  types,
  sends: new Map(Object.entries(sends)),
  source,
});

const SHAPE: InputShape = {
  name: 'CreateThingRequest',
  members: ['Name', 'Kind', 'Size', 'Mode'],
  required: ['Name', 'Kind'],
};
const SCHEMA: CfnSchema = { properties: ['Name', 'Kind', 'Size', 'Mode'], required: ['Kind'] };
const SPEC = {
  get: (_type: string, property: string) =>
    property === 'Mode' ? { documentation: 'The mode. The default is `fast`.' } : undefined,
};

function run(source: string, classification: ReadonlyMap<string, SiteClassification>) {
  const units = [unit(source, { CreateThing: 'svc' })];
  const { mappings } = ops(units, new Map());
  return buildReport({
    units,
    mappings,
    shape: () => SHAPE,
    schema: () => SCHEMA,
    spec: SPEC,
    classification,
    settled: new Map(),
    conditionalDefaults: new Map(),
  });
}

const ROW = new Map<string, SiteClassification>([
  ['AWS::Svc::Thing CreateThing.Name', { kind: 'derived', evidence: 'genName(logicalId)', note: 'n' }],
]);

describe('buildReport verdicts', () => {
  it('a required member CloudFormation leaves optional is a site; one it requires is not', () => {
    const { report, errors } = run('const name = genName(logicalId);', ROW);
    expect(errors).toEqual([]);
    expect(report.sites.map((s) => s.key)).toEqual(['AWS::Svc::Thing CreateThing.Name']);
    expect(report.summary.requiredMembersCfnRequired).toBe(1);
  });

  it('an unclassified site is UNMAPPED', () => {
    const { report, errors } = run('x', new Map());
    expect(errors).toEqual([expect.stringMatching(/^UNMAPPED AWS::Svc::Thing CreateThing\.Name /)]);
    expect(report.summary.unmapped).toBe(1);
  });

  it('a row whose evidence left the source is STALE', () => {
    const { errors } = run('const name = properties.Name;', ROW);
    expect(errors).toEqual([expect.stringMatching(/^STALE evidence for AWS::Svc::Thing CreateThing\.Name/)]);
  });

  it('evidence matches across a line break', () => {
    const rows = new Map<string, SiteClassification>([
      ['AWS::Svc::Thing CreateThing.Name', { kind: 'derived', evidence: 'name = genName(logicalId)', note: '' }],
    ]);
    expect(run('const name =\n    genName(logicalId);', rows).errors).toEqual([]);
  });

  it.each(['cfn-refuses', 'cfn-same'] as const)('a %s row whose note names no date is UNDATED', (kind) => {
    const undated = new Map<string, SiteClassification>([
      ['AWS::Svc::Thing CreateThing.Name', { kind, evidence: 'genName(logicalId)', note: 'CFn refuses it' }],
    ]);
    expect(run('genName(logicalId)', undated).errors).toEqual([
      expect.stringMatching(new RegExp(`^UNDATED ${kind} row AWS::Svc::Thing CreateThing\\.Name`)),
    ]);
    // A date that is not the measurement's (an API's release date) does not count.
    const unrelatedDate = new Map<string, SiteClassification>([
      ['AWS::Svc::Thing CreateThing.Name', { kind, evidence: 'genName(logicalId)', note: 'APIs created before 2021-03-29' }],
    ]);
    expect(run('genName(logicalId)', unrelatedDate).errors).toEqual([
      expect.stringMatching(new RegExp(`^UNDATED ${kind} row AWS::Svc::Thing CreateThing\\.Name`)),
    ]);
    const dated = new Map<string, SiteClassification>([
      [
        'AWS::Svc::Thing CreateThing.Name',
        { kind, evidence: 'genName(logicalId)', note: 'CFn refuses it (CloudFormation A/B 2026-12-01)' },
      ],
    ]);
    expect(run('genName(logicalId)', dated).errors).toEqual([]);
  });

  it('a row with no site is an ORPHAN', () => {
    const rows = new Map(ROW);
    rows.set('AWS::Svc::Thing CreateThing.Gone', { kind: 'constant', evidence: 'x', note: '' });
    const { errors } = run('genName(logicalId)', rows);
    expect(errors).toEqual([expect.stringMatching(/^ORPHAN classification AWS::Svc::Thing CreateThing\.Gone/)]);
  });

  it('a required member no CloudFormation property matches is a site, with no property', () => {
    const units = [unit('genName(logicalId)', { CreateThing: 'svc' })];
    const { mappings } = ops(units, new Map());
    const { report, errors } = buildReport({
      units,
      mappings,
      shape: () => ({ ...SHAPE, members: [...SHAPE.members, 'Token'], required: [...SHAPE.required, 'Token'] }),
      schema: () => SCHEMA,
      spec: SPEC,
      classification: ROW,
      settled: new Map(),
      conditionalDefaults: new Map(),
    });
    expect(errors).toEqual([expect.stringMatching(/^UNMAPPED AWS::Svc::Thing CreateThing\.Token /)]);
    expect(report.sites.find((x) => x.member === 'Token')?.cfnProperty).toBeNull();
  });

  it('a settled entry with no candidate is an ORPHAN', () => {
    const units = [unit('genName(logicalId)', { CreateThing: 'svc' })];
    const { mappings } = ops(units, new Map());
    const { errors } = buildReport({
      units,
      mappings,
      shape: () => SHAPE,
      schema: () => SCHEMA,
      spec: SPEC,
      classification: ROW,
      settled: new Map([['AWS::Svc::Thing CreateThing.Gone', '#1']]),
      conditionalDefaults: new Map(),
    });
    expect(errors).toEqual([expect.stringMatching(/^ORPHAN settled candidate AWS::Svc::Thing CreateThing\.Gone/)]);
  });

  it('evidence counts only in the files that send the operation', () => {
    const units: ProviderUnit[] = [
      {
        ...unit('genName(logicalId)', { CreateThing: 'svc' }),
        sendSources: new Map([['CreateThing', 'const name = properties.Name;']]),
      },
    ];
    const { mappings } = ops(units, new Map());
    const { errors } = buildReport({
      units,
      mappings,
      shape: () => SHAPE,
      schema: () => SCHEMA,
      spec: SPEC,
      classification: ROW,
      settled: new Map(),
      conditionalDefaults: new Map(),
    });
    expect(errors).toEqual([expect.stringMatching(/^STALE evidence for AWS::Svc::Thing CreateThing\.Name/)]);
  });

  it('a structured default listed as conditional shows (documented); an unused entry is stale', () => {
    const units = [unit('genName(logicalId)', { CreateThing: 'svc' })];
    const { mappings } = ops(units);
    const build = (conditionalDefaults: ReadonlyMap<string, string>) =>
      buildReport({
        units,
        mappings,
        shape: () => SHAPE,
        schema: () => SCHEMA,
        spec: { get: (_t: string, p: string) => (p === 'Mode' ? { defaultValue: '"fast"' } : undefined) },
        classification: ROW,
        settled: new Map(),
        conditionalDefaults,
      });
    expect(build(new Map()).report.candidates.map((c) => c.cfnDefault)).toEqual(['fast']);
    const conditional = build(new Map([['AWS::Svc::Thing.Mode', 'only for X']]));
    expect(conditional.errors).toEqual([]);
    expect(conditional.report.candidates.map((c) => c.cfnDefault)).toEqual(['(documented)']);
    expect(build(new Map([['AWS::Svc::Thing.Gone', 'r']])).errors).toEqual([
      expect.stringMatching(/^STALE conditional default AWS::Svc::Thing\.Gone/),
    ]);
  });

  it('an SDK-optional member with a documented CloudFormation default is a candidate', () => {
    const { report } = run('genName(logicalId)', ROW);
    expect(report.candidates.map((c) => [c.member, c.cfnDefault])).toEqual([
      ['Mode', '(documented)'],
    ]);
  });
});

describe('createOperationsFor verdicts', () => {
  it('finds <Verb><Resource>, plural included', () => {
    const { mappings, errors } = ops(
      [unit('', { RunThings: 'svc', DescribeThing: 'svc' })],
      new Map()
    );
    expect(errors).toEqual([]);
    expect(mappings[0]!.operations).toEqual([{ client: 'svc', operation: 'RunThings' }]);
  });

  it('a type with no create operation and no override fails', () => {
    const { errors } = ops([unit('', { DescribeThing: 'svc' })], new Map());
    expect(errors).toEqual([expect.stringMatching(/no create operation found/)]);
  });

  it('an override naming an operation the unit does not send fails', () => {
    const { errors } = ops(
      [unit('', { MakeThing: 'svc' })],
      new Map([['AWS::Svc::Thing', { operations: ['MakeOtherThing'], reason: 'r' }]])
    );
    expect(errors).toEqual([expect.stringMatching(/no longer sends/)]);
  });

  it('an override the automatic rule makes redundant fails', () => {
    const { errors } = ops(
      [unit('', { CreateThing: 'svc' })],
      new Map([['AWS::Svc::Thing', { operations: ['CreateThing'], reason: 'r' }]])
    );
    expect(errors).toEqual([expect.stringMatching(/redundant/)]);
  });

  it('a no-create-call override on a unit that sends one fails', () => {
    const { errors } = ops(
      [unit('', { CreateThing: 'svc' })],
      new Map([['AWS::Svc::Thing', { none: 'r' }]])
    );
    expect(errors).toEqual([
      expect.stringMatching(/says no create call/),
      expect.stringMatching(/sends CreateThing, which no create mapping names/),
    ]);
  });

  it('an override for a type no provider serves fails', () => {
    const { errors } = ops(
      [unit('', { CreateThing: 'svc' })],
      new Map([['AWS::Svc::Other', { none: 'r' }]])
    );
    expect(errors).toEqual([expect.stringMatching(/no SDK provider serves/)]);
  });
});

describe('cfnDocumentedDefault', () => {
  it.each([
    'The default is false.',
    'Size. Default: `0` seconds',
    'For new services, if a desired count is not specified, a default value of `1` is used.',
    'If you omit this parameter, the default behavior of `missing` is used.',
  ])('%j is (documented): prose is never parsed for a value', (doc) => {
    expect(cfnDocumentedDefault({ documentation: doc })).toBe('(documented)');
  });

  it('a reworded sentence keeps the same cell', () => {
    expect(cfnDocumentedDefault({ documentation: 'Defaults to `1`.' })).toBe(
      cfnDocumentedDefault({ documentation: 'If omitted, the default value is `2` for new services.' })
    );
  });

  it.each([
    'The ID of the default VPC.',
    'You can modify the properties of default attributes.',
    'Must not be default.',
  ])('%j states no default', (doc) => {
    expect(DEFAULT_VALUE_PHRASE.test(doc)).toBe(false);
    expect(cfnDocumentedDefault({ documentation: doc })).toBeNull();
  });

  it('a structured defaultValue wins over the documentation, a JSON string unquoted', () => {
    expect(cfnDocumentedDefault({ defaultValue: false, documentation: 'The default is true.' })).toBe('false');
    expect(cfnDocumentedDefault({ defaultValue: '"LATEST"' })).toBe('LATEST');
  });
});

describe('create paths beyond the main operation (extra operations)', () => {
  const sends = { CreateThing: 'svc', RestoreThingFromSnapshot: 'svc' };
  const restoreShape: InputShape = { name: 'RestoreThingRequest', members: ['Name', 'SnapshotId'], required: ['Name', 'SnapshotId'] };
  const extras = new Map([['AWS::Svc::Thing', { operations: ['RestoreThingFromSnapshot'], reason: 'r' }]]);

  it("an extra operation's required member is a site, UNMAPPED until classified", () => {
    const units = [unit('genName(logicalId)', sends)];
    const { mappings, errors: mapErrors } = ops(units, new Map(), extras, new Map());
    expect(mapErrors).toEqual([]);
    const { errors } = buildReport({
      units,
      mappings,
      shape: (_c, op) => (op === 'RestoreThingFromSnapshot' ? restoreShape : SHAPE),
      schema: () => SCHEMA,
      spec: SPEC,
      classification: new Map([
        ...ROW,
        ['AWS::Svc::Thing RestoreThingFromSnapshot.Name', { kind: 'derived', evidence: 'genName(logicalId)', note: '' }],
      ]),
      settled: new Map(),
      conditionalDefaults: new Map(),
    });
    expect(errors).toEqual([expect.stringMatching(/^UNMAPPED AWS::Svc::Thing RestoreThingFromSnapshot\.SnapshotId /)]);
  });

  it('a create-verb send no mapping names fails', () => {
    const { errors } = ops([unit('', sends)], new Map(), new Map(), new Map());
    expect(errors).toEqual([expect.stringMatching(/sends RestoreThingFromSnapshot, which no create mapping names/)]);
  });

  const UNIT = 'src/provisioning/providers/thing-provider.ts';

  it('a declared follow-up passes; one its unit does not send is stale', () => {
    expect(
      ops([unit('', sends)], new Map(), new Map(), new Map([[`${UNIT} RestoreThingFromSnapshot`, 'f']])).errors
    ).toEqual([]);
    expect(
      ops([unit('', { CreateThing: 'svc' })], new Map(), new Map(), new Map([[`${UNIT} CreateGone`, 'f']])).errors
    ).toEqual([expect.stringMatching(/^NOT_A_CREATE_PATH .*thing-provider\.ts CreateGone: that unit does not send it/)]);
  });

  it("a follow-up exemption covers its own unit only: another unit's same operation is flagged", () => {
    const other: ProviderUnit = {
      ...unit('', { CreateWidget: 'svc', RestoreThingFromSnapshot: 'svc' }, ['AWS::Svc::Widget']),
      unit: 'src/provisioning/providers/widget-provider.ts',
    };
    const { errors } = ops(
      [unit('', sends), other],
      new Map(),
      new Map(),
      new Map([[`${UNIT} RestoreThingFromSnapshot`, 'f']])
    );
    expect(errors).toEqual([
      expect.stringMatching(/widget-provider\.ts sends RestoreThingFromSnapshot, which no create mapping names/),
    ]);
  });

  it('an extra operation the unit does not send fails', () => {
    const { errors } = ops([unit('', { CreateThing: 'svc' })], new Map(), extras, new Map());
    expect(errors).toEqual([expect.stringMatching(/extra create operation RestoreThingFromSnapshot, which .* no longer sends/)]);
  });
});
