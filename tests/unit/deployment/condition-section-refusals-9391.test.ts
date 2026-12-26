/**
 * go-to-k/cdkd#9391: CloudFormation refuses a template whose `Conditions` use `Fn::If`,
 * `Fn::GetAZs`, `Fn::ImportValue` or `Fn::GetStackOutput`, reference a resource, or name an
 * undeclared condition — wherever the use sits, and even in a condition nothing reads. cdkd
 * evaluated each instead (an `Fn::If` always took its false branch). Every measured shape is
 * driven through every placement, against the CREATE change sets recorded in the issue.
 */
import { describe, expect, it, vi } from 'vite-plus/test';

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
  (await import('./_inert-cloudformation-client.js')).withInertCloudFormationClient(importOriginal)
);

vi.mock('@aws-sdk/client-sts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@aws-sdk/client-sts')>();
  return {
    ...actual,
    STSClient: vi.fn(() => ({
      send: vi.fn().mockResolvedValue({ Account: '123456789012', Arn: 'arn:aws:iam::123456789012:user/t' }),
      destroy: vi.fn(),
    })),
  };
});

vi.mock('p-limit', () => ({
  default: vi.fn(() => <T>(fn: () => T) => fn()),
}));

import { IntrinsicFunctionResolver } from '../../../src/deployment/intrinsic-function-resolver.js';
import {
  conditionSectionRefusal,
  isConditionSectionRefusal,
} from '../../../src/deployment/intrinsic-resolver/condition-section-refusals.js';
import { ConditionSectionRefusalError } from '../../../src/utils/error-handler/refusal-errors.js';
import { isMarkedNonRetryable } from '../../../src/deployment/retryable-errors.js';
import { computeStackDiff } from '../../../src/cli/commands/diff-recursive.js';
import { DiffCalculator } from '../../../src/analyzer/diff-calculator.js';
import { ProviderRegistry } from '../../../src/provisioning/provider-registry.js';
import { registerAllProviders } from '../../../src/provisioning/register-providers.js';
import * as providerClasses from '../../../src/provisioning/provider-classes.js';
import { DeployEngine } from '../../../src/deployment/deploy-engine.js';
import { resolveImportedProperties } from '../../../src/cli/commands/import.js';
import { parameterIndependentVerdicts } from '../../../src/cli/commands/import/nested-preflight.js';
import type { CloudFormationTemplate } from '../../../src/types/resource.js';
import type { ResourceChange, StackState } from '../../../src/types/state.js';
import { STATE_SCHEMA_VERSION_CURRENT } from '../../../src/types/state.js';
import type { S3StateBackend } from '../../../src/state/s3-state-backend.js';

const SSM = 'AWS::SSM::Parameter';

/** Shapes CloudFormation refuses inside `Conditions`, with the defect cdkd names. */
const REFUSED: Array<[string, unknown, string]> = [
  ['Fn::If', { 'Fn::If': ['IsProd', 'prod', 'dev'] }, 'uses Fn::If'],
  ['Fn::GetAZs', { 'Fn::Select': ['0', { 'Fn::GetAZs': '' }] }, 'uses Fn::GetAZs'],
  ['Fn::ImportValue', { 'Fn::ImportValue': 'Shared' }, 'uses Fn::ImportValue'],
  [
    'Fn::GetStackOutput',
    { 'Fn::GetStackOutput': { StackName: 'Other', OutputName: 'X' } },
    'uses Fn::GetStackOutput',
  ],
  ['Ref to a resource', { Ref: 'Always' }, 'references resource Always'],
  ['Fn::GetAtt list form', { 'Fn::GetAtt': ['Always', 'Value'] }, 'references resource Always'],
  ['Fn::GetAtt string form', { 'Fn::GetAtt': 'Always.Value' }, 'references resource Always'],
  ['Fn::Sub ${Resource}', { 'Fn::Sub': '${Always}' }, 'references resource Always'],
  ['Fn::Sub ${Resource.Attr}', { 'Fn::Sub': '${Always.Value}' }, 'references resource Always'],
  [
    'Fn::If as an Fn::Sub body',
    { 'Fn::Sub': [{ 'Fn::If': ['IsProd', 'prod', 'dev'] }, {}] },
    'uses Fn::If',
  ],
  [
    'Fn::ImportValue in an Fn::Sub map value',
    { 'Fn::Sub': ['${X}', { X: { 'Fn::ImportValue': 'Shared' } }] },
    'uses Fn::ImportValue',
  ],
];

/** Shapes CloudFormation accepts, with the verdict its change set showed for `Env=prod`. */
const ACCEPTED: Array<[string, unknown, boolean]> = [
  ['Ref to a parameter', { Ref: 'Env' }, true],
  ['Fn::Join', { 'Fn::Join': ['', ['pr', 'od']] }, true],
  ['Fn::Select', { 'Fn::Select': ['0', ['prod', 'x']] }, true],
  ['Fn::Select over Fn::Split', { 'Fn::Select': ['0', { 'Fn::Split': [',', 'prod,x'] }] }, true],
  ['Fn::Sub over a map variable', { 'Fn::Sub': ['pro${X}', { X: 'd' }] }, true],
  ['Fn::Sub map variable shadowing a resource', { 'Fn::Sub': ['${Always}', { Always: 'prod' }] }, true],
  ['Fn::Sub escaped placeholder', { 'Fn::Sub': '${!Always}' }, false],
  ['Fn::FindInMap', { 'Fn::FindInMap': ['M', 'a', 'b'] }, true],
  ['Fn::Sub map variable named Condition', { 'Fn::Sub': ['${Condition}', { Condition: 'prod' }] }, true],
  ['Fn::Sub map variable named Ref', { 'Fn::Sub': ['${Ref}', { Ref: 'Always' }] }, false],
  ['Fn::Base64', { 'Fn::Base64': 'prod' }, false],
  ['Fn::Cidr', { 'Fn::Select': ['0', { 'Fn::Cidr': ['10.0.0.0/16', '2', '8'] }] }, false],
  ['Ref to a pseudo parameter', { Ref: 'AWS::Region' }, false],
];

/** Where in a condition the operand sits; CloudFormation refuses each wherever it sits. */
const PLACEMENTS: Array<[string, (operand: unknown) => Record<string, unknown>]> = [
  ['an Fn::Equals operand', (op) => ({ Target: { 'Fn::Equals': [op, 'prod'] } })],
  [
    'inside Fn::Join',
    (op) => ({ Target: { 'Fn::Equals': [{ 'Fn::Join': ['', [op]] }, 'prod'] } }),
  ],
  [
    'under Fn::Not and Fn::Or',
    (op) => ({
      Target: {
        'Fn::Not': [{ 'Fn::Or': [{ 'Fn::Equals': [op, 'nope'] }, { 'Fn::Equals': ['a', 'b'] }] }],
      },
    }),
  ],
];

function templateWith(conditions: Record<string, unknown>): CloudFormationTemplate {
  return {
    Parameters: { Env: { Type: 'String' } },
    Mappings: { M: { a: { b: 'prod' } } },
    Conditions: { IsProd: { 'Fn::Equals': [{ Ref: 'Env' }, 'prod'] }, ...conditions },
    Resources: {
      Marker: { Type: SSM, Condition: 'Target', Properties: { Type: 'String', Value: 'x' } },
      Always: { Type: SSM, Properties: { Type: 'String', Value: 'x' } },
    },
  } as unknown as CloudFormationTemplate;
}

async function evaluate(template: CloudFormationTemplate): Promise<Record<string, boolean>> {
  return new IntrinsicFunctionResolver('us-east-1').evaluateConditions({
    template,
    resources: {},
    parameters: { Env: 'prod' },
  });
}

describe('every shape CloudFormation refuses inside Conditions is refused (#9391)', () => {
  for (const [shape, operand, defect] of REFUSED) {
    for (const [placement, place] of PLACEMENTS) {
      it(`${shape} as ${placement}`, async () => {
        const template = templateWith(place(operand));
        const refusal = conditionSectionRefusal(template);
        expect(refusal).toBeInstanceOf(ConditionSectionRefusalError);
        expect(refusal!.message).toContain(`condition Target ${defect}`);
        expect(isMarkedNonRetryable(refusal!)).toBe(true);
        await expect(evaluate(template)).rejects.toSatisfy(isConditionSectionRefusal);
      });
    }
    it(`${shape} in a condition no resource reads`, async () => {
      const template = templateWith({
        Target: { 'Fn::Equals': ['a', 'a'] },
        Unused: { 'Fn::Equals': [operand, 'prod'] },
      });
      expect(conditionSectionRefusal(template)?.message).toContain(`condition Unused ${defect}`);
      await expect(evaluate(template)).rejects.toSatisfy(isConditionSectionRefusal);
    });
  }

  it('a Condition naming an undeclared condition', async () => {
    const template = templateWith({ Target: { 'Fn::Not': [{ Condition: 'Nope' }] } });
    expect(conditionSectionRefusal(template)?.message).toContain(
      'condition Target references undeclared condition Nope'
    );
    await expect(evaluate(template)).rejects.toSatisfy(isConditionSectionRefusal);
  });

  it("the issue's shape: Fn::If over a TRUE condition is refused, never evaluated false", async () => {
    const template = templateWith({
      Target: { 'Fn::Equals': [{ 'Fn::If': ['IsProd', 'big', 'small'] }, 'big'] },
    });
    await expect(evaluate(template)).rejects.toThrow(
      /CloudFormation refuses this template's Conditions section: condition Target uses Fn::If/
    );
  });

  it('names every defect of every condition in one refusal', () => {
    const message = conditionSectionRefusal(
      templateWith({
        Target: { 'Fn::Equals': [{ 'Fn::ImportValue': 'X' }, { Ref: 'Always' }] },
        Other: { 'Fn::Equals': [{ 'Fn::If': ['IsProd', 'a', 'b'] }, 'a'] },
      })
    )!.message;
    expect(message).toContain('condition Target uses Fn::ImportValue');
    expect(message).toContain('condition Target references resource Always');
    expect(message).toContain('condition Other uses Fn::If');
  });
});

describe('every shape CloudFormation accepts inside Conditions still evaluates (#9391)', () => {
  for (const [shape, operand, verdict] of ACCEPTED) {
    for (const [placement, place] of PLACEMENTS) {
      it(`${shape} as ${placement}`, async () => {
        const template = templateWith(place(operand));
        expect(conditionSectionRefusal(template)).toBeUndefined();
        // Not(Or(op == 'nope', false)) holds for every accepted operand here.
        const expected = placement === 'under Fn::Not and Fn::Or' ? true : verdict;
        expect((await evaluate(template))['Target']).toBe(expected);
      });
    }
  }

  it('a Ref or Condition naming a declared condition or parameter is no defect', () => {
    expect(
      conditionSectionRefusal(
        templateWith({ Target: { 'Fn::And': [{ Condition: 'IsProd' }, { 'Fn::Equals': [{ Ref: 'Env' }, 'prod'] }] } })
      )
    ).toBeUndefined();
  });

  it('walks a list longer than the engine\'s argument limit without throwing', () => {
    const long = Array.from({ length: 200_000 }, (_, i) => `v${i}`);
    const template = templateWith({
      Target: { 'Fn::Equals': [{ 'Fn::Select': ['0', long] }, 'v0'] },
      Mapped: { 'Fn::Equals': [{ 'Fn::Sub': ['${A}', Object.fromEntries(long.map((v) => [v, v]))] }, 'x'] },
    });
    expect(conditionSectionRefusal(template)).toBeUndefined();
  });

  it('a template with no Conditions section is no defect', () => {
    expect(conditionSectionRefusal({ Resources: {} } as unknown as CloudFormationTemplate)).toBeUndefined();
  });
});

describe('cdkd diff previews the refusal (#9391)', () => {
  const backend = {
    getState: async () => null,
    listStacks: async () => [],
  } as unknown as S3StateBackend;
  const state: StackState = {
    stackName: 'S',
    region: 'us-east-1',
    version: 16,
    lastModified: 0,
    outputs: {},
    resources: {},
  };
  const refused = templateWith({
    Target: { 'Fn::Equals': [{ 'Fn::If': ['IsProd', 'big', 'small'] }, 'big'] },
  });

  function registry(): ProviderRegistry {
    const r = new ProviderRegistry();
    registerAllProviders(r, providerClasses);
    return r;
  }

  it('blocks where the deploy runs this stack, so `cdkd diff` exits 3', async () => {
    const { blocking } = await computeStackDiff(
      structuredClone(state),
      refused,
      'us-east-1',
      'S',
      backend,
      new DiffCalculator(),
      { parameters: { Env: 'prod' }, preflight: { registry: registry() } }
    );
    expect(blocking.some((b) => b.includes('condition Target uses Fn::If'))).toBe(true);
  });

  it('warns where the deploy runs no engine for it', async () => {
    warns.length = 0;
    const { blocking } = await computeStackDiff(
      structuredClone(state),
      refused,
      'us-east-1',
      'S',
      backend,
      new DiffCalculator(),
      { parameters: { Env: 'prod' } }
    );
    expect(blocking.some((b) => b.includes('Fn::If'))).toBe(false);
    expect(warns.some((w) => w.includes('condition Target uses Fn::If'))).toBe(true);
  });

  it('CONTROL: an accepted Conditions section neither blocks nor warns about it', async () => {
    warns.length = 0;
    const { blocking } = await computeStackDiff(
      structuredClone(state),
      templateWith({ Target: { Condition: 'IsProd' } }),
      'us-east-1',
      'S',
      backend,
      new DiffCalculator(),
      { parameters: { Env: 'prod' }, preflight: { registry: registry() } }
    );
    expect(blocking.some((b) => b.includes('Conditions section'))).toBe(false);
    expect(warns.some((w) => w.includes('Conditions section'))).toBe(false);
  });
});

function deployedState(): StackState {
  return {
    version: STATE_SCHEMA_VERSION_CURRENT,
    region: 'us-east-1',
    stackName: 'S',
    resources: {
      Marker: {
        physicalId: 'marker-phys',
        resourceType: SSM,
        properties: { Type: 'String', Value: 'x' },
        observedProperties: { Type: 'String', Value: 'x' },
        attributes: {},
        dependencies: [],
      },
    },
    outputs: {},
    lastModified: 0,
  } as StackState;
}

describe('cdkd deploy refuses before it plans or writes anything (#9391)', () => {
  it('neither diffs, deletes the gated resource nor saves state', async () => {
    const provider = {
      create: vi.fn(),
      update: vi.fn(),
      delete: vi.fn(),
      getAttribute: vi.fn(),
      readCurrentState: vi.fn(async () => undefined),
    };
    const diffCalculator = {
      calculateDiff: vi.fn(async () => new Map<string, ResourceChange>()),
      hasChanges: vi.fn(() => true),
      filterByType: vi.fn(() => []),
    };
    const stateBackend = {
      getState: vi.fn(async () => ({ state: deployedState(), etag: 'etag-old' })),
      saveState: vi.fn(async () => 'etag-new'),
      loadRollbackJournal: vi.fn(async () => null),
      purgeRollbackJournalVersions: vi.fn(async () => undefined),
      rollbackJournalReadAbsent: vi.fn(() => false),
      warmConnections: vi.fn(async () => undefined),
      appendRollbackJournalSegment: vi.fn(async () => undefined),
      deleteRollbackJournal: vi.fn(async () => undefined),
    };
    const lockManager = {
      acquireLockWithRetry: vi.fn().mockResolvedValue(true),
      listRetiringExports: vi.fn(async () => undefined),
      releaseLock: vi.fn().mockResolvedValue(undefined),
    };
    const engine = new DeployEngine(
      stateBackend as never,
      lockManager as never,
      {
        buildGraph: vi.fn().mockReturnValue({}),
        getExecutionLevels: vi.fn().mockReturnValue([]),
        getDirectDependencies: vi.fn().mockReturnValue([]),
      } as never,
      diffCalculator as never,
      {
        getProvider: vi.fn().mockReturnValue(provider),
        getProviderFor: vi.fn().mockReturnValue({ provider, provisionedBy: 'sdk' }),
        getRegisteredTypes: vi.fn().mockReturnValue([]),
        validateResourceTypes: vi.fn(),
        validateResourceProperties: vi.fn(),
      } as never,
      { dryRun: false, parameters: { Env: 'prod' } },
      'us-east-1'
    );
    const template = templateWith({
      Target: { 'Fn::Equals': [{ 'Fn::If': ['IsProd', 'big', 'small'] }, 'big'] },
    });
    await expect(engine.deploy('S', template)).rejects.toSatisfy(isConditionSectionRefusal);
    expect(diffCalculator.calculateDiff).not.toHaveBeenCalled();
    expect(provider.delete).not.toHaveBeenCalled();
    expect(provider.create).not.toHaveBeenCalled();
    expect(stateBackend.saveState).not.toHaveBeenCalled();
    expect(lockManager.releaseLock).toHaveBeenCalled();
  });
});

describe('cdkd import warns of the refusal and evaluates the section as before (#9391)', () => {
  // Import records what an earlier deploy left in AWS: an unknown condition there would record an
  // Fn::If's other branch and lose its secret needles.
  it('warns once, naming the condition, and evaluates every condition', async () => {
    const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
    const template = templateWith({
      Target: { 'Fn::Equals': [{ 'Fn::If': ['IsProd', 'big', 'small'] }, 'big'] },
    });
    template.Parameters = { Env: { Type: 'String', Default: 'prod' } };
    await resolveImportedProperties(deployedState(), template, 'us-east-1', {} as never, logger as never);
    const lines = [...logger.warn.mock.calls, ...logger.debug.mock.calls].map((c) => String(c[0]));
    const warned = lines.filter((m) => m.includes('condition Target uses Fn::If'));
    expect(warned).toHaveLength(1);
    expect(warned[0]).toContain('cdkd deploy refuses this template');
    expect(lines.some((m) => m.includes('Template condition evaluation failed'))).toBe(false);
  });
});

describe('cdkd diff blocks even when its filter drops the refused condition (#9391)', () => {
  it('a refused condition over a secret-fed parameter still blocks', async () => {
    const r = new ProviderRegistry();
    registerAllProviders(r, providerClasses);
    const template = templateWith({
      Target: { 'Fn::Equals': [{ Ref: 'Env' }, { 'Fn::ImportValue': 'Shared' }] },
    });
    const { blocking } = await computeStackDiff(
      { ...deployedState(), resources: {} },
      template,
      'us-east-1',
      'S',
      { getState: async () => null, listStacks: async () => [] } as unknown as S3StateBackend,
      new DiffCalculator(),
      { parameters: { Env: '{{resolve:secretsmanager:env-secret}}' }, preflight: { registry: r } }
    );
    expect(blocking.some((b) => b.includes('condition Target uses Fn::ImportValue'))).toBe(true);
  });
});

describe("cdkd import's nested pre-check evaluates a refused section as before (#9391)", () => {
  it('answers each parameter-independent condition', async () => {
    const verdicts = await parameterIndependentVerdicts(
      {
        Conditions: {
          Never: { 'Fn::Equals': ['a', 'b'] },
          Junk: { 'Fn::Equals': [{ 'Fn::If': ['Never', 'a', 'b'] }, 'b'] },
        },
        Resources: {},
      } as unknown as CloudFormationTemplate,
      'us-east-1'
    );
    expect(verdicts).toEqual({ Never: false, Junk: true });
  });
});
