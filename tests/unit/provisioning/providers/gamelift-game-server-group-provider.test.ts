import { describe, it, expect, vi, beforeEach, afterEach } from 'vite-plus/test';
import {
  CreateGameServerGroupCommand,
  DeleteGameServerGroupCommand,
  DescribeGameServerGroupCommand,
  ListTagsForResourceCommand,
  NotFoundException,
  TagResourceCommand,
  UntagResourceCommand,
  UpdateGameServerGroupCommand,
} from '@aws-sdk/client-gamelift';

const warn = vi.fn();
const debug = vi.fn();
vi.mock('../../../../src/utils/logger.js', () => {
  const childLogger = {
    debug: (...args: unknown[]) => debug(...args),
    info: vi.fn(),
    warn: (...args: unknown[]) => warn(...args),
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
      warn: vi.fn(),
      error: vi.fn(),
    }),
  };
});

const deferred = vi.hoisted(() => ({ waits: [] as Array<(signal: AbortSignal) => Promise<unknown>> }));
vi.mock('../../../../src/provisioning/deferred-readiness.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../../src/provisioning/deferred-readiness.js')>();
  return {
    ...actual,
    deferReadiness: (_l: string, _t: string, _p: string, wait: (signal: AbortSignal) => Promise<unknown>) => {
      deferred.waits.push(wait);
    },
  };
});
const sink = vi.hoisted(() => ({ retracted: [] as string[] }));
vi.mock('../../../../src/provisioning/created-resource-sink.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../../src/provisioning/created-resource-sink.js')>();
  return {
    ...actual,
    retractCreatedResource: (_l: string, _t: string, id: string) => {
      sink.retracted.push(id);
    },
  };
});

import { GameLiftGameServerGroupProvider } from '../../../../src/provisioning/providers/gamelift-game-server-group-provider.js';
import { RESOURCE_NOT_FOUND } from '../../../../src/types/resource.js';
import { createdBeforeFailure } from '../../../../src/provisioning/auxiliary-failure.js';
import { ProvisioningError, ResourceUpdateNotSupportedError } from '../../../../src/utils/error-handler.js';
import { isMarkedNonRetryable } from '../../../../src/deployment/retryable-errors.js';

const IDENTITY = 'arn:aws:sts::123456789012:assumed-role/deployer/session';

const TYPE = 'AWS::GameLift::GameServerGroup';
const NAME = 'my-gsg';
const ARN = `arn:aws:gamelift:us-east-1:123456789012:gameservergroup/${NAME}`;
const ASG_ARN =
  'arn:aws:autoscaling:us-east-1:123456789012:autoScalingGroup:1111:autoScalingGroupName/gamelift-gameservergroup-my-gsg';
const ROLE = 'arn:aws:iam::123456789012:role/gsg';

const notFound = (): NotFoundException =>
  new NotFoundException({ message: 'Game server group does not exists', $metadata: {} });

const mockSend = vi.fn();

function sentOf<T>(ctor: new (...args: never[]) => T): T[] {
  return mockSend.mock.calls.map((c) => c[0] as unknown).filter((c): c is T => c instanceof ctor);
}

function baseProps(extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    GameServerGroupName: NAME,
    RoleArn: ROLE,
    MinSize: 0,
    MaxSize: '2',
    LaunchTemplate: { LaunchTemplateId: 'lt-1', Version: 3 },
    InstanceDefinitions: [{ InstanceType: 'c5.large', WeightedCapacity: '1' }, { InstanceType: 'm5.large', WeightedCapacity: 2 }],
    VpcSubnets: ['subnet-aaaaaaaaaaaaa', 'subnet-bbbbbbbbbbbbb'],
    ...extra,
  };
}

/** Script DescribeGameServerGroup: `statuses` in turn, the last repeating. */
function scriptStatuses(statuses: Array<string | 'NOT_FOUND'>): void {
  let n = 0;
  mockSend.mockImplementation((cmd: unknown) => {
    if (cmd instanceof CreateGameServerGroupCommand) {
      return Promise.resolve({ GameServerGroup: { GameServerGroupArn: ARN, Status: 'NEW' } });
    }
    if (cmd instanceof DescribeGameServerGroupCommand) {
      const status = statuses[Math.min(n++, statuses.length - 1)];
      if (status === 'NOT_FOUND') return Promise.reject(notFound());
      return Promise.resolve({
        GameServerGroup: {
          GameServerGroupName: NAME,
          GameServerGroupArn: ARN,
          Status: status,
          ...(status === 'ACTIVE' ? { AutoScalingGroupArn: ASG_ARN } : {}),
          ...(status === 'ERROR' ? { StatusReason: 'boom' } : {}),
        },
      });
    }
    return Promise.resolve({});
  });
}

describe('GameLiftGameServerGroupProvider', () => {
  let provider: GameLiftGameServerGroupProvider;

  beforeEach(() => {
    provider = new GameLiftGameServerGroupProvider();
    const client = { send: mockSend, config: { region: () => Promise.resolve('us-east-1') } };
    Object.assign(provider, { client, createClient: client });
    provider.groupWait = { pollIntervalMs: 0, timeoutMs: 60_000, sleep: () => Promise.resolve() };
    delete process.env['CDKD_NO_WAIT'];
    deferred.waits.length = 0;
    sink.retracted.length = 0;
  });

  afterEach(() => {
    delete process.env['CDKD_NO_WAIT'];
    vi.useRealTimers();
  });

  describe('create', () => {
    it('sends every property in SDK shape and waits for ACTIVE', async () => {
      scriptStatuses(['ACTIVATING', 'ACTIVATING', 'ACTIVE']);

      const result = await provider.create(
        'Gsg',
        TYPE,
        baseProps({
          AutoScalingPolicy: {
            EstimatedInstanceWarmup: '60',
            TargetTrackingConfiguration: { TargetValue: 62.5 },
          },
          BalancingStrategy: 'ON_DEMAND_ONLY',
          GameServerProtectionPolicy: 'FULL_PROTECTION',
          DeleteOption: 'RETAIN',
          Tags: [{ Key: 'k', Value: 'v' }],
        })
      );

      expect(result).toEqual({
        physicalId: ARN,
        attributes: { GameServerGroupArn: ARN, AutoScalingGroupArn: ASG_ARN },
      });
      const [create] = sentOf(CreateGameServerGroupCommand);
      expect(create?.input).toEqual({
        GameServerGroupName: NAME,
        RoleArn: ROLE,
        MinSize: 0,
        MaxSize: 2,
        LaunchTemplate: { LaunchTemplateId: 'lt-1', Version: '3' },
        InstanceDefinitions: [
          { InstanceType: 'c5.large', WeightedCapacity: '1' },
          { InstanceType: 'm5.large', WeightedCapacity: '2' },
        ],
        VpcSubnets: ['subnet-aaaaaaaaaaaaa', 'subnet-bbbbbbbbbbbbb'],
        AutoScalingPolicy: {
          EstimatedInstanceWarmup: 60,
          TargetTrackingConfiguration: { TargetValue: 62.5 },
        },
        BalancingStrategy: 'ON_DEMAND_ONLY',
        GameServerProtectionPolicy: 'FULL_PROTECTION',
        Tags: [{ Key: 'k', Value: 'v' }],
      });
      expect(sentOf(DescribeGameServerGroupCommand)).toHaveLength(3);
      expect(sentOf(DescribeGameServerGroupCommand)[0]?.input).toEqual({ GameServerGroupName: ARN });
    });

    it('under CDKD_NO_WAIT returns once the create is accepted, without the ASG attribute', async () => {
      process.env['CDKD_NO_WAIT'] = 'true';
      scriptStatuses(['ACTIVE']);

      const result = await provider.create('Gsg', TYPE, baseProps());

      expect(result).toEqual({ physicalId: ARN, attributes: { GameServerGroupArn: ARN } });
      expect(sentOf(DescribeGameServerGroupCommand)).toHaveLength(0);
      // The skipped ACTIVE wait is handed to the deploy, which runs it when a
      // Fn::GetAtt of AutoScalingGroupArn needs it.
      expect(deferred.waits).toHaveLength(1);
      scriptStatuses(['ACTIVATING', 'ACTIVE']);
      const group = (await deferred.waits[0]!(new AbortController().signal)) as { AutoScalingGroupArn?: string };
      expect(group.AutoScalingGroupArn).toBe(ASG_ARN);
      expect(sentOf(DescribeGameServerGroupCommand)).toHaveLength(2);
    });

    it('a group that enters ERROR fails the create and is deleted (FORCE_DELETE)', async () => {
      vi.useFakeTimers();
      let deleted = false;
      mockSend.mockImplementation((cmd: unknown) => {
        if (cmd instanceof CreateGameServerGroupCommand) {
          return Promise.resolve({ GameServerGroup: { GameServerGroupArn: ARN, Status: 'NEW' } });
        }
        if (cmd instanceof DeleteGameServerGroupCommand) {
          deleted = true;
          return Promise.resolve({});
        }
        if (cmd instanceof DescribeGameServerGroupCommand) {
          return deleted
            ? Promise.reject(notFound())
            : Promise.resolve({ GameServerGroup: { GameServerGroupArn: ARN, Status: 'ERROR', StatusReason: IDENTITY } });
        }
        return Promise.resolve({});
      });

      const pending = provider.create('Gsg', TYPE, baseProps()).then(
        () => 'resolved',
        (e: unknown) => e
      );
      await vi.advanceTimersByTimeAsync(60_000);
      const error = await pending;

      expect(error).toBeInstanceOf(ProvisioningError);
      expect((error as Error).message).toMatch(/entered ERROR while activating/);
      // go-to-k/cdkd#2319: AWS's reason can quote the caller; it goes to debug only.
      expect((error as Error).message).not.toContain(IDENTITY);
      expect(sink.retracted).toEqual([ARN]);
      expect(createdBeforeFailure(error, 'Gsg', TYPE)).toBeUndefined();
      expect(sentOf(DeleteGameServerGroupCommand)[0]?.input).toEqual({
        GameServerGroupName: ARN,
        DeleteOption: 'FORCE_DELETE',
      });
    });

    it('a failed create whose cleanup delete fails too names the survivor', async () => {
      mockSend.mockImplementation((cmd: unknown) => {
        if (cmd instanceof CreateGameServerGroupCommand) {
          return Promise.resolve({ GameServerGroup: { GameServerGroupArn: ARN, Status: 'NEW' } });
        }
        if (cmd instanceof DeleteGameServerGroupCommand) {
          return Promise.reject(Object.assign(new Error('denied'), { name: 'UnauthorizedException' }));
        }
        return Promise.resolve({ GameServerGroup: { GameServerGroupArn: ARN, Status: 'ERROR' } });
      });

      const error = await provider.create('Gsg', TYPE, baseProps()).catch((e: unknown) => e);

      expect(error).toBeInstanceOf(ProvisioningError);
      expect(createdBeforeFailure(error, 'Gsg', TYPE)).toBe(ARN);
      expect(warn).toHaveBeenCalledWith(expect.stringMatching(/delete-game-server-group/));
    });

    it('creates an omitted MinSize / MaxSize at 0 / 1, as CloudFormation does', async () => {
      scriptStatuses(['ACTIVE']);
      await provider.create('Gsg', TYPE, baseProps({ MinSize: undefined, MaxSize: undefined }));
      expect(sentOf(CreateGameServerGroupCommand)[0]?.input).toMatchObject({ MinSize: 0, MaxSize: 1 });
    });

    it('refuses a group without LaunchTemplate before any call, as CloudFormation does', async () => {
      await expect(provider.create('Gsg', TYPE, baseProps({ LaunchTemplate: undefined }))).rejects.toThrow(
        /LaunchTemplate is required/
      );
      expect(mockSend).not.toHaveBeenCalled();
    });

    it('keeps polling through a throttled status read', async () => {
      let n = 0;
      mockSend.mockImplementation((cmd: unknown) => {
        if (cmd instanceof CreateGameServerGroupCommand) {
          return Promise.resolve({ GameServerGroup: { GameServerGroupArn: ARN } });
        }
        if (n++ === 0) return Promise.reject(Object.assign(new Error('slow down'), { name: 'ThrottlingException' }));
        return Promise.resolve({ GameServerGroup: { GameServerGroupArn: ARN, Status: 'ACTIVE', AutoScalingGroupArn: ASG_ARN } });
      });
      const result = await provider.create('Gsg', TYPE, baseProps());
      expect(result.attributes).toMatchObject({ AutoScalingGroupArn: ASG_ARN });
      expect(sentOf(DeleteGameServerGroupCommand)).toHaveLength(0);
    });

    it('a status read failing otherwise fails the create and deletes the group', async () => {
      vi.useFakeTimers();
      let deleted = false;
      mockSend.mockImplementation((cmd: unknown) => {
        if (cmd instanceof CreateGameServerGroupCommand) {
          return Promise.resolve({ GameServerGroup: { GameServerGroupArn: ARN } });
        }
        if (cmd instanceof DeleteGameServerGroupCommand) {
          deleted = true;
          return Promise.resolve({});
        }
        return deleted
          ? Promise.reject(notFound())
          : Promise.reject(Object.assign(new Error('denied'), { name: 'AccessDeniedException' }));
      });
      const pending = provider.create('Gsg', TYPE, baseProps()).catch((e: unknown) => e);
      await vi.advanceTimersByTimeAsync(60_000);
      expect(await pending).toBeInstanceOf(ProvisioningError);
      expect(sentOf(DeleteGameServerGroupCommand)[0]?.input.DeleteOption).toBe('FORCE_DELETE');
    });

    it('an ACTIVE wait that runs out fails the create and deletes the group', async () => {
      vi.useFakeTimers();
      provider.groupWait = { pollIntervalMs: 0, timeoutMs: 0, sleep: () => Promise.resolve() };
      let deleted = false;
      mockSend.mockImplementation((cmd: unknown) => {
        if (cmd instanceof CreateGameServerGroupCommand) {
          return Promise.resolve({ GameServerGroup: { GameServerGroupArn: ARN } });
        }
        if (cmd instanceof DeleteGameServerGroupCommand) {
          deleted = true;
          return Promise.resolve({});
        }
        return deleted
          ? Promise.reject(notFound())
          : Promise.resolve({ GameServerGroup: { GameServerGroupArn: ARN, Status: 'ACTIVATING' } });
      });
      const pending = provider.create('Gsg', TYPE, baseProps()).catch((e: unknown) => e);
      await vi.advanceTimersByTimeAsync(60_000);
      const error = await pending;
      expect((error as Error).message).toMatch(/still ACTIVATING when its ACTIVE wait ran out/);
      expect(createdBeforeFailure(error, 'Gsg', TYPE)).toBeUndefined();
      expect(sentOf(DeleteGameServerGroupCommand)[0]?.input.DeleteOption).toBe('FORCE_DELETE');
    });

    it('a group deleted while activating fails the create', async () => {
      vi.useFakeTimers();
      scriptStatuses(['DELETING', 'NOT_FOUND']);
      const pending = provider.create('Gsg', TYPE, baseProps()).catch((e: unknown) => e);
      await vi.advanceTimersByTimeAsync(60_000);
      expect((await pending as Error).message).toMatch(/entered DELETING while activating/);
    });

    it.each([
      ['VpcSubnets', { VpcSubnets: [1] }, /VpcSubnets must be a list/],
      ['LaunchTemplate', { LaunchTemplate: 'lt-1' }, /LaunchTemplate must be an object/],
      ['LaunchTemplate.LaunchTemplateId', { LaunchTemplate: { LaunchTemplateId: 5 } }, /LaunchTemplateId must be/],
      ['MinSize', { MinSize: 'many' }, /MinSize must be a number/],
      ['WeightedCapacity', { InstanceDefinitions: [{ InstanceType: 'c5.large', WeightedCapacity: {} }] }, /WeightedCapacity/],
      ['BalancingStrategy', { BalancingStrategy: 3 }, /BalancingStrategy must be a string/],
      ['GameServerProtectionPolicy', { GameServerProtectionPolicy: true }, /GameServerProtectionPolicy must be a string/],
      ['DeleteOption', { DeleteOption: 'Retain' }, /DeleteOption must be one of/],
      ['EstimatedInstanceWarmup', { AutoScalingPolicy: { EstimatedInstanceWarmup: 'x', TargetTrackingConfiguration: { TargetValue: 1 } } }, /EstimatedInstanceWarmup must be a number/],
    ])('refuses a malformed %s before any call, non-retryable', async (_name, extra, says) => {
      const error = await provider.create('Gsg', TYPE, baseProps(extra)).catch((e: unknown) => e);
      expect((error as Error).message).toMatch(says);
      expect(isMarkedNonRetryable(error)).toBe(true);
      expect(mockSend).not.toHaveBeenCalled();
    });

    it('refuses a missing InstanceType, TargetValue or RoleArn before any call', async () => {
      await expect(
        provider.create('Gsg', TYPE, baseProps({ InstanceDefinitions: [{ WeightedCapacity: '1' }] }))
      ).rejects.toThrow(/InstanceType/);
      await expect(
        provider.create('Gsg', TYPE, baseProps({ AutoScalingPolicy: { TargetTrackingConfiguration: {} } }))
      ).rejects.toThrow(/TargetValue must be a number/);
      await expect(provider.create('Gsg', TYPE, baseProps({ RoleArn: undefined }))).rejects.toThrow(
        /RoleArn is required/
      );
      expect(mockSend).not.toHaveBeenCalled();
    });
  });

  describe('update', () => {
    it('sends UpdateGameServerGroup with the declared updatable members when one changes', async () => {
      mockSend.mockResolvedValue({});
      const previous = baseProps({ BalancingStrategy: 'SPOT_ONLY', GameServerProtectionPolicy: 'FULL_PROTECTION' });
      // The enum removed from the template is left out: GameLift keeps its
      // live value, as CloudFormation does (#7549).
      const desired = baseProps({ BalancingStrategy: 'ON_DEMAND_ONLY' });

      const result = await provider.update('Gsg', ARN, TYPE, desired, previous);

      expect(result).toEqual({ physicalId: ARN, wasReplaced: false });
      expect(sentOf(UpdateGameServerGroupCommand).map((c) => c.input)).toEqual([
        {
          GameServerGroupName: ARN,
          RoleArn: ROLE,
          InstanceDefinitions: [
            { InstanceType: 'c5.large', WeightedCapacity: '1' },
            { InstanceType: 'm5.large', WeightedCapacity: '2' },
          ],
          BalancingStrategy: 'ON_DEMAND_ONLY',
        },
      ]);
    });

    it('a removed enum alone sends nothing (CloudFormation keeps the live value)', async () => {
      await provider.update(
        'Gsg',
        ARN,
        TYPE,
        baseProps(),
        baseProps({ BalancingStrategy: 'ON_DEMAND_ONLY', GameServerProtectionPolicy: 'FULL_PROTECTION' })
      );
      expect(mockSend).not.toHaveBeenCalled();
    });

    it('leaves a create-time Auto Scaling setting alone, with a warning (CloudFormation parity)', async () => {
      mockSend.mockResolvedValue({});
      warn.mockReset();

      await provider.update('Gsg', ARN, TYPE, baseProps({ MaxSize: 5 }), baseProps());

      expect(mockSend).not.toHaveBeenCalled();
      expect(warn).toHaveBeenCalledWith(expect.stringMatching(/MaxSize changed, but GameLift applies it/));
    });

    it('untags removed keys and tags new or changed ones', async () => {
      mockSend.mockResolvedValue({});

      await provider.update(
        'Gsg',
        ARN,
        TYPE,
        baseProps({ Tags: [{ Key: 'a', Value: '2' }, { Key: 'c', Value: '3' }] }),
        baseProps({ Tags: [{ Key: 'a', Value: '1' }, { Key: 'b', Value: '1' }] })
      );

      expect(sentOf(UntagResourceCommand)[0]?.input).toEqual({ ResourceARN: ARN, TagKeys: ['b'] });
      expect(sentOf(TagResourceCommand)[0]?.input).toEqual({
        ResourceARN: ARN,
        Tags: [
          { Key: 'a', Value: '2' },
          { Key: 'c', Value: '3' },
        ],
      });
      expect(sentOf(UpdateGameServerGroupCommand)).toHaveLength(0);
    });

    it('refuses a rename as an update GameLift cannot make (--replace opt-in)', async () => {
      await expect(
        provider.update('Gsg', ARN, TYPE, baseProps({ GameServerGroupName: 'other' }), baseProps())
      ).rejects.toBeInstanceOf(ResourceUpdateNotSupportedError);
      expect(mockSend).not.toHaveBeenCalled();
    });

    it('re-sends an unsettled member and tags, and marks what it writes unsettled', async () => {
      mockSend.mockResolvedValue({});
      const marked: string[] = [];
      const bag = baseProps({ BalancingStrategy: 'SPOT_ONLY', Tags: [{ Key: 'k', Value: 'v' }] });
      await provider.update('Gsg', ARN, TYPE, bag, bag, {
        unsettledProperties: new Set(['BalancingStrategy', 'Tags']),
        markUnsettled: (key: string) => marked.push(key),
      });
      expect(sentOf(UpdateGameServerGroupCommand)[0]?.input.BalancingStrategy).toBe('SPOT_ONLY');
      expect(sentOf(TagResourceCommand)[0]?.input.Tags).toEqual([{ Key: 'k', Value: 'v' }]);
      expect(marked.sort()).toEqual(
        ['BalancingStrategy', 'GameServerProtectionPolicy', 'InstanceDefinitions', 'RoleArn', 'Tags'].sort()
      );
    });

    it('refuses an update that drops RoleArn while changing the group', async () => {
      await expect(
        provider.update('Gsg', ARN, TYPE, baseProps({ RoleArn: '', BalancingStrategy: 'SPOT_ONLY' }), baseProps())
      ).rejects.toThrow(/RoleArn is required/);
      expect(mockSend).not.toHaveBeenCalled();
    });

    it('refuses an unknown DeleteOption from a template, and only warns from a state record', async () => {
      await expect(
        provider.update('Gsg', ARN, TYPE, baseProps({ DeleteOption: 'Retain' }), baseProps())
      ).rejects.toThrow(/DeleteOption must be one of/);
      warn.mockReset();
      await provider.update('Gsg', ARN, TYPE, baseProps({ DeleteOption: 'Retain' }), baseProps(), {
        replayingState: true,
      });
      expect(warn).toHaveBeenCalledWith(expect.stringMatching(/DeleteOption must be one of/));
      warn.mockReset();
      await provider.update('Gsg', ARN, TYPE, baseProps({ DeleteOption: 'Retain' }), baseProps(), {
        desiredFromAwsReadback: true,
      });
      expect(warn).toHaveBeenCalledWith(expect.stringMatching(/DeleteOption must be one of/));
    });

    it('a not-found update from a client in another region is refused as a region mismatch', async () => {
      (provider as unknown as { client: unknown }).client = {
        send: () => Promise.reject(notFound()),
        config: { region: () => Promise.resolve('eu-west-1') },
      };
      await expect(
        provider.update('Gsg', ARN, TYPE, baseProps({ BalancingStrategy: 'SPOT_ONLY' }), baseProps())
      ).rejects.toThrow(/region eu-west-1 does not match stack state region us-east-1/);
    });

    it('a DeleteOption change alone sends nothing (the delete reads it)', async () => {
      await provider.update('Gsg', ARN, TYPE, baseProps({ DeleteOption: 'RETAIN' }), baseProps());
      expect(mockSend).not.toHaveBeenCalled();
    });
  });

  describe('delete', () => {
    async function runDelete(
      properties: Record<string, unknown> | undefined,
      statuses: Array<string | 'NOT_FOUND'>
    ): Promise<unknown> {
      vi.useFakeTimers();
      scriptStatuses(statuses);
      const pending = provider
        .delete('Gsg', ARN, TYPE, properties, { expectedRegion: 'us-east-1' })
        .then(
          () => 'resolved',
          (e: unknown) => e
        );
      await vi.advanceTimersByTimeAsync(120_000);
      return pending;
    }

    it('delete waits until the group reads DELETED', async () => {
      expect(await runDelete({ DeleteOption: 'RETAIN' }, ['DELETE_SCHEDULED', 'DELETING', 'DELETED'])).toBe(
        'resolved'
      );
      expect(sentOf(DeleteGameServerGroupCommand).map((c) => c.input)).toEqual([
        { GameServerGroupName: ARN, DeleteOption: 'RETAIN' },
      ]);
      expect(sentOf(DescribeGameServerGroupCommand)).toHaveLength(3);
    });

    it('forwards FORCE_DELETE and SAFE_DELETE, and omits an absent or unknown option', async () => {
      for (const [properties, expected] of [
        [{ DeleteOption: 'FORCE_DELETE' }, 'FORCE_DELETE'],
        [{ DeleteOption: 'SAFE_DELETE' }, 'SAFE_DELETE'],
        [{ DeleteOption: 'retain' }, undefined],
        [{}, undefined],
        [undefined, undefined],
      ] as const) {
        mockSend.mockReset();
        expect(await runDelete(properties, ['NOT_FOUND'])).toBe('resolved');
        const [sent] = sentOf(DeleteGameServerGroupCommand);
        expect(sent?.input.DeleteOption).toBe(expected);
        expect('DeleteOption' in (sent?.input ?? {})).toBe(expected !== undefined);
      }
    });

    it('a group already gone (delete and read both not found) is deleted', async () => {
      vi.useFakeTimers();
      mockSend.mockRejectedValue(notFound());
      await expect(provider.delete('Gsg', ARN, TYPE, {}, { expectedRegion: 'us-east-1' })).resolves.toBeUndefined();
    });

    it('a refused delete of a group still there keeps the error (record kept)', async () => {
      vi.useFakeTimers();
      mockSend.mockImplementation((cmd: unknown) =>
        cmd instanceof DeleteGameServerGroupCommand
          ? Promise.reject(Object.assign(new Error('active game servers'), { name: 'InvalidRequestException' }))
          : Promise.resolve({ GameServerGroup: { GameServerGroupArn: ARN, Status: 'ACTIVE' } })
      );
      await expect(provider.delete('Gsg', ARN, TYPE, {}, { expectedRegion: 'us-east-1' })).rejects.toBeInstanceOf(
        ProvisioningError
      );
    });

    it('a delete refused while an earlier delete is in progress waits for that one', async () => {
      vi.useFakeTimers();
      let reads = 0;
      mockSend.mockImplementation((cmd: unknown) => {
        if (cmd instanceof DeleteGameServerGroupCommand) {
          return Promise.reject(Object.assign(new Error('already deleting'), { name: 'InvalidRequestException' }));
        }
        reads++;
        return reads < 3
          ? Promise.resolve({ GameServerGroup: { GameServerGroupArn: ARN, Status: 'DELETING' } })
          : Promise.reject(notFound());
      });
      const pending = provider.delete('Gsg', ARN, TYPE, {}, { expectedRegion: 'us-east-1' }).then(
        () => 'resolved',
        (e: unknown) => e
      );
      await vi.advanceTimersByTimeAsync(120_000);
      expect(await pending).toBe('resolved');
      expect(reads).toBe(3);
    });

    it('a group reading ERROR after the accepted delete fails (record kept)', async () => {
      expect(await runDelete({ DeleteOption: 'RETAIN' }, ['DELETING', 'ERROR'])).toBeInstanceOf(
        ProvisioningError
      );
    });

    it('masks the physical id in the delete line and in the wait warning', async () => {
      vi.useFakeTimers();
      scriptStatuses(['DELETING']);
      warn.mockReset();
      debug.mockReset();
      const maskSecrets = (t: string): string => t.replaceAll(NAME, '***');
      const pending = provider
        .delete('Gsg', ARN, TYPE, {}, { expectedRegion: 'us-east-1', maskSecrets })
        .then(
          () => 'resolved',
          (e: unknown) => e
        );
      // Past the gone-wait's cap: it warns and returns.
      await vi.advanceTimersByTimeAsync(30 * 60_000);
      expect(await pending).toBe('resolved');
      const lines = [...warn.mock.calls, ...debug.mock.calls].map((c) => String(c[0]));
      expect(lines.some((l) => l.includes('***'))).toBe(true);
      expect(warn).toHaveBeenCalledWith(expect.stringMatching(/stopped waiting/));
      for (const line of lines) expect(line).not.toContain(NAME);
    });

    it('refuses a record from another region before any call', async () => {
      await expect(provider.delete('Gsg', ARN, TYPE, {}, { expectedRegion: 'eu-west-1' })).rejects.toThrow(
        /does not match stack state region eu-west-1/
      );
      expect(mockSend).not.toHaveBeenCalled();
    });

    it('checks the ARN region when the record names none, and when it names the client region', async () => {
      const other = ARN.replace('us-east-1', 'eu-west-1');
      await expect(provider.delete('Gsg', other, TYPE, {})).rejects.toThrow(/region eu-west-1/);
      await expect(provider.delete('Gsg', other, TYPE, {}, { expectedRegion: 'us-east-1' })).rejects.toThrow(
        /region eu-west-1/
      );
      expect(mockSend).not.toHaveBeenCalled();
    });

    it('warns about an unknown recorded DeleteOption and deletes with the default', async () => {
      warn.mockReset();
      expect(await runDelete({ DeleteOption: 'Retain' }, ['NOT_FOUND'])).toBe('resolved');
      expect('DeleteOption' in (sentOf(DeleteGameServerGroupCommand)[0]?.input ?? {})).toBe(false);
      expect(warn).toHaveBeenCalledWith(expect.stringMatching(/SAFE_DELETE runs instead/));
    });
  });

  describe('reads', () => {
    it('getAttribute answers the ARN locally and reads the Auto Scaling group ARN', async () => {
      scriptStatuses(['ACTIVE']);
      expect(await provider.getAttribute(ARN, TYPE, 'GameServerGroupArn')).toBe(ARN);
      expect(mockSend).not.toHaveBeenCalled();
      expect(await provider.getAttribute(ARN, TYPE, 'AutoScalingGroupArn')).toBe(ASG_ARN);
    });

    it('readCurrentState reports the readable properties in CFn shape, user tags only', async () => {
      mockSend.mockImplementation((cmd: unknown) => {
        if (cmd instanceof ListTagsForResourceCommand) {
          return Promise.resolve({
            Tags: [
              { Key: 'k', Value: 'v' },
              { Key: 'aws:cdk:path', Value: 'S/Gsg' },
            ],
          });
        }
        return Promise.resolve({
          GameServerGroup: {
            GameServerGroupName: NAME,
            GameServerGroupArn: ARN,
            RoleArn: ROLE,
            InstanceDefinitions: [{ InstanceType: 'c5.large' }, { InstanceType: 'm5.large', WeightedCapacity: '2' }],
            BalancingStrategy: 'SPOT_PREFERRED',
            GameServerProtectionPolicy: 'NO_PROTECTION',
            Status: 'ACTIVE',
          },
        });
      });

      expect(await provider.readCurrentState(ARN, 'Gsg', TYPE)).toEqual({
        GameServerGroupName: NAME,
        RoleArn: ROLE,
        InstanceDefinitions: [{ InstanceType: 'c5.large' }, { InstanceType: 'm5.large', WeightedCapacity: '2' }],
        BalancingStrategy: 'SPOT_PREFERRED',
        GameServerProtectionPolicy: 'NO_PROTECTION',
        Tags: [{ Key: 'k', Value: 'v' }],
      });
      expect(sentOf(ListTagsForResourceCommand)[0]?.input).toEqual({ ResourceARN: ARN });
    });

    it('readCurrentState answers not-found for a missing or DELETED group', async () => {
      mockSend.mockRejectedValueOnce(notFound());
      expect(await provider.readCurrentState(ARN, 'Gsg', TYPE)).toBe(RESOURCE_NOT_FOUND);
      mockSend.mockResolvedValueOnce({ GameServerGroup: { Status: 'DELETED' } });
      expect(await provider.readCurrentState(ARN, 'Gsg', TYPE)).toBe(RESOURCE_NOT_FOUND);
    });

    it('import records the ARN of the named group, and null when there is none', async () => {
      scriptStatuses(['ACTIVE']);
      const input = { logicalId: 'Gsg', resourceType: TYPE, stackName: 'S', region: 'us-east-1', properties: baseProps() };
      expect(await provider.import(input)).toEqual({
        physicalId: ARN,
        attributes: { GameServerGroupArn: ARN, AutoScalingGroupArn: ASG_ARN },
      });
      expect(sentOf(DescribeGameServerGroupCommand)[0]?.input).toEqual({ GameServerGroupName: NAME });

      for (const status of ['DELETING', 'DELETE_SCHEDULED']) {
        mockSend.mockReset();
        scriptStatuses([status]);
        expect(await provider.import(input), status).toBeNull();
      }

      mockSend.mockReset();
      mockSend.mockRejectedValue(notFound());
      expect(await provider.import({ ...input, knownPhysicalId: ARN })).toBeNull();
      expect(await provider.import({ ...input, properties: {} })).toBeNull();
    });
  });
});
