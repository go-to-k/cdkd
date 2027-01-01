/**
 * go-to-k/cdkd#9250: a producer's in-use export check exempts a consumer of the same run only when
 * the run's ordering edges make it wait for the producer, or its template imports none of the
 * changed exports. Generated over every export spelling x import spelling x declared dependency,
 * driven through the deploy's own builders (`inferCrossStackDepsByStack`, `dependenciesInPool`,
 * `deployRunConsumers`).
 */
import { describe, it, expect } from 'vite-plus/test';
import { inferCrossStackDepsByStack } from '../../../src/analyzer/cross-stack-deps.js';
import {
  dependenciesInPool,
  deployRunConsumers,
  type ClosureStack,
} from '../../../src/cli/commands/deploy/dependency-closure.js';
import type { CloudFormationTemplate } from '../../../src/types/resource.js';

const EXPORT = 'P-QueueArn';
const REGION = 'us-east-1';

type Stack = ClosureStack & { account?: string; nestedTemplates?: Record<string, string> };

const EXPORT_SPELLINGS = {
  literal: { name: EXPORT, parameters: {} },
  subStackName: { name: { 'Fn::Sub': '${AWS::StackName}-QueueArn' }, parameters: {} },
  subParameter: {
    name: { 'Fn::Sub': '${Env}-QueueArn' },
    parameters: { Env: { Type: 'String', Default: 'P' } },
  },
  joinPseudo: {
    name: { 'Fn::Join': ['-', [{ Ref: 'AWS::StackName' }, 'QueueArn']] },
    parameters: {},
  },
  subAccountOfExplicitEnv: { name: { 'Fn::Sub': 'P-QueueArn${AWS::AccountId}' }, parameters: {} },
  unresolvable: {
    name: { 'Fn::Sub': '${Env}-QueueArn' },
    parameters: { Env: { Type: 'String' } },
  },
} as const;

const IMPORT_SPELLINGS = {
  literal: { name: EXPORT as unknown, parameters: {} },
  subParameter: {
    name: { 'Fn::Sub': '${Target}-QueueArn' },
    parameters: { Target: { Type: 'String', Default: 'P' } },
  },
  joinParameter: {
    name: { 'Fn::Join': ['-', [{ Ref: 'Target' }, 'QueueArn']] },
    parameters: { Target: { Type: 'String', Default: 'P' } },
  },
  subNoValue: { name: { 'Fn::Sub': 'P-QueueArn${AWS::NoValue}' }, parameters: {} },
  unresolvable: {
    name: { 'Fn::Sub': '${Target}-QueueArn' },
    parameters: { Target: { Type: 'AWS::SSM::Parameter::Value<String>', Default: '/t' } },
  },
  dropped: undefined,
} as const;

const RESOLVABLE_EXPORTS = new Set(['literal', 'subStackName', 'subParameter', 'joinPseudo']);
const RESOLVABLE_IMPORTS = new Set(['literal', 'subParameter', 'joinParameter']);

function stack(stackName: string, template: object, dependencyIds: string[] = []): Stack {
  return {
    stackName,
    artifactId: stackName,
    region: REGION,
    account: '111122223333',
    dependencyIds,
    template: { Resources: {}, ...template } as unknown as CloudFormationTemplate,
  };
}

function run(stacks: Stack[]) {
  const inferred = inferCrossStackDepsByStack(stacks);
  const view = deployRunConsumers({
    targetStacks: stacks,
    allStacks: stacks,
    inferred,
    leftOut: new Set<Stack>(),
    keyOf: (s) => `${s.stackName}@${REGION}`,
  });
  return {
    view,
    waitsOn: (s: Stack) => dependenciesInPool(s, inferred, stacks, stacks, new Set<Stack>()),
  };
}

function producer(spelling: keyof typeof EXPORT_SPELLINGS): Stack {
  const { name, parameters } = EXPORT_SPELLINGS[spelling];
  return stack('P', {
    Parameters: parameters,
    Resources: { Q: { Type: 'AWS::SQS::Queue' } },
    Outputs: { Arn: { Value: { 'Fn::GetAtt': ['Q', 'Arn'] }, Export: { Name: name } } },
  });
}

function consumer(spelling: keyof typeof IMPORT_SPELLINGS, dependencyIds: string[]): Stack {
  const imported = IMPORT_SPELLINGS[spelling];
  const value = imported === undefined ? { 'Fn::ImportValue': 'Other-Export' } : { 'Fn::ImportValue': imported.name };
  return stack(
    'C',
    {
      Parameters: imported?.parameters ?? {},
      Resources: { S: { Type: 'AWS::SSM::Parameter', Properties: { Type: 'String', Value: value } } },
    },
    dependencyIds
  );
}

const cases = Object.keys(EXPORT_SPELLINGS).flatMap((exp) =>
  Object.keys(IMPORT_SPELLINGS).flatMap((imp) =>
    [false, true].map((declared) => ({
      exp: exp as keyof typeof EXPORT_SPELLINGS,
      imp: imp as keyof typeof IMPORT_SPELLINGS,
      declared,
    }))
  )
);

describe('in-run consumer exemption follows the run ordering (go-to-k/cdkd#9250)', () => {
  it('covers every spelling pair with and without a declared dependency', () => {
    expect(cases.length).toBe(
      Object.keys(EXPORT_SPELLINGS).length * Object.keys(IMPORT_SPELLINGS).length * 2
    );
  });

  it.each(cases)('export $exp, import $imp, declared dependency $declared', ({ exp, imp, declared }) => {
    const p = producer(exp);
    const c = consumer(imp, declared ? ['P'] : []);
    const { view, waitsOn } = run([p, c]);
    const edge = RESOLVABLE_EXPORTS.has(exp) && RESOLVABLE_IMPORTS.has(imp);
    const ordered = declared || edge;
    expect(waitsOn(c).has(p)).toBe(ordered);
    expect(view(p).exempts(`C@${REGION}`, [EXPORT])).toBe(ordered || imp === 'dropped');
    expect(view(p).has(`C@${REGION}`)).toBe(true);
  });

  it('exempts a consumer ordered after the producer only through another stack', () => {
    const p = producer('unresolvable');
    const m = stack('M', {}, ['P']);
    const c = consumer('literal', ['M']);
    const { view } = run([p, m, c]);
    expect(view(p).exempts(`C@${REGION}`, [EXPORT])).toBe(true);
    expect(view(m).exempts(`C@${REGION}`, ['M-Export'])).toBe(true);
  });

  it('never exempts a stack the producer itself waits on, nor one outside the run', () => {
    const c = consumer('literal', []);
    const p = stack('P', {}, ['C']);
    const { view } = run([p, c]);
    expect(view(p).exempts(`C@${REGION}`, [EXPORT])).toBe(false);
    expect(view(p).exempts(`Outside@${REGION}`, [EXPORT])).toBe(false);
    expect(view(p).has(`Outside@${REGION}`)).toBe(false);
  });

  it('treats a consumer with nested stacks as possibly importing any export', () => {
    const p = producer('unresolvable');
    const c = { ...consumer('dropped', []), nestedTemplates: { Child: 'child.template.json' } };
    const { view } = run([p, c]);
    expect(view(p).exempts(`C@${REGION}`, [EXPORT])).toBe(false);
  });
});
