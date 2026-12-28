/**
 * go-to-k/cdkd#9385: every route that hands a nested stack its parent's values passes a Number
 * parameter `Ref`'d by the row as the text it was given, as CloudFormation does (measured: a
 * parent's Defaults `1.50`, `007`, `+1`, `1e3` reach the child as exactly that text). Generated
 * over spellings × row shapes; each route is driven through its own entry point.
 */
import { givenNumberTexts } from '../../../src/deployment/scalar-spelling.js';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vite-plus/test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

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

/** What each diff pass (today's, the earlier cdkd's, the untrimmed one) hands the child. */
const handed = vi.hoisted(() => [] as Array<Record<string, unknown>>);
vi.mock('../../../src/cli/commands/diff-recursive/child-parameters.js', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('../../../src/cli/commands/diff-recursive/child-parameters.js')>();
  return {
    ...actual,
    resolveChildStackParameters: async (
      ...args: Parameters<typeof actual.resolveChildStackParameters>
    ) => {
      const passed = await actual.resolveChildStackParameters(...args);
      handed.push(passed);
      return passed;
    },
  };
});

import { IntrinsicFunctionResolver } from '../../../src/deployment/intrinsic-function-resolver.js';
import { nestedStackNumberTexts } from '../../../src/deployment/scalar-coerce.js';
import { coerceResolvedProperties } from '../../../src/deployment/deploy-engine/coerce-resolved.js';
import { extractParameters } from '../../../src/provisioning/providers/nested-stack/template.js';
import { DeployEngine } from '../../../src/deployment/deploy-engine.js';
import {
  earlierOptionsOf,
  earlierRunOf,
  passEarlierValues,
} from '../../../src/deployment/deploy-engine/earlier-run.js';
import { buildDiffTree, type DiffTreeNode } from '../../../src/cli/commands/diff-recursive.js';
import { DiffCalculator } from '../../../src/analyzer/diff-calculator.js';
import { scrubStack } from '../../../src/cli/commands/scrub.js';
import { resolveChildImportParameters } from '../../../src/cli/commands/export/parameters.js';
import type { NestedStackProvider } from '../../../src/provisioning/providers/nested-stack-provider.js';
import type { CloudFormationTemplate } from '../../../src/types/resource.js';
import type { StackState } from '../../../src/types/state.js';
import type { S3StateBackend } from '../../../src/state/s3-state-backend.js';

/** The texts CloudFormation hands the child unchanged; each binds to a different number text. */
const SPELLINGS = ['1.50', '007', '+1', '1e3'] as const;

/** How the row passes `N`: a plain `Ref`, a per-key `Fn::If`, a whole-block `Fn::If`. */
const ROW_SHAPES: Record<string, unknown> = {
  ref: { C: { Ref: 'N' } },
  perKeyIf: { C: { 'Fn::If': ['Always', { Ref: 'N' }, 'other'] } },
  wholeBlockIf: { 'Fn::If': ['Always', { C: { Ref: 'N' } }, { Ref: 'AWS::NoValue' }] },
};

function parentTemplate(spelling: string, rowParameters: unknown): CloudFormationTemplate {
  return {
    Parameters: { N: { Type: 'Number', Default: spelling } },
    Conditions: { Always: { 'Fn::Equals': ['a', 'a'] } },
    Resources: {
      Child: {
        Type: 'AWS::CloudFormation::Stack',
        Metadata: { 'aws:asset:path': 'child.json' },
        Properties: { TemplateURL: 'https://example.com/child.json', Parameters: rowParameters },
      },
    },
  } as unknown as CloudFormationTemplate;
}

function state(stackName: string, resources: StackState['resources'] = {}): StackState {
  return { stackName, region: 'us-east-1', version: 16, lastModified: 0, outputs: {}, resources };
}

const childRow = {
  physicalId: 'arn:aws:cloudformation:us-east-1:123456789012:stack/child/1',
  resourceType: 'AWS::CloudFormation::Stack',
  properties: {},
  attributes: {},
  dependencies: [],
};

function fakeDeployEngine(): DeployEngine {
  return {
    options: {},
    secretsRun: {},
    noEchoRun: { noEchoConditions: { Always: true } },
    logger: { debug: vi.fn() },
  } as unknown as DeployEngine;
}

const provider = {
  refuseNonScalarParameter: () => {
    throw new Error('non-scalar');
  },
} as unknown as NestedStackProvider;

/** The deploy: the resolved row, its scalar pass, then the provider's parameter list. */
async function deployRoute(t: CloudFormationTemplate): Promise<Record<string, string>> {
  const resolver = new IntrinsicFunctionResolver('us-east-1');
  const parameters = await resolver.resolveParameters(t, undefined);
  const desiredProps = t.Resources['Child']!.Properties as Record<string, unknown>;
  const resolvedProps = (await resolver.resolve(desiredProps, {
    template: t,
    resources: {},
    parameters,
    conditions: { Always: true },
    givenNumberTexts: givenNumberTexts(t, parameters, undefined),
  })) as Record<string, unknown>;
  const converted = await coerceResolvedProperties(
    fakeDeployEngine(),
    'Child',
    'AWS::CloudFormation::Stack',
    resolvedProps,
    undefined,
    { template: t, desiredProps }
  );
  return extractParameters.call(provider, converted);
}

async function earlierRoute(t: CloudFormationTemplate, spelling: string): Promise<unknown> {
  const engine = new DeployEngine(
    {} as never,
    {} as never,
    {} as never,
    {} as never,
    {} as never,
    { dryRun: false, parameters: { N: '2' }, earlier: { parameters: { N: spelling } } } as never,
    'us-east-1'
  );
  engine.earlier = await earlierRunOf(engine, {
    stackName: 'Parent',
    template: t,
    currentState: state('Parent'),
    parameterValues: await engine.resolver.resolveParameters(t, { N: '2' }),
    conditions: { Always: true },
  });
  const bag = {};
  await passEarlierValues(
    engine,
    bag,
    t.Resources['Child']!.Properties as Record<string, unknown>,
    {},
    'Parent'
  );
  return earlierOptionsOf(bag)?.parameters?.['C'];
}

let dir: string;
beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'cdkd-nested-number-9385-'));
});
afterAll(() => rmSync(dir, { recursive: true, force: true }));

/** `cdkd diff --recursive` of a fresh tree: the child creates `Given` only if C is the text. */
async function diffRoute(
  t: CloudFormationTemplate,
  spelling: string,
  inputs: { parameters?: Record<string, unknown>; earlier?: { parameters: Record<string, unknown> } } = {}
): Promise<boolean> {
  handed.length = 0;
  writeFileSync(
    join(dir, 'child.json'),
    JSON.stringify({
      Parameters: { C: { Type: 'String' } },
      Conditions: { Given: { 'Fn::Equals': [{ Ref: 'C' }, spelling] } },
      Resources: {
        Given: {
          Type: 'AWS::SSM::Parameter',
          Condition: 'Given',
          Properties: { Type: 'String', Value: 'x' },
        },
      },
    })
  );
  const root = await buildDiffTree({
    stackName: 'Parent',
    displayName: 'Parent',
    region: 'us-east-1',
    template: t,
    nestedTemplates: { Child: join(dir, 'child.json') },
    recursive: true,
    stateBackend: { getState: async () => null } as unknown as S3StateBackend,
    diffCalculator: new DiffCalculator(),
    isNestedChild: false,
    ...inputs,
  });
  const child = root.children.find((c: DiffTreeNode) => c.stackName === 'Parent~Child');
  expect(child).toBeDefined();
  return child!.changes.has('Given');
}

async function scrubRoute(
  t: CloudFormationTemplate,
  /** What this stack's own parent passed it: scrub then runs it as a nested child. */
  passed?: Record<string, string>
): Promise<unknown> {
  const parentState = state('Parent', { Child: childRow } as never);
  const res = await scrubStack(
    { stackName: 'Parent', template: t } as never,
    'us-east-1',
    {
      getState: vi.fn().mockResolvedValue({ state: parentState, etag: 'etag-1' }),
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
      ...(passed && {
        nestedChild: {
          logicalId: 'Mid',
          stackName: 'Parent',
          input: { parameters: passed, inheritedSecrets: new Map() },
        },
      }),
    } as never
  );
  const child = res.nestedChildren.find((c) => c.logicalId === 'Child');
  return child?.input?.parameters['C'];
}

/** `cdkd export` binds the parent's deployed parameter values, which are the given text. */
async function exportRoute(t: CloudFormationTemplate, spelling: string): Promise<unknown> {
  const { params } = await resolveChildImportParameters(
    t as unknown as Record<string, unknown>,
    { template: t, resources: {}, parameters: { N: spelling }, conditions: { Always: true } },
    'Child',
    new IntrinsicFunctionResolver('us-east-1', { cfnFallback: false })
  );
  return params.find((p) => p.ParameterKey === 'C')?.ParameterValue;
}

describe('every route hands a nested stack a Number parameter as the text it was given (#9385)', () => {
  const cases = SPELLINGS.flatMap((spelling) =>
    Object.entries(ROW_SHAPES).map(([shape, row]) => ({ spelling, shape, row }))
  );

  it('the cases bind to a number whose own text differs from the given one', () => {
    for (const spelling of SPELLINGS) expect(String(Number(spelling))).not.toBe(spelling);
    expect(cases).toHaveLength(SPELLINGS.length * Object.keys(ROW_SHAPES).length);
  });

  it.each(cases)('deploy: $spelling via $shape', async ({ spelling, row }) => {
    expect((await deployRoute(parentTemplate(spelling, row)))['C']).toBe(spelling);
  });

  it.each(cases)("deploy's earlier run: $spelling via $shape", async ({ spelling, row }) => {
    expect(await earlierRoute(parentTemplate(spelling, row), spelling)).toBe(spelling);
  });

  it.each(cases)('diff --recursive: $spelling via $shape', async ({ spelling, row }) => {
    expect(await diffRoute(parentTemplate(spelling, row), spelling)).toBe(true);
  });

  it.each(SPELLINGS)("diff's earlier-cdkd pass hands the text the earlier run was given: %s", async (spelling) => {
    const t = parentTemplate('2', ROW_SHAPES['ref']);
    await diffRoute(t, '2', { parameters: { N: '2' }, earlier: { parameters: { N: spelling } } });
    expect(handed.map((passed) => passed['C'])).toEqual(['2', spelling]);
  });

  it("diff's untrimmed pass hands today's text, as an untrimmed deploy passes no Number", async () => {
    const t = parentTemplate('2', ROW_SHAPES['ref']);
    expect(await diffRoute(t, '1.50', { parameters: { N: ' 1.50 ' } })).toBe(true);
    expect(handed.length).toBeGreaterThan(1);
    expect(handed.map((passed) => passed['C'])).toEqual(handed.map(() => '1.50'));
  });

  it.each(cases)('scrub of the parent: $spelling via $shape', async ({ spelling, row }) => {
    expect(await scrubRoute(parentTemplate(spelling, row))).toBe(spelling);
  });

  it.each(SPELLINGS)('scrub of a nested parent hands on the text its own parent passed: %s', async (spelling) => {
    const t = parentTemplate('2', ROW_SHAPES['ref']);
    expect(await scrubRoute(t, { N: spelling })).toBe(spelling);
  });

  it.each(cases)('export: $spelling via $shape', async ({ spelling, row }) => {
    expect(await exportRoute(parentTemplate(spelling, row), spelling)).toBe(spelling);
  });

  it('a whole-block Fn::If nested past the per-key depth still hands the text of the taken branch', () => {
    let block: unknown = { C: { Ref: 'N' } };
    const conditions: Record<string, boolean> = {};
    for (let i = 0; i < 18; i++) {
      block = { 'Fn::If': [`K${i}`, block, { Ref: 'AWS::NoValue' }] };
      conditions[`K${i}`] = true;
    }
    expect(nestedStackNumberTexts({ C: 7 }, block, new Map([['N', '007']]), conditions)).toEqual({
      C: '007',
    });
  });

  it('a List<Number> joined into the row reaches the child as the deploy hands it, on every route', async () => {
    const t = {
      Parameters: { L: { Type: 'List<Number>', Default: '1.50,007' } },
      Conditions: { Always: { 'Fn::Equals': ['a', 'a'] } },
      Resources: {
        Child: {
          Type: 'AWS::CloudFormation::Stack',
          Metadata: { 'aws:asset:path': 'child.json' },
          Properties: {
            TemplateURL: 'https://example.com/child.json',
            Parameters: { C: { 'Fn::Join': [',', { Ref: 'L' }] } },
          },
        },
      },
    } as unknown as CloudFormationTemplate;
    const deployed = (await deployRoute(t))['C']!;
    expect(deployed).toBe('1.50,007');
    expect(await scrubRoute(t)).toBe(deployed);
    expect(await diffRoute(t, deployed)).toBe(true);
  });
});
