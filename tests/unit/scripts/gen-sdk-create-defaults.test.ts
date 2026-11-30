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
const UNMEASURED = [
  'AWS::ApiGateway::Stage CreateStage.deploymentId',
  'AWS::ApiGateway::Stage CreateStage.stageName',
  'AWS::ApiGatewayV2::Authorizer CreateAuthorizer.IdentitySource',
  'AWS::AppSync::GraphQLSchema StartSchemaCreation.definition',
  'AWS::DLM::LifecyclePolicy CreateLifecyclePolicy.Description',
  'AWS::DLM::LifecyclePolicy CreateLifecyclePolicy.ExecutionRoleArn',
  'AWS::DLM::LifecyclePolicy CreateLifecyclePolicy.State',
  'AWS::ECS::TaskDefinition RegisterTaskDefinition.containerDefinitions',
  'AWS::Logs::DeliverySource PutDeliverySource.logType',
  'AWS::Logs::DeliverySource PutDeliverySource.resourceArn',
  'AWS::Neptune::DBInstance CreateDBInstance.DBClusterIdentifier',
  'AWS::RDS::DBCluster CreateDBCluster.Engine',
  'AWS::RDS::DBCluster RestoreDBClusterFromSnapshot.Engine',
  'AWS::RDS::DBInstance CreateDBInstance.DBInstanceClass',
  'AWS::Route53::HostedZone CreateHostedZone.Name',
  'AWS::ServiceDiscovery::PrivateDnsNamespace CreatePrivateDnsNamespace.Vpc',
];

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
    valueOverrides: new Map(),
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
      valueOverrides: new Map(),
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
      valueOverrides: new Map(),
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
      valueOverrides: new Map(),
    });
    expect(errors).toEqual([expect.stringMatching(/^STALE evidence for AWS::Svc::Thing CreateThing\.Name/)]);
  });

  const withOverrides = (valueOverrides: ReadonlyMap<string, { value: string; reason: string }>) => {
    const units = [unit('genName(logicalId)', { CreateThing: 'svc' })];
    const { mappings } = ops(units);
    return buildReport({
      units,
      mappings,
      shape: () => SHAPE,
      schema: () => SCHEMA,
      spec: SPEC,
      classification: ROW,
      settled: new Map(),
      valueOverrides,
    });
  };

  it('a value override replaces a misread cell', () => {
    const { report, errors } = withOverrides(
      new Map([['AWS::Svc::Thing.Mode', { value: '(documented)', reason: 'per engine' }]])
    );
    expect(errors).toEqual([]);
    expect(report.candidates.map((c) => c.cfnDefault)).toEqual(['(documented)']);
  });

  it('a value override the parser now agrees with, or no candidate uses, is stale', () => {
    expect(
      withOverrides(new Map([['AWS::Svc::Thing.Mode', { value: 'fast', reason: 'r' }]])).errors
    ).toEqual([expect.stringMatching(/^STALE value override AWS::Svc::Thing\.Mode: the parser now reads "fast"/)]);
    expect(
      withOverrides(new Map([['AWS::Svc::Thing.Gone', { value: 'x', reason: 'r' }]])).errors
    ).toEqual([expect.stringMatching(/^STALE value override AWS::Svc::Thing\.Gone: no candidate/)]);
  });

  it('the real RDS cluster Port cell is not a per-mode list item', () => {
    const { report } = loadReport();
    expect(report.candidates.find((c) => c.key === 'AWS::RDS::DBCluster CreateDBCluster.Port')?.cfnDefault).toBe(
      '(documented)'
    );
  });

  it('an SDK-optional member with a documented CloudFormation default is a candidate', () => {
    const { report } = run('genName(logicalId)', ROW);
    expect(report.candidates.map((c) => [c.member, c.cfnDefault])).toEqual([
      ['Mode', 'fast'],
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
    ['The default is false.', 'false'],
    ['Size. Default: `0` seconds', '0'],
    ['If you do not specify a value, the default is 7.', '7'],
    ['For new services, if a desired count is not specified, a default value of `1` is used.', '1'],
    ['If not specified, the default is `PROVISIONED` .', 'PROVISIONED'],
    ['If you omit this, the default event bus is used.', '(documented)'],
    // The phrase rule finds no value: the sentence's first code span is the fallback.
    ['If you omit this parameter, the default behavior of `missing` is used.', 'missing'],
    ['By default, the scope is set to `Global` if no value is provided.', 'Global'],
  ])('%j states %j', (doc, value) => {
    expect(cfnDocumentedDefault({ documentation: doc })).toBe(value);
  });

  it("skips a code span spelling the property's or member's own name", () => {
    const doc = "If you don't specify a `routeKey` , a default route of `$default` is created.";
    expect(cfnDocumentedDefault({ documentation: doc }, ['RouteKey', 'RouteKey'])).toBe('$default');
    expect(
      cfnDocumentedDefault({ documentation: "If you don't set ``EvaluationWindow``, the alarm uses a ``SlidingWindow`` by default." }, [
        'EvaluationWindow',
        'EvaluationWindow',
      ])
    ).toBe('SlidingWindow');
    expect(
      cfnDocumentedDefault({ documentation: 'If you do not specify an `IpAddress` , then EFS selects one.' }, ['IpAddress', 'IpAddress'])
    ).toBe('(documented)');
    // Another property of the type is not a default either.
    expect(
      cfnDocumentedDefault(
        { documentation: 'If you do not specify an `IpAddress` , EFS picks one from `SubnetId`.' },
        ['IpAddress', 'IpAddress', 'SubnetId']
      )
    ).toBe('(documented)');
  });

  it('a reworded sentence with the same value keeps the same cell', () => {
    expect(cfnDocumentedDefault({ documentation: 'Defaults to `1`.' })).toBe(
      cfnDocumentedDefault({ documentation: 'If omitted, the default value is `1` for new services.' })
    );
  });

  it.each([
    'The ID of the default VPC.',
    'You can modify the properties of default attributes.',
    'Must not be default.',
  ])('%j does not', (doc) => {
    expect(DEFAULT_VALUE_PHRASE.test(doc)).toBe(false);
    expect(cfnDocumentedDefault({ documentation: doc })).toBeNull();
  });

  it('a schema defaultValue wins over the documentation, a JSON string unquoted', () => {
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
      valueOverrides: new Map(),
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
