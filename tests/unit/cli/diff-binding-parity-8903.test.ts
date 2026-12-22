import { readFileSync } from 'node:fs';
import { beforeEach, describe, expect, it, vi } from 'vite-plus/test';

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
  STSClient: vi.fn(() => ({
    send: vi.fn().mockResolvedValue({ Account: '123456789012', Arn: 'arn:aws:iam::123456789012:u' }),
    destroy: vi.fn(),
  })),
}));

import { DiffCalculator } from '../../../src/analyzer/diff-calculator.js';
import { DagBuilder } from '../../../src/analyzer/dag-builder.js';
import { computeStackDiff } from '../../../src/cli/commands/diff-recursive.js';
import type { ComputeStackDiffOptions } from '../../../src/cli/commands/diff-recursive/types.js';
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
 * go-to-k/cdkd#8903: `cdkd diff` previews every refusal the deploy makes between
 * loading the state and its template pre-flight. Each case runs the real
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
  ],
  'no-value-outputs': [
    {
      Conditions: { C: equals('a', 'b') },
      Resources: { T: topic() },
      Outputs: { O: { Value: { 'Fn::If': ['C', 'x', { Ref: 'AWS::NoValue' }] } } },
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
  loadRollbackJournal: async () => null,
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

async function deployRefusal(template: CloudFormationTemplate): Promise<string | undefined> {
  const engine = new DeployEngine(
    backend as never,
    {
      acquireLockWithRetry: vi.fn(async () => undefined),
      releaseLock: vi.fn(async () => undefined),
    } as never,
    new DagBuilder({ relaxCdkVpcDefensiveDeps: true }),
    new DiffCalculator(),
    registry,
    { dryRun: true },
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
let ssmFailure: () => Error;

beforeEach(() => {
  warns.length = 0;
  ssmFailure = () => failWith('ParameterNotFound', 'UnknownError');
  vi.spyOn(IntrinsicFunctionResolver.prototype, 'resolveSSMParameter').mockImplementation(
    async (path: string) => {
      if (path === '/gone') throw ssmFailure();
      return 'value';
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

  it('keeps every deploy check in the shared list', () => {
    const source = readFileSync(
      new URL('../../../src/deployment/deploy-engine/deploy-flow/conditions.ts', import.meta.url),
      'utf8'
    );
    expect(source).toContain('of BINDING_CHECKS');
    expect(source).not.toMatch(/\brefuse\w*\(|\bthrow\b/);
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

  it('blocks on a child value the parent does know', async () => {
    const { blocking } = await diff(child, {
      parameters: { P: 'bad' },
      parentUnresolvedParameters: new Set(),
    });
    expect(blocking).toHaveLength(3);
  });
});
