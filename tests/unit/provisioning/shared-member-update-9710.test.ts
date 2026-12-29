/**
 * go-to-k/cdkd#9710: records that add a member to a shared object (a group's user, a queue's or a
 * topic's policy, a route table's propagation, a listener's certificate) swap members while they are updated side by side.
 * Whatever finishes first, AWS ends with what the new template declares.
 */
import {
  AddUserToGroupCommand,
  RemoveUserFromGroupCommand,
} from '@aws-sdk/client-iam';
import {
  DisableVgwRoutePropagationCommand,
  EnableVgwRoutePropagationCommand,
} from '@aws-sdk/client-ec2';
import {
  AddListenerCertificatesCommand,
  RemoveListenerCertificatesCommand,
} from '@aws-sdk/client-elastic-load-balancing-v2';
import { SetQueueAttributesCommand } from '@aws-sdk/client-sqs';
import { SetTopicAttributesCommand } from '@aws-sdk/client-sns';
import { beforeEach, describe, expect, it, vi } from 'vite-plus/test';

const aws = vi.hoisted(() => ({
  send: (() => Promise.resolve({})) as (command: unknown) => Promise<unknown>,
}));
vi.mock('../../../src/utils/aws-clients.js', () => {
  const client = {
    send: (command: unknown) => aws.send(command),
    config: { region: () => Promise.resolve('us-east-1') },
  };
  return { getAwsClients: () => new Proxy({}, { get: () => client }) };
});
vi.mock('../../../src/utils/logger.js', () => {
  const logger = { setLevel: vi.fn(), debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), child: () => logger };
  return { getLogger: () => logger };
});

import {
  withStackRecords,
  type InFlightWrite,
  type StackRecordsView,
} from '../../../src/deployment/stack-records-scope.js';
import { inMemberTurn, memberWrittenBy } from '../../../src/provisioning/member-turn.js';
import { listedQueues } from '../../../src/provisioning/providers/sqs-queue-policy/queue-urls.js';
import { listedTopics } from '../../../src/provisioning/providers/sns-topic-policy/topic-arns.js';
import { inRemovalTurn } from '../../../src/provisioning/surviving-holders.js';
import { EC2VPNGatewayRoutePropagationProvider } from '../../../src/provisioning/providers/ec2-vpn-gateway-route-propagation-provider.js';
import { ELBv2ListenerCertificateProvider } from '../../../src/provisioning/providers/elbv2-listener-certificate-provider.js';
import { IAMUserGroupProvider } from '../../../src/provisioning/providers/iam-user-group-provider.js';
import { SNSTopicPolicyProvider } from '../../../src/provisioning/providers/sns-topic-policy-provider.js';
import { SQSQueuePolicyProvider, WRITTEN_QUEUES_KEY } from '../../../src/provisioning/providers/sqs-queue-policy-provider.js';
import type { ResourceProvider } from '../../../src/types/resource.js';
import type { ResourceState } from '../../../src/types/state.js';

type Bag = Record<string, unknown>;
const doc = (owner: string): Bag => ({ Version: '2012-10-17', Statement: [{ Sid: owner, Effect: 'Allow' }] });
const queue = (m: string): string => `https://sqs.us-east-1.amazonaws.com/123456789012/${m}`;
const topic = (m: string): string => `arn:aws:sns:us-east-1:123456789012:${m}`;

interface Case {
  provider: () => ResourceProvider;
  properties: (members: string[], owner: string) => Bag;
  physicalId: (owner: string, members: string[]) => string;
  /** What the call does to `live`, a map of member to the record that owns what it holds. */
  apply: (command: unknown, live: Map<string, string>) => void;
  /** Whether what a member holds says which record wrote it. */
  owned: boolean;
}

const ownerOf = (policy: string): string | undefined =>
  (JSON.parse(policy) as { Statement: Array<{ Sid: string }> }).Statement[0]?.Sid;

const CASES: Record<string, Case> = {
  'AWS::IAM::UserToGroupAddition': {
    provider: () => new IAMUserGroupProvider(),
    properties: (members) => ({ GroupName: 'g', Users: members }),
    physicalId: (owner) => owner,
    apply: (command, live) => {
      if (command instanceof AddUserToGroupCommand) live.set(command.input.UserName!, '');
      if (command instanceof RemoveUserFromGroupCommand) live.delete(command.input.UserName!);
    },
    owned: false,
  },
  'AWS::EC2::VPNGatewayRoutePropagation': {
    provider: () => new EC2VPNGatewayRoutePropagationProvider(),
    properties: (members) => ({ VpnGatewayId: 'vgw-1', RouteTableIds: members }),
    physicalId: (owner) => owner,
    apply: (command, live) => {
      if (command instanceof EnableVgwRoutePropagationCommand) live.set(command.input.RouteTableId!, '');
      if (command instanceof DisableVgwRoutePropagationCommand) live.delete(command.input.RouteTableId!);
    },
    owned: false,
  },
  'AWS::ElasticLoadBalancingV2::ListenerCertificate': {
    provider: () => Object.assign(new ELBv2ListenerCertificateProvider(), { elbv2Client: { send: (c: unknown) => aws.send(c) } }),
    properties: (members) => ({ ListenerArn: 'l', Certificates: members.map((m) => ({ CertificateArn: m })) }),
    physicalId: (owner) => owner,
    apply: (command, live) => {
      if (command instanceof AddListenerCertificatesCommand) live.set(command.input.Certificates![0]!.CertificateArn!, '');
      if (command instanceof RemoveListenerCertificatesCommand) live.delete(command.input.Certificates![0]!.CertificateArn!);
    },
    owned: false,
  },
  'AWS::SQS::QueuePolicy': {
    provider: () => new SQSQueuePolicyProvider(),
    properties: (members, owner) => ({ Queues: members.map(queue), PolicyDocument: doc(owner) }),
    physicalId: (_owner, members) => queue(members[0]!),
    apply: (command, live) => {
      if (!(command instanceof SetQueueAttributesCommand)) return;
      const name = command.input.QueueUrl!.split('/').at(-1)!;
      const policy = command.input.Attributes!['Policy']!;
      if (policy === '') live.delete(name);
      else live.set(name, ownerOf(policy)!);
    },
    owned: true,
  },
  'AWS::SNS::TopicPolicy': {
    provider: () => new SNSTopicPolicyProvider(),
    properties: (members, owner) => ({ Topics: members.map(topic), PolicyDocument: doc(owner) }),
    physicalId: (_owner, members) => members.map(topic).join(','),
    apply: (command, live) => {
      if (!(command instanceof SetTopicAttributesCommand)) return;
      const name = command.input.TopicArn!.split(':').at(-1)!;
      const owner = ownerOf(command.input.AttributeValue!);
      if (owner === undefined || !/^P\d$/.test(owner)) live.delete(name);
      else live.set(name, owner);
    },
    owned: true,
  },
};

type Members = Record<string, string[]>;

/** Runs every update at once, as the engine does for records that do not depend on each other. */
async function update(
  type: string,
  before: Members,
  after: Members,
  next: () => number,
  { noop, readsBack, refuse }: { noop?: string; readsBack?: string; refuse?: string } = {}
): Promise<{ live: Map<string, string>; wanted: Map<string, string> }> {
  const { provider: make, properties, physicalId, apply, owned } = CASES[type]!;
  const live = new Map<string, string>();
  const wanted = new Map<string, string>();
  for (const [owner, members] of Object.entries(before)) for (const m of members) live.set(m, owned ? owner : '');
  for (const [owner, members] of Object.entries(after)) for (const m of members) wanted.set(m, owned ? owner : '');
  const pause = (upTo = 4): Promise<void> => new Promise((r) => setTimeout(r, Math.floor(next() * upTo)));
  aws.send = async (command) => {
    await pause();
    if (refuse !== undefined && JSON.stringify((command as { input: Bag }).input).includes(refuse)) throw new Error('refused');
    apply(command, live);
    await pause();
    return {};
  };
  const recordOf = (owner: string, members: string[], attributes: Bag): ResourceState =>
    ({
      physicalId: physicalId(owner, members),
      resourceType: type,
      properties: properties(members, owner),
      attributes,
      dependencies: [],
    }) as unknown as ResourceState;
  const records = new Map(Object.entries(before).map(([owner, members]) => [owner, recordOf(owner, members, { [WRITTEN_QUEUES_KEY]: members.map(queue).join(',') })]));
  const inFlight = new Map<string, InFlightWrite>();
  const survivors = () => [...records].filter(([id]) => !inFlight.has(id));
  const view = {
    live: survivors,
    survivors,
    recorded: () => [...records],
    inFlight: () => inFlight.values(),
    waiting: new Map(),
  } as unknown as StackRecordsView;
  const provider = make();
  await Promise.all(
    Object.entries(after).map(async ([owner, members]) => {
      // A record can start while another's removal is on its way.
      await pause(16);
      let resolved: Bag | undefined;
      let settle!: (ok: boolean) => void;
      inFlight.set(owner, {
        logicalId: owner,
        resourceType: type,
        properties: () => resolved,
        settled: new Promise((r) => (settle = r)),
      });
      await pause();
      if (owner === readsBack) {
        resolved = properties(members, owner);
        await pause(24);
        resolved = undefined;
      }
      if (owner === noop || owner === readsBack) {
        // Resolved to what the record holds: the engine sends nothing.
        inFlight.delete(owner);
        settle(true);
        return;
      }
      resolved = properties(members, owner);
      const old = records.get(owner);
      const result = await withStackRecords(view, async () =>
        old === undefined ? provider.create(owner, type, resolved!) : provider.update(owner, old.physicalId, type, resolved!, old.properties, {
          recordedAttributes: old.attributes,
        })
      ).catch((error: unknown) => {
        if (refuse === undefined) throw error;
      });
      if (result === undefined) {
        inFlight.delete(owner);
        settle(false);
        return;
      }
      records.set(owner, recordOf(owner, members, result.attributes ?? {}));
      inFlight.delete(owner);
      settle(true);
    })
  );
  return { live, wanted };
}

const random = (seed: number) => () => {
  seed = (seed * 1103515245 + 12345) % 2147483648;
  return seed / 2147483648;
};

describe.each(Object.keys(CASES))('%s', (type) => {
  beforeEach(() => {
    aws.send = () => Promise.resolve({});
  });

  it.each<[string, Members, Members]>([
    ['the first entry removed', { P0: ['a'], P1: ['b'] }, { P0: ['b'], P1: ['c'] }],
    ['two dropping one member', { P0: ['a', 'x', 'p'], P1: ['b', 'x', 'q'] }, { P0: ['a'], P1: ['b'] }],
    ['one moved to a new record', { P0: ['a', 'x'] }, { P0: ['a'], P1: ['x', 'n'] }],
    ['two swapped', { P0: ['a'], P1: ['b'] }, { P0: ['b'], P1: ['a'] }],
    ['three rotated', { P0: ['d'], P1: ['b'], P2: ['c'] }, { P0: ['c'], P1: ['d'], P2: ['b'] }],
    ['one moved between lists', { P0: ['a', 'b'], P1: ['c'] }, { P0: ['a'], P1: ['b', 'c'] }],
  ])('%s', async (_name, before, after) => {
    for (let seed = 1; seed <= 12; seed++) {
      const { live, wanted } = await update(type, before, after, random(seed * 7919));
      expect(Object.fromEntries([...live].sort()), `seed ${seed}`).toEqual(Object.fromEntries([...wanted].sort()));
    }
  });

  it.skipIf(CASES[type]!.owned)('one two records name, that one of them keeps', async () => {
    for (let seed = 1; seed <= 24; seed++) {
      const { live, wanted } = await update(
        type,
        { P0: ['x', 'a'], P1: ['x', 'b'] },
        { P0: ['a'], P1: ['x', 'c'] },
        random(seed * 7919)
      );
      expect([...live.keys()].sort(), `seed ${seed}`).toEqual([...wanted.keys()].sort());
    }
  });

  it('one two records name, that both drop', async () => {
    for (let seed = 1; seed <= 24; seed++) {
      const { live, wanted } = await update(
        type,
        { P0: ['a', 'x'], P1: ['b', 'x'] },
        { P0: ['a'], P1: ['b'] },
        random(seed * 7919)
      );
      expect([...live.keys()].sort(), `seed ${seed}`).toEqual([...wanted.keys()].sort());
    }
  });

  it('one two records name, dropped by one while the other turns out unchanged', async () => {
    for (let seed = 1; seed <= 24; seed++) {
      const { live } = await update(
        type,
        { P1: ['b', 'x'], P0: ['a', 'x'] },
        { P0: ['a'], P1: ['b', 'x'] },
        random(seed * 7919),
        { noop: 'P1' }
      );
      expect(live.get('x'), `seed ${seed}`).toBe(CASES[type]!.owned ? 'P1' : '');
    }
  });

  it.each(['noop', 'readsBack'] as const)('two members dropped, while a record that keeps one starts late and turns out unchanged (%s)', async (how) => {
    for (let seed = 1; seed <= 24; seed++) {
      const { live } = await update(
        type,
        { P1: ['b', 'y'], P0: ['a', 'x', 'y'] },
        { P0: ['a'], P1: ['b', 'y'] },
        random(seed * 7919),
        { [how]: 'P1' }
      );
      expect(live.has('x'), `seed ${seed}`).toBe(false);
      expect(live.get('y'), `seed ${seed}`).toBe(CASES[type]!.owned ? 'P1' : '');
    }
  });

  it('one dropped while the record that now declares it fails before writing it', async () => {
    for (let seed = 1; seed <= 24; seed++) {
      const { live } = await update(
        type,
        { P0: ['a', 'x'], P1: ['b'] },
        { P0: ['a'], P1: ['b', 'refused', 'x'] },
        random(seed * 7919),
        { refuse: 'refused' }
      );
      expect([...live.keys()].sort(), `seed ${seed}`).toEqual(['a', 'b']);
    }
  });

  it('any split of the members, before and after', async () => {
    for (let seed = 1; seed <= 25; seed++) {
      const next = random(seed * 104729);
      const split = (): Members => {
        const out: Members = { P0: [], P1: [], P2: [] };
        const members = ['a', 'b', 'c', 'd', 'e', 'f'].sort(() => next() - 0.5);
        // Every record keeps a member: an empty list is refused.
        members.slice(0, 3 + Math.floor(next() * 4)).forEach((m, i) => out[i < 3 ? `P${i}` : `P${Math.floor(next() * 3)}`]!.push(m));
        return out;
      };
      const [before, after] = [split(), split()];
      const { live, wanted } = await update(type, before, after, next);
      expect(Object.fromEntries([...live].sort()), JSON.stringify({ seed, before, after })).toEqual(
        Object.fromEntries([...wanted].sort())
      );
    }
  });
});

it('a removal looks again once its turn comes: a sibling may have started while it queued', async () => {
  const type = 'AWS::SQS::QueuePolicy';
  const names = (bag: Bag): string[] => bag['Queues'] as string[];
  const order: string[] = [];
  const inFlight: InFlightWrite[] = [];
  const kept = { physicalId: 'q', resourceType: type, properties: { Queues: ['q'] }, attributes: {}, dependencies: [] };
  const view = {
    live: () => [],
    survivors: () => [],
    recorded: () => [['Late', kept]],
    inFlight: () => inFlight,
    waiting: new Map(),
  } as unknown as StackRecordsView;
  await withStackRecords(view, async () => {
    let release!: () => void;
    const ahead = inMemberTurn(type, 'q', () => new Promise<void>((r) => (release = r)));
    await Promise.resolve();
    const removal = inRemovalTurn(type, 'Mine', 'q', names, async () => {
      order.push('removed');
    });
    let settle!: (ok: boolean) => void;
    inFlight.push({
      logicalId: 'Late',
      resourceType: type,
      properties: () => undefined,
      settled: new Promise((r) => (settle = r)),
    });
    release();
    await ahead;
    await new Promise((r) => setTimeout(r, 5));
    order.push('settled');
    inFlight.length = 0;
    settle(true);
    await removal;
  });
  expect(order).toEqual(['settled', 'removed']);
});

it.each([
  ['AWS::SNS::TopicPolicy', { Topics: ['***'] }, listedTopics],
  ['AWS::SQS::QueuePolicy', { Queues: ['***'] }, listedQueues],
] as const)('a removal waits for a sibling whose recorded members are masked (%s)', async (type, properties, listed) => {
  const masked = { physicalId: 't', resourceType: type, properties, attributes: {}, dependencies: [] };
  let settle!: (ok: boolean) => void;
  const inFlight: InFlightWrite[] = [
    { logicalId: 'B', resourceType: type, properties: () => undefined, settled: new Promise((r) => (settle = r)) },
  ];
  const view = { live: () => [], survivors: () => [], recorded: () => [['B', masked]], inFlight: () => inFlight, waiting: new Map() } as unknown as StackRecordsView;
  const remove = vi.fn(async () => undefined);
  await withStackRecords(view, async () => {
    const removal = inRemovalTurn(type, 'A', 't', listed, remove);
    await new Promise((r) => setTimeout(r, 5));
    expect(remove).not.toHaveBeenCalled();
    inFlight.length = 0;
    settle(true);
    await removal;
  });
  expect(remove).toHaveBeenCalledTimes(1);
});

it('a write AWS refused no longer counts as sent; one whose answer was lost does', async () => {
  const view = { live: () => [], survivors: () => [], waiting: new Map() } as unknown as StackRecordsView;
  await withStackRecords(view, async () => {
    const fail = (member: string, error: Bag): Promise<unknown> =>
      inMemberTurn('T', member, () => Promise.reject(Object.assign(new Error('x'), error)), 'W').catch(() => undefined);
    await fail('refused', { name: 'ValidationError', $metadata: { httpStatusCode: 400 } });
    await fail('lost', { name: 'InternalFailure', $metadata: { httpStatusCode: 500 } });
    expect(memberWrittenBy('T', 'refused', 'W')).toBe(false);
    await inMemberTurn('T', 'again', () => Promise.resolve(), 'W');
    await fail('again', { name: 'ValidationError', $metadata: { httpStatusCode: 400 } });
    expect(memberWrittenBy('T', 'again', 'W')).toBe(true);
    expect(memberWrittenBy('T', 'lost', 'W')).toBe(true);
  });
});
