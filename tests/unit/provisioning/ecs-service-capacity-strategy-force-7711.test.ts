import { describe, it, expect, vi, beforeEach, afterEach } from 'vite-plus/test';

// go-to-k/cdkd#7711: ECS refuses a changed CapacityProviderStrategy, and a
// switch from a launch type to a strategy, unless the same UpdateService
// forces a new deployment. These cases pin the wire shape; --no-wait keeps the
// steady-state waiter out of them (ecs-service-full-wait.test.ts owns it).
beforeEach(() => {
  process.env['CDKD_NO_WAIT'] = 'true';
});
afterEach(() => {
  delete process.env['CDKD_NO_WAIT'];
});

const { mockSend, warnSpy } = vi.hoisted(() => ({
  mockSend: vi.fn(),
  warnSpy: vi.fn(),
}));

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
    warn: warnSpy,
    error: vi.fn(),
    child: vi.fn(function (this: unknown) {
      return this;
    }),
  };
  return {
    getLogger: () => ({
      child: () => childLogger,
      debug: vi.fn(),
      info: vi.fn(),
      warn: warnSpy,
      error: vi.fn(),
    }),
  };
});

import { DescribeServicesCommand, UpdateServiceCommand } from '@aws-sdk/client-ecs';
import { ECSProvider } from '../../../src/provisioning/providers/ecs-provider.js';
import { capacityProviderStrategyChanged } from '../../../src/provisioning/providers/ecs/shared.js';

const TYPE = 'AWS::ECS::Service';
const SERVICE_ARN = 'arn:aws:ecs:us-east-1:123456789012:service/my-cluster/my-service';
const updateResponse = { service: { serviceArn: SERVICE_ARN, serviceName: 'my-service' } };

const base = (extra: Record<string, unknown> = {}): Record<string, unknown> => ({
  Cluster: 'my-cluster',
  TaskDefinition: 'my-task:1',
  DesiredCount: 0,
  ...extra,
});

/** The strategy the issue's CloudFormation A/B started from. */
const STRATEGY = [
  { CapacityProvider: 'FARGATE', Weight: 2, Base: 1 },
  { CapacityProvider: 'FARGATE_SPOT', Weight: 1 },
];

describe('CapacityProviderStrategy change forces a new deployment (go-to-k/cdkd#7711)', () => {
  let provider: ECSProvider;

  beforeEach(() => {
    mockSend.mockReset();
    warnSpy.mockReset();
    mockSend.mockResolvedValue(updateResponse);
    provider = new ECSProvider();
  });

  const updateInputs = () =>
    (
      mockSend.mock.calls
        .map((c) => c[0])
        .filter((cmd) => cmd instanceof UpdateServiceCommand) as UpdateServiceCommand[]
    ).map((cmd) => cmd.input);

  /** Runs update() and returns its one UpdateService input. */
  const update = async (
    props: Record<string, unknown>,
    prev: Record<string, unknown>,
    context?: Parameters<ECSProvider['update']>[5]
  ) => {
    await provider.update('Svc', SERVICE_ARN, TYPE, props, prev, context);
    const inputs = updateInputs();
    expect(inputs).toHaveLength(1);
    return inputs[0]!;
  };

  /** ECS's answer to an unforced strategy change, as measured (#7711). */
  const forceRefusal = (): Error =>
    Object.assign(
      new Error(
        'When switching from launch type to capacity provider strategy on an existing service, or making a change to a capacity provider strategy on a service that is already using one, you must force a new deployment.'
      ),
      { name: 'InvalidParameterException' }
    );

  /** ECS refusing every unforced UpdateService, accepting a forced one. */
  const refuseUnforced = () =>
    mockSend.mockImplementation(async (cmd: unknown) => {
      if (cmd instanceof UpdateServiceCommand && cmd.input.forceNewDeployment !== true) {
        throw forceRefusal();
      }
      return updateResponse;
    });

  describe('template deploy', () => {
    it('a Weight change (2 -> 3) sends the new strategy with forceNewDeployment', async () => {
      const input = await update(
        base({
          CapacityProviderStrategy: [
            { CapacityProvider: 'FARGATE', Weight: 3, Base: 1 },
            { CapacityProvider: 'FARGATE_SPOT', Weight: 1 },
          ],
        }),
        base({ CapacityProviderStrategy: STRATEGY })
      );
      expect(input.capacityProviderStrategy).toEqual([
        { capacityProvider: 'FARGATE', weight: 3, base: 1 },
        { capacityProvider: 'FARGATE_SPOT', weight: 1 },
      ]);
      expect(input.forceNewDeployment).toBe(true);
    });

    it('a dropped Base forces (ECS resets it to 0, as CloudFormation does)', async () => {
      const input = await update(
        base({
          CapacityProviderStrategy: [
            { CapacityProvider: 'FARGATE', Weight: 2 },
            { CapacityProvider: 'FARGATE_SPOT', Weight: 1 },
          ],
        }),
        base({ CapacityProviderStrategy: STRATEGY })
      );
      expect(input.forceNewDeployment).toBe(true);
    });

    it('a dropped Weight forces (ECS resets it to 0, as CloudFormation does)', async () => {
      const input = await update(
        base({
          CapacityProviderStrategy: [
            { CapacityProvider: 'FARGATE', Base: 1 },
            { CapacityProvider: 'FARGATE_SPOT', Weight: 1 },
          ],
        }),
        base({ CapacityProviderStrategy: STRATEGY })
      );
      expect(input.forceNewDeployment).toBe(true);
    });

    it('an added provider forces', async () => {
      const input = await update(
        base({ CapacityProviderStrategy: STRATEGY }),
        base({ CapacityProviderStrategy: [{ CapacityProvider: 'FARGATE', Weight: 2, Base: 1 }] })
      );
      expect(input.forceNewDeployment).toBe(true);
    });

    it('a switch from LaunchType to a strategy forces, and is not refused as a launch type change', async () => {
      const input = await update(
        base({ CapacityProviderStrategy: STRATEGY }),
        base({ LaunchType: 'FARGATE' })
      );
      expect(input.capacityProviderStrategy).toHaveLength(2);
      expect(input.forceNewDeployment).toBe(true);
      expect(input).not.toHaveProperty('launchType');
    });

    it('a strategy declared on a record that had none goes out unforced (a removal may have left it live)', async () => {
      const input = await update(base({ CapacityProviderStrategy: STRATEGY }), base());
      expect(input.capacityProviderStrategy).toHaveLength(2);
      expect(input.forceNewDeployment).toBeUndefined();
    });

    it('...and is resent forced when ECS says the live strategy differs', async () => {
      refuseUnforced();
      await provider.update('Svc', SERVICE_ARN, TYPE, base({ CapacityProviderStrategy: STRATEGY }), base());
      const inputs = updateInputs();
      expect(inputs.map((i) => i.forceNewDeployment)).toEqual([undefined, true]);
      expect(inputs[1]!.capacityProviderStrategy).toEqual(inputs[0]!.capacityProviderStrategy);
    });

    it('a known change is not resent: it was forced up front', async () => {
      refuseUnforced();
      const input = await update(
        base({ CapacityProviderStrategy: [{ CapacityProvider: 'FARGATE', Weight: 3 }] }),
        base({ CapacityProviderStrategy: STRATEGY })
      );
      expect(input.forceNewDeployment).toBe(true);
    });

    it('an unchanged known strategy is resent forced when ECS says the live one drifted', async () => {
      refuseUnforced();
      await provider.update(
        'Svc',
        SERVICE_ARN,
        TYPE,
        base({ DesiredCount: 2, CapacityProviderStrategy: STRATEGY }),
        base({ CapacityProviderStrategy: STRATEGY })
      );
      expect(updateInputs().map((i) => i.forceNewDeployment)).toEqual([undefined, true]);
    });

    it('a refusal of an update that sends no strategy is not resent', async () => {
      mockSend.mockRejectedValue(forceRefusal());
      await expect(
        provider.update('Svc', SERVICE_ARN, TYPE, base({ DesiredCount: 2 }), base())
      ).rejects.toThrow(/must force a new deployment/);
      expect(updateInputs()).toHaveLength(1);
    });

    it('another refusal on an uncertain live side is not resent', async () => {
      mockSend.mockRejectedValue(
        Object.assign(new Error('Unable to assume the service linked role.'), {
          name: 'InvalidParameterException',
        })
      );
      await expect(
        provider.update('Svc', SERVICE_ARN, TYPE, base({ CapacityProviderStrategy: STRATEGY }), base())
      ).rejects.toThrow(/service linked role/);
      expect(updateInputs()).toHaveLength(1);
    });

    it('a call already forced by the ForceNewDeployment trigger is not resent', async () => {
      mockSend.mockRejectedValue(forceRefusal());
      await expect(
        provider.update(
          'Svc',
          SERVICE_ARN,
          TYPE,
          base({
            CapacityProviderStrategy: STRATEGY,
            ForceNewDeployment: { EnableForceNewDeployment: true },
          }),
          base()
        )
      ).rejects.toThrow(/must force a new deployment/);
      expect(updateInputs().map((i) => i.forceNewDeployment)).toEqual([true]);
    });

    it('the refusal text under another error name is not resent', async () => {
      mockSend.mockRejectedValue(
        Object.assign(forceRefusal(), { name: 'ClientException' })
      );
      await expect(
        provider.update('Svc', SERVICE_ARN, TYPE, base({ CapacityProviderStrategy: STRATEGY }), base())
      ).rejects.toThrow(/must force a new deployment/);
      expect(updateInputs()).toHaveLength(1);
    });

    it('a resend that is refused again fails the update', async () => {
      mockSend.mockRejectedValue(forceRefusal());
      await expect(
        provider.update('Svc', SERVICE_ARN, TYPE, base({ CapacityProviderStrategy: STRATEGY }), base())
      ).rejects.toThrow(/must force a new deployment/);
      expect(updateInputs().map((i) => i.forceNewDeployment)).toEqual([undefined, true]);
    });

    it('an unchanged strategy beside another change does NOT force (it is still sent)', async () => {
      const input = await update(
        base({ DesiredCount: 2, CapacityProviderStrategy: STRATEGY }),
        base({ CapacityProviderStrategy: STRATEGY })
      );
      expect(input.capacityProviderStrategy).toHaveLength(2);
      expect(input.forceNewDeployment).toBeUndefined();
    });

    it('a removed strategy sends nothing and does NOT force (the live one stays, #5004)', async () => {
      const input = await update(base({ DesiredCount: 2 }), base({ CapacityProviderStrategy: STRATEGY }));
      expect(input.capacityProviderStrategy).toBeUndefined();
      expect(input.forceNewDeployment).toBeUndefined();
    });

    it('the ForceNewDeployment trigger still forces with an unchanged strategy', async () => {
      const input = await update(
        base({
          CapacityProviderStrategy: STRATEGY,
          ForceNewDeployment: { ForceNewDeploymentNonce: 'n-2' },
        }),
        base({
          CapacityProviderStrategy: STRATEGY,
          ForceNewDeployment: { ForceNewDeploymentNonce: 'n-1' },
        })
      );
      expect(input.forceNewDeployment).toBe(true);
    });
  });

  describe('cdkd drift --revert (the previous side is the AWS readback)', () => {
    it('restoring a drifted Weight forces', async () => {
      const input = await update(
        base({ CapacityProviderStrategy: STRATEGY }),
        base({
          CapacityProviderStrategy: [
            { CapacityProvider: 'FARGATE', Weight: 5, Base: 1 },
            { CapacityProvider: 'FARGATE_SPOT', Weight: 1, Base: 0 },
          ],
        }),
        { desiredFromAwsReadback: true }
      );
      expect(input.forceNewDeployment).toBe(true);
    });

    it('a readback that spells the omitted Base as 0 is no change', async () => {
      const input = await update(
        base({ DesiredCount: 2, CapacityProviderStrategy: STRATEGY }),
        base({
          CapacityProviderStrategy: [
            { CapacityProvider: 'FARGATE', Weight: 2, Base: 1 },
            { CapacityProvider: 'FARGATE_SPOT', Weight: 1, Base: 0 },
          ],
        }),
        { desiredFromAwsReadback: true }
      );
      expect(input.forceNewDeployment).toBeUndefined();
    });

    it('a readback with neither a strategy nor a launch type is still the live side (forced up front)', async () => {
      const input = await update(base({ CapacityProviderStrategy: STRATEGY }), base(), {
        desiredFromAwsReadback: true,
      });
      expect(input.forceNewDeployment).toBe(true);
    });

    it('restoring a strategy onto a service moved to a launch type out of band forces', async () => {
      const input = await update(
        base({ CapacityProviderStrategy: STRATEGY }),
        base({ LaunchType: 'FARGATE' }),
        { desiredFromAwsReadback: true }
      );
      expect(input.forceNewDeployment).toBe(true);
    });
  });

  describe('rollback revert (replayingState): the previous side is what the failed deploy attempted', () => {
    const APPLIED = [
      { CapacityProvider: 'FARGATE', Weight: 3 },
      { CapacityProvider: 'FARGATE_SPOT', Weight: 1 },
    ];

    it('reverting an applied strategy change is resent forced on the ECS refusal', async () => {
      refuseUnforced();
      await provider.update(
        'Svc',
        SERVICE_ARN,
        TYPE,
        base({ CapacityProviderStrategy: STRATEGY }),
        base({ CapacityProviderStrategy: APPLIED }),
        { replayingState: true }
      );
      const inputs = updateInputs();
      expect(inputs.map((i) => i.forceNewDeployment)).toEqual([undefined, true]);
      expect(inputs[1]!.capacityProviderStrategy).toEqual([
        { capacityProvider: 'FARGATE', weight: 2, base: 1 },
        { capacityProvider: 'FARGATE_SPOT', weight: 1 },
      ]);
    });

    it('reverting a change ECS never applied (the live strategy already equals the restore) starts no rollout', async () => {
      const input = await update(
        base({ CapacityProviderStrategy: STRATEGY }),
        base({ CapacityProviderStrategy: APPLIED }),
        { replayingState: true }
      );
      expect(input.capacityProviderStrategy).toHaveLength(2);
      expect(input.forceNewDeployment).toBeUndefined();
    });

    it('restoring the strategy a removal left live starts no rollout', async () => {
      const input = await update(base({ CapacityProviderStrategy: STRATEGY }), base(), {
        replayingState: true,
      });
      expect(input.forceNewDeployment).toBeUndefined();
    });

    /** DescribeServices answers with `service`, or throws `error`; UpdateService succeeds. */
    const describeAnswers = (answer: { service?: Record<string, unknown>; error?: Error }) =>
      mockSend.mockImplementation(async (cmd: unknown) => {
        if (cmd instanceof DescribeServicesCommand) {
          if (answer.error) throw answer.error;
          return { services: answer.service ? [answer.service] : [], failures: [] };
        }
        return updateResponse;
      });
    const reverseSwitch = () =>
      update(base({ LaunchType: 'FARGATE' }), base({ CapacityProviderStrategy: STRATEGY }), {
        replayingState: true,
      });
    const describeCalls = () =>
      mockSend.mock.calls.filter((c) => c[0] instanceof DescribeServicesCommand);

    it('reverting a launch type -> strategy switch that stuck warns that the strategy stays, and sends no strategy', async () => {
      describeAnswers({ service: { serviceArn: SERVICE_ARN, capacityProviderStrategy: [] } });
      const input = await reverseSwitch();
      expect(input.capacityProviderStrategy).toBeUndefined();
      expect(input.forceNewDeployment).toBeUndefined();
      expect(describeCalls()).toHaveLength(1);
      expect(describeCalls()[0]![0].input).toEqual({ cluster: 'my-cluster', services: [SERVICE_ARN] });
      expect(warnSpy).toHaveBeenCalledWith(
        expect.stringContaining(
          'UpdateService cannot set a launch type, so the service keeps the strategy'
        )
      );
    });

    it('does not warn when the service still has its launch type (the switch never reached ECS, #6808)', async () => {
      describeAnswers({ service: { serviceArn: SERVICE_ARN, launchType: 'FARGATE' } });
      await reverseSwitch();
      expect(describeCalls()).toHaveLength(1);
      expect(warnSpy).not.toHaveBeenCalledWith(expect.stringContaining('cannot set a launch type'));
    });

    it('warns conditionally when the service cannot be read', async () => {
      describeAnswers({ error: new Error('Rate exceeded') });
      await reverseSwitch();
      expect(warnSpy).toHaveBeenCalledWith(
        expect.stringContaining('may have moved it from launch type')
      );
      expect(warnSpy).not.toHaveBeenCalledWith(expect.stringContaining('so the service keeps'));
    });

    it('warns conditionally when DescribeServices does not list the service', async () => {
      describeAnswers({});
      await reverseSwitch();
      expect(warnSpy).toHaveBeenCalledWith(
        expect.stringContaining('may have moved it from launch type')
      );
    });

    it('does not warn on a rollback revert that keeps the launch type', async () => {
      await update(
        base({ LaunchType: 'FARGATE' }),
        base({ LaunchType: 'FARGATE', DesiredCount: 2 }),
        { replayingState: true }
      );
      expect(warnSpy).not.toHaveBeenCalledWith(expect.stringContaining('cannot set a launch type'));
      expect(describeCalls()).toHaveLength(0);
    });

    it('does not warn when the attempted side still names the launch type', async () => {
      await update(
        base({ LaunchType: 'FARGATE' }),
        base({ LaunchType: 'FARGATE', CapacityProviderStrategy: STRATEGY }),
        { replayingState: true }
      );
      expect(warnSpy).not.toHaveBeenCalledWith(expect.stringContaining('cannot set a launch type'));
    });

    it('does not warn outside a rollback revert', async () => {
      await update(base({ LaunchType: 'FARGATE' }), base({ CapacityProviderStrategy: STRATEGY }), {
        desiredFromAwsReadback: false,
      }).catch(() => undefined);
      expect(warnSpy).not.toHaveBeenCalledWith(expect.stringContaining('cannot set a launch type'));
    });
  });
});

describe('capacityProviderStrategyChanged', () => {
  const S = [
    { CapacityProvider: 'FARGATE', Weight: 2, Base: 1 },
    { CapacityProvider: 'FARGATE_SPOT', Weight: 1 },
  ];
  it.each<[string, unknown, unknown, boolean]>([
    ['identical', S, S, false],
    ['omitted Base equals Base 0', S, [S[0], { ...S[1], Base: 0 }], false],
    ['omitted Weight equals Weight 0', [{ CapacityProvider: 'FARGATE', Base: 1 }], [{ CapacityProvider: 'FARGATE', Weight: 0, Base: 1 }], false],
    ['a reorder alone (ECS accepts it without the force)', S, [S[1], S[0]], false],
    ['a numeric string equals its number', [{ CapacityProvider: 'FARGATE', Weight: '2', Base: '1' }], [S[0]], false],
    ['an absent desired strategy (removal) never forces', undefined, S, false],
    ['a Weight change', [{ ...S[0], Weight: 3 }, S[1]], S, true],
    ['a provider swap', [{ ...S[0], CapacityProvider: 'FARGATE_SPOT' }], [S[0]], true],
    ['a dropped item', [S[0]], S, true],
    ['an absent live strategy', S, undefined, true],
    ['an empty declared list against an absent one', [], undefined, false],
    ['an empty declared list against a declared one', [], [S[0]], true],
    ['a non-array desired value compares by serialization', 'x', 'x', false],
    ['a non-object item compares by serialization', ['x'], ['y'], true],
  ])('%s', (_label, desired, live, expected) => {
    expect(capacityProviderStrategyChanged(desired, live)).toBe(expected);
  });
});
