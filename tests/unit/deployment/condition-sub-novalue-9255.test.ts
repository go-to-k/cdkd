/**
 * A condition whose Fn::Sub variable is no string (AWS::NoValue, or a list) is a template
 * CloudFormation rejects at validation (#9255). Condition evaluation re-raises that refusal instead of reading it as false,
 * which would prune, and so delete, the resources gated on it. Pinned on each route that evaluates
 * conditions and plans from them: the resolver entry deploy calls, the deploy itself (no removal is
 * planned or sent) and `cdkd diff` (no DELETE, a warning naming the refusal).
 */
import { describe, it, expect, vi } from 'vite-plus/test';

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
import { DeployEngine } from '../../../src/deployment/deploy-engine.js';
import { DiffCalculator } from '../../../src/analyzer/diff-calculator.js';
import { computeStackDiff } from '../../../src/cli/commands/diff-recursive.js';
import { SubValueRefusalError } from '../../../src/utils/error-handler.js';
import type { CloudFormationTemplate } from '../../../src/types/resource.js';
import type { ResourceChange, StackState } from '../../../src/types/state.js';
import { STATE_SCHEMA_VERSION_CURRENT } from '../../../src/types/state.js';
import type { S3StateBackend } from '../../../src/state/s3-state-backend.js';

const SSM = 'AWS::SSM::Parameter';
const NO_VALUE_IF = { 'Fn::If': ['Never', 'x', { Ref: 'AWS::NoValue' }] };

/** Each condition shape that reaches the refusal, directly or through another condition. */
const SHAPES: ReadonlyArray<{ name: string; conditions: Record<string, unknown> }> = [
  {
    name: '${AWS::NoValue} on both sides of Fn::Equals',
    conditions: {
      Gate: { 'Fn::Equals': [{ 'Fn::Sub': '${AWS::NoValue}' }, { 'Fn::Sub': '${AWS::NoValue}' }] },
    },
  },
  {
    name: 'a variable-map value from an Fn::If selecting AWS::NoValue',
    conditions: {
      Never: { 'Fn::Equals': ['a', 'b'] },
      Gate: { 'Fn::Equals': [{ 'Fn::Sub': ['v-${V}', { V: NO_VALUE_IF }] }, 'v-'] },
    },
  },
  {
    name: 'a list-valued variable before an AWS::NoValue one',
    conditions: {
      Never: { 'Fn::Equals': ['a', 'b'] },
      Gate: {
        'Fn::Equals': [
          { 'Fn::Sub': ['${L}-${V}', { L: { 'Fn::Split': [',', 'a,b'] }, V: NO_VALUE_IF }] },
          'x',
        ],
      },
    },
  },
  {
    name: 'a list-valued variable, which CloudFormation rejects as well',
    conditions: {
      Gate: { 'Fn::Equals': [{ 'Fn::Sub': ['${L}', { L: { 'Fn::Split': [',', 'a,b'] } }] }, 'x'] },
    },
  },
  {
    name: 'a condition reading another that substitutes AWS::NoValue',
    conditions: {
      Inner: { 'Fn::Equals': [{ 'Fn::Sub': 'a-${AWS::NoValue}' }, 'a-'] },
      Gate: { 'Fn::Not': [{ Condition: 'Inner' }] },
    },
  },
];

function templateFor(conditions: Record<string, unknown>): CloudFormationTemplate {
  return {
    Conditions: conditions,
    Resources: {
      Gated: { Type: SSM, Condition: 'Gate', Properties: { Type: 'String', Value: 'v' } },
    },
  } as unknown as CloudFormationTemplate;
}

function deployedState(): StackState {
  return {
    version: STATE_SCHEMA_VERSION_CURRENT,
    region: 'us-east-1',
    stackName: 'S',
    resources: {
      Gated: {
        physicalId: 'gated-phys',
        resourceType: SSM,
        properties: { Type: 'String', Value: 'v' },
        observedProperties: { Type: 'String', Value: 'v' },
        attributes: {},
        dependencies: [],
      },
    },
    outputs: {},
    lastModified: 0,
  } as StackState;
}

describe('condition evaluation re-raises an AWS::NoValue Fn::Sub refusal (#9255)', () => {
  for (const shape of SHAPES) {
    it(`evaluateConditions: ${shape.name}`, async () => {
      const template = templateFor(shape.conditions);
      await expect(
        new IntrinsicFunctionResolver('us-east-1').evaluateConditions({ template, resources: {} })
      ).rejects.toBeInstanceOf(SubValueRefusalError);
    });
  }

  it('CONTROL: a condition that fails for another reason is still assumed false', async () => {
    const template = templateFor({ Gate: { 'Fn::Equals': [{ 'Fn::Base64': ['list'] }, 'x'] } });
    const conditions = await new IntrinsicFunctionResolver('us-east-1').evaluateConditions({
      template,
      resources: {},
    });
    expect(conditions['Gate']).toBe(false);
  });
});

describe('cdkd deploy plans no removal for a resource gated on such a condition (#9255)', () => {
  /** Built per test: a module-scope default would be wiped by `mockReset`. */
  function doubles() {
    return {
      provider: {
        create: vi.fn(),
        update: vi.fn(),
        delete: vi.fn(),
        getAttribute: vi.fn(),
        readCurrentState: vi.fn(async () => undefined),
      },
      diffCalculator: {
        calculateDiff: vi.fn(async () => new Map<string, ResourceChange>()),
        hasChanges: vi.fn(() => true),
        filterByType: vi.fn(() => []),
      },
      stateBackend: {
        getState: vi.fn(async () => ({ state: deployedState(), etag: 'etag-old' })),
        saveState: vi.fn(async () => 'etag-new'),
        loadRollbackJournal: vi.fn(async () => null),
        purgeRollbackJournalVersions: vi.fn(async () => undefined),
        rollbackJournalReadAbsent: vi.fn(() => false),
        warmConnections: vi.fn(async () => undefined),
        appendRollbackJournalSegment: vi.fn(async () => undefined),
        deleteRollbackJournal: vi.fn(async () => undefined),
      },
    };
  }

  for (const shape of SHAPES) {
    it(`deploy: ${shape.name}`, async () => {
      const { provider, diffCalculator, stateBackend } = doubles();
      const engine = new DeployEngine(
        stateBackend as never,
        {
          acquireLockWithRetry: vi.fn().mockResolvedValue(true),
          listRetiringExports: vi.fn(async () => undefined),
          releaseLock: vi.fn().mockResolvedValue(undefined),
        } as never,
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
        { dryRun: false },
        'us-east-1'
      );

      await expect(engine.deploy('S', templateFor(shape.conditions))).rejects.toThrow(
        /resolves to (AWS::NoValue|a list)/
      );
      expect(diffCalculator.calculateDiff).not.toHaveBeenCalled();
      expect(provider.delete).not.toHaveBeenCalled();
      expect(stateBackend.saveState).not.toHaveBeenCalled();
    });
  }
});

describe('cdkd diff shows no DELETE for a resource gated on such a condition (#9255)', () => {
  const backend = {
    getState: async () => null,
    saveState: vi.fn(),
    putState: vi.fn(),
    deleteState: vi.fn(),
  } as unknown as S3StateBackend;

  for (const shape of SHAPES) {
    it(`diff: ${shape.name}`, async () => {
      warns.length = 0;
      const { changes } = await computeStackDiff(
        deployedState(),
        templateFor(shape.conditions),
        'us-east-1',
        'S',
        backend,
        new DiffCalculator()
      );
      const deletes = [...changes.values()].filter((c) => c.changeType === 'DELETE');
      expect(deletes).toEqual([]);
      const line = warns.find((w) => w.includes('Diff condition evaluation for stack'));
      expect(line).toMatch(/resolves to (AWS::NoValue|a list)/);
      expect(line).toContain('`cdkd deploy` refuses this template.');
    });
  }
});
