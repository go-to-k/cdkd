import { describe, it, expect } from 'vite-plus/test';
import {
  ccRoutedTypes,
  countL1Declarations,
  parseL1Types,
  parseL2Sites,
  parseRequireBindings,
  parseUnmeasuredBaseline,
  renderUnmeasuredBaseline,
  requiredModule,
  resolveSite,
  schemaNoMutableTypes,
  sdkTypesWithCcRoute,
} from '../../../scripts/cc-update-population.ts';
import {
  POPULATION_FLOORS,
  buildReport,
  findPopulationProblems,
  nextBaselineCeiling,
  reconcileUnmeasuredBaseline,
  type PopulationInput,
} from '../../../scripts/gen-cc-update-measurements.ts';
import type { CcUpdateMeasurement } from '../../../scripts/cc-update-measurements.ts';

// go-to-k/cdkd#7213: the population the measured Cloud Control update table is held to.

// The compiled shapes of aws-cdk-lib `*.generated.js` classes (2.276.0): with
// the RTTI member, without it (`aws-pi`), and a non-AWS vendor (`alexa-ask`).
const GENERATED =
  'class CfnScheduledAction extends cdk().CfnResource{static[JSII_RTTI_SYMBOL_1]={fqn:"aws-cdk-lib.aws_autoscaling.CfnScheduledAction",version:"2.276.0"};static CFN_RESOURCE_TYPE_NAME="AWS::AutoScaling::ScheduledAction";static _fromCloudFormation(){}}' +
  'class CfnPerfReports extends cdk().CfnResource{static CFN_RESOURCE_TYPE_NAME="AWS::PI::PerfReports";}' +
  'class CfnSkill extends cdk().CfnResource{static[JSII_RTTI_SYMBOL_1]={fqn:"aws-cdk-lib.alexa_ask.CfnSkill",version:"2.276.0"};static CFN_RESOURCE_TYPE_NAME="Alexa::ASK::Skill";}';

describe('L1 / L2 parsing (go-to-k/cdkd#7213)', () => {
  it('reads every L1 class shape, keyed by the module the file is in', () => {
    expect([...parseL1Types('aws_x', GENERATED)]).toEqual([
      ['aws_x.CfnScheduledAction', 'AWS::AutoScaling::ScheduledAction'],
      ['aws_x.CfnPerfReports', 'AWS::PI::PerfReports'],
      ['aws_x.CfnSkill', 'Alexa::ASK::Skill'],
    ]);
    expect(countL1Declarations(GENERATED)).toBe(3);
  });

  it('counts a declaration the parse cannot read, so the caller can fail on it', () => {
    const odd = GENERATED + 'class CfnOdd extends cdk().CfnResource{static FOO=1;static CFN_RESOURCE_TYPE_NAME="AWS::Odd::Odd";}';
    expect(parseL1Types('aws_x', odd).size).toBe(3);
    expect(countL1Declarations(odd)).toBe(4);
  });

  it('reads each L2 construction site and each lazy require binding', () => {
    const l2 =
      'autoscaling_generated_1=()=>{var tmp=require("./autoscaling.generated");return tmp},' +
      'serverless=()=>{var tmp=__importStar(require("../../aws-sam"));return tmp};' +
      'resource=new(autoscaling_generated_1()).CfnScheduledAction(this,"Resource",{});' +
      'x=new(serverless()).CfnApplication(this,"A",{})';
    expect(parseL2Sites(l2)).toEqual([
      ['autoscaling_generated_1', 'CfnScheduledAction'],
      ['serverless', 'CfnApplication'],
    ]);
    expect([...parseRequireBindings(l2)]).toEqual([
      ['autoscaling_generated_1', './autoscaling.generated'],
      ['serverless', '../../aws-sam'],
    ]);
  });

  it('resolves a require path to the module directory it loads', () => {
    const file = 'aws-autoscaling/lib/scheduled-action.js';
    expect(requiredModule(file, './autoscaling.generated')).toBe('aws_autoscaling');
    expect(requiredModule(file, '.')).toBe('aws_autoscaling');
    expect(requiredModule(file, '../../aws-sam')).toBe('aws_sam');
    expect(requiredModule('aws-eks/lib/private/x.js', '../../../aws-iam')).toBe('aws_iam');
    expect(requiredModule(file, 'constructs')).toBeUndefined();
  });
});

describe('resolveSite (go-to-k/cdkd#7213)', () => {
  const l1 = new Map([
    ['aws_sam.CfnApplication', 'AWS::Serverless::Application'],
    ['aws_m2.CfnApplication', 'AWS::M2::Application'],
    ['aws_sso.CfnApplication', 'AWS::SSO::Application'],
  ]);

  it('takes the class in the module the symbol requires', () => {
    expect(resolveSite('aws_sam', 'CfnApplication', l1)).toEqual(['AWS::Serverless::Application']);
  });

  it("names nothing for a required module without the class (core's generic CfnResource)", () => {
    expect(resolveSite('core', 'CfnApplication', l1)).toEqual([]);
  });

  it('over-includes every module defining the class for a site with no binding', () => {
    expect(resolveSite(undefined, 'CfnApplication', l1).sort()).toEqual([
      'AWS::M2::Application',
      'AWS::SSO::Application',
      'AWS::Serverless::Application',
    ]);
  });
});

describe('the Cloud Control-routed population (go-to-k/cdkd#8241)', () => {
  it('is every tier-2 type plus every SDK-provider type with a Cloud Control route', () => {
    const coverage = new Map([
      ['AWS::Lambda::Function', { ccRouteUnavailable: false }],
      ['AWS::EC2::Volume', { ccRouteUnavailable: true }],
    ]);
    expect(sdkTypesWithCcRoute(coverage)).toEqual(['AWS::Lambda::Function']);
    const tiers = {
      tier1: ['AWS::Lambda::Function', 'AWS::EC2::Volume'],
      tier2: ['AWS::KinesisVideo::Stream'],
      tier3: ['AWS::AppSync::GraphQLSchema'],
    };
    // A captured type the us-east-1 tiers do not list is region-limited and
    // routed; a captured Tier 3 or non-AWS type is not.
    const captured = ['AWS::DeviceFarm::Project', 'AWS::AppSync::GraphQLSchema', 'Alexa::ASK::Skill'];
    expect(ccRoutedTypes(tiers, captured, sdkTypesWithCcRoute(coverage))).toEqual([
      'AWS::DeviceFarm::Project',
      'AWS::KinesisVideo::Stream',
      'AWS::Lambda::Function',
    ]);
  });

  it('derives no-mutable-property only when every top-level property but Tags is create-only or read-only', () => {
    const top = {
      'AWS::A::OnlyTags': [['Name'], ['Arn'], ['Tags']],
      'AWS::A::Mutable': [['Name'], ['Retention'], ['Tags']],
      'AWS::A::NestedCreateOnly': [['Config']],
      'AWS::A::NoProps': [],
    };
    const createOnly = {
      'AWS::A::OnlyTags': [['Name']],
      'AWS::A::Mutable': [['Name']],
      // A nested create-only member does not make its parent create-only.
      'AWS::A::NestedCreateOnly': [['Config', 'Mode']],
    };
    const readOnly = { 'AWS::A::OnlyTags': [['Arn']] };
    expect(
      schemaNoMutableTypes(
        [...Object.keys(top), 'AWS::A::NotCaptured'],
        top,
        createOnly,
        readOnly
      )
    ).toEqual(['AWS::A::NoProps', 'AWS::A::OnlyTags']);
  });

  it('recognizes AccessPointTags only on an EFS access point and still checks its other properties', () => {
    const accessPoint = 'AWS::EFS::AccessPoint';
    const sibling = 'AWS::EFS::FileSystem';
    const props = { [accessPoint]: [['AccessPointTags']], [sibling]: [['AccessPointTags']] };
    expect(schemaNoMutableTypes([accessPoint, sibling], props, {}, {})).toEqual([accessPoint]);
    expect(
      schemaNoMutableTypes([accessPoint], { [accessPoint]: [['AccessPointTags'], ['Name']] }, {}, {})
    ).toEqual([]);
  });

  it('round-trips the baseline file and refuses a line that is not a type', () => {
    const text = renderUnmeasuredBaseline(['AWS::B::T', 'AWS::A::T', 'AWS::A::T'], 2);
    expect(text.startsWith('# GENERATED')).toBe(true);
    expect(parseUnmeasuredBaseline(text)).toEqual({ ceiling: 2, types: ['AWS::A::T', 'AWS::B::T'] });
    expect(() => parseUnmeasuredBaseline('# Ceiling: 2\nAWS::A::T\nnot a type\n')).toThrow(/line 3/);
    expect(() => parseUnmeasuredBaseline('AWS::A::T\n')).toThrow(/no `# Ceiling: N` line/);
  });
});

const row = (type: string): CcUpdateMeasurement => ({
  type,
  probe: 'p',
  result: 'clean',
  issue: 1,
  measured: '2026-11-29',
});
const big = (n: number, prefix = 'T'): string[] =>
  Array.from({ length: n }, (_, i) => `AWS::Pop::${prefix}${i}`);
const L2 = new Set(big(POPULATION_FLOORS.l2Types, 'L'));
const DERIVED = big(POPULATION_FLOORS.schemaNoMutable, 'D');

describe('findPopulationProblems (go-to-k/cdkd#7213, #8241)', () => {
  // T0 frozen, T1 in the baseline, the rest measured; D* derived from the schema.
  const measuredPart = big(POPULATION_FLOORS.population);
  const population = [...measuredPart, ...DERIVED];
  const rows = measuredPart.slice(2).map(row);
  const base: PopulationInput = {
    l2Types: L2,
    population,
    noSdkProvider: new Set(population),
    schemaNoMutable: DERIVED,
    rows,
    frozen: [measuredPart[0]!],
    ceiling: 1,
    baselineCeiling: 1,
    baseline: [measuredPart[1]!],
  };
  const T0 = measuredPart[0]!;
  const T1 = measuredPart[1]!;

  it('passes when every type is measured, derived, frozen or in the baseline', () => {
    expect(findPopulationProblems(base)).toEqual([]);
  });

  it.each([
    'AWS::AppSync::DomainName',
    'AWS::AppSync::DomainNameApiAssociation',
    'AWS::CertificateManager::Certificate',
    'AWS::EC2::ClientVpnEndpoint',
    'AWS::Glue::Catalog',
    'AWS::ServiceCatalog::PortfolioShare',
    'AWS::ODB::AutonomousDatabaseBackup',
    'AWS::SSO::TrustedTokenIssuer',
  ])('keeps %s separate from measurements and the backlog', (type) => {
    const blocked = { ...row(type), result: 'excluded' as const, measured: '', note: 'Missing prerequisite' };
    const input = { ...base, population: [...population, type], rows: [...rows, blocked] };
    expect(findPopulationProblems(input)).toEqual([]);
    const report = buildReport([blocked], [type]);
    expect(report.population.measured).toBe(0);
    expect(report.summary.excluded).toBe(1);
    for (const result of ['clean', 'refuses'] as const) {
      const undated = { ...blocked, result };
      expect(findPopulationProblems({ ...input, rows: [...rows, undated] })).toContainEqual(
        expect.stringContaining('requires a measurement date')
      );
      expect(buildReport([undated], [type]).population.measured).toBe(0);
    }
    expect(report.summary['not-measured']).toBe(0);
    expect(report.population.notYetMeasured).toEqual([]);
    expect(report.population.unmeasuredBaseline).toBe(0);
    expect(reconcileUnmeasuredBaseline({ ...input, baseline: [type] }).stale).toEqual([type]);
    expect(findPopulationProblems({ ...input, population: [...input.population, 'AWS::New::Type'] })).toEqual([
      expect.stringContaining('AWS::New::Type: routed through Cloud Control, but not measured'),
    ]);
    for (const changed of [
      { rows: [...rows, { ...blocked, measured: '2026-12-01' }] },
      { rows: [...rows, { ...blocked, note: ' ' }] },
      { rows: [...rows, { ...blocked, exemption: 'No probe' }] },
      { rows: [...rows, { ...blocked, type: T1 }] },
      { population },
      { schemaNoMutable: [...DERIVED, type] },
      { frozen: [type], ceiling: 1 },
    ]) {
      expect(findPopulationProblems({ ...input, ...changed })).toContainEqual(
        expect.stringContaining('invalid or stale measurement exclusion')
      );
    }
  });

  it('fails a type with no row, no schema verdict, no frozen entry and no baseline line', () => {
    expect(findPopulationProblems({ ...base, baseline: [] })).toEqual([
      expect.stringContaining(`${T1}: routed through Cloud Control, but not measured`),
    ]);
  });

  it('fails a type a coverage refresh adds (the baseline never takes it)', () => {
    expect(findPopulationProblems({ ...base, population: [...population, 'AWS::New::Type'] })).toEqual([
      expect.stringContaining('AWS::New::Type: routed through Cloud Control, but not measured'),
    ]);
  });

  it('fails an always-Cloud-Control L2 type waiting in the baseline, but lets an SDK-provider one wait', () => {
    const l2Types = new Set([...L2, T1]);
    expect(findPopulationProblems({ ...base, l2Types })).toEqual([
      expect.stringContaining(`${T1}: synthesized by an aws-cdk-lib L2 construct and always routed`),
    ]);
    const noSdkProvider = new Set(population.filter((t) => t !== T1));
    expect(findPopulationProblems({ ...base, l2Types, noSdkProvider })).toEqual([]);
  });

  it('fails a stale baseline line: measured, derived, frozen, repeated or out of the population', () => {
    const baseline = [T1, T1, measuredPart[2]!, DERIVED[0]!, T0, 'AWS::Gone::Type'];
    expect(reconcileUnmeasuredBaseline({ ...base, baseline })).toEqual({
      kept: [T1],
      stale: [T1, measuredPart[2]!, DERIVED[0]!, T0, 'AWS::Gone::Type'],
    });
    const problems = findPopulationProblems({ ...base, baseline, baselineCeiling: baseline.length });
    expect(problems).toHaveLength(5);
    for (const p of problems) expect(p).toContain('stale line in scripts/cc-update-unmeasured-baseline.txt');
  });

  it('fails a frozen entry that has a row, a schema verdict, or left the population', () => {
    const problems = findPopulationProblems({
      ...base,
      rows: [...rows, row(T0)],
      frozen: [T0, DERIVED[0]!, 'AWS::Gone::Type'],
      ceiling: 3,
    });
    expect(problems).toEqual([
      expect.stringContaining(`${T0}: has a measurement row`),
      expect.stringContaining(`${DERIVED[0]!}: its schema leaves nothing to update`),
      expect.stringContaining('AWS::Gone::Type: no longer in the population'),
    ]);
  });

  it('fails a measured update on a type the schema says has nothing to update', () => {
    expect(findPopulationProblems({ ...base, rows: [...rows, row(DERIVED[0]!)] })).toEqual([
      expect.stringContaining(`${DERIVED[0]!}: measured 'clean', but its schema leaves nothing`),
    ]);
    expect(
      findPopulationProblems({
        ...base,
        rows: [...rows, { ...row(DERIVED[0]!), result: 'refuses', exemption: 'e' }],
      })
    ).toEqual([expect.stringContaining(`${DERIVED[0]!}: measured 'refuses', but its schema leaves nothing`)]);
    expect(
      findPopulationProblems({
        ...base,
        rows: [...rows, { ...row(DERIVED[0]!), result: 'no-mutable-property' }],
      })
    ).toEqual([]);
  });

  it('does not count a not-measured row as a measurement', () => {
    const withRow = [...rows, { ...row(T1), result: 'not-measured' as const }];
    expect(findPopulationProblems({ ...base, rows: withRow, baseline: [] })).toEqual([
      expect.stringContaining(`${T1}: routed through Cloud Control, but not measured`),
    ]);
    // ...and it does not make the type's baseline line stale, nor count in the report.
    expect(findPopulationProblems({ ...base, rows: withRow })).toEqual([]);
    expect(buildReport(withRow, population).population.measured).toBe(rows.length);
  });

  it('fails a no-mutable-property row its schema does not back (a mutable property, or no capture)', () => {
    const T2 = measuredPart[2]!;
    const noMut = (extra: Partial<CcUpdateMeasurement>): CcUpdateMeasurement[] => [
      ...rows.filter((r) => r.type !== T2),
      { ...row(T2), result: 'no-mutable-property', ...extra },
    ];
    expect(findPopulationProblems({ ...base, rows: noMut({}) })).toEqual([
      expect.stringContaining(`${T2}: recorded 'no-mutable-property', but its schema`),
    ]);
    expect(findPopulationProblems({ ...base, rows: noMut({ noUpdateHandler: true }) })).toEqual([]);
    // A row on a type that left the population is not this check's business.
    expect(
      findPopulationProblems({ ...base, population: population.filter((t) => t !== T2), rows: noMut({}) })
    ).toEqual([]);
    // A row the schema backs passes.
    expect(findPopulationProblems({ ...base, schemaNoMutable: [...DERIVED, T2], rows: noMut({}) })).toEqual([]);
  });

  it('lowers the ceiling with every dropped line and never raises it', () => {
    expect(nextBaselineCeiling(1273, 1270, 3)).toBe(1270);
    // A refresh that left the file below its ceiling: no room stays behind.
    expect(nextBaselineCeiling(1273, 1269, 1)).toBe(1269);
    // A type measured while another is hand-added: the swap leaves one too many.
    expect(nextBaselineCeiling(1273, 1273, 1)).toBe(1272);
    // A hand-added line: the writer keeps the ceiling, so the check fails.
    expect(nextBaselineCeiling(1273, 1274, 0)).toBe(1273);
  });

  it('fails a baseline above its ceiling, but not one a refresh shrank below it', () => {
    expect(findPopulationProblems({ ...base, baselineCeiling: 0 })).toEqual([
      expect.stringContaining('above its ceiling 0'),
    ]);
    expect(findPopulationProblems({ ...base, baselineCeiling: 2 })).toEqual([]);
  });

  it('fails a frozen length other than the ceiling, in either direction', () => {
    for (const ceiling of [0, 2]) {
      expect(findPopulationProblems({ ...base, ceiling })).toEqual([
        expect.stringContaining('the list only shrinks'),
      ]);
    }
  });

  it('fails a population read below its floors (a parser or capture that stopped matching)', () => {
    expect(
      findPopulationProblems({
        ...base,
        l2Types: new Set(),
        population: [],
        schemaNoMutable: [],
        frozen: [],
        ceiling: 0,
        baseline: [],
      })
    ).toEqual([
      expect.stringContaining('L2-synthesized types, below the floor'),
      expect.stringContaining('Cloud Control-routed types, below the floor'),
      expect.stringContaining('no mutable property read from the registry captures, below the floor'),
    ]);
  });

  it('fails a generated file whose declarations the L1 parse did not all read', () => {
    expect(findPopulationProblems({ ...base, unparsedL1Files: ['aws-x/lib/x.generated.js'] })).toEqual([
      expect.stringContaining('aws-cdk-lib/aws-x/lib/x.generated.js declares a resource type'),
    ]);
  });

  it('reports the population, its measured part, the schema verdicts, the frozen list and the baseline', () => {
    const report = buildReport(rows, population, [T0], DERIVED, [T1]);
    expect(report.population).toEqual({
      types: population.length,
      measured: rows.length,
      schemaNoMutable: [...DERIVED].sort(),
      notYetMeasured: [T0],
      unmeasuredBaseline: 1,
    });
  });
});
