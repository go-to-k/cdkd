import { describe, it, expect } from 'vite-plus/test';
import {
  ccUpdatePopulation,
  countL1Declarations,
  parseL1Types,
  parseL2Sites,
  parseRequireBindings,
  requiredModule,
  resolveSite,
} from '../../../scripts/cc-update-population.ts';
import {
  POPULATION_FLOORS,
  buildReport,
  findPopulationProblems,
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

  it('keeps only Cloud Control-routed types in the population', () => {
    expect(
      ccUpdatePopulation(new Set(['AWS::IAM::Role', 'AWS::AutoScaling::ScheduledAction']), [
        'AWS::AutoScaling::ScheduledAction',
      ])
    ).toEqual(['AWS::AutoScaling::ScheduledAction']);
  });
});

const row = (type: string): CcUpdateMeasurement => ({
  type,
  probe: 'p',
  result: 'clean',
  issue: 1,
  measured: '2026-11-29',
});
const L2 = POPULATION_FLOORS.l2Types;
const big = (n: number): string[] => Array.from({ length: n }, (_, i) => `AWS::Pop::T${i}`);

describe('findPopulationProblems (go-to-k/cdkd#7213)', () => {
  const population = big(POPULATION_FLOORS.population);
  const rows = population.slice(1).map(row);

  it('passes when every population type is measured or frozen and the ceiling matches', () => {
    expect(findPopulationProblems(L2, population, rows, [population[0]!], 1)).toEqual([]);
  });

  it('fails an unmeasured type that is not frozen', () => {
    expect(findPopulationProblems(L2, population, rows, [], 0)).toEqual([
      expect.stringContaining(`${population[0]!}: synthesized by an aws-cdk-lib L2 construct`),
    ]);
  });

  it('fails a frozen entry that has a row, or left the population', () => {
    const problems = findPopulationProblems(
      L2,
      population,
      population.map(row),
      [population[0]!, 'AWS::Gone::Type'],
      2
    );
    expect(problems).toEqual([
      expect.stringContaining(`${population[0]!}: has a measurement row`),
      expect.stringContaining('AWS::Gone::Type: no longer in the population'),
    ]);
  });

  it('fails a frozen length other than the ceiling, in either direction', () => {
    for (const ceiling of [0, 2]) {
      expect(findPopulationProblems(L2, population, rows, [population[0]!], ceiling)).toEqual([
        expect.stringContaining('the list only shrinks'),
      ]);
    }
  });

  it('fails a population read below its floors (a parser that stopped matching)', () => {
    expect(findPopulationProblems(0, [], [], [], 0)).toEqual([
      expect.stringContaining('below the floor'),
      expect.stringContaining('below the floor'),
    ]);
  });

  it('fails a generated file whose declarations the L1 parse did not all read', () => {
    expect(
      findPopulationProblems(L2, population, rows, [population[0]!], 1, ['aws-x/lib/x.generated.js'])
    ).toEqual([expect.stringContaining('aws-cdk-lib/aws-x/lib/x.generated.js declares a resource type')]);
  });

  it('reports the population, its measured part and the frozen list', () => {
    const report = buildReport(rows, population, [population[0]!]);
    expect(report.population).toEqual({
      types: population.length,
      measured: population.length - 1,
      notYetMeasured: [population[0]!],
    });
  });
});
