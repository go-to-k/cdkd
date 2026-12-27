/**
 * Each route that evaluates a template's Conditions reads a Number parameter as the text it was
 * given (go-to-k/cdkd#9253): deploy, its earlier-run re-evaluation, diff, import and scrub. The
 * verdicts are read off the real resolver's `evaluateConditions`.
 */
import { afterEach, describe, expect, it, vi } from 'vite-plus/test';

vi.mock('../../../src/utils/logger.js', () => {
  const fns = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), setLevel: vi.fn() };
  return { getLogger: () => ({ ...fns, child: () => fns }) };
});

vi.mock('@aws-sdk/client-sts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@aws-sdk/client-sts')>();
  return {
    ...actual,
    STSClient: vi.fn(() => ({
      send: vi.fn().mockResolvedValue({ Account: '123456789012', Arn: 'arn:aws:iam::1:user/t' }),
      destroy: vi.fn(),
    })),
  };
});

vi.mock('@aws-sdk/client-cloudformation', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@aws-sdk/client-cloudformation')>();
  return {
    ...actual,
    CloudFormationClient: vi.fn(() => ({
      send: async () => {
        throw Object.assign(new Error('not in this test'), { name: 'TypeNotFoundException' });
      },
    })),
  };
});

import { IntrinsicFunctionResolver } from '../../../src/deployment/intrinsic-function-resolver.js';
import { evaluateDeployConditions } from '../../../src/deployment/deploy-engine/deploy-flow/conditions.js';
import { computeStackDiff } from '../../../src/cli/commands/diff-recursive.js';
import { DiffCalculator } from '../../../src/analyzer/diff-calculator.js';
import { resolveImportedProperties } from '../../../src/cli/commands/import/resolve-properties.js';
import { scrubStack } from '../../../src/cli/commands/scrub.js';
import type { CloudFormationTemplate } from '../../../src/types/resource.js';
import type { StackState } from '../../../src/types/state.js';
import type { S3StateBackend } from '../../../src/state/s3-state-backend.js';
import { DeployEngine } from '../../../src/deployment/deploy-engine.js';
import {
  earlierOptionsOf,
  earlierRunOf,
  passEarlierValues,
} from '../../../src/deployment/deploy-engine/earlier-run.js';

const EXPECTED = { Spelled: true, Canonical: false, Literal: true, Indexed: true };

function template(numberDefault?: string): CloudFormationTemplate {
  return {
    Parameters: {
      N: { Type: 'Number', ...(numberDefault && { Default: numberDefault }) },
      // An index's map key reads a Default `01` as its text (#9402): `1` would pick 'a'.
      Pad: { Type: 'Number', Default: '01' },
    },
    Conditions: {
      Spelled: { 'Fn::Equals': [{ Ref: 'N' }, '1.50'] },
      Canonical: { 'Fn::Equals': [{ Ref: 'N' }, '1.5'] },
      Literal: { 'Fn::Equals': [{ 'Fn::Select': [0, [{ Ref: 'N' }]] }, '1.50'] },
      Indexed: {
        'Fn::Equals': [{ 'Fn::Select': [{ 'Fn::FindInMap': ['Idx', { Ref: 'Pad' }, 'I'] }, ['a', 'b']] }, 'b'],
      },
    },
    Mappings: { Idx: { '01': { I: '1' }, '1': { I: '0' } } },
    Resources: {
      P: {
        Type: 'AWS::SSM::Parameter',
        Condition: 'Spelled',
        Properties: { Type: 'String', Value: { Ref: 'N' } },
      },
    },
  } as unknown as CloudFormationTemplate;
}

function state(stackName: string, resources: StackState['resources'] = {}): StackState {
  return { stackName, region: 'us-east-1', version: 16, lastModified: 0, outputs: {}, resources };
}

function spyVerdicts(): void {
  vi.spyOn(IntrinsicFunctionResolver.prototype, 'evaluateConditions');
}

/** Every verdict the route computed, in call order. */
function evaluated(): Promise<Array<Record<string, boolean>>> {
  const spy = vi.mocked(IntrinsicFunctionResolver.prototype.evaluateConditions);
  return Promise.all(spy.mock.results.map((r) => r.value as Promise<Record<string, boolean>>));
}

const pick = (verdicts: Record<string, boolean>): Record<string, boolean> => ({
  Spelled: verdicts['Spelled']!,
  Canonical: verdicts['Canonical']!,
  Literal: verdicts['Literal']!,
  Indexed: verdicts['Indexed']!,
});

function fakeEngine(parameters: Record<string, string>): DeployEngine {
  const engine = {
    options: { parameters },
    resolver: new IntrinsicFunctionResolver('us-east-1'),
    secretsRun: { perResourceSecrets: new Map() },
    logger: { debug: vi.fn() },
  } as unknown as DeployEngine & Record<string, unknown>;
  engine.resolverContextDeps = () =>
    ({
      options: engine.options,
      stateBackend: undefined,
      exportIndexStore: undefined,
      resolver: engine.resolver,
      secretsRun: () => engine.secretsRun,
      noEchoRun: () => ({ heldReferences: { own: new Map() } }),
      healBaseline: () => ({}),
      attributeHealer: () => ({}),
      recordedImports: () => [],
      recordedOutputReads: () => [],
      runProducerRegionEvidence: () => undefined,
      runStackIdTail: () => undefined,
      runResolvedStackName: () => undefined,
      signalReceiverStackId: () => undefined,
    }) as never;
  return engine;
}

describe('every Conditions route reads a Number parameter as its given text (#9253)', () => {
  afterEach(() => vi.restoreAllMocks());

  it('deploy', async () => {
    const engine = fakeEngine({ N: '1.50' });
    const t = template();
    const parameterValues = await engine.resolver.resolveParameters(t, { N: '1.50' });
    expect(parameterValues['N']).toBe(1.5);
    const { conditions } = await evaluateDeployConditions(engine, {
      stackName: 'S',
      template: t,
      currentState: state('S'),
      parameterValues,
    });
    expect(pick(conditions)).toEqual(EXPECTED);
  });

  it('deploy: a Number given 007 is joined as its text, a NoEcho one too, and is no redaction needle', async () => {
    const engine = fakeEngine({ P: '007', S: '007' });
    const t = {
      Parameters: { P: { Type: 'Number' }, S: { Type: 'Number', NoEcho: true } },
      Conditions: {
        Joined: { 'Fn::Equals': [{ 'Fn::Join': ['', ['a', { Ref: 'P' }]] }, 'a007'] },
        Secret: { 'Fn::Equals': [{ 'Fn::Join': ['', ['a', { Ref: 'S' }]] }, 'a007'] },
      },
      Resources: {},
    } as unknown as CloudFormationTemplate;
    const { conditions } = await evaluateDeployConditions(engine, {
      stackName: 'S',
      template: t,
      currentState: state('S'),
      parameterValues: await engine.resolver.resolveParameters(t, { P: '007', S: '007' }),
    });
    expect(conditions['Joined']).toBe(true);
    expect(conditions['Secret']).toBe(true);
    const bag = engine.secretsRun.conditionsPassSecrets!;
    expect([...bag.keys()].filter((plaintext) => plaintext.includes('7'))).toEqual([]);
  });

  const nestedTemplate = {
    Parameters: { P: { Type: 'Number' } },
    Conditions: { Given: { 'Fn::Equals': [{ 'Fn::Join': ['', ['a', { Ref: 'P' }]] }, 'a007'] } },
    Resources: {},
  } as unknown as CloudFormationTemplate;

  it('diff of a nested child compares the text of a Number its parent passed', async () => {
    spyVerdicts();
    const backend = { getState: async () => null } as unknown as S3StateBackend;
    const name = 'MyStack~Child';
    await computeStackDiff(state(name), nestedTemplate, 'us-east-1', name, backend, new DiffCalculator(), {
      parameters: { P: '007' },
    });
    const all = await evaluated();
    expect(all.length).toBeGreaterThan(0);
    for (const verdicts of all) expect(verdicts['Given']).toBe(true);
  });

  it('deploy of a nested child compares the text of a Number its parent passed', async () => {
    const engine = fakeEngine({ P: '007' });
    const { conditions } = await evaluateDeployConditions(engine, {
      stackName: 'MyStack~Child',
      template: nestedTemplate,
      currentState: state('MyStack~Child'),
      parameterValues: await engine.resolver.resolveParameters(nestedTemplate, { P: '007' }),
    });
    expect(conditions['Given']).toBe(true);
  });

  it("deploy's earlier run, which binds what the earlier cdkd was given", async () => {
    const engine = new DeployEngine(
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      { dryRun: false, parameters: { N: '2' }, earlier: { parameters: { N: '1.50' } } } as never,
      'us-east-1'
    );
    const t = template();
    const run = await earlierRunOf(engine, {
      stackName: 'S',
      template: t,
      currentState: state('S'),
      parameterValues: await engine.resolver.resolveParameters(t, { N: '2' }),
      conditions: { Spelled: false, Canonical: false, Literal: false },
    });
    expect(pick(run!.conditions)).toEqual(EXPECTED);
  });

  it("deploy's earlier run hands a nested stack the Number text, as the deploy does", async () => {
    const engine = new DeployEngine(
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      { dryRun: false, parameters: { N: '2' }, earlier: { parameters: { N: '1.50' } } } as never,
      'us-east-1'
    );
    const t = template();
    engine.earlier = await earlierRunOf(engine, {
      stackName: 'S',
      template: t,
      currentState: state('S'),
      parameterValues: await engine.resolver.resolveParameters(t, { N: '2' }),
      conditions: {},
    });
    const bag = {};
    await passEarlierValues(engine, bag, { Parameters: { ChildN: { Ref: 'N' } } }, {}, 'S');
    expect(earlierOptionsOf(bag)?.parameters).toEqual({ ChildN: '1.50' });
  });

  const noEchoTemplate = {
    Parameters: { S: { Type: 'Number', NoEcho: true } },
    Conditions: { Given: { 'Fn::Equals': [{ 'Fn::Join': ['', ['a', { Ref: 'S' }]] }, 'a007'] } },
    Resources: {},
  } as unknown as CloudFormationTemplate;

  it('diff of a top-level stack compares the text of a NoEcho Number', async () => {
    spyVerdicts();
    const backend = { getState: async () => null } as unknown as S3StateBackend;
    await computeStackDiff(state('S'), noEchoTemplate, 'us-east-1', 'S', backend, new DiffCalculator(), {
      parameters: { S: '007' },
    });
    const all = await evaluated();
    expect(all.length).toBeGreaterThan(0);
    for (const verdicts of all) expect(verdicts['Given']).toBe(true);
  });

  it("deploy's earlier run compares the text a NoEcho Number was given then", async () => {
    const engine = new DeployEngine(
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      { dryRun: false, parameters: { S: '8' }, earlier: { parameters: { S: '007' } } } as never,
      'us-east-1'
    );
    const run = await earlierRunOf(engine, {
      stackName: 'S',
      template: noEchoTemplate,
      currentState: state('S'),
      parameterValues: await engine.resolver.resolveParameters(noEchoTemplate, { S: '8' }),
      conditions: { Given: false },
    });
    expect(run!.conditions['Given']).toBe(true);
  });

  it('diff', async () => {
    spyVerdicts();
    const backend = { getState: async () => null } as unknown as S3StateBackend;
    await computeStackDiff(state('S'), template(), 'us-east-1', 'S', backend, new DiffCalculator(), {
      parameters: { N: '1.50' },
    });
    const all = await evaluated();
    expect(all.length).toBeGreaterThan(0);
    for (const verdicts of all) expect(pick(verdicts)).toEqual(EXPECTED);
  });

  it('import, which binds the Default', async () => {
    spyVerdicts();
    const imported = state('S', {
      P: {
        physicalId: 'p',
        resourceType: 'AWS::SSM::Parameter',
        properties: {},
        attributes: {},
        dependencies: [],
      },
    });
    const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() } as never;
    await resolveImportedProperties(
      imported,
      template('1.50'),
      'us-east-1',
      { getState: async () => null } as unknown as S3StateBackend,
      logger
    );
    const all = await evaluated();
    expect(all).toHaveLength(1);
    expect(pick(all[0]!)).toEqual(EXPECTED);
  });

  it('scrub of a nested child, which binds what the parent passed', async () => {
    spyVerdicts();
    const child = state('MyStack~Child', {
      P: {
        physicalId: 'p',
        resourceType: 'AWS::SSM::Parameter',
        properties: { Type: 'String', Value: '1.5' },
        attributes: {},
        dependencies: [],
      },
    });
    await scrubStack(
      { stackName: 'MyStack~Child', template: template() } as never,
      'us-east-1',
      {
        getState: vi.fn().mockResolvedValue({ state: child, etag: 'etag-1' }),
        saveState: vi.fn().mockResolvedValue('etag-2'),
        purgeNoncurrentVersions: vi.fn().mockResolvedValue(undefined),
        listStacks: vi.fn().mockResolvedValue([]),
      } as never,
      {
        acquireLockWithRetry: vi.fn().mockResolvedValue(undefined),
        listRetiringExports: vi.fn(async () => undefined),
        releaseLock: vi.fn().mockResolvedValue(undefined),
      } as never,
      {
        dryRun: true,
        logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
        nestedChild: {
          logicalId: 'Child',
          stackName: 'MyStack~Child',
          input: { parameters: { N: '1.50' }, inheritedSecrets: new Map() },
        },
      } as never
    );
    const all = await evaluated();
    expect(all).toHaveLength(1);
    expect(pick(all[0]!)).toEqual(EXPECTED);
  });
});
