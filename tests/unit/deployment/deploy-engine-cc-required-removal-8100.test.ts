/**
 * go-to-k/cdkd#8100: a removal of a required top-level property the
 * registry-wide pre-flight enforces (go-to-k/cdkd#8082) is no longer a row of
 * `CC_TOP_LEVEL_REMOVALS`. It must still be refused before any provider call,
 * now by the pre-flight.
 *
 * Driven through `DeployEngine.deploy` with the REAL `DiffCalculator` and the
 * REAL `ProviderRegistry.validateResourceProperties`, on the #8082 instance:
 * an `AWS::ElasticLoadBalancingV2::ListenerRule` whose `Actions` is removed
 * (Cloud Control's handler kept the old actions and reported success).
 */
import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';
import { DeployEngine } from '../../../src/deployment/deploy-engine.js';
import { DiffCalculator } from '../../../src/analyzer/diff-calculator.js';
import { DagBuilder } from '../../../src/analyzer/dag-builder.js';
import { ProviderRegistry } from '../../../src/provisioning/provider-registry.js';
import {
  CC_TOP_LEVEL_REMOVALS,
  findCcTopLevelRemovalRefusals,
} from '../../../src/provisioning/cc-top-level-removals.js';
import { previewTypeAndServiceTokenRefusals } from '../../../src/cli/commands/diff-recursive/refusals.js';
import { computeStackDiff } from '../../../src/cli/commands/diff-recursive.js';
import type { CloudFormationTemplate } from '../../../src/types/resource.js';
import type { ResourceChange, ResourceState, StackState } from '../../../src/types/state.js';
import { STATE_SCHEMA_VERSION_CURRENT } from '../../../src/types/state.js';

vi.mock('../../../src/utils/logger.js', () => {
  const fns = {
    setLevel: vi.fn(),
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    child: () => fns,
  };
  return { getLogger: () => fns };
});

const renderer = {
  start: vi.fn(),
  stop: vi.fn(),
  addTask: vi.fn(),
  removeTask: vi.fn(),
  updateTaskLabel: vi.fn(),
  printAbove: (write: () => void) => write(),
};
vi.mock('../../../src/utils/live-renderer.js', () => ({ getLiveRenderer: () => renderer }));

vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({
    cloudFormation: {
      send: vi.fn(() =>
        Promise.reject(
          Object.assign(new Error('not authorized to perform: cloudformation:DescribeType'), {
            name: 'AccessDeniedException',
            $metadata: { httpStatusCode: 403 },
          })
        )
      ),
    },
    sts: { send: vi.fn().mockResolvedValue({ Account: '123456789012' }) },
  }),
}));

vi.mock('p-limit', () => ({ default: vi.fn(() => <T>(fn: () => T) => fn()) }));

const REGION = 'us-east-1';
const STACK = 'listener-rule-stack';
const TYPE = 'AWS::ElasticLoadBalancingV2::ListenerRule';
const LISTENER = 'arn:aws:elasticloadbalancing:us-east-1:123456789012:listener/app/a/b/c';
const ACTIONS = [{ Type: 'fixed-response', FixedResponseConfig: { StatusCode: '200' } }];
const CONDITIONS = [{ Field: 'path-pattern', PathPatternConfig: { Values: ['/a'] } }];

type Provider = Record<string, ReturnType<typeof vi.fn>>;
type Backend = { getState: ReturnType<typeof vi.fn>; saveState: ReturnType<typeof vi.fn> };

function realValidator(): ProviderRegistry['validateResourceProperties'] {
  const registry = new ProviderRegistry();
  (registry as unknown as { logger: Record<string, unknown> }).logger = {
    info: vi.fn(),
    warn: vi.fn(),
    debug: vi.fn(),
    error: vi.fn(),
  };
  return registry.validateResourceProperties.bind(registry);
}

function makeEngine(provider: Provider, stateBackend: Backend) {
  return new DeployEngine(
    stateBackend as never,
    {
      acquireLockWithRetry: vi.fn().mockResolvedValue(true),
      releaseLock: vi.fn().mockResolvedValue(undefined),
    } as never,
    new DagBuilder(),
    new DiffCalculator(),
    {
      getProvider: vi.fn().mockReturnValue(provider),
      getProviderFor: vi.fn().mockReturnValue({ provider, provisionedBy: 'cc-api' }),
      getRegisteredTypes: vi.fn().mockReturnValue([]),
      validateResourceTypes: vi.fn(),
      validateResourceProperties: realValidator(),
      ccRouteUnavailableReason: vi.fn().mockReturnValue(undefined),
    } as never,
    { dryRun: false },
    REGION,
    {
      updateForStack: vi.fn().mockResolvedValue(undefined),
      prefetch: vi.fn().mockResolvedValue(undefined),
      lookup: vi.fn().mockResolvedValue(null),
      patchEntry: vi.fn().mockResolvedValue(undefined),
    } as never
  );
}

function provider(): Provider {
  return {
    create: vi.fn(),
    delete: vi.fn().mockResolvedValue(undefined),
    getAttribute: vi.fn(),
    readCurrentState: vi.fn().mockResolvedValue(undefined),
    update: vi.fn((_id: string, physicalId: string) =>
      Promise.resolve({ physicalId, wasReplaced: false, attributes: {} })
    ),
  };
}

const FULL = { ListenerArn: LISTENER, Actions: ACTIONS, Conditions: CONDITIONS, Priority: 10 };

function backend(): Backend {
  const state: StackState = {
    version: STATE_SCHEMA_VERSION_CURRENT,
    region: REGION,
    stackName: STACK,
    outputs: {},
    lastModified: 0,
    resources: {
      Rule: {
        physicalId: `${LISTENER}/rule`,
        resourceType: TYPE,
        provisionedBy: 'cc-api',
        properties: structuredClone(FULL),
        attributes: {},
        dependencies: [],
      } as ResourceState,
    },
  };
  return {
    getState: vi.fn().mockResolvedValue({ state: structuredClone(state), etag: 'e' }),
    saveState: vi.fn().mockResolvedValue('e2'),
  };
}

const template = (props: Record<string, unknown>): CloudFormationTemplate => ({
  Resources: { Rule: { Type: TYPE, Properties: props } },
});

beforeEach(() => vi.clearAllMocks());

describe('DeployEngine - a required ListenerRule property removed (#8100, #8082)', () => {
  it('holds no CC_TOP_LEVEL_REMOVALS row for it: the pre-flight decides it', () => {
    expect(CC_TOP_LEVEL_REMOVALS.get(TYPE)?.['Actions']).toBeUndefined();
    expect(
      findCcTopLevelRemovalRefusals({
        changes: new Map([
          [
            'Rule',
            {
              logicalId: 'Rule',
              changeType: 'UPDATE',
              resourceType: TYPE,
              propertyChanges: [
                { path: 'Actions', oldValue: ACTIONS, newValue: undefined, requiresReplacement: false },
              ],
            },
          ],
        ]),
        stateResources: {
          Rule: { physicalId: 'p', resourceType: TYPE, properties: FULL, attributes: {}, dependencies: [] },
        },
      })
    ).toEqual([]);
  });

  for (const removed of ['Actions', 'Conditions', 'Priority']) {
    it(`refuses a removed ${removed} before any provider call and saves nothing`, async () => {
      const p = provider();
      const stateBackend = backend();
      const { [removed]: _gone, ...rest } = FULL as Record<string, unknown>;
      let error: Error | undefined;
      try {
        await makeEngine(p, stateBackend).deploy(STACK, template(rest));
      } catch (e) {
        error = e as Error;
      }
      expect(error?.message).toContain(`Rule (${TYPE}): missing required property ${removed}`);
      expect(error?.message).toContain('so nothing was deployed');
      expect(p['update']).not.toHaveBeenCalled();
      expect(p['create']).not.toHaveBeenCalled();
      expect(p['delete']).not.toHaveBeenCalled();
      expect(stateBackend.saveState).not.toHaveBeenCalled();
    });
  }

  it('still updates the rule when the required properties stay declared', async () => {
    const p = provider();
    await makeEngine(p, backend()).deploy(STACK, template({ ...FULL, Priority: 11 }));
    expect(p['update']).toHaveBeenCalledTimes(1);
  });
});

describe("cdkd diff's preview blocks on the same removal (#8100)", () => {
  const record = (): Record<string, ResourceState> => ({
    Rule: {
      physicalId: 'p',
      resourceType: TYPE,
      properties: structuredClone(FULL),
      attributes: {},
      dependencies: [],
    } as ResourceState,
  });
  const change = (
    desiredProperties: Record<string, unknown> | undefined,
    changeType: ResourceChange['changeType'] = 'UPDATE'
  ): Map<string, ResourceChange> =>
    new Map([
      [
        'Rule',
        {
          logicalId: 'Rule',
          changeType,
          resourceType: TYPE,
          ...(desiredProperties !== undefined && { desiredProperties }),
        },
      ],
    ]);
  const blocking = (changes: Map<string, ResourceChange>) =>
    previewTypeAndServiceTokenRefusals(changes, record(), (t) => t).blocking;
  const { Actions: _a, ...withoutActions } = FULL as Record<string, unknown>;

  it('adds one blocking reason naming the property, never its value', () => {
    const reasons = blocking(change(withoutActions));
    expect(reasons).toHaveLength(1);
    expect(reasons[0]).toBe(
      `Rule (${TYPE}): missing required property Actions. CloudFormation refuses the same ` +
        'template, and cdkd deploy refuses it before any AWS call; declare the property.'
    );
    expect(reasons[0]).not.toContain('fixed-response');
  });

  it('blocks a property removed through AWS::NoValue, and an unchanged row missing one', () => {
    expect(blocking(change({ ...FULL, Actions: { Ref: 'AWS::NoValue' } }))).toHaveLength(1);
    expect(blocking(change(withoutActions, 'NO_CHANGE'))).toHaveLength(1);
    expect(blocking(change(withoutActions, 'CREATE'))).toHaveLength(1);
  });

  it('adds nothing while every required property is declared, for an Fn::If, or a DELETE', () => {
    expect(blocking(change(FULL))).toEqual([]);
    expect(
      blocking(change({ ...FULL, Actions: { 'Fn::If': ['C', ACTIONS, { Ref: 'AWS::NoValue' }] } }))
    ).toEqual([]);
    expect(blocking(change(undefined, 'DELETE'))).toEqual([]);
  });
});

describe("a refusal on a row whose Condition the diff could not settle is a warning (#8100 review)", () => {
  const withCondition = (props: Record<string, unknown>): CloudFormationTemplate => ({
    Resources: { Rule: { Type: TYPE, Condition: 'Gate', Properties: props } },
  });
  const records = (): Record<string, ResourceState> => ({
    Rule: { physicalId: 'p', resourceType: TYPE, properties: structuredClone(FULL), attributes: {}, dependencies: [] } as ResourceState,
  });
  const { Actions: _a, ...withoutActions } = FULL as Record<string, unknown>;
  const changes = (): Map<string, ResourceChange> =>
    new Map([
      [
        'Rule',
        {
          logicalId: 'Rule',
          changeType: 'UPDATE',
          resourceType: TYPE,
          desiredProperties: withoutActions,
          propertyChanges: [
            { path: 'Actions', oldValue: ACTIONS, newValue: undefined, requiresReplacement: false },
          ],
        },
      ],
    ]);

  it('warns, hedged on the condition, when it is not settled', () => {
    const { blocking, warnings } = previewTypeAndServiceTokenRefusals(
      changes(),
      records(),
      (t) => t,
      undefined,
      { template: withCondition(withoutActions), conditions: { Gate: true }, stillUnknown: ['Gate'] }
    );
    expect(blocking).toEqual([]);
    expect(warnings).toEqual([
      `If condition Gate holds on deploy: Rule (${TYPE}): missing required property Actions. ` +
        'CloudFormation refuses the same template, and cdkd deploy refuses it before any AWS call; declare the property.',
    ]);
  });

  it('blocks when the condition is settled, or the row has none', () => {
    for (const t of [withCondition(withoutActions), template(withoutActions)]) {
      const { blocking, warnings } = previewTypeAndServiceTokenRefusals(
        changes(),
        records(),
        (t) => t,
        undefined,
        { template: t, conditions: { Gate: true }, stillUnknown: [] }
      );
      expect(blocking).toHaveLength(1);
      expect(warnings).toEqual([]);
    }
  });
});

describe('cdkd diff end to end: a template without a required property blocks (#8100)', () => {
  const state = (): StackState => ({
    version: STATE_SCHEMA_VERSION_CURRENT,
    region: REGION,
    stackName: STACK,
    outputs: {},
    lastModified: 0,
    resources: {
      Rule: {
        physicalId: 'p',
        resourceType: TYPE,
        provisionedBy: 'cc-api',
        properties: structuredClone(FULL),
        attributes: {},
        dependencies: [],
      } as ResourceState,
    },
  });
  const diff = (props: Record<string, unknown>) =>
    computeStackDiff(
      state(),
      template(props),
      REGION,
      STACK,
      { getState: async () => null } as never,
      new DiffCalculator()
    );

  it('names the missing property in the blocking reasons', async () => {
    const { [`Actions`]: _gone, ...rest } = FULL as Record<string, unknown>;
    const result = await diff(rest);
    expect(result.blocking).toEqual([
      `Rule (${TYPE}): missing required property Actions. CloudFormation refuses the same ` +
        'template, and cdkd deploy refuses it before any AWS call; declare the property.',
    ]);
  });

  it('only warns for a resource on a condition the diff cannot settle (an unbound parameter)', async () => {
    const { Actions: _gone, ...rest } = FULL as Record<string, unknown>;
    const gated = {
      Parameters: { Flag: { Type: 'String' } },
      Conditions: { Gate: { 'Fn::Equals': [{ Ref: 'Flag' }, 'on'] } },
      Resources: { Rule: { Type: TYPE, Condition: 'Gate', Properties: rest } },
    } as unknown as CloudFormationTemplate;
    const { getLogger } = await import('../../../src/utils/logger.js');
    const warn = getLogger().warn as ReturnType<typeof vi.fn>;
    warn.mockClear();
    const result = await computeStackDiff(
      state(),
      gated,
      REGION,
      STACK,
      { getState: async () => null } as never,
      new DiffCalculator()
    );
    expect(result.blocking).toEqual([]);
    expect(warn.mock.calls.map(([m]) => String(m))).toContainEqual(
      `If condition Gate holds on deploy: Rule (${TYPE}): missing required property Actions. ` +
        'CloudFormation refuses the same template, and cdkd deploy refuses it before any AWS call; declare the property.'
    );
  });

  it('blocks nothing when the template declares it', async () => {
    expect((await diff({ ...FULL, Priority: 11 })).blocking).toEqual([]);
  });
});
