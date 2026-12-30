/**
 * What a member dropped from `AWS::ECS::Service` `DeploymentConfiguration` sends, for every member
 * the CloudFormation schema has (go-to-k/cdkd#9756). Each verdict is a CloudFormation A/B in
 * us-east-1, except `CanaryConfiguration`, taken as its measured sibling `LinearConfiguration`. The
 * 15-minute bake time is what AWS gives all three progressive strategies. A member with no verdict
 * fails: measure it (set it, deploy without it, read the service back) before adding a row.
 */
import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';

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

import { UpdateServiceCommand } from '@aws-sdk/client-ecs';
import { ECSProvider } from '../../../src/provisioning/providers/ecs-provider.js';
import type { UpdateContext } from '../../../src/types/resource.js';

type Block = Record<string, unknown>;

/** CloudFormation leaves the live value, as UpdateService does with an omitted member. */
const KEPT = Symbol('kept');

const PROGRESSIVE = ['BLUE_GREEN', 'LINEAR', 'CANARY'] as const;

/** `reset` is what CloudFormation leaves, given the strategy the new template declares. */
const MEMBERS: Record<
  string,
  { value: unknown; wire: string; reset: typeof KEPT | ((strategy: unknown) => unknown) }
> = {
  Strategy: { value: 'BLUE_GREEN', wire: 'strategy', reset: () => 'ROLLING' },
  BakeTimeInMinutes: {
    value: 2,
    wire: 'bakeTimeInMinutes',
    reset: (strategy) => (PROGRESSIVE.includes(strategy as never) ? 15 : 0),
  },
  LifecycleHooks: {
    value: [{ TargetType: 'PAUSE', LifecycleStages: ['POST_SCALE_UP'] }],
    wire: 'lifecycleHooks',
    reset: () => [],
  },
  Alarms: {
    value: { AlarmNames: ['a'], Enable: true, Rollback: true },
    wire: 'alarms',
    reset: () => ({ alarmNames: [], enable: false, rollback: false }),
  },
  MaximumPercent: { value: 150, wire: 'maximumPercent', reset: KEPT },
  MinimumHealthyPercent: { value: 100, wire: 'minimumHealthyPercent', reset: KEPT },
  DeploymentCircuitBreaker: {
    value: { Enable: true, Rollback: true },
    wire: 'deploymentCircuitBreaker',
    reset: KEPT,
  },
  EarlySuccessCriteria: {
    value: { Enable: true, HealthyPercent: 100 },
    wire: 'earlySuccessCriteria',
    reset: KEPT,
  },
  LinearConfiguration: { value: { StepPercent: 50 }, wire: 'linearConfiguration', reset: KEPT },
  CanaryConfiguration: { value: { CanaryPercent: 20 }, wire: 'canaryConfiguration', reset: KEPT },
};
const NAMES = Object.keys(MEMBERS);

const schema = JSON.parse(
  readFileSync(new URL('../../fixtures/cfn-schemas/AWS-ECS-Service.json', import.meta.url), 'utf8')
) as { nestedPropertyPaths: Record<string, string[]> };

const block = (names: readonly string[], strategy?: string): Block => ({
  ...Object.fromEntries(names.map((name) => [name, MEMBERS[name]!.value])),
  ...(strategy !== undefined && names.includes('Strategy') ? { Strategy: strategy } : {}),
});
const service = (deploymentConfiguration?: Block): Record<string, unknown> => ({
  Cluster: 'c',
  TaskDefinition: 'td:1',
  DesiredCount: 0,
  ...(deploymentConfiguration !== undefined && { DeploymentConfiguration: deploymentConfiguration }),
});

describe('ECS Service: a member dropped from DeploymentConfiguration ends as CloudFormation leaves it (#9756)', () => {
  let provider: ECSProvider;

  beforeEach(() => {
    process.env['CDKD_NO_WAIT'] = 'true';
    mockSend.mockReset();
    mockSend.mockResolvedValue({
      service: { serviceArn: 'arn:aws:ecs:us-east-1:123456789012:service/c/s', serviceName: 's' },
    });
    provider = new ECSProvider();
  });
  afterEach(() => {
    delete process.env['CDKD_NO_WAIT'];
  });

  const sent = async (
    next: Block | undefined,
    previous: Block | undefined,
    context?: UpdateContext
  ): Promise<Block | undefined> => {
    mockSend.mockClear();
    await provider.update(
      'Svc',
      'arn:aws:ecs:us-east-1:123456789012:service/c/s',
      'AWS::ECS::Service',
      service(next),
      service(previous),
      context
    );
    expect(mockSend).toHaveBeenCalledTimes(1);
    const command = mockSend.mock.calls[0]![0];
    expect(command).toBeInstanceOf(UpdateServiceCommand);
    return command.input.deploymentConfiguration as Block | undefined;
  };

  it('every member of the schema has a verdict', () => {
    const members = schema.nestedPropertyPaths['DeploymentConfiguration']!.filter(
      (path) => !path.includes('.')
    );
    expect(NAMES.toSorted()).toEqual(members.toSorted());
  });

  it('every set of removed members, block kept or gone, sends exactly the measured resets', async () => {
    let cases = 0;
    for (let mask = 0; mask < 2 ** NAMES.length; mask++) {
      const removed = NAMES.filter((_, i) => (mask & (1 << i)) !== 0);
      const kept = NAMES.filter((name) => !removed.includes(name));
      const strategies = kept.includes('Strategy') ? ['ROLLING', ...PROGRESSIVE] : [undefined];
      for (const strategy of strategies) {
      const next = kept.length === 0 ? undefined : block(kept, strategy);
      const wire = (await sent(next, block(NAMES))) ?? {};
      const label = `removed ${removed.join(', ') || 'nothing'}, strategy ${strategy ?? 'none'}`;
      for (const name of removed) {
        const { wire: key, reset } = MEMBERS[name]!;
        if (reset === KEPT) expect(Object.hasOwn(wire, key), `${label}: ${key}`).toBe(false);
        else expect(wire[key], `${label}: ${key}`).toEqual(reset(strategy));
      }
      for (const name of kept) {
        expect(wire[MEMBERS[name]!.wire], `${label}: ${name} is sent as declared`).toBeDefined();
      }
      }
      cases++;
    }
    expect(cases).toBe(2 ** NAMES.length);
  });

  it('a member no template side declared is never sent', async () => {
    for (const name of NAMES) {
      const others = NAMES.filter((other) => other !== name);
      const wire = await sent({ ...block(others), MaximumPercent: 175 }, block(others));
      if (name === 'MaximumPercent') continue;
      expect(Object.hasOwn(wire!, MEMBERS[name]!.wire), name).toBe(false);
    }
    expect(await sent(undefined, undefined)).toBeUndefined();
  });

  it('an undeclared bake time follows the strategy, also after an explicit reset', async () => {
    const kinds = [undefined, 'ROLLING', ...PROGRESSIVE];
    const rolling = (strategy?: string): boolean => (strategy ?? 'ROLLING') === 'ROLLING';
    const at = (Strategy?: string): Block => ({ MaximumPercent: 200, ...(Strategy && { Strategy }) });
    for (const from of kinds) {
      for (const to of kinds) {
        const wire = await sent(at(to), at(from));
        const want = rolling(from) === rolling(to) ? undefined : rolling(to) ? 0 : 15;
        expect(wire!['bakeTimeInMinutes'], `${from} to ${to}`).toBe(want);
      }
    }
    expect(await sent({ Strategy: 'BLUE_GREEN' }, undefined)).toEqual({
      strategy: 'BLUE_GREEN',
      bakeTimeInMinutes: 15,
    });
  });

  it('another deployment controller gets no rollout member', async () => {
    for (const Type of ['EXTERNAL', 'CODE_DEPLOY']) {
      mockSend.mockClear();
      await provider.update(
        'Svc',
        'arn:aws:ecs:us-east-1:123456789012:service/c/s',
        'AWS::ECS::Service',
        { ...service(), DeploymentController: { Type } },
        service(block(['Strategy', 'BakeTimeInMinutes', 'LifecycleHooks']))
      );
      expect(mockSend.mock.calls[0]![0].input.deploymentConfiguration, Type).toBeUndefined();
    }
  });

  it('a rollback puts back what cdkd read before the deploy, and else the defaults', async () => {
    const hook = { TargetType: 'PAUSE', LifecycleStages: ['PRE_SCALE_UP'], HookDetails: { Key: 1 } };
    const replay = (DeploymentConfiguration: unknown): UpdateContext => ({
      replayingState: true,
      restoredObservedProperties: { DeploymentConfiguration },
    });
    const failed = block(['Strategy', 'BakeTimeInMinutes', 'LifecycleHooks']);
    expect(
      await sent(
        { MaximumPercent: 200 },
        failed,
        replay({ Strategy: 'LINEAR', BakeTimeInMinutes: 7, LifecycleHooks: [hook] })
      )
    ).toEqual({
      maximumPercent: 200,
      strategy: 'LINEAR',
      bakeTimeInMinutes: 7,
      lifecycleHooks: [
        { targetType: 'PAUSE', lifecycleStages: ['PRE_SCALE_UP'], hookDetails: { Key: 1 } },
      ],
    });
    for (const unusable of [undefined, 'oops',
      { Strategy: '***', BakeTimeInMinutes: '***' },
      { LifecycleHooks: [{ ...hook, HookDetails: { Token: '***' } }] },
      { LifecycleHooks: [{ ...hook, HookDetails: { Token: '{{resolve:secretsmanager:s}}' } }] },
    ]) {
      expect(await sent({ MaximumPercent: 200 }, failed, replay(unusable))).toEqual({
        maximumPercent: 200,
        strategy: 'ROLLING',
        bakeTimeInMinutes: 0,
        lifecycleHooks: [],
      });
    }
  });

  it('a rollback of a failed strategy removal keeps the recorded bake time', async () => {
    for (const BakeTimeInMinutes of [15, 4]) {
      expect(
        await sent({ Strategy: 'BLUE_GREEN' }, {}, {
          replayingState: true,
          restoredObservedProperties: { DeploymentConfiguration: { BakeTimeInMinutes } },
        })
      ).toEqual({ strategy: 'BLUE_GREEN', bakeTimeInMinutes: BakeTimeInMinutes });
    }
  });

  it('a rollback undoes the bake time the failed deploy implied, whatever strategy was recorded', async () => {
    for (const Strategy of ['ROLLING', ...PROGRESSIVE]) {
      expect(
        await sent({ MaximumPercent: 200 }, { MaximumPercent: 200, Strategy: 'BLUE_GREEN' }, {
          replayingState: true,
          restoredObservedProperties: { DeploymentConfiguration: { Strategy, BakeTimeInMinutes: 7 } },
        })
      ).toEqual({ maximumPercent: 200, strategy: Strategy, bakeTimeInMinutes: 7 });
    }
  });

  it('a rollback to a record with no block at all restores each member too', async () => {
    const failed = block(NAMES.filter((name) => MEMBERS[name]!.reset !== KEPT).concat('DeploymentCircuitBreaker'));
    const rolling = { strategy: 'ROLLING', bakeTimeInMinutes: 0, lifecycleHooks: [] };
    const off = { Enable: false, Rollback: false };
    expect(
      await sent(undefined, failed, {
        replayingState: true,
        restoredObservedProperties: {
          DeploymentConfiguration: { Alarms: { AlarmNames: [], ...off }, DeploymentCircuitBreaker: off },
        },
      })
    ).toEqual({
      ...rolling,
      alarms: { alarmNames: [], enable: false, rollback: false },
      deploymentCircuitBreaker: { enable: false, rollback: false },
    });
    expect(await sent(undefined, failed, { replayingState: true })).toEqual(rolling);
    expect(await sent(undefined, block(['MaximumPercent']), { replayingState: true })).toBeUndefined();
    const nullBreaker = await sent({ DeploymentCircuitBreaker: null }, block(['DeploymentCircuitBreaker']), {
      replayingState: true,
      restoredObservedProperties: { DeploymentConfiguration: { DeploymentCircuitBreaker: off } },
    });
    expect(nullBreaker).toEqual({ deploymentCircuitBreaker: { enable: false, rollback: false } });
  });

  it('a rollback to a record without them sends the same resets', async () => {
    expect(
      await sent({ MaximumPercent: 200 }, block(['Strategy', 'BakeTimeInMinutes', 'LifecycleHooks']), {
        replayingState: true,
      })
    ).toEqual({ maximumPercent: 200, strategy: 'ROLLING', bakeTimeInMinutes: 0, lifecycleHooks: [] });
  });

  it('a drift revert sends the recorded block as it is', async () => {
    expect(
      await sent({ MaximumPercent: 200 }, block(['Strategy', 'LifecycleHooks']), {
        desiredFromAwsReadback: true,
      })
    ).toEqual({ maximumPercent: 200 });
  });
});
