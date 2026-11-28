import { describe, it, expect } from 'vite-plus/test';
import {
  ccUpdatePopulation,
  parseL1Types,
  parseL2Sites,
  resolveSite,
} from '../../../scripts/cc-update-population.ts';
import {
  POPULATION_FLOORS,
  buildReport,
  findPopulationProblems,
} from '../../../scripts/gen-cc-update-measurements.ts';
import type { CcUpdateMeasurement } from '../../../scripts/cc-update-measurements.ts';

// go-to-k/cdkd#7213: the population the measured Cloud Control update table is held to.

// The compiled shape of an aws-cdk-lib `*.generated.js` class (2.276.0).
const GENERATED =
  'class CfnScheduledAction extends cdk().CfnResource{static[JSII_RTTI_SYMBOL_1]={fqn:"aws-cdk-lib.aws_autoscaling.CfnScheduledAction",version:"2.276.0"};static CFN_RESOURCE_TYPE_NAME="AWS::AutoScaling::ScheduledAction";static _fromCloudFormation(){}}' +
  'class CfnPolicy extends cdk().CfnResource{static[JSII_RTTI_SYMBOL_1]={fqn:"aws-cdk-lib.aws_autoscaling.CfnPolicy",version:"2.276.0"};static CFN_RESOURCE_TYPE_NAME="AWS::AutoScaling::Policy";}';

describe('parseL1Types / parseL2Sites (go-to-k/cdkd#7213)', () => {
  it('reads each L1 class with its CloudFormation type', () => {
    expect([...parseL1Types(GENERATED)]).toEqual([
      ['aws_autoscaling.CfnScheduledAction', 'AWS::AutoScaling::ScheduledAction'],
      ['aws_autoscaling.CfnPolicy', 'AWS::AutoScaling::Policy'],
    ]);
  });

  it('reads each L2 construction site', () => {
    const l2 =
      'resource=new(autoscaling_generated_1()).CfnScheduledAction(this,"Resource",{});' +
      'x=new(aws_iam_1()).CfnPolicy(this,"P",{});y=new(iam()).CfnRole(scope,"R")';
    expect(parseL2Sites(l2)).toEqual([
      ['autoscaling_generated_1', 'CfnScheduledAction'],
      ['aws_iam_1', 'CfnPolicy'],
      ['iam', 'CfnRole'],
    ]);
  });
});

describe('resolveSite (go-to-k/cdkd#7213)', () => {
  const l1 = new Map([
    ['aws_autoscaling.CfnPolicy', 'AWS::AutoScaling::Policy'],
    ['aws_iam.CfnPolicy', 'AWS::IAM::Policy'],
    ['aws_iot.CfnPolicy', 'AWS::IoT::Policy'],
    ['aws_iam.CfnRole', 'AWS::IAM::Role'],
  ]);

  it("takes the site's own module through a generated-module symbol", () => {
    expect(resolveSite('aws_autoscaling', 'autoscaling_generated_1', 'CfnPolicy', l1)).toEqual([
      'AWS::AutoScaling::Policy',
    ]);
  });

  it('takes the module an aws_<m>_1 or bare service symbol names', () => {
    expect(resolveSite('aws_lambda', 'aws_iam_1', 'CfnPolicy', l1)).toEqual(['AWS::IAM::Policy']);
    expect(resolveSite('aws_lambda', 'iot', 'CfnPolicy', l1)).toEqual(['AWS::IoT::Policy']);
  });

  it('over-includes every module defining the class when the symbol names none', () => {
    expect(resolveSite('aws_lambda', 'helpers_1', 'CfnPolicy', l1).sort()).toEqual([
      'AWS::AutoScaling::Policy',
      'AWS::IAM::Policy',
      'AWS::IoT::Policy',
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

  it('reports the population, its measured part and the frozen list', () => {
    const report = buildReport(rows, population, [population[0]!]);
    expect(report.population).toEqual({
      types: population.length,
      measured: population.length - 1,
      notYetMeasured: [population[0]!],
    });
  });
});
