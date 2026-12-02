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
vi.mock('../../../../src/utils/logger.js', () => {
  const childLogger = {
    debug: vi.fn(),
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

import { GameLiftGameServerGroupProvider } from '../../../../src/provisioning/providers/gamelift-game-server-group-provider.js';
import { RESOURCE_NOT_FOUND } from '../../../../src/types/resource.js';
import { createdBeforeFailure } from '../../../../src/provisioning/auxiliary-failure.js';
import { ProvisioningError, ResourceUpdateNotSupportedError } from '../../../../src/utils/error-handler.js';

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
    (provider as unknown as { client: unknown }).client = {
      send: mockSend,
      config: { region: () => Promise.resolve('us-east-1') },
    };
    provider.groupWait = { pollIntervalMs: 0, timeoutMs: 60_000, sleep: () => Promise.resolve() };
    delete process.env['CDKD_NO_WAIT'];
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
            : Promise.resolve({ GameServerGroup: { GameServerGroupArn: ARN, Status: 'ERROR', StatusReason: 'x' } });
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

    it('refuses a malformed InstanceDefinitions before any call', async () => {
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

    it('refuses a record from another region before any call', async () => {
      await expect(provider.delete('Gsg', ARN, TYPE, {}, { expectedRegion: 'eu-west-1' })).rejects.toThrow();
      expect(mockSend).not.toHaveBeenCalled();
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

      mockSend.mockReset();
      mockSend.mockRejectedValue(notFound());
      expect(await provider.import({ ...input, knownPhysicalId: ARN })).toBeNull();
      expect(await provider.import({ ...input, properties: {} })).toBeNull();
    });
  });
});
