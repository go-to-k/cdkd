import { describe, it, expect, vi, beforeEach, afterEach } from 'vite-plus/test';

// NO_WAIT keeps the waiter and the pre-create name probe out of these cases.
beforeEach(() => {
  process.env['CDKD_NO_WAIT'] = 'true';
});
afterEach(() => {
  delete process.env['CDKD_NO_WAIT'];
});
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const { mockSend } = vi.hoisted(() => ({ mockSend: vi.fn() }));

vi.mock('@aws-sdk/client-ecs', async () => {
  const actual = await vi.importActual<typeof import('@aws-sdk/client-ecs')>('@aws-sdk/client-ecs');
  return {
    ...actual,
    ECSClient: vi.fn(() => ({
      send: mockSend,
      config: { region: () => Promise.resolve('us-east-1') },
    })),
  };
});

vi.mock('../../../src/utils/logger.js', () => {
  const childLogger = {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    child: vi.fn(function (this: unknown) { return this; }),
  };
  return {
    getLogger: () => ({
      child: () => childLogger,
      debug: vi.fn(),
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
    }),
  };
});

import { CreateServiceCommand, UpdateServiceCommand } from '@aws-sdk/client-ecs';
import {
  ECSProvider,
  CIRCUIT_BREAKER_THRESHOLD_CONFIGURATION_DEFAULT,
} from '../../../src/provisioning/providers/ecs-provider.js';

const TYPE = 'AWS::ECS::Service';
const SERVICE_ARN = 'arn:aws:ecs:us-east-1:123456789012:service/my-cluster/my-service';
const updateResponse = { service: { serviceArn: SERVICE_ARN, serviceName: 'my-service' } };

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const SCHEMA_FIXTURE_PATH = join(
  __dirname,
  '..',
  '..',
  'fixtures',
  'cfn-schemas',
  'AWS-ECS-Service.json'
);

interface EcsSchemaFixture {
  nestedPropertyPaths?: Record<string, string[]>;
  definitionShapes?: Record<string, Record<string, string>>;
  definitionRequired?: Record<string, string[]>;
}

const readSchemaFixture = (): EcsSchemaFixture =>
  JSON.parse(readFileSync(SCHEMA_FIXTURE_PATH, 'utf8')) as EcsSchemaFixture;

const baseProps = (): Record<string, unknown> => ({
  Cluster: 'my-cluster',
  TaskDefinition: 'my-task:1',
  DesiredCount: 0,
});

const findCommand = (ctor: unknown) =>
  mockSend.mock.calls.find((c) => c[0] instanceof (ctor as new (...args: never[]) => object))?.[0];

const FULL_BLOCK = {
  MaximumPercent: 200,
  MinimumHealthyPercent: 50,
  DeploymentCircuitBreaker: { Enable: true, Rollback: true },
};

/**
 * For top-level members and whole-block removal, the verbatim pass-through matches CloudFormation:
 * do not add normalization or a removal reset.
 */
describe('ECS Service DeploymentConfiguration sub-field semantics (#1225)', () => {
  let provider: ECSProvider;

  beforeEach(() => {
    mockSend.mockReset();
    provider = new ECSProvider();
  });

  const update = async (
    props: Record<string, unknown>,
    prev: Record<string, unknown>
  ): Promise<unknown> => {
    mockSend.mockResolvedValueOnce(updateResponse);
    const result = await provider.update('Svc', SERVICE_ARN, TYPE, props, prev);
    // mockReset drains an unconsumed primer silently, so the send count is asserted here.
    expect(mockSend).toHaveBeenCalledTimes(1);
    return result;
  };

  it('forwards a FULLY specified block verbatim (control polarity)', async () => {
    await update({ ...baseProps(), DeploymentConfiguration: FULL_BLOCK }, baseProps());

    expect(findCommand(UpdateServiceCommand).input.deploymentConfiguration).toEqual({
      maximumPercent: 200,
      minimumHealthyPercent: 50,
      deploymentCircuitBreaker: { enable: true, rollback: true },
    });
  });

  it('kept-but-partial block is forwarded VERBATIM — no dropped sub-field is synthesized', async () => {
    await update(
      { ...baseProps(), DeploymentConfiguration: { MaximumPercent: 150 } },
      { ...baseProps(), DeploymentConfiguration: FULL_BLOCK }
    );

    const sent = findCommand(UpdateServiceCommand).input.deploymentConfiguration;

    expect(sent).toEqual({ maximumPercent: 150 });

  });

  it('whole-block removal sends NO deploymentConfiguration — never a reset payload', async () => {
    await update(baseProps(), { ...baseProps(), DeploymentConfiguration: FULL_BLOCK });

    const input = findCommand(UpdateServiceCommand).input;

    expect(input.deploymentConfiguration).toBeUndefined();

    expect(findCommand(UpdateServiceCommand)).toBeDefined();
    expect(input.service).toBe(SERVICE_ARN);
  });

  it('never-present block stays absent — no reset is derived from an absence on both sides', async () => {
    await update(baseProps(), baseProps());

    const input = findCommand(UpdateServiceCommand).input;
    expect(input.deploymentConfiguration).toBeUndefined();
    expect(findCommand(UpdateServiceCommand)).toBeDefined();
  });

  it('the CREATE path forwards a partial block verbatim too', async () => {
    mockSend.mockResolvedValueOnce({
      service: { serviceArn: SERVICE_ARN, serviceName: 'my-service' },
    });

    await provider.create('Svc', TYPE, {
      ...baseProps(),
      ServiceName: 'my-service',
      DeploymentConfiguration: { MaximumPercent: 150 },
    });

    expect(mockSend).toHaveBeenCalledTimes(1);
    expect(findCommand(CreateServiceCommand).input.deploymentConfiguration).toEqual({
      maximumPercent: 150,
    });
  });

  it('the CREATE path forwards a partial NESTED struct verbatim too', async () => {
    mockSend.mockResolvedValueOnce({
      service: { serviceArn: SERVICE_ARN, serviceName: 'my-service' },
    });

    await provider.create('Svc', TYPE, {
      ...baseProps(),
      ServiceName: 'my-service',
      DeploymentConfiguration: { DeploymentCircuitBreaker: { Enable: false } },
    });

    expect(mockSend).toHaveBeenCalledTimes(1);
    expect(findCommand(CreateServiceCommand).input.deploymentConfiguration).toEqual({
      deploymentCircuitBreaker: { enable: false },
    });
  });

  it('a partial Alarms block is forwarded verbatim (the DeploymentAlarms twin)', async () => {
    // The previous side must carry an Alarms block, or a previous-side merge would have nothing to
    // contribute.
    await update(
      { ...baseProps(), DeploymentConfiguration: { Alarms: { Enable: true } } },
      {
        ...baseProps(),
        DeploymentConfiguration: {
          ...FULL_BLOCK,
          Alarms: { AlarmNames: ['live-alarm'], Enable: true, Rollback: true },
        },
      }
    );

    const sent = findCommand(UpdateServiceCommand).input.deploymentConfiguration;

    expect(sent).toEqual({ alarms: { enable: true } });
  });

  it('nested block missing a required sub-field is forwarded verbatim by the provider (pre-flight refuses it first, #1802)', async () => {
    await update(
      { ...baseProps(), DeploymentConfiguration: { DeploymentCircuitBreaker: { Enable: false } } },
      { ...baseProps(), DeploymentConfiguration: FULL_BLOCK }
    );

    const sent = findCommand(UpdateServiceCommand).input.deploymentConfiguration;

    expect(sent).toEqual({ deploymentCircuitBreaker: { enable: false } });
  });

  it('the nested blocks whose required-ness carries the depth-2 verdict are still modelled', () => {
    const schema = readSchemaFixture();
    const paths = schema.nestedPropertyPaths?.['DeploymentConfiguration'] ?? [];

    expect(paths).toContain('DeploymentCircuitBreaker.Enable');
    expect(paths).toContain('DeploymentCircuitBreaker.Rollback');
    expect(paths).toContain('Alarms.AlarmNames');
    expect(paths).toContain('Alarms.Enable');
    expect(paths).toContain('Alarms.Rollback');
  });

  it('the depth-2 verdict rests on required-ness, and the fixture now pins the actual lists (#1800)', () => {
    const schema = readSchemaFixture();
    const required = schema.definitionRequired ?? {};

    // Exact lists, not toContain: a member dropped from a required list must fail.
    expect(required['DeploymentCircuitBreaker']).toEqual(['Enable', 'Rollback']);
    expect(required['DeploymentAlarms']).toEqual(['AlarmNames', 'Enable', 'Rollback']);

    // Pin existence first: toBeUndefined() also passes if AWS renames or deletes these
    // definitions.
    expect(schema.definitionShapes?.['LinearConfiguration']).toBeDefined();
    expect(schema.definitionShapes?.['CanaryConfiguration']).toBeDefined();
    expect(required['LinearConfiguration']).toBeUndefined();
    expect(required['CanaryConfiguration']).toBeUndefined();
    expect(required['DeploymentLifecycleHook']).toEqual(['LifecycleStages']);

    // The toBeUndefined() checks would also pass with no definitionRequired section at all.
    expect(Object.keys(required).length).toBeGreaterThan(10);
  });
});

const LINEAR_FULL = {
  Strategy: 'LINEAR',
  BakeTimeInMinutes: 0,
  MaximumPercent: 200,
  MinimumHealthyPercent: 100,
  LinearConfiguration: { StepPercent: 33, StepBakeTimeInMinutes: 9 },
};
const CANARY_FULL = {
  Strategy: 'CANARY',
  BakeTimeInMinutes: 0,
  MaximumPercent: 200,
  MinimumHealthyPercent: 100,
  CanaryConfiguration: { CanaryPercent: 21, CanaryBakeTimeInMinutes: 9 },
};
const HOOK_FULL = {
  Strategy: 'CANARY',
  LifecycleHooks: [
    {
      TargetType: 'PAUSE',
      LifecycleStages: ['PRE_SCALE_UP'],
      TimeoutConfiguration: { TimeoutInMinutes: 31, Action: 'CONTINUE' },
    },
  ],
};

/**
 * AWS default-fills omitted nested members, so pass them through; it retains
 * DeploymentCircuitBreaker's optional ones, so cdkd resets those only on removal.
 */
describe('ECS Service DeploymentConfiguration optional nested blocks (#1806)', () => {
  let provider: ECSProvider;

  beforeEach(() => {
    mockSend.mockReset();
    provider = new ECSProvider();
  });

  /** mockReset drains an unconsumed primer silently, so exactly one send is asserted here. */
  const update = async (
    props: Record<string, unknown>,
    prev: Record<string, unknown>
  ): Promise<unknown> => {
    mockSend.mockResolvedValueOnce(updateResponse);
    const result = await provider.update('Svc', SERVICE_ARN, TYPE, props, prev);
    expect(mockSend).toHaveBeenCalledTimes(1);
    return result;
  };

  it('kept-but-partial LinearConfiguration is forwarded verbatim — StepBakeTimeInMinutes is NOT merged back', async () => {
    await update(
      {
        ...baseProps(),
        DeploymentConfiguration: { ...LINEAR_FULL, LinearConfiguration: { StepPercent: 44 } },
      },
      { ...baseProps(), DeploymentConfiguration: LINEAR_FULL }
    );

    const sent = findCommand(UpdateServiceCommand).input.deploymentConfiguration;

    expect(sent).toEqual({
      strategy: 'LINEAR',
      bakeTimeInMinutes: 0,
      maximumPercent: 200,
      minimumHealthyPercent: 100,
      linearConfiguration: { stepPercent: 44 },
    });
  });

  it('kept-but-partial CanaryConfiguration is forwarded verbatim (the sibling shape)', async () => {
    await update(
      {
        ...baseProps(),
        DeploymentConfiguration: { ...CANARY_FULL, CanaryConfiguration: { CanaryPercent: 30 } },
      },
      { ...baseProps(), DeploymentConfiguration: CANARY_FULL }
    );

    const sent = findCommand(UpdateServiceCommand).input.deploymentConfiguration;

    expect(sent).toEqual({
      strategy: 'CANARY',
      bakeTimeInMinutes: 0,
      maximumPercent: 200,
      minimumHealthyPercent: 100,
      canaryConfiguration: { canaryPercent: 30 },
    });
  });

  it('a LifecycleHooks element with a partial TimeoutConfiguration is forwarded verbatim (depth 3, inside an array)', async () => {
    await update(
      {
        ...baseProps(),
        DeploymentConfiguration: {
          ...HOOK_FULL,
          LifecycleHooks: [
            {
              TargetType: 'PAUSE',
              LifecycleStages: ['PRE_SCALE_UP'],
              TimeoutConfiguration: { TimeoutInMinutes: 45 },
            },
          ],
        },
      },
      { ...baseProps(), DeploymentConfiguration: HOOK_FULL }
    );

    const sent = findCommand(UpdateServiceCommand).input.deploymentConfiguration;

    expect(sent).toEqual({
      strategy: 'CANARY',
      lifecycleHooks: [
        {
          targetType: 'PAUSE',
          lifecycleStages: ['PRE_SCALE_UP'],
          timeoutConfiguration: { timeoutInMinutes: 45 },
        },
      ],
    });
  });

  it('a LifecycleHooks element missing the required LifecycleStages is still forwarded verbatim (AWS refuses it, so cdkd fails loudly)', async () => {
    await update(
      {
        ...baseProps(),
        DeploymentConfiguration: {
          ...HOOK_FULL,
          LifecycleHooks: [
            { TargetType: 'PAUSE', TimeoutConfiguration: { TimeoutInMinutes: 45 } },
          ],
        },
      },
      { ...baseProps(), DeploymentConfiguration: HOOK_FULL }
    );

    const sent = findCommand(UpdateServiceCommand).input.deploymentConfiguration;

    expect(sent).toEqual({
      strategy: 'CANARY',
      lifecycleHooks: [{ targetType: 'PAUSE', timeoutConfiguration: { timeoutInMinutes: 45 } }],
    });
  });

  it('the CREATE path forwards a partial LinearConfiguration verbatim too', async () => {
    mockSend.mockResolvedValueOnce({
      service: { serviceArn: SERVICE_ARN, serviceName: 'my-service' },
    });

    await provider.create('Svc', TYPE, {
      ...baseProps(),
      ServiceName: 'my-service',
      DeploymentConfiguration: { Strategy: 'LINEAR', LinearConfiguration: { StepPercent: 44 } },
    });

    expect(mockSend).toHaveBeenCalledTimes(1);
    expect(findCommand(CreateServiceCommand).input.deploymentConfiguration).toEqual({
      strategy: 'LINEAR',
      linearConfiguration: { stepPercent: 44 },
    });
  });

  it('a hook element missing TargetType is forwarded verbatim (AWS refuses it — the #1227 disposition)', async () => {
    await update(
      {
        ...baseProps(),
        DeploymentConfiguration: {
          ...HOOK_FULL,
          LifecycleHooks: [
            {
              LifecycleStages: ['PRE_SCALE_UP'],
              TimeoutConfiguration: { TimeoutInMinutes: 41, Action: 'CONTINUE' },
            },
          ],
        },
      },
      { ...baseProps(), DeploymentConfiguration: HOOK_FULL }
    );

    expect(findCommand(UpdateServiceCommand).input.deploymentConfiguration).toEqual({
      strategy: 'CANARY',
      lifecycleHooks: [
        {
          lifecycleStages: ['PRE_SCALE_UP'],
          timeoutConfiguration: { timeoutInMinutes: 41, action: 'CONTINUE' },
        },
      ],
    });
  });

  it('a SHORTENED LifecycleHooks array is forwarded verbatim — the array is replaced wholesale', async () => {
    await update(
      {
        ...baseProps(),
        DeploymentConfiguration: {
          ...HOOK_FULL,
          LifecycleHooks: [
            {
              TargetType: 'PAUSE',
              LifecycleStages: ['PRE_SCALE_UP'],
              TimeoutConfiguration: { TimeoutInMinutes: 51, Action: 'CONTINUE' },
            },
          ],
        },
      },
      {
        ...baseProps(),
        DeploymentConfiguration: {
          ...HOOK_FULL,
          LifecycleHooks: [
            ...(HOOK_FULL.LifecycleHooks as Array<Record<string, unknown>>),
            {
              TargetType: 'PAUSE',
              LifecycleStages: ['POST_SCALE_UP'],
              TimeoutConfiguration: { TimeoutInMinutes: 32, Action: 'CONTINUE' },
            },
          ],
        },
      }
    );

    const sent = findCommand(UpdateServiceCommand).input.deploymentConfiguration;

    expect(sent.lifecycleHooks).toHaveLength(1);
    expect(sent.lifecycleHooks).toEqual([
      {
        targetType: 'PAUSE',
        lifecycleStages: ['PRE_SCALE_UP'],
        timeoutConfiguration: { timeoutInMinutes: 51, action: 'CONTINUE' },
      },
    ]);
  });

  it('a partial ThresholdConfiguration inside a COMPLETE DeploymentCircuitBreaker is forwarded verbatim', async () => {
    await update(
      {
        ...baseProps(),
        DeploymentConfiguration: {
          DeploymentCircuitBreaker: {
            Enable: true,
            Rollback: true,
            ThresholdConfiguration: { Type: 'BOUNDED_PERCENT' },
          },
        },
      },
      {
        ...baseProps(),
        DeploymentConfiguration: {
          DeploymentCircuitBreaker: {
            Enable: true,
            Rollback: true,
            ThresholdConfiguration: { Type: 'BOUNDED_PERCENT', Value: 30 },
          },
        },
      }
    );

    expect(findCommand(UpdateServiceCommand).input.deploymentConfiguration).toEqual({
      deploymentCircuitBreaker: {
        enable: true,
        rollback: true,
        thresholdConfiguration: { type: 'BOUNDED_PERCENT' },
      },
    });
  });

  it('a dropped ResetOnHealthyTask is RESET to the AWS default — the fixed DIVERGENCE row (#1861)', async () => {
    await update(
      {
        ...baseProps(),
        // Siblings are declared on purpose: a rebuild that drops the `...desired` spread must fail
        // here.
        DeploymentConfiguration: {
          MaximumPercent: 175,
          MinimumHealthyPercent: 25,
          DeploymentCircuitBreaker: { Enable: true, Rollback: false },
        },
      },
      {
        ...baseProps(),
        DeploymentConfiguration: {
          MaximumPercent: 200,
          MinimumHealthyPercent: 50,
          DeploymentCircuitBreaker: { Enable: true, Rollback: true, ResetOnHealthyTask: false },
        },
      }
    );

    const sent = findCommand(UpdateServiceCommand).input.deploymentConfiguration;

    expect(sent).toEqual({
      maximumPercent: 175,
      minimumHealthyPercent: 25,
      deploymentCircuitBreaker: { enable: true, rollback: false, resetOnHealthyTask: true },
    });
    expect(Object.keys(sent)).toEqual([
      'maximumPercent',
      'minimumHealthyPercent',
      'deploymentCircuitBreaker',
    ]);
    // toEqual ignores explicit `undefined` keys, so the key set is pinned separately.
    expect(Object.keys(sent.deploymentCircuitBreaker)).toEqual([
      'enable',
      'rollback',
      'resetOnHealthyTask',
    ]);
  });

  it('a WHOLE dropped ThresholdConfiguration is RESET to the AWS default — the other half of #1861', async () => {
    await update(
      {
        ...baseProps(),
        DeploymentConfiguration: {
          DeploymentCircuitBreaker: { Enable: true, Rollback: false },
        },
      },
      {
        ...baseProps(),
        DeploymentConfiguration: {
          DeploymentCircuitBreaker: {
            Enable: true,
            Rollback: true,
            ThresholdConfiguration: { Type: 'COUNT', Value: 7 },
          },
        },
      }
    );

    const sent = findCommand(UpdateServiceCommand).input.deploymentConfiguration;

    expect(sent).toEqual({
      deploymentCircuitBreaker: {
        enable: true,
        rollback: false,
        thresholdConfiguration: { type: 'BOUNDED_PERCENT', value: 50 },
      },
    });
    expect(Object.keys(sent.deploymentCircuitBreaker)).toEqual([
      'enable',
      'rollback',
      'thresholdConfiguration',
    ]);
  });

  it('a NEVER-declared optional member is left absent even when the block itself changes (#1861)', async () => {
    // Rollback flips so the block really changes; a no-op update would not test this.
    await update(
      {
        ...baseProps(),
        DeploymentConfiguration: {
          DeploymentCircuitBreaker: { Enable: true, Rollback: true },
        },
      },
      {
        ...baseProps(),
        DeploymentConfiguration: {
          DeploymentCircuitBreaker: { Enable: true, Rollback: false },
        },
      }
    );

    expect(findCommand(UpdateServiceCommand).input.deploymentConfiguration).toEqual({
      deploymentCircuitBreaker: { enable: true, rollback: true },
    });
  });

  it('the ROLLBACK replay direction re-declares the member instead of resetting it (#1861 / #1609)', async () => {
    await update(
      {
        ...baseProps(),
        DeploymentConfiguration: {
          DeploymentCircuitBreaker: {
            Enable: true,
            Rollback: true,
            ResetOnHealthyTask: false,
            ThresholdConfiguration: { Type: 'COUNT', Value: 7 },
          },
        },
      },
      {
        ...baseProps(),
        DeploymentConfiguration: {
          DeploymentCircuitBreaker: { Enable: true, Rollback: false },
        },
      }
    );

    expect(findCommand(UpdateServiceCommand).input.deploymentConfiguration).toEqual({
      deploymentCircuitBreaker: {
        enable: true,
        rollback: true,
        resetOnHealthyTask: false,
        thresholdConfiguration: { type: 'COUNT', value: 7 },
      },
    });
  });

  it('a member declared on BOTH sides is forwarded UNCHANGED — presence alone must not trigger a reset (#1861)', async () => {
    // `false` on both sides is deliberate: a reset keyed on the previous side alone would send
    // `true`.
    await update(
      {
        ...baseProps(),
        DeploymentConfiguration: {
          DeploymentCircuitBreaker: { Enable: true, Rollback: false, ResetOnHealthyTask: false },
        },
      },
      {
        ...baseProps(),
        DeploymentConfiguration: {
          DeploymentCircuitBreaker: { Enable: true, Rollback: true, ResetOnHealthyTask: false },
        },
      }
    );

    expect(findCommand(UpdateServiceCommand).input.deploymentConfiguration).toEqual({
      deploymentCircuitBreaker: { enable: true, rollback: false, resetOnHealthyTask: false },
    });
  });

  it('a member CHANGED on both sides sends the new value, not the default (#1861)', async () => {
    await update(
      {
        ...baseProps(),
        DeploymentConfiguration: {
          DeploymentCircuitBreaker: { Enable: true, Rollback: true, ResetOnHealthyTask: false },
        },
      },
      {
        ...baseProps(),
        DeploymentConfiguration: {
          DeploymentCircuitBreaker: { Enable: true, Rollback: true, ResetOnHealthyTask: true },
        },
      }
    );

    expect(findCommand(UpdateServiceCommand).input.deploymentConfiguration).toEqual({
      deploymentCircuitBreaker: { enable: true, rollback: true, resetOnHealthyTask: false },
    });
  });

  it('the reset value is a FRESH object per call, never the shared module constant (#1861)', async () => {
    const removalProps = {
      ...baseProps(),
      DeploymentConfiguration: { DeploymentCircuitBreaker: { Enable: true, Rollback: false } },
    };
    const declaredPrev = {
      ...baseProps(),
      DeploymentConfiguration: {
        DeploymentCircuitBreaker: {
          Enable: true,
          Rollback: true,
          ThresholdConfiguration: { Type: 'COUNT', Value: 7 },
        },
      },
    };

    mockSend.mockResolvedValueOnce(updateResponse);
    await provider.update('Svc', SERVICE_ARN, TYPE, removalProps, declaredPrev);
    const first = findCommand(UpdateServiceCommand).input.deploymentConfiguration;
    (first.deploymentCircuitBreaker.thresholdConfiguration as { value: number }).value = 999;

    mockSend.mockReset();
    mockSend.mockResolvedValueOnce(updateResponse);
    await provider.update('Svc2', SERVICE_ARN, TYPE, removalProps, declaredPrev);
    expect(mockSend).toHaveBeenCalledTimes(1);

    const second = findCommand(UpdateServiceCommand).input.deploymentConfiguration;
    expect(second.deploymentCircuitBreaker.thresholdConfiguration).toEqual({
      type: 'BOUNDED_PERCENT',
      value: 50,
    });
    expect(second.deploymentCircuitBreaker.thresholdConfiguration).not.toBe(
      first.deploymentCircuitBreaker.thresholdConfiguration
    );
    // Assert the freeze directly: the copy assertions above still pass without Object.freeze.
    expect(Object.isFrozen(CIRCUIT_BREAKER_THRESHOLD_CONFIGURATION_DEFAULT)).toBe(true);
    expect(CIRCUIT_BREAKER_THRESHOLD_CONFIGURATION_DEFAULT).toEqual({
      type: 'BOUNDED_PERCENT',
      value: 50,
    });
  });

  it('a READBACK-shaped previous bag makes the presence test mean "the bag carried it" (#1861)', async () => {
    // Pins a known limit: with an AWS readback as the previous bag, an omitted member reads as
    // removed and is reset.
    await update(
      {
        ...baseProps(),
        DeploymentConfiguration: {
          DeploymentCircuitBreaker: { Enable: true, Rollback: false },
        },
      },
      {
        ...baseProps(),
        DeploymentConfiguration: {
          MaximumPercent: 200,
          MinimumHealthyPercent: 100,
          DeploymentCircuitBreaker: {
            Enable: true,
            Rollback: true,
            ResetOnHealthyTask: false,
            ThresholdConfiguration: { Type: 'COUNT', Value: 9 },
          },
        },
      }
    );

    expect(findCommand(UpdateServiceCommand).input.deploymentConfiguration).toEqual({
      deploymentCircuitBreaker: {
        enable: true,
        rollback: false,
        resetOnHealthyTask: true,
        thresholdConfiguration: { type: 'BOUNDED_PERCENT', value: 50 },
      },
    });
  });

  it('the removal reset applies with the circuit breaker DISABLED too (#1861)', async () => {
    await update(
      {
        ...baseProps(),
        DeploymentConfiguration: {
          DeploymentCircuitBreaker: { Enable: false, Rollback: false },
        },
      },
      {
        ...baseProps(),
        DeploymentConfiguration: {
          DeploymentCircuitBreaker: {
            Enable: false,
            Rollback: true,
            ResetOnHealthyTask: false,
            ThresholdConfiguration: { Type: 'COUNT', Value: 7 },
          },
        },
      }
    );

    expect(findCommand(UpdateServiceCommand).input.deploymentConfiguration).toEqual({
      deploymentCircuitBreaker: {
        enable: false,
        rollback: false,
        resetOnHealthyTask: true,
        thresholdConfiguration: { type: 'BOUNDED_PERCENT', value: 50 },
      },
    });
  });

  it('a MALFORMED DeploymentCircuitBreaker is passed through untouched, never rebuilt (#1861)', async () => {
    // Every value is truthy on purpose: a truthiness guard would send them down the rebuild arm.
    for (const malformed of ['oops', 42, [], ['a'], true] as unknown[]) {
      mockSend.mockReset();
      mockSend.mockResolvedValueOnce(updateResponse);
      await provider.update(
        'Svc',
        SERVICE_ARN,
        TYPE,
        {
          ...baseProps(),
          DeploymentConfiguration: { DeploymentCircuitBreaker: malformed },
        },
        {
          ...baseProps(),
          DeploymentConfiguration: {
            DeploymentCircuitBreaker: {
              Enable: true,
              Rollback: true,
              ResetOnHealthyTask: false,
              ThresholdConfiguration: { Type: 'COUNT', Value: 7 },
            },
          },
        }
      );

      const sent = findCommand(UpdateServiceCommand).input.deploymentConfiguration;
      const got: unknown = sent.deploymentCircuitBreaker;
      expect(got).toEqual(malformed);
      expect(got).not.toHaveProperty('resetOnHealthyTask');
      expect(got).not.toHaveProperty('thresholdConfiguration');
      // Check the value's kind, not index keys: the rebuild's spread turns strings and arrays into
      // plain objects.
      expect(typeof got).toBe(typeof malformed);
      expect(Array.isArray(got)).toBe(Array.isArray(malformed));
    }
  });

  it('a MALFORMED PREVIOUS DeploymentConfiguration yields the pass-through and does not throw (#1861)', async () => {
    // Regression guard only: relaxing the previous-side isPlainCfnObject guard does not fail this
    // test.
    await update(
      {
        ...baseProps(),
        DeploymentConfiguration: {
          DeploymentCircuitBreaker: { Enable: true, Rollback: false },
        },
      },
      { ...baseProps(), DeploymentConfiguration: 'not-an-object' }
    );

    expect(findCommand(UpdateServiceCommand).input.deploymentConfiguration).toEqual({
      deploymentCircuitBreaker: { enable: true, rollback: false },
    });
  });

  it('a removed member is NOT reset when the whole DeploymentCircuitBreaker block is gone (#1861)', async () => {
    await update(
      { ...baseProps(), DeploymentConfiguration: { MaximumPercent: 150 } },
      {
        ...baseProps(),
        DeploymentConfiguration: {
          MaximumPercent: 200,
          DeploymentCircuitBreaker: { Enable: true, Rollback: true, ResetOnHealthyTask: false },
        },
      }
    );

    expect(findCommand(UpdateServiceCommand).input.deploymentConfiguration).toEqual({
      maximumPercent: 150,
    });
  });

  it('the CREATE path never synthesizes the circuit-breaker defaults (#1861)', async () => {
    mockSend.mockResolvedValueOnce({
      service: { serviceArn: SERVICE_ARN, serviceName: 'my-service' },
    });

    await provider.create('Svc', TYPE, {
      ...baseProps(),
      ServiceName: 'my-service',
      DeploymentConfiguration: {
        DeploymentCircuitBreaker: { Enable: true, Rollback: true },
      },
    });

    expect(mockSend).toHaveBeenCalledTimes(1);
    expect(findCommand(CreateServiceCommand).input.deploymentConfiguration).toEqual({
      deploymentCircuitBreaker: { enable: true, rollback: true },
    });
  });

  it('an EMPTY nested block is forwarded verbatim — never dropped as "nothing to say"', async () => {
    await update(
      { ...baseProps(), DeploymentConfiguration: { ...LINEAR_FULL, LinearConfiguration: {} } },
      { ...baseProps(), DeploymentConfiguration: LINEAR_FULL }
    );

    const sent = findCommand(UpdateServiceCommand).input.deploymentConfiguration;

    expect(sent).toEqual({
      strategy: 'LINEAR',
      bakeTimeInMinutes: 0,
      maximumPercent: 200,
      minimumHealthyPercent: 100,
      linearConfiguration: {},
    });
  });

  it('the CREATE path forwards a partial CanaryConfiguration and a partial hook TimeoutConfiguration verbatim', async () => {
    mockSend.mockResolvedValueOnce({
      service: { serviceArn: SERVICE_ARN, serviceName: 'my-service' },
    });

    await provider.create('Svc', TYPE, {
      ...baseProps(),
      ServiceName: 'my-service',
      DeploymentConfiguration: {
        Strategy: 'CANARY',
        CanaryConfiguration: { CanaryPercent: 30 },
        LifecycleHooks: [
          {
            TargetType: 'PAUSE',
            LifecycleStages: ['PRE_SCALE_UP'],
            TimeoutConfiguration: { TimeoutInMinutes: 45 },
          },
        ],
      },
    });

    expect(mockSend).toHaveBeenCalledTimes(1);
    expect(findCommand(CreateServiceCommand).input.deploymentConfiguration).toEqual({
      strategy: 'CANARY',
      canaryConfiguration: { canaryPercent: 30 },
      lifecycleHooks: [
        {
          targetType: 'PAUSE',
          lifecycleStages: ['PRE_SCALE_UP'],
          timeoutConfiguration: { timeoutInMinutes: 45 },
        },
      ],
    });
  });

  it('DeploymentConfiguration stays drift-COMPARED, which is what makes the default-fill benign', () => {
    expect(provider.getDriftUnknownPaths(TYPE)).not.toContain('DeploymentConfiguration');
  });

  it('readCurrentState round-trips the AWS-filled block into the CFn shape the baseline compares against', async () => {
    mockSend.mockResolvedValueOnce({
      services: [
        {
          serviceArn: SERVICE_ARN,
          serviceName: 'my-service',
          status: 'ACTIVE',
          deploymentConfiguration: {
            strategy: 'LINEAR',
            linearConfiguration: { stepPercent: 44, stepBakeTimeInMinutes: 6 },
          },
        },
      ],
    });

    const observed = (await provider.readCurrentState?.(SERVICE_ARN, 'Svc', TYPE)) as
      | Record<string, unknown>
      | undefined;

    expect(observed?.['DeploymentConfiguration']).toEqual({
      Strategy: 'LINEAR',
      LinearConfiguration: { StepPercent: 44, StepBakeTimeInMinutes: 6 },
    });
  });

  it('the nested blocks this classification names are still modelled by the type', () => {
    const schema = readSchemaFixture();
    const paths = schema.nestedPropertyPaths?.['DeploymentConfiguration'] ?? [];
    const required = schema.definitionRequired ?? {};

    expect(paths).toContain('LinearConfiguration.StepPercent');
    expect(paths).toContain('LinearConfiguration.StepBakeTimeInMinutes');
    expect(paths).toContain('CanaryConfiguration.CanaryPercent');
    expect(paths).toContain('CanaryConfiguration.CanaryBakeTimeInMinutes');
    expect(paths).toContain('LifecycleHooks.LifecycleStages');
    expect(paths).toContain('LifecycleHooks.TimeoutConfiguration.Action');
    expect(paths).toContain('LifecycleHooks.TimeoutConfiguration.TimeoutInMinutes');
    expect(paths).toContain('DeploymentCircuitBreaker.ResetOnHealthyTask');
    expect(paths).toContain('DeploymentCircuitBreaker.ThresholdConfiguration.Value');

    // A missing key means nothing is required.
    expect(required['LinearConfiguration']).toBeUndefined();
    expect(required['CanaryConfiguration']).toBeUndefined();
    expect(required['DeploymentLifecycleHook']).toEqual(['LifecycleStages']);
    expect(required['ThresholdConfiguration']).toEqual(['Type', 'Value']);
    expect(required['DeploymentCircuitBreaker']).toEqual(['Enable', 'Rollback']);
    expect(required['HookTimeoutConfig']).toBeUndefined();
  });
});
