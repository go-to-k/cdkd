import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vite-plus/test';
import { rollbackJournalFake } from '../_rollback-journal-fake.js';

const warns = vi.hoisted(() => [] as string[]);
vi.mock('../../../src/utils/logger.js', () => {
  const fns = {
    setLevel: vi.fn(),
    debug: vi.fn(),
    info: vi.fn(),
    warn: (m: unknown): void => void warns.push(String(m)),
    error: vi.fn(),
    child: () => fns,
  };
  return { getLogger: () => fns };
});
vi.mock('../../../src/utils/aws-clients.js', async (importOriginal) =>
  (await import('../deployment/_inert-cloudformation-client.js')).withInertCloudFormationClient(
    importOriginal
  )
);
vi.mock('@aws-sdk/client-sts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@aws-sdk/client-sts')>()),
  STSClient: class {
    send = async () => ({ Account: '123456789012', Arn: 'arn:aws:iam::123456789012:u' });
    destroy(): void {}
  },
}));

import {
  otherStacksMayWriteSsm,
  templatesMayWriteSsm,
} from '../../../src/cli/commands/diff-recursive/run-written-ssm.js';
import { DiffCalculator } from '../../../src/analyzer/diff-calculator.js';
import { DagBuilder } from '../../../src/analyzer/dag-builder.js';
import { buildDiffTree, computeStackDiff } from '../../../src/cli/commands/diff-recursive.js';
import type { ComputeStackDiffOptions } from '../../../src/cli/commands/diff-recursive/types.js';
import {
  conditionFingerprint,
  conditionInputsFrom,
} from '../../../src/deployment/condition-verdicts.js';
import { DeployEngine } from '../../../src/deployment/deploy-engine.js';
import type { BindingCheckId } from '../../../src/deployment/deploy-engine/deploy-flow/binding-checks.js';
import { IntrinsicFunctionResolver } from '../../../src/deployment/intrinsic-function-resolver.js';
import { ProviderRegistry } from '../../../src/provisioning/provider-registry.js';
import { registerAllProviders } from '../../../src/provisioning/register-providers.js';
import * as providerClasses from '../../../src/provisioning/provider-classes.js';
import type { S3StateBackend } from '../../../src/state/s3-state-backend.js';
import type { CloudFormationTemplate } from '../../../src/types/resource.js';
import type { StackState } from '../../../src/types/state.js';

/**
 * go-to-k/cdkd#8903: `cdkd diff` previews every refusal the deploy makes of a
 * TEMPLATE between loading the state and its pre-flight, plus the graph's. Each case runs the real
 * `DeployEngine.deploy` and the real `computeStackDiff` over one template.
 */
const topic = (properties: Record<string, unknown> = {}, extra: Record<string, unknown> = {}) => ({
  Type: 'AWS::SNS::Topic',
  Properties: properties,
  ...extra,
});
const equals = (a: unknown, b: unknown) => ({ 'Fn::Equals': [a, b] });
const SSM = 'AWS::SSM::Parameter::Value<String>';

type RefusalId = BindingCheckId | 'parameter-binding' | 'condition-select' | 'dependency-cycle';

const REFUSED: Record<RefusalId, Record<string, unknown>[]> = {
  'parameter-binding': [
    {
      Parameters: { P: { Type: SSM, Default: '/gone' } },
      Resources: { T: topic({ DisplayName: { Ref: 'P' } }) },
    },
    {
      Parameters: { P: { Type: SSM, Default: '/gone' } },
      Resources: { T: topic() },
      Outputs: { O: { Value: { Ref: 'P' } } },
    },
    { Parameters: { P: { Type: 'String' } }, Resources: { T: topic() } },
    {
      Parameters: { P: { Type: SSM, Default: '/secure' } },
      Resources: { T: topic({ DisplayName: { Ref: 'P' } }) },
    },
  ],
  'no-value-outputs': [
    {
      Conditions: { C: equals('a', 'b') },
      Resources: { T: topic() },
      Outputs: { O: { Value: { 'Fn::If': ['C', 'x', { Ref: 'AWS::NoValue' }] } } },
    },
    {
      Conditions: { C: equals('AWS::StackId', 'AWS::StackId') },
      Resources: { T: topic() },
      Outputs: { O: { Value: { 'Fn::If': ['C', { Ref: 'AWS::NoValue' }, 'x'] } } },
    },
    {
      Conditions: { C: equals('${AWS::StackId}', '${AWS::StackId}') },
      Resources: { T: topic() },
      Outputs: { O: { Value: { 'Fn::If': ['C', { Ref: 'AWS::NoValue' }, 'x'] } } },
    },
  ],
  'parameter-constraints': [
    {
      Parameters: { P: { Type: 'Number', Default: 0, MinValue: 1 } },
      Resources: { T: topic() },
    },
    {
      Parameters: { P: { Type: 'String', Default: 'x', AllowedValues: ['a', 'b'] } },
      Resources: { T: topic({ DisplayName: { Ref: 'P' } }) },
    },
    {
      Parameters: { P: { Type: SSM, Default: 'bad', AllowedPattern: '/.*' } },
      Resources: { T: topic() },
    },
    {
      Parameters: { P: { Type: 'Number', Default: 'abc' } },
      Resources: { T: topic({ DisplayName: { 'Fn::Sub': '${P}' } }) },
    },
    {
      Parameters: { P: { Type: 'List<Number>', Default: '1,' } },
      Resources: { T: topic() },
    },
    {
      Parameters: { P: { Type: 'String', Default: 'a', MinValue: 1 } },
      Resources: { T: topic() },
    },
  ],
  'template-rules': [
    {
      Parameters: { P: { Type: 'String', Default: 'x' } },
      Rules: { R: { Assertions: [{ Assert: equals({ Ref: 'P' }, 'y'), AssertDescription: 'no' }] } },
      Resources: { T: topic() },
    },
    {
      Rules: { R: { Assertions: [{ Assert: equals({ Ref: 'AWS::Region' }, 'eu-west-1') }] } },
      Resources: { T: topic() },
    },
    {
      Rules: {
        R: { Assertions: [{ Assert: { 'Fn::Contains': [{ Ref: 'AWS::NotificationARNs' }, 'x'] } }] },
      },
      Resources: { T: topic() },
    },
  ],
  'condition-select': [
    {
      Conditions: {
        C: equals({ 'Fn::Select': [1, { 'Fn::Split': [',', 'only'] }] }, 'x'),
      },
      Resources: { T: topic({}, { Condition: 'C' }) },
    },
  ],
  'dependency-cycle': [
    {
      Resources: {
        A: topic({ DisplayName: { Ref: 'B' } }),
        B: topic({ DisplayName: { Ref: 'A' } }),
      },
    },
  ],
};

const ACCEPTED: Record<string, Record<string, unknown>> = {
  'a present SSM parameter': {
    Parameters: { P: { Type: SSM, Default: '/here' } },
    Resources: { T: topic({ DisplayName: { Ref: 'P' } }) },
  },
  'an unreferenced missing SSM parameter': {
    Parameters: { P: { Type: SSM, Default: '/gone' } },
    Resources: { T: topic() },
  },
  'a NoValue output its own condition suppresses': {
    Conditions: { C: equals('a', 'b') },
    Resources: { T: topic() },
    Outputs: { O: { Condition: 'C', Value: { 'Fn::If': ['C', 'x', { Ref: 'AWS::NoValue' }] } } },
  },
  'a holding rule and constraint': {
    Parameters: { P: { Type: 'Number', Default: 5, MinValue: 1 } },
    Rules: { R: { Assertions: [{ Assert: equals({ Ref: 'AWS::Region' }, 'us-east-1') }] } },
    Resources: { T: topic() },
  },
  'an output a first deploy decides by its own stack id': {
    Conditions: {
      C: equals(
        { 'Fn::Select': [2, { 'Fn::Split': ['/', { Ref: 'AWS::StackId' }] }] },
        'cdkd'
      ),
      D: equals({ 'Fn::Sub': '${AWS::StackId}' }, 'arn'),
    },
    Resources: { T: topic() },
    Outputs: { O: { Value: { 'Fn::If': ['C', { Ref: 'AWS::NoValue' }, 'ok'] } } },
  },
  'a reference to a row a false condition prunes': {
    Conditions: { C: equals('a', 'b') },
    Resources: {
      X: topic({}, { Condition: 'C' }),
      T: topic({ DisplayName: { 'Fn::If': ['C', { Ref: 'X' }, 'n'] } }),
    },
  },
  'a cycle a false condition prunes': {
    Conditions: { C: equals('a', 'b') },
    Resources: {
      A: topic({ DisplayName: { Ref: 'B' } }, { Condition: 'C' }),
      B: topic({ DisplayName: { Ref: 'A' } }, { Condition: 'C' }),
    },
  },
};

const registry = new ProviderRegistry();
registerAllProviders(registry, providerClasses);

const backend = {
  getState: async () => null,
  ...rollbackJournalFake({ loadRollbackJournal: async () => null }),
  peekStackInstanceSibling: async () => null,
  saveState: vi.fn(),
} as unknown as S3StateBackend;
const emptyState = (): StackState => ({
  stackName: 'S',
  region: 'us-east-1',
  version: 16,
  lastModified: 0,
  outputs: {},
  resources: {},
});

async function deployRefusal(
  template: CloudFormationTemplate,
  parameters?: Record<string, string>
): Promise<string | undefined> {
  const engine = new DeployEngine(
    backend as never,
    {
      acquireLockWithRetry: vi.fn(async () => undefined),
      listRetiringExports: vi.fn(async () => undefined),
      releaseLock: vi.fn(async () => undefined),
    } as never,
    new DagBuilder({ relaxCdkVpcDefensiveDeps: true }),
    new DiffCalculator(),
    registry,
    { dryRun: true, ...(parameters && { parameters }) },
    'us-east-1'
  );
  return engine.deploy('S', structuredClone(template)).then(
    () => undefined,
    (error: unknown) => (error as Error).message
  );
}

const diff = (template: CloudFormationTemplate, options: ComputeStackDiffOptions = {}) =>
  computeStackDiff(
    emptyState(),
    structuredClone(template),
    'us-east-1',
    'S',
    backend,
    new DiffCalculator(),
    { preflight: { registry }, ...options }
  );

const as = (template: Record<string, unknown>) => template as unknown as CloudFormationTemplate;
const failWith = (name: string, message: string) =>
  Object.assign(new Error(message), {
    name,
    $fault: 'client',
    $metadata: { httpStatusCode: 400 },
  });
const REFUSES = /\b(?:refuse|assert|ensure|require)\w*\(|\bthrow\b/;
let ssmFailure: () => Error;

beforeEach(() => {
  warns.length = 0;
  ssmFailure = () => failWith('ParameterNotFound', 'UnknownError');
  vi.spyOn(IntrinsicFunctionResolver.prototype, 'resolveSSMParameter').mockImplementation(
    async (path: string) => {
      if (path === '/gone') throw ssmFailure();
      return { value: 'value', type: path === '/secure' ? 'SecureString' : 'String' };
    }
  );
});

describe('cdkd diff blocks on what cdkd deploy refuses before its pre-flight (#8903)', () => {
  for (const [id, templates] of Object.entries(REFUSED)) {
    templates.forEach((template, index) => {
      it(`${id} #${index}: both refuse, in the same words`, async () => {
        const refusal = await deployRefusal(as(template));
        expect(refusal).toBeDefined();
        const { blocking } = await diff(as(template));
        expect(blocking).toContain(refusal);
      });
    });
  }

  for (const [name, template] of Object.entries(ACCEPTED)) {
    it(`accepts ${name} as the deploy does`, async () => {
      expect(await deployRefusal(as(template))).toBeUndefined();
      expect((await diff(as(template))).blocking).toEqual([]);
      expect(warns).toEqual([]);
    });
  }

  it('reports every refusal of a template that has several', async () => {
    const { blocking } = await diff(
      as({
        Parameters: {
          P: { Type: SSM, Default: '/gone' },
          N: { Type: 'Number', Default: 0, MinValue: 1 },
        },
        Resources: { T: topic({ DisplayName: { Ref: 'P' } }) },
      })
    );
    expect(blocking).toHaveLength(2);
  });

  it.each<[string, Record<string, unknown>, string, string]>([
    ['a non-number', { Type: 'Number' }, 'abc', "Parameter 'P' must be a number"],
    ['an empty value', { Type: 'Number' }, '', "Parameter 'P' must be a number"],
    ['a non-number member', { Type: 'List<Number>' }, '1,abc', "Parameter 'P' must be a list of numbers"],
    ['a number over a non-number Default', { Type: 'Number', Default: 'abc' }, '1', "Parameter 'P' must be a number"],
  ])('a parent supplying %s to a child: both refuse, in the same words (#9411)', async (_name, definition, value, message) => {
    const template = as({ Parameters: { P: definition }, Resources: { T: topic({ DisplayName: { 'Fn::Sub': '${P}' } }) } });
    const refusal = await deployRefusal(template, { P: value });
    expect(refusal).toContain(message);
    expect((await diff(template, { parameters: { P: value } })).blocking).toContain(refusal);
  });

  it('keeps every deploy check in the shared list', () => {
    const source = readFileSync(
      new URL('../../../src/deployment/deploy-engine/deploy-flow/conditions.ts', import.meta.url),
      'utf8'
    );
    expect(source).toContain('of BINDING_CHECKS');
    expect(source).not.toMatch(REFUSES);
  });

  // A refusal added here needs a preview: a `BINDING_CHECKS` or pre-flight entry, or a case above.
  it.each([
    ['deploy-flow/parameters.ts', undefined, undefined],
    ['deploy-flow/validate.ts', undefined, undefined],
    ['deploy-flow.ts', 'await resolveDeployParameters(', 'await adoptRollbackOrphans('],
  ])('%s refuses nothing itself', (file, from, to) => {
    const source = readFileSync(
      new URL(`../../../src/deployment/deploy-engine/${file}`, import.meta.url),
      'utf8'
    );
    const start = from === undefined ? 0 : source.indexOf(from);
    const end = to === undefined ? source.length : source.indexOf(to);
    expect(start).toBeGreaterThanOrEqual(0);
    expect(end).toBeGreaterThan(start);
    expect(source.slice(start, end)).not.toMatch(REFUSES);
  });
});

describe('cdkd diff does not block on what it cannot know (#8903)', () => {
  const missing = as(REFUSED['parameter-binding'][0]!);

  it('warns when the SSM read fails for another reason', async () => {
    ssmFailure = () => failWith('AccessDeniedException', 'arn:aws:iam::123456789012:user/me denied');
    expect((await diff(missing)).blocking).toEqual([]);
    const text = warns.join('\n');
    expect(text).toContain('AccessDeniedException');
    expect(text).not.toContain('user/me');
  });

  it('stays quiet for a stack the deploy runs no engine for', async () => {
    expect((await diff(missing, { ssmNameHeal: 'pending' })).blocking).toEqual([]);
    expect((await diff(missing, { preflight: undefined })).blocking).toEqual([]);
    expect(warns).toEqual([]);
  });

  it('warns under the condition a nested stack row hangs on', async () => {
    const { blocking } = await diff(missing, { preflight: { registry, underCondition: 'Maybe' } });
    expect(blocking).toEqual([]);
    expect(warns.join('\n')).toContain('If condition Maybe holds on deploy: SSM parameter /gone');
  });

  const child = as({
    Parameters: { P: { Type: 'String', AllowedValues: ['ok'] } },
    Conditions: { C: equals({ Ref: 'P' }, 'ok') },
    Rules: { R: { Assertions: [{ Assert: equals({ Ref: 'P' }, 'ok') }] } },
    Resources: { T: topic() },
    Outputs: { O: { Value: { 'Fn::If': ['C', 'x', { Ref: 'AWS::NoValue' }] } } },
  });

  it.each([
    ['a value the parent knows only after deploy', { P: 'stale' }, new Set(['P'])],
    ['a value the parent could not resolve', {}, new Set(['P'])],
    ['a masked value', { P: '***' }, new Set(['P'])],
    ['a secret reference', { P: '{{resolve:secretsmanager:s}}' }, new Set<string>()],
  ])('judges nothing by %s', async (_name, parameters, parentUnresolvedParameters) => {
    const { blocking } = await diff(child, { parameters, parentUnresolvedParameters });
    expect(blocking).toEqual([]);
  });

  const UNSETTLED_P = { parameters: { P: 'on' }, parentUnresolvedParameters: new Set(['P']) };

  it('judges the assertions beside one that reads an unsettled value', async () => {
    const { blocking } = await diff(
      as({
        Parameters: { P: { Type: 'String' } },
        Rules: {
          R: { Assertions: [{ Assert: equals({ Ref: 'P' }, 'x') }, { Assert: equals('a', 'b') }] },
          Gated: { RuleCondition: equals({ Ref: 'P' }, 'on'), Assertions: [{ Assert: equals('a', 'c') }] },
        },
        Resources: { T: topic() },
      }),
      UNSETTLED_P
    );
    expect(blocking).toEqual([expect.stringMatching(/^Rule R: assertion error: Assertion failed\. /)]);
  });

  const cycleOn = (condition?: string) => ({
    A: topic({ DisplayName: { Ref: 'B' } }, condition ? { Condition: condition } : {}),
    B: topic({ DisplayName: { Ref: 'A' } }, condition ? { Condition: condition } : {}),
  });
  const onP = { Parameters: { P: { Type: 'String' } }, Conditions: { C: equals({ Ref: 'P' }, 'on') } };

  it('warns of a cycle only a value the parent settles later can close', async () => {
    const { blocking } = await diff(as({ ...onP, Resources: cycleOn('C') }), UNSETTLED_P);
    expect(blocking).toEqual([]);
    expect(warns.join('\n')).toContain('Depending on a condition this diff could not settle: ');
  });

  it('blocks on a cycle beside a row on an unsettled condition', async () => {
    const { blocking } = await diff(
      as({ ...onP, Resources: { ...cycleOn(), T: topic({}, { Condition: 'C' }) } }),
      UNSETTLED_P
    );
    expect(blocking).toHaveLength(1);
  });

  const selectPast = (list: unknown) => equals({ 'Fn::Select': [1, { 'Fn::Split': [',', list] }] }, 'x');

  it('blocks on an out-of-bounds Select no unsettled value reaches, and only warns on one it does', async () => {
    const template = (list: unknown) =>
      as({ ...onP, Conditions: { ...onP.Conditions, S: selectPast(list) }, Resources: { T: topic() } });
    expect((await diff(template('only'), UNSETTLED_P)).blocking).toHaveLength(1);
    expect((await diff(template({ Ref: 'P' }), UNSETTLED_P)).blocking).toEqual([]);
    expect(warns.join('\n')).toContain('`cdkd deploy` refuses this template unless a value it settles later');
  });

  it('names the index, not the list, when a later value can change an index text (#9402)', async () => {
    const template = as({
      ...onP,
      Conditions: { ...onP.Conditions, S: equals({ 'Fn::Select': [{ 'Fn::Join': ['', [{ Ref: 'P' }, '.0']] }, ['a', 'b']] }, 'a') },
      Resources: { T: topic() },
    });
    warns.length = 0;
    await diff(template, UNSETTLED_P);
    expect(warns.join('\n')).toContain('is not an integer');
    expect(warns.join('\n')).toContain('unless a value it settles later changes the index');
    expect(warns.join('\n')).not.toContain('changes the list');
  });

  it('judges an output by the stack id a recorded stack keeps', async () => {
    const template = as(ACCEPTED['an output a first deploy decides by its own stack id']!);
    const result = await computeStackDiff(
      { ...emptyState(), stackInstanceId: '11111111-1111-4111-8111-111111111111' },
      template,
      'us-east-1',
      'S',
      backend,
      new DiffCalculator(),
      { preflight: { registry } }
    );
    expect(result.blocking).toHaveLength(1);
  });

  it('judges a rule by the stack id a signal receiver recorded', async () => {
    const receiver = 'arn:aws:cloudformation:us-east-1:123456789012:stack/receiver/1';
    const judged = async (expected: string) =>
      computeStackDiff(
        {
          ...emptyState(),
          stackInstanceId: '11111111-1111-4111-8111-111111111111',
          signalReceiverStackId: receiver,
        } as StackState,
        as({
          Rules: { R: { Assertions: [{ Assert: equals({ Ref: 'AWS::StackId' }, expected) }] } },
          Resources: { T: topic() },
        }),
        'us-east-1',
        'S',
        backend,
        new DiffCalculator(),
        { preflight: { registry } }
      );
    expect((await judged(receiver)).blocking).toEqual([]);
    expect((await judged('other')).blocking).toHaveLength(1);
  });

  it('decides no condition by a masked value', async () => {
    const template = as({
      ...onP,
      Conditions: { C: equals({ Ref: 'P' }, 'real') },
      Resources: { T: topic() },
      Outputs: { O: { Value: { 'Fn::If': ['C', 'ok', { Ref: 'AWS::NoValue' }] } } },
    });
    expect((await diff(template, { parameters: { P: '***' } })).blocking).toEqual([]);
    expect((await diff(template, { parameters: { P: 'x' } })).blocking).toHaveLength(1);
  });

  it('does not judge an output by a verdict recorded from a secret', async () => {
    const template = as({
      ...onP,
      Resources: { T: topic() },
      Outputs: { O: { Value: { 'Fn::If': ['C', { Ref: 'AWS::NoValue' }, 'ok'] } } },
    });
    const parameters = { P: '{{resolve:secretsmanager:s}}' };
    const fingerprinted = conditionFingerprint(
      template,
      'C',
      conditionInputsFrom({ tokens: parameters, bound: {}, unavailable: new Set() })
    )!;
    const state = {
      ...emptyState(),
      conditionVerdicts: { C: { verdict: true, fingerprint: fingerprinted.fingerprint } },
    } as unknown as StackState;
    const result = await computeStackDiff(
      state,
      template,
      'us-east-1',
      'S',
      backend,
      new DiffCalculator(),
      { preflight: { registry }, parameters }
    );
    expect(result.conditions?.['C'], 'premise: the recorded verdict is used').toBe(true);
    expect(result.blocking).toEqual([]);
  });

  it('blocks on a child value the parent does know', async () => {
    const { blocking } = await diff(child, {
      parameters: { P: 'bad' },
      parentUnresolvedParameters: new Set(),
    });
    expect(blocking).toHaveLength(3);
  });
});

describe('an SSM parameter this run may write before the stack binds is no refusal (#8903)', () => {
  const reader = as(REFUSED['parameter-binding'][0]!);
  const parameter = (properties: Record<string, unknown>) => ({
    Type: 'AWS::SSM::Parameter',
    Properties: { Type: 'String', Value: 'v', ...properties },
  });
  const writers: Record<string, [Record<string, unknown>, boolean]> = {
    'a parameter of that name': [parameter({ Name: '/gone' }), true],
    'a computed name': [parameter({ Name: { 'Fn::Sub': '/${AWS::Region}' } }), true],
    'a custom resource naming it': [
      { Type: 'Custom::AWS', Properties: { Create: '{"action":"putParameter","Name":"/gone"}' } },
      true,
    ],
    'the unslashed spelling of the name': [parameter({ Name: 'gone' }), true],
    'the unslashed name on a resource that writes none': [topic({ DisplayName: 'gone' }), false],
    'the name in the environment of a custom resource handler': [
      {
        Type: 'AWS::Lambda::Function',
        Properties: { Environment: { Variables: { PARAM: '/gone' } } },
      },
      true,
    ],
    'the unslashed name in the environment of such a handler': [
      {
        Type: 'AWS::Lambda::Function',
        Properties: { Environment: { Variables: { PARAM: 'gone' } } },
      },
      true,
    ],
    'a custom resource putting a computed name': [
      { Type: 'Custom::AWS', Properties: { Create: { 'Fn::Join': ['', ['{"service":"SSM","action":"putParameter","parameters":{"Name":"/', { Ref: 'AWS::Region' }, '","Type":"String","Value":"', { Ref: 'V' }, '"}}']] } } },
      true,
    ],
    'a custom resource putting a name of another prefix': [
      { Type: 'Custom::AWS', Properties: { Create: { 'Fn::Join': ['', ['{"service":"SSM","action":"putParameter","parameters":{"Name":"/other/', { Ref: 'AWS::Region' }, '","Type":"String","Value":"', { Ref: 'V' }, '"}}']] } } },
      false,
    ],
    'a custom resource putting another name and a computed value': [
      { Type: 'Custom::AWS', Properties: { Create: { 'Fn::Join': ['', ['{"service":"SSM","action":"putParameter","parameters":{"Name":"/other","Type":"String","Value":"', { Ref: 'V' }, '"}}']] } } },
      false,
    ],
    'a custom resource putting a substituted name': [
      {
        Type: 'Custom::AWS',
        Properties: {
          Create: { 'Fn::Sub': '{"action":"PutParameter","parameters":{"Name":"g${X}"}}' },
        },
      },
      true,
    ],
    'a custom resource calling something else with a computed name': [
      {
        Type: 'Custom::AWS',
        Properties: {
          Create: { 'Fn::Join': ['', ['{"action":"getParameter","parameters":{"Name":"', { Ref: 'X' }, '"}}']] },
        },
      },
      false,
    ],
    'a longer name': [parameter({ Name: '/gone-away' }), false],
    'another name': [parameter({ Name: '/other' }), false],
    'a generated name': [parameter({}), false],
  };

  it.each(Object.entries(writers))('another stack holding %s', async (_name, [row, writes]) => {
    const mayWriteSsm = templatesMayWriteSsm(() => [as({ Resources: { W: row } })]);
    const { blocking } = await diff(reader, { mayWriteSsm });
    expect(blocking).toHaveLength(writes ? 0 : 1);
    expect(warns.some((w) => w.startsWith('Unless another stack'))).toBe(writes);
  });

  it.each(['/gone:3', 'arn:aws:ssm:us-east-1:123456789012:parameter/gone'])('finds %s by its name', (path) => {
    const load = () => [as({ Resources: { W: parameter({ Name: '/gone' }) } })];
    expect(templatesMayWriteSsm(load)(path)).toBe(true);
  });

  it('does not judge a rule by a value this run may change', async () => {
    const template = as({
      Parameters: { P: { Type: SSM, Default: '/here' } },
      Rules: { R: { Assertions: [{ Assert: equals({ Ref: 'P' }, 'new') }] } },
      Resources: { T: topic() },
    });
    expect((await diff(template)).blocking).toHaveLength(1);
    expect((await diff(template, { mayWriteSsm: () => true })).blocking).toEqual([]);
  });

  const putting = (Name: unknown, action = 'putParameter', on = 'Create') => ({
    Type: 'Custom::AWS',
    Properties: {
      [on]: { 'Fn::Join': ['', [`{"action":"${action}","parameters":{"Name":"`, Name, '"}}']] },
    },
  });
  const sub = (Base: string) => ({
    'Fn::Sub': ['${Base}/${Last}', { Base, Last: { Ref: 'Last' } }],
  });
  const joined = (...parts: unknown[]) => ({ 'Fn::Join': ['', parts] });
  const X = { Ref: 'X' };
  const hyphens = (n: number, end: string) => joined('/team/', ...Array(n).fill([X, '-']).flat(), end);

  it.each<[string, Record<string, unknown>, boolean]>([
    ['the SDK v3 command name', putting(joined('/team/', X), 'PutParameterCommand'), true],
    ['a bound prefix that fits', putting(sub('/team')), true],
    ['a bound prefix that does not', putting(sub('/other')), false],
    ['an update call', putting(joined('/team/', X), 'putParameter', 'Update'), true],
    ['a delete call', putting(joined('/team/', X), 'putParameter', 'Delete'), false],
    ['a computed middle', putting(joined('/te', X, 'a', X, 'pp')), true],
    ['parts that would overlap', putting(joined('/team/ap', X, 'pp')), false],
    ['parts in another order', putting(joined('/', X, 'pp', X, 'team', X)), false],
    ['a middle part that would overlap the last', putting(joined('/team/', X, 'pp', X, 'p')), false],
    ['a dynamic reference in the name', putting('/team/{{resolve:ssm:/config/last:1}}'), true],
    ['a name bound to literals', putting({ 'Fn::Sub': ['/team/${Last}', { Last: 'app' }] }), true],
    ['another name bound to literals', putting({ 'Fn::Sub': ['/team/${Last}', { Last: 'x' }] }), false],
    ['the physical id as the name', putting('PHYSICAL:RESOURCEID:', 'putParameter', 'Update'), true],
    ['a wholly computed name', putting(X), true],
    [
      'a read whose other text says putParameter',
      {
        Type: 'Custom::AWS',
        Properties: {
          Create: joined(
            '{"action":"getParameter","physicalResourceId":{"id":"putParameter"},"parameters":{"Name":"/team/',
            X,
            '"}}'
          ),
        },
      },
      false,
    ],
    [
      'a read under a computed name beside a put of another',
      {
        Type: 'Custom::AWS',
        Properties: {
          Create: '{"action":"putParameter","parameters":{"Name":"/other"}}',
          Update: joined('{"action":"getParameter","parameters":{"Name":"', X, '"}}'),
        },
      },
      false,
    ],
    ['a prefix longer than a pattern may be', putting(joined('/', 'x'.repeat(40000), X)), false],
  ])('a custom resource putting a computed name: %s', (_name, W, writes) => {
    const load = () => [as({ Resources: { W } })];
    expect(templatesMayWriteSsm(load)('/team/app')).toBe(writes);
  });

  it('matches a many-part name without backtracking', () => {
    const load = () => [as({ Resources: { W: putting(hyphens(200, 'x')) } })];
    const started = performance.now();
    expect(templatesMayWriteSsm(load)(`/team/${'-'.repeat(1000)}y`)).toBe(false);
    expect(performance.now() - started).toBeLessThan(500);
  });

  it('still judges the path of one by its constraint', async () => {
    const template = as({
      Parameters: { P: { Type: SSM, Default: '/here', AllowedValues: ['/other'] } },
      Resources: { T: topic({ DisplayName: { Ref: 'P' } }) },
    });
    expect((await diff(template, { mayWriteSsm: () => true })).blocking).toHaveLength(1);
  });

  it('judges the default, never the value, of one the parent supplies on deploy', async () => {
    const template = (Default: string) =>
      as({
        Parameters: { P: { Type: SSM, Default, AllowedPattern: '/g.*' } },
        Resources: { T: topic({ DisplayName: { Ref: 'P' } }) },
      });
    const options = { mayWriteSsm: () => true, parentUnresolvedParameters: new Set(['P']) };
    expect((await diff(template('/gone'), options)).blocking).toEqual([]);
    // CloudFormation judges a declared Default even when a value is supplied.
    expect((await diff(template('/bad'), options)).blocking).toEqual([
      expect.stringContaining("Parameter 'P' must match pattern /g.*"),
    ]);
  });

  it('refuses a constraint on a type it does not apply to while the parent value is unknown', async () => {
    const template = as({
      Parameters: { P: { Type: 'Number', AllowedPattern: '.*' } },
      Resources: { T: topic({ DisplayName: { 'Fn::Sub': '${P}' } }) },
    });
    const options = { parameters: { P: '1' }, parentUnresolvedParameters: new Set(['P']) };
    expect((await diff(template, options)).blocking).toEqual([
      expect.stringContaining("Parameter 'P' AllowedPattern must be on a parameter of type"),
    ]);
  });

  it('counts templates it cannot read as writers', () => {
    const load = (): never => {
      throw new Error('unreadable');
    };
    expect(templatesMayWriteSsm(load)('/gone')).toBe(true);
  });

  it('scans nothing for a Default the template does not read, and a supplied key, not the Default', async () => {
    const mayWriteSsm = vi.fn(() => true);
    await diff(as(ACCEPTED['an unreferenced missing SSM parameter']!), { mayWriteSsm });
    expect(mayWriteSsm).not.toHaveBeenCalled();
    await diff(reader, { mayWriteSsm, parameters: { P: ' /supplied' } });
    expect(mayWriteSsm.mock.calls).toEqual([['/supplied']]);
    // A supplied key is read even where nothing references the parameter.
    mayWriteSsm.mockClear();
    const unread = ACCEPTED['an unreferenced missing SSM parameter']!;
    await diff(as(unread), { mayWriteSsm, parameters: { P: '/gone' } });
    expect(mayWriteSsm.mock.calls).toEqual([['/gone']]);
  });

  it('counts the dependency stacks the deploy adds, and never the reader itself', () => {
    const stack = (stackName: string, name: string, dependencyNames: string[] = []) => ({
      stackName,
      displayName: stackName,
      artifactId: stackName,
      dependencyNames,
      template: as({ Resources: { W: parameter({ Name: name }) } }),
    });
    const writer = stack('Writer', '/gone');
    const readerStack = stack('Reader', '/own', ['Writer']);
    const all = [writer, readerStack, stack('Unrelated', '/unrelated')];
    const mayWrite = otherStacksMayWriteSsm([readerStack], all)(readerStack);
    expect(['/gone', '/own', '/unrelated'].map(mayWrite)).toEqual([true, false, false]);
  });

  describe('in a nested tree', () => {
    let dir: string;
    beforeEach(() => {
      dir = mkdtempSync(join(tmpdir(), 'cdkd-8903-'));
      return () => rmSync(dir, { recursive: true, force: true });
    });
    const row = (file: string) => ({
      Type: 'AWS::CloudFormation::Stack',
      Metadata: { 'aws:asset:path': file },
      Properties: {},
    });
    const childBlocking = async (
      resources: Record<string, unknown>,
      templates: Record<string, unknown>,
      template: Record<string, unknown> = {},
      nestedRow: Record<string, unknown> = {}
    ) => {
      for (const [name, template] of Object.entries(templates)) {
        writeFileSync(join(dir, `${name}.json`), JSON.stringify(template));
      }
      const tree = await buildDiffTree({
        stackName: 'S',
        displayName: 'S',
        region: 'us-east-1',
        template: as({
          ...template,
          Resources: {
            ...resources,
            ...Object.fromEntries(
              Object.keys(templates).map((n) => [n, { ...row(`${n}.json`), ...nestedRow }])
            ),
          },
        }),
        nestedTemplates: Object.fromEntries(
          Object.keys(templates).map((n) => [n, join(dir, `${n}.json`)])
        ),
        recursive: true,
        stateBackend: backend,
        diffCalculator: new DiffCalculator(),
        isNestedChild: false,
        preflight: { registry },
      });
      const under = (node: typeof tree): string[] =>
        node.children.flatMap((child) => [...child.blocking, ...under(child)]);
      return under(tree);
    };
    const writer = { Resources: { W: parameter({ Name: '/gone' }) } };

    it('blocks when nothing writes it', async () => {
      expect(await childBlocking({}, { Reader: reader })).toHaveLength(1);
    });
    it('accepts one the parent writes', async () => {
      expect(await childBlocking(writer.Resources, { Reader: reader })).toEqual([]);
    });
    it('accepts one a sibling writes', async () => {
      expect(await childBlocking({}, { Reader: reader, Sibling: writer })).toEqual([]);
    });
    it('accepts one the top-level stack writes for a grandchild', async () => {
      writeFileSync(join(dir, 'Grandchild.json'), JSON.stringify(reader));
      const middle = { Resources: { Grandchild: row('Grandchild.json') } };
      expect(await childBlocking({}, { Middle: middle })).toHaveLength(1);
      expect(await childBlocking(writer.Resources, { Middle: middle })).toEqual([]);
    });
    const firstDeployOnly = {
      Conditions: {
        New: {
          'Fn::Not': [
            equals({ 'Fn::Select': [2, { 'Fn::Split': ['/', { Ref: 'AWS::StackId' }] }] }, 'cdkd'),
          ],
        },
      },
    };
    it('accepts one the parent writes under a condition only the deploy settles', async () => {
      const resources = { W: { ...writer.Resources.W, Condition: 'New' } };
      expect(await childBlocking(resources, { Reader: reader }, firstDeployOnly)).toEqual([]);
    });
    it('only warns below a row on a condition only the deploy settles', async () => {
      const settled = { Conditions: { New: equals('a', 'a') } };
      const on = { Condition: 'New' };
      expect(await childBlocking({}, { Reader: reader }, settled, on)).toHaveLength(1);
      const Conditions = { New: { 'Fn::Not': [firstDeployOnly.Conditions.New] } };
      expect(await childBlocking({}, { Reader: reader }, { Conditions }, on)).toEqual([]);
      expect(warns.join('\n')).toContain('If condition New holds on deploy: ');
    });
    it('blocks when only the child itself writes it', async () => {
      const own = { ...reader, Resources: { ...reader.Resources, ...writer.Resources } };
      expect(await childBlocking({}, { Reader: own })).toHaveLength(1);
    });
  });
});
