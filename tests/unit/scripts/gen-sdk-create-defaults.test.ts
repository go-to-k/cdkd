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
  buildReport,
  cfnDocumentedDefault,
  createOperationsFor,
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
  const { mappings } = createOperationsFor(units, new Map());
  return buildReport({
    units,
    mappings,
    shape: () => SHAPE,
    schema: () => SCHEMA,
    spec: SPEC,
    classification,
    settled: new Map(),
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
    const { mappings } = createOperationsFor(units, new Map());
    const { report, errors } = buildReport({
      units,
      mappings,
      shape: () => ({ ...SHAPE, members: [...SHAPE.members, 'Token'], required: [...SHAPE.required, 'Token'] }),
      schema: () => SCHEMA,
      spec: SPEC,
      classification: ROW,
      settled: new Map(),
    });
    expect(errors).toEqual([expect.stringMatching(/^UNMAPPED AWS::Svc::Thing CreateThing\.Token /)]);
    expect(report.sites.find((x) => x.member === 'Token')?.cfnProperty).toBeNull();
  });

  it('a settled entry with no candidate is an ORPHAN', () => {
    const units = [unit('genName(logicalId)', { CreateThing: 'svc' })];
    const { mappings } = createOperationsFor(units, new Map());
    const { errors } = buildReport({
      units,
      mappings,
      shape: () => SHAPE,
      schema: () => SCHEMA,
      spec: SPEC,
      classification: ROW,
      settled: new Map([['AWS::Svc::Thing CreateThing.Gone', '#1']]),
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
    const { mappings } = createOperationsFor(units, new Map());
    const { errors } = buildReport({
      units,
      mappings,
      shape: () => SHAPE,
      schema: () => SCHEMA,
      spec: SPEC,
      classification: ROW,
      settled: new Map(),
    });
    expect(errors).toEqual([expect.stringMatching(/^STALE evidence for AWS::Svc::Thing CreateThing\.Name/)]);
  });

  it('an SDK-optional member with a documented CloudFormation default is a candidate', () => {
    const { report } = run('genName(logicalId)', ROW);
    expect(report.candidates.map((c) => [c.member, c.cfnDefault])).toEqual([
      ['Mode', 'The default is `fast`.'],
    ]);
  });
});

describe('createOperationsFor verdicts', () => {
  it('finds <Verb><Resource>, plural included', () => {
    const { mappings, errors } = createOperationsFor(
      [unit('', { RunThings: 'svc', DescribeThing: 'svc' })],
      new Map()
    );
    expect(errors).toEqual([]);
    expect(mappings[0]!.operations).toEqual([{ client: 'svc', operation: 'RunThings' }]);
  });

  it('a type with no create operation and no override fails', () => {
    const { errors } = createOperationsFor([unit('', { DescribeThing: 'svc' })], new Map());
    expect(errors).toEqual([expect.stringMatching(/no create operation found/)]);
  });

  it('an override naming an operation the unit does not send fails', () => {
    const { errors } = createOperationsFor(
      [unit('', { MakeThing: 'svc' })],
      new Map([['AWS::Svc::Thing', { operations: ['MakeOtherThing'], reason: 'r' }]])
    );
    expect(errors).toEqual([expect.stringMatching(/no longer sends/)]);
  });

  it('an override the automatic rule makes redundant fails', () => {
    const { errors } = createOperationsFor(
      [unit('', { CreateThing: 'svc' })],
      new Map([['AWS::Svc::Thing', { operations: ['CreateThing'], reason: 'r' }]])
    );
    expect(errors).toEqual([expect.stringMatching(/redundant/)]);
  });

  it('a no-create-call override on a unit that sends one fails', () => {
    const { errors } = createOperationsFor(
      [unit('', { CreateThing: 'svc' })],
      new Map([['AWS::Svc::Thing', { none: 'r' }]])
    );
    expect(errors).toEqual([expect.stringMatching(/says no create call/)]);
  });

  it('an override for a type no provider serves fails', () => {
    const { errors } = createOperationsFor(
      [unit('', { CreateThing: 'svc' })],
      new Map([['AWS::Svc::Other', { none: 'r' }]])
    );
    expect(errors).toEqual([expect.stringMatching(/no SDK provider serves/)]);
  });
});

describe('cfnDocumentedDefault', () => {
  it.each([
    ['The default is false.', 'The default is false.'],
    ['Size. Default: `0` seconds', 'Default: `0` seconds'],
    ['If you do not specify a value, the default is 7.', 'If you do not specify a value, the default is 7.'],
    ['For new services, if a desired count is not specified, a default value of `1` is used.', 'For new services, if a desired count is not specified, a default value of `1` is used.'],
  ])('%j states a default', (doc, sentence) => {
    expect(cfnDocumentedDefault({ documentation: doc })).toBe(sentence);
  });

  it.each([
    'The ID of the default VPC.',
    'You can modify the properties of default attributes.',
    'Must not be default.',
  ])('%j does not', (doc) => {
    expect(DEFAULT_VALUE_PHRASE.test(doc)).toBe(false);
    expect(cfnDocumentedDefault({ documentation: doc })).toBeNull();
  });

  it('a schema defaultValue wins over the documentation', () => {
    expect(cfnDocumentedDefault({ defaultValue: false, documentation: 'The default is true.' })).toBe(
      'defaultValue false'
    );
  });
});
