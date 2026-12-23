import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';
import {
  AuthorizeSecurityGroupEgressCommand,
  AuthorizeSecurityGroupIngressCommand,
  CreateSecurityGroupCommand,
  DescribeSecurityGroupsCommand,
  ModifySecurityGroupAttributeCommand,
  ResetSecurityGroupAttributeCommand,
  RevokeSecurityGroupEgressCommand,
  RevokeSecurityGroupIngressCommand,
} from '@aws-sdk/client-ec2';

const mockSend = vi.hoisted(() => vi.fn());

vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({
    ec2: { send: mockSend, config: { region: () => Promise.resolve('us-east-1') } },
    ec2SingleSend: { send: mockSend, config: { region: () => Promise.resolve('us-east-1') } },
  }),
}));

import { EC2Provider } from '../../../src/provisioning/providers/ec2-provider.js';
import { maxRulesChangeOrder } from '../../../src/provisioning/providers/ec2/sg-max-rules.js';
import { withResourceDeadline } from '../../../src/deployment/resource-deadline.js';
import { isMarkedNonRetryable } from '../../../src/deployment/retryable-errors.js';
import {
  beginCommandInterruptScope,
  endCommandInterruptScope,
  isInterruptedWaitError,
} from '../../../src/provisioning/interrupt-watch.js';

const TYPE = 'AWS::EC2::SecurityGroup';
const GROUP_ID = 'sg-0123456789abcdef0';

const rules = (n: number) =>
  Array.from({ length: n }, (_, i) => ({
    IpProtocol: 'tcp',
    FromPort: 1000 + i,
    ToPort: 1000 + i,
    CidrIp: '10.0.0.0/16',
  }));
const prefixRule = { IpProtocol: 'tcp', FromPort: 443, ToPort: 443, SourcePrefixListId: 'pl-1' };
const toPermissions = (bag: { SecurityGroupIngress: Array<Record<string, unknown>> }) =>
  bag.SecurityGroupIngress.map((r) => ('SourcePrefixListId' in r ? { PrefixListIds: [r] } : {}));
const group = (n: number, max?: number | string) => ({
  GroupDescription: 'd',
  VpcId: 'vpc-1',
  SecurityGroupIngress: rules(n),
  ...(max !== undefined && { MaxRules: max }),
});

type Limit = { Value?: number | undefined; Status: string; Message?: string };
type Permission = { PrefixListIds?: unknown[] };
/** The CloudFront list, which EC2 counts by its size. */
const PREFIX_LIST_WEIGHT = 55;
const weigh = (permissions: unknown): number =>
  (permissions as Permission[]).reduce((n, p) => n + (p.PrefixListIds?.length ? PREFIX_LIST_WEIGHT : 1), 0);
let update: Limit | undefined;

/** EC2 as measured: an update stays in progress for `lag` reads, and a limit below the rules fails. */
function fakeEc2(
  live: { max?: number | undefined; count: number; egress?: number },
  { lag = 2, inProgress, stale }: { lag?: number; inProgress?: Limit; stale?: Limit } = {}
) {
  update = inProgress ?? stale;
  let left = lag;
  let staleReads = 0;
  mockSend.mockImplementation(async (command: { input: Record<string, unknown> }) => {
    if (command instanceof DescribeSecurityGroupsCommand) {
      if (staleReads > 0) {
        staleReads--;
        return { SecurityGroups: [{ GroupId: GROUP_ID, MaxRules: live.max, MaxRulesUpdate: stale }] };
      }
      if (update?.Status === 'modify-in-progress' && left-- <= 0) {
        if (Math.max(live.count, live.egress ?? 0) > (update.Value ?? 60)) {
          update = { ...update, Status: 'modify-failed', Message: 'less than the current rule count' };
        } else {
          live.max = update.Value;
          update = { ...update, Status: 'modify-complete' };
        }
      }
      return {
        SecurityGroups: [{ GroupId: GROUP_ID, VpcId: 'vpc-1', MaxRules: live.max, MaxRulesUpdate: update }],
      };
    }
    if (
      command instanceof ModifySecurityGroupAttributeCommand ||
      command instanceof ResetSecurityGroupAttributeCommand
    ) {
      if (update?.Status === 'modify-in-progress') throw new Error('IncorrectState');
      const value = command.input['MaxRules'] as number | undefined;
      if (value !== undefined && value === live.max) throw new Error('already set');
      update = { Value: value, Status: 'modify-in-progress' };
      left = lag;
      if (stale) staleReads = 2;
      return { MaxRulesUpdate: update };
    }
    const allowed = live.max ?? 60;
    if (command instanceof AuthorizeSecurityGroupIngressCommand) {
      const added = weigh(command.input['IpPermissions']);
      if (live.count + added > allowed) throw new Error('RulesPerSecurityGroupLimitExceeded');
      live.count += added;
    }
    if (command instanceof AuthorizeSecurityGroupEgressCommand) {
      const added = weigh(command.input['IpPermissions']);
      if ((live.egress ?? 0) + added > allowed) throw new Error('RulesPerSecurityGroupLimitExceeded');
      live.egress = (live.egress ?? 0) + added;
    }
    if (command instanceof RevokeSecurityGroupIngressCommand) live.count -= weigh(command.input['IpPermissions']);
    if (command instanceof RevokeSecurityGroupEgressCommand) {
      live.egress = (live.egress ?? 0) - weigh(command.input['IpPermissions']);
    }
    return { Return: true, GroupId: GROUP_ID };
  });
  return live;
}

const sent = () => mockSend.mock.calls.map((c) => c[0] as { input: Record<string, unknown> });
const limitCalls = () =>
  sent()
    .filter(
      (c) =>
        c instanceof ModifySecurityGroupAttributeCommand || c instanceof ResetSecurityGroupAttributeCommand
    )
    .map((c) => c.input);

let provider: EC2Provider;

beforeEach(() => {
  vi.clearAllMocks();
  provider = new EC2Provider();
  provider.sleep = vi.fn(async () => {});
});

describe('SecurityGroup MaxRules', () => {
  it('create sends it, as a number, only when declared', async () => {
    fakeEc2({ count: 0, max: 80 });
    await provider.create('Sg', TYPE, group(65, '80'));
    await provider.create('Sg', TYPE, group(1));
    const inputs = sent()
      .filter((c) => c instanceof CreateSecurityGroupCommand)
      .map((c) => c.input);
    expect(inputs[0]!['MaxRules']).toBe(80);
    expect(inputs[1]).not.toHaveProperty('MaxRules');
  });

  it.each([
    ['raised for more rules', group(3, 5), group(65, 80), { max: 80, count: 65 }],
    ['lowered below the old rule count', group(65, 80), group(3, 5), { max: 5, count: 3 }],
    ['declared below the old rule count', group(10), group(3, 5), { max: 5, count: 3 }],
    ['declared for more rules than the quota', group(3), group(65, 80), { max: 80, count: 65 }],
    ['removed with the rules above the quota', group(65, 80), group(3), { max: undefined, count: 3 }],
    ['removed for more rules than it allowed', group(3, 5), group(20), { max: undefined, count: 20 }],
    ['changed alone', group(3, 5), group(3, 9), { max: 9, count: 3 }],
  ])('update: %s', async (_name, previous, next, want) => {
    const live = fakeEc2({
      count: previous.SecurityGroupIngress.length,
      max: (previous as { MaxRules?: number }).MaxRules,
    });
    await provider.update('Sg', GROUP_ID, TYPE, next, previous);
    expect(live).toEqual(want);
    expect(limitCalls()).toEqual([
      want.max === undefined
        ? { GroupId: GROUP_ID, Attribute: 'maxRules' }
        : { GroupId: GROUP_ID, MaxRules: want.max },
    ]);
  });

  it.each([
    // What the group holds beyond its inline rules cannot be counted from the template.
    ['removed for a prefix list', 5, group(1), { SecurityGroupIngress: [prefixRule] }, undefined],
    ['declared below a prefix list held before', undefined, { SecurityGroupIngress: [prefixRule] }, group(3), 5],
  ])('update: %s', async (_name, max, before, after, next) => {
    const bag = (rulesOf: object, limit: number | undefined) => ({
      ...group(0),
      ...rulesOf,
      ...(limit !== undefined && { MaxRules: limit }),
    });
    const live = fakeEc2({ count: weigh(before === undefined ? [] : toPermissions(before)), max });
    await provider.update('Sg', GROUP_ID, TYPE, bag(after, next), bag(before, max));
    expect(live.max).toBe(next);
  });

  it('counts the egress rules', async () => {
    const egress = (n: number, max: number) => ({
      GroupDescription: 'd',
      VpcId: 'vpc-1',
      SecurityGroupEgress: rules(n),
      MaxRules: max,
    });
    const live = fakeEc2({ count: 0, egress: 65, max: 80 });
    await provider.update('Sg', GROUP_ID, TYPE, egress(3, 5), egress(65, 80));
    expect(live).toMatchObject({ egress: 3, max: 5 });
    await provider.update('Sg', GROUP_ID, TYPE, egress(65, 80), egress(3, 5));
    expect(live).toMatchObject({ egress: 65, max: 80 });
  });

  it.each([
    [80, undefined, 90, 10, 'before-rules'],
    [undefined, 80, 10, 100, 'after-rules'],
    [80, undefined, 10, 65, 'after-rules'],
    [undefined, 80, 65, 10, 'before-rules'],
    // The default is a limit any quota covers.
    [undefined, 60, 10, 90, 'after-rules'],
  ] as const)('against an unknown quota, %s to %s with %s after %s rules goes %s', (live, next, now, before, want) => {
    expect(maxRulesChangeOrder(live, next, group(now), group(before))).toBe(want);
  });

  it.each([
    [{ CidrIp: '10.0.0.0/16' }, { CidrIpv6: '::/0' }, 'after-rules'],
    [{ CidrIp: '10.0.0.0/16' }, { SourceSecurityGroupId: 'sg-1' }, 'before-rules'],
  ] as const)('against an unknown quota, counts the families of %j and %j', (first, second, want) => {
    const many = (rule: object) => Array.from({ length: 45 }, () => ({ IpProtocol: 'tcp', ...rule }));
    for (const key of ['SecurityGroupIngress', 'SecurityGroupEgress']) {
      const bag = { [key]: [...many(first), ...many(second)] };
      expect(maxRulesChangeOrder(80, undefined, bag, group(65))).toBe(want);
    }
  });

  it('settles an update a failed deploy left running, though the value is unchanged', async () => {
    const live = fakeEc2({ count: 1, max: 5 }, { inProgress: { Value: 80, Status: 'modify-in-progress' } });
    const names = new Set(['MaxRules']);
    expect(await provider.unsettledInTransition(GROUP_ID, 'Sg', TYPE, names)).toEqual(names);
    await provider.update('Sg', GROUP_ID, TYPE, group(1, 5), group(1, 5), {
      unsettledProperties: names,
    } as never);
    expect(live.max).toBe(5);
    expect(limitCalls()).toEqual([{ GroupId: GROUP_ID, MaxRules: 5 }]);
    expect(await provider.unsettledInTransition(GROUP_ID, 'Sg', TYPE, names)).toEqual(new Set());
    mockSend.mockRejectedValue(new Error('down'));
    expect(await provider.unsettledInTransition(GROUP_ID, 'Sg', TYPE, names)).toEqual(names);
    mockSend.mockRejectedValue(Object.assign(new Error('slow down'), { name: 'ThrottlingException' }));
    await expect(provider.unsettledInTransition(GROUP_ID, 'Sg', TYPE, names)).rejects.toThrow('slow down');
    mockSend.mockClear();
    expect(await provider.unsettledInTransition(GROUP_ID, 'Sg', TYPE, new Set(['Tags']))).toEqual(new Set());
    expect(mockSend).not.toHaveBeenCalled();
  });

  it('orders by the live value when the recorded one is unreadable', async () => {
    const live = fakeEc2({ count: 3, max: 5 });
    await provider.update('Sg', GROUP_ID, TYPE, group(65, 80), group(3, '***'));
    expect(live).toEqual({ count: 65, max: 80 });
  });

  it('waits for an update already in progress before it sends its own', async () => {
    const live = fakeEc2({ count: 1, max: 5 }, { inProgress: { Value: 9, Status: 'modify-in-progress' } });
    await provider.update('Sg', GROUP_ID, TYPE, group(1, 7), group(1, 5));
    expect(live.max).toBe(7);
  });

  it('does not take an earlier failure for its own', async () => {
    const stale = { Value: 5, Status: 'modify-failed', Message: 'old' };
    const live = fakeEc2({ count: 1, max: 80 }, { stale });
    await provider.update('Sg', GROUP_ID, TYPE, group(1, 5), group(1, 80));
    expect(live.max).toBe(5);
  });

  it('a rule change that fails after the raise reverts to where it started', async () => {
    const live = fakeEc2({ count: 3, max: 5 });
    const marked: string[] = [];
    const context = { markUnsettled: (key: string) => void marked.push(key) };
    await expect(
      provider.update('Sg', GROUP_ID, TYPE, group(90, 80), group(3, 5), context as never)
    ).rejects.toThrow(/RulesPerSecurityGroupLimitExceeded/);
    expect(live.max).toBe(80);
    expect(marked).toEqual(['MaxRules']);
    live.count = 3;
    await provider.update('Sg', GROUP_ID, TYPE, group(3, 5), group(90, 80));
    expect(live.max).toBe(5);
  });

  it('gives up, without a retry, on an update that never settles', async () => {
    fakeEc2({ count: 1, max: 80 }, { lag: Infinity });
    const error = await provider.update('Sg', GROUP_ID, TYPE, group(1, 5), group(1, 80)).catch((e: unknown) => e);
    expect((error as Error).message).toMatch(/^Timed out waiting for the MaxRules update/);
    expect(isMarkedNonRetryable(error)).toBe(true);
  });

  describe('past the resource deadline', () => {
    const run = (settlesAt: 'never' | 'after-expiry') => {
      let expired = false;
      let reads = 0;
      fakeEc2({ count: 1, max: 5 });
      const respond = mockSend.getMockImplementation()!;
      mockSend.mockImplementation(async (command: unknown) => {
        if (!(command instanceof DescribeSecurityGroupsCommand)) return respond(command);
        reads++;
        if (settlesAt === 'never') {
          return { SecurityGroups: [{ MaxRules: 5, MaxRulesUpdate: { Status: 'modify-in-progress' } }] };
        }
        while (!expired) await new Promise((r) => setTimeout(r, 1));
        return { SecurityGroups: [{ MaxRules: 5 }] };
      });
      provider.sleep = vi.fn(() => new Promise<void>((r) => setTimeout(r, 2)));
      const done = withResourceDeadline(
        () => provider.update('Sg', GROUP_ID, TYPE, group(1, 7), group(1, 5)),
        {
          logicalId: 'Sg',
          resourceType: TYPE,
          region: 'us-east-1',
          elapsedMs: 0,
          warnAfterMs: 20,
          timeoutMs: 30,
          onWarn: () => undefined,
          onTimeout: () => {
            expired = true;
            return new Error('deadline');
          },
          operation: 'UPDATE',
        } as never
      );
      return { done, reads: () => reads };
    };
    const settle = () => new Promise((r) => setTimeout(r, 40));

    it('sends no change once an earlier update settles', async () => {
      const { done } = run('after-expiry');
      await expect(done).rejects.toThrow('deadline');
      await settle();
      expect(limitCalls()).toEqual([]);
    });

    it('stops reading', async () => {
      const { done, reads } = run('never');
      await expect(done).rejects.toThrow('deadline');
      const before = reads();
      await settle();
      expect(reads() - before).toBeLessThanOrEqual(1);
    });
  });

  it('stops waiting on Ctrl-C', async () => {
    fakeEc2({ count: 1, max: 80 }, { lag: Infinity });
    const other = () => undefined;
    process.on('SIGINT', other);
    beginCommandInterruptScope();
    try {
      let naps = 0;
      provider.sleep = vi.fn(async () => {
        if (++naps === 2) process.emit('SIGINT');
      });
      const error = await provider.update('Sg', GROUP_ID, TYPE, group(1, 5), group(1, 80)).catch((e: Error) => e);
      expect(isInterruptedWaitError((error as Error).cause ?? error)).toBe(true);
      expect(naps).toBe(2);
    } finally {
      endCommandInterruptScope();
      process.removeListener('SIGINT', other);
    }
  });

  it('an unchanged value makes no limit call, whichever way it is spelled', async () => {
    fakeEc2({ count: 1, max: 80 });
    await provider.update('Sg', GROUP_ID, TYPE, group(2, '80'), group(1, 80));
    expect(limitCalls()).toEqual([]);
    mockSend.mockClear();
    await provider.update('Sg', GROUP_ID, TYPE, group(2), group(1));
    // One describe reads the VpcId attribute, as before MaxRules.
    expect(sent().map((c) => c.constructor.name)).toEqual([
      'AuthorizeSecurityGroupIngressCommand',
      'DescribeSecurityGroupsCommand',
    ]);
  });

  it('a value the group already has is not sent again, which EC2 refuses', async () => {
    fakeEc2({ count: 1, max: 80 });
    await provider.update('Sg', GROUP_ID, TYPE, group(1, 80), group(1, 70));
    expect(limitCalls()).toEqual([]);
  });

  it('fails with the reason EC2 gives when the update fails', async () => {
    fakeEc2({ count: 30, max: 80 });
    await expect(provider.update('Sg', GROUP_ID, TYPE, group(1, 5), group(1, 80))).rejects.toThrow(
      /^EC2 could not change MaxRules on SecurityGroup Sg: less than the current rule count$/
    );
  });

  it('masks the reason EC2 gives', async () => {
    fakeEc2({ count: 30, max: 80 });
    const context = { maskSecrets: (text: string) => text.replaceAll('rule count', '***') };
    await expect(
      provider.update('Sg', GROUP_ID, TYPE, group(1, 5), group(1, 80), context as never)
    ).rejects.toThrow(/less than the current \*\*\*$/);
  });

  it('the drift read returns it only when the group has one', async () => {
    fakeEc2({ count: 0, max: 80 });
    expect(await provider.readCurrentState(GROUP_ID, 'Sg', TYPE, group(0, 80))).toMatchObject({ MaxRules: 80 });
    fakeEc2({ count: 0 });
    expect(await provider.readCurrentState(GROUP_ID, 'Sg', TYPE, group(0))).not.toHaveProperty('MaxRules');
  });
});
