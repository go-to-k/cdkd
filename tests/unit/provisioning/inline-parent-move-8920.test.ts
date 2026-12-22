import { beforeEach, describe, expect, it, vi } from 'vite-plus/test';

// go-to-k/cdkd#8920: a child resource and a property of its parent can describe one AWS object.
// Moved into the parent, the child's delete runs after the parent's update; moved back by a
// rollback, the parent's revert runs while the child's record still exists.

const send = vi.fn();
const fakeClient = { send, config: { region: () => Promise.resolve('us-east-1') } };
vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () =>
    new Proxy({}, { get: (_t, key) => (key === 'then' ? undefined : fakeClient) }),
}));
vi.mock('../../../src/provisioning/cloud-control/parent-slot.js', () => ({
  readParentSlot: async () => ({ kind: 'holds' }),
}));
const log = vi.hoisted(() => ({ info: vi.fn(), warn: vi.fn() }));
vi.mock('../../../src/utils/logger.js', () => {
  const logger: Record<string, unknown> = { debug: vi.fn(), error: vi.fn(), ...log };
  logger['child'] = () => logger;
  return { getLogger: () => logger };
});

import {
  deployStackRecordsView,
  destroyStackRecordsView,
  replayStackRecordsView,
  withStackRecords,
} from '../../../src/deployment/stack-records-scope.js';
import type { ResourceState } from '../../../src/types/state.js';
import { CloudControlProvider } from '../../../src/provisioning/cloud-control-provider.js';
import {
  INLINE_PARENT_RULES,
  inlineParentHold,
  recreatedAsContext,
} from '../../../src/provisioning/inline-parent-holders.js';
import type { DeleteContext } from '../../../src/provisioning/region-check.js';
import { EC2Provider } from '../../../src/provisioning/providers/ec2-provider.js';
import type { InstanceMemberPlan } from '../../../src/provisioning/providers/ec2/instance-support.js';
import { SNSSubscriptionProvider } from '../../../src/provisioning/providers/sns-subscription-provider.js';
import { SNSTopicProvider } from '../../../src/provisioning/providers/sns-topic-provider.js';

type Bag = Record<string, unknown>;
type Records = Record<string, ResourceState>;

function record(resourceType: string, physicalId: string, properties: Bag, more: Bag = {}): ResourceState {
  return { resourceType, physicalId, properties, attributes: {}, dependencies: [], ...more } as unknown as ResourceState;
}
const names = (): string[] => send.mock.calls.map((c) => c[0].constructor.name as string);
const refuse = (name = 'StopForTest') => async () => {
  throw Object.assign(new Error('stop'), { name });
};

const TOPIC = 'arn:aws:sns:us-east-1:000000000000:t';
const SUB_ARN = `${TOPIC}:11111111-2222-3333-4444-555555555555`;
const Q = 'arn:aws:sqs:us-east-1:000000000000:q';

interface Case {
  readonly parentId: string;
  readonly childId: string;
  readonly child: Bag;
  /** The parent property declaring the same object, and one declaring another. */
  readonly same: unknown;
  readonly other: unknown;
}
const CASES: Record<string, Case> = {
  'AWS::SNS::Subscription': {
    parentId: TOPIC,
    childId: SUB_ARN,
    child: { TopicArn: TOPIC, Protocol: 'sqs', Endpoint: Q },
    same: [{ Protocol: 'sqs', Endpoint: Q }],
    other: [{ Protocol: 'sqs', Endpoint: `${Q}2` }, { Protocol: 'lambda', Endpoint: Q }],
  },
  'AWS::EC2::EIPAssociation': {
    parentId: '192.0.2.1|eipalloc-1',
    childId: 'eipassoc-1',
    child: { AllocationId: 'eipalloc-1', InstanceId: 'i-1' },
    same: 'i-1',
    other: 'i-2',
  },
  'AWS::EC2::SubnetCidrBlock': {
    parentId: 'subnet-1',
    childId: 'subnet-cidr-assoc-1',
    child: { SubnetId: 'subnet-1', Ipv6CidrBlock: '2001:db8:0:1::/64' },
    same: '2001:DB8:0:1:0::/64',
    other: '2001:db8:0:2::/64',
  },
  'AWS::EC2::VolumeAttachment': {
    parentId: 'i-1',
    childId: 'vol-1|i-1',
    child: { InstanceId: 'i-1', VolumeId: 'vol-1', Device: '/dev/sdf' },
    same: [{ VolumeId: 'vol-1', Device: '/dev/sdf' }],
    other: [{ VolumeId: 'vol-2', Device: '/dev/sdf' }],
  },
};

function parentRecord(type: string, value: unknown, more: Bag = {}, id = CASES[type]!.parentId): ResourceState {
  const rule = INLINE_PARENT_RULES[type]!;
  return record(rule.parent, id, { [rule.key]: value }, more);
}
const deployView = (records: Records, deleting: string[]) =>
  deployStackRecordsView(records, records, new Set(deleting));

/** Runs the child's delete; answers whether it reached AWS. */
async function deleteChild(
  type: string,
  view: ReturnType<typeof deployView>,
  child: Bag = CASES[type]!.child,
  context?: DeleteContext
): Promise<boolean> {
  send.mockImplementation(refuse());
  const provider = type === 'AWS::SNS::Subscription' ? new SNSSubscriptionProvider() : new CloudControlProvider();
  await withStackRecords(view, () =>
    provider.delete('Child', CASES[type]!.childId, type, child, context).catch(() => undefined)
  );
  return names().some((n) => n === 'UnsubscribeCommand' || n === 'DeleteResourceCommand');
}

beforeEach(() => {
  send.mockReset();
  log.info.mockReset();
  log.warn.mockReset();
});

it('has a case for every rule', () => {
  expect(Object.keys(CASES).sort()).toEqual(Object.keys(INLINE_PARENT_RULES).sort());
});

describe.each(Object.keys(CASES))('%s: the delete of the separate resource', (type) => {
  const { child, same, other } = CASES[type]!;
  const childRecord = () => record(type, CASES[type]!.childId, child);

  it('is left out, with no AWS call, when the updated parent holds the object', async () => {
    const records = { Child: childRecord(), Parent: parentRecord(type, same) };
    expect(await deleteChild(type, deployView(records, ['Child']))).toBe(false);
    expect(names()).toEqual([]);
    expect(log.info.mock.calls.flat().join()).toContain('Parent');
  });

  it('is left out when a rollback deletes the created child and the parent still holds the object', async () => {
    const records = { Child: childRecord(), Parent: parentRecord(type, same) };
    expect(await deleteChild(type, replayStackRecordsView(records))).toBe(false);
  });

  it.each([
    ['declares another object', (): ResourceState => parentRecord(type, other)],
    ['declares nothing', (): ResourceState => parentRecord(type, undefined)],
    ['was replaced', (): ResourceState => parentRecord(type, same, {}, 'replaced-id')],
  ])('goes out when the parent %s', async (_why, parent) => {
    const records = { Child: childRecord(), Parent: parent() };
    expect(await deleteChild(type, deployView(records, ['Child']))).toBe(true);
  });

  it('goes out when the parent is deleted in the same deploy or by destroy, and not when it is retained', async () => {
    const both = { Child: childRecord(), Parent: parentRecord(type, same) };
    expect(await deleteChild(type, deployView(both, ['Child', 'Parent']))).toBe(true);
    send.mockReset();
    expect(await deleteChild(type, destroyStackRecordsView(both))).toBe(true);
    send.mockReset();
    const retained = { Child: childRecord(), Parent: parentRecord(type, same, { deletionPolicy: 'Retain' }) };
    expect(await deleteChild(type, destroyStackRecordsView(retained))).toBe(false);
  });

  it('goes out when the same logical id is created again in the same place', async () => {
    const records = { Child: childRecord(), Parent: parentRecord(type, same) };
    const again = await deleteChild(type, replayStackRecordsView(records), child, {
      ...recreatedAsContext(type, { ...child }),
    } as DeleteContext);
    expect(again).toBe(true);
    send.mockReset();
    const elsewhere = Object.fromEntries(Object.keys(child).map((key) => [key, 'elsewhere']));
    expect(
      await deleteChild(type, replayStackRecordsView(records), child, {
        ...recreatedAsContext(type, elsewhere),
      } as DeleteContext)
    ).toBe(false);
  });

  it('goes out, with a warning naming no value, when the parent value is redacted', async () => {
    const redacted = Array.isArray(same)
      ? same.map((entry: Bag) => Object.fromEntries(Object.keys(entry).map((k) => [k, k === 'Protocol' ? entry[k] : '***'])))
      : '***';
    const records = { Child: childRecord(), Parent: parentRecord(type, redacted) };
    expect(await deleteChild(type, deployView(records, ['Child']))).toBe(true);
    const warned = log.warn.mock.calls.flat().join();
    expect(warned).toContain('could not tell');
    for (const value of Object.values(child)) expect(warned).not.toContain(String(value));
  });
});

describe('identities the record can spell another way', () => {
  const hold = (type: string, child: Bag, value: unknown) =>
    withStackRecords(deployView({ Parent: parentRecord(type, value) }, []), () =>
      inlineParentHold(type, 'Child', child).kind
    );

  it('an address named by its public IP; one associated through a network interface needs a live read', () => {
    expect(hold('AWS::EC2::EIPAssociation', { EIP: '192.0.2.1', InstanceId: 'i-1' }, 'i-1')).toBe('held');
    expect(hold('AWS::EC2::EIPAssociation', { AllocationId: 'eipalloc-1', NetworkInterfaceId: 'eni-1' }, 'i-1')).toBe('unreadable');
    expect(hold('AWS::EC2::EIPAssociation', { AllocationId: 'eipalloc-1', InstanceId: 'i-1', NetworkInterfaceId: 'eni-1' }, 'i-1')).toBe('unreadable');
    expect(hold('AWS::EC2::EIPAssociation', { AllocationId: 'eipalloc-1', InstanceId: 'i-2', NetworkInterfaceId: 'eni-1' }, 'i-1')).toBe('none');
    expect(hold('AWS::EC2::EIPAssociation', { AllocationId: 'eipalloc-1', NetworkInterfaceId: 'eni-1' }, undefined)).toBe('none');
    expect(hold('AWS::EC2::EIPAssociation', { AllocationId: 'eipalloc-2', InstanceId: 'i-1' }, 'i-1')).toBe('none');
  });
  it('a subnet block allocated from a pool, and a volume under another device', () => {
    expect(hold('AWS::EC2::SubnetCidrBlock', { SubnetId: 'subnet-1', Ipv6NetmaskLength: 64 }, '2001:db8::/64')).toBe('held');
    expect(
      hold('AWS::EC2::VolumeAttachment', CASES['AWS::EC2::VolumeAttachment']!.child, [{ VolumeId: 'vol-1', Device: '/dev/sdz' }])
    ).toBe('held');
  });
  it('a redacted parent reference matches nothing', () => {
    expect(hold('AWS::SNS::Subscription', { TopicArn: '***', Protocol: 'sqs', Endpoint: Q }, [{ Protocol: 'sqs', Endpoint: Q }])).toBe('none');
  });
});

describe('an association through a network interface', () => {
  const type = 'AWS::EC2::EIPAssociation';
  const run = (live: () => Promise<unknown>) => {
    send.mockImplementation(async (cmd: { constructor: { name: string } }) =>
      cmd.constructor.name === 'DescribeAddressesCommand' ? live() : refuse()()
    );
    const child = { AllocationId: 'eipalloc-1', NetworkInterfaceId: 'eni-1' };
    const records = { Child: record(type, 'eipassoc-1', child), Parent: parentRecord(type, 'i-1') };
    return withStackRecords(deployView(records, ['Child']), () =>
      new CloudControlProvider().delete('Child', 'eipassoc-1', type, child).catch(() => undefined)
    );
  };
  it.each([
    ['is left when the live address is on the instance the parent declares', { InstanceId: 'i-1' }, false],
    ['is deleted when the live address is on another instance', { InstanceId: 'i-9' }, true],
    ['is deleted when the live address is on no instance', { NetworkInterfaceId: 'eni-1' }, true],
  ])('%s', async (_what, address, deleted) => {
    await run(async () => ({ Addresses: [address] }));
    expect(names().includes('DeleteResourceCommand')).toBe(deleted);
    expect(log.warn).not.toHaveBeenCalled();
  });
  it('is deleted with a warning when the read fails', async () => {
    await run(refuse('UnauthorizedOperation'));
    expect(names()).toContain('DeleteResourceCommand');
    expect(log.warn.mock.calls.flat().join()).toContain('could not tell');
  });
});

describe('an endpoint recorded redacted', () => {
  const type = 'AWS::SNS::Subscription';
  const secret = 'https://hook.example/plaintext-token';
  const recorded = { TopicArn: TOPIC, Protocol: 'https', Endpoint: '***' };
  const run = async (live: () => Promise<unknown>, value: unknown) => {
    const records = { Child: record(type, SUB_ARN, recorded), Parent: parentRecord(type, value) };
    send.mockImplementation(async (cmd: { constructor: { name: string } }) =>
      cmd.constructor.name === 'GetSubscriptionAttributesCommand' ? live() : {}
    );
    await withStackRecords(deployView(records, ['Child']), () =>
      new SNSSubscriptionProvider().delete('Child', SUB_ARN, type, recorded)
    );
    const logged = [...log.info.mock.calls, ...log.warn.mock.calls].flat().join();
    expect(logged).not.toContain('plaintext-token');
    return names();
  };
  const live = async () => ({ Attributes: { Protocol: 'https', Endpoint: secret } });

  it('is read once from the live subscription and compared with the topic this run wrote', async () => {
    expect(await run(live, [{ Protocol: 'https', Endpoint: secret }])).toEqual(['GetSubscriptionAttributesCommand']);
  });
  it('is unsubscribed when the live endpoint is not the topic entry', async () => {
    expect(await run(live, [{ Protocol: 'https', Endpoint: 'https://hook.example/b' }])).toContain('UnsubscribeCommand');
    expect(log.warn).not.toHaveBeenCalled();
  });
  it('is not read when no topic entry has its protocol', async () => {
    expect(await run(live, [{ Protocol: 'sqs', Endpoint: Q }])).not.toContain('GetSubscriptionAttributesCommand');
  });
  it('is unsubscribed with a warning when the read fails', async () => {
    expect(await run(refuse('AuthorizationErrorException'), [{ Protocol: 'https', Endpoint: secret }])).toContain('UnsubscribeCommand');
    expect(log.warn).toHaveBeenCalledTimes(1);
  });
});

describe("the parent's revert while the separate resource's record still exists", () => {
  const view = (type: string, child: Bag = CASES[type]!.child, id = CASES[type]!.childId) =>
    replayStackRecordsView({ Child: record(type, id, child), Parent: parentRecord(type, undefined) });
  const none = replayStackRecordsView({});

  it('SNS topic: does not unsubscribe the ARN a surviving record holds', async () => {
    const run = (records: typeof none) => {
      send.mockReset();
      send.mockImplementation(async (cmd: { constructor: { name: string } }) =>
        cmd.constructor.name === 'ListSubscriptionsByTopicCommand'
          ? { Subscriptions: [{ SubscriptionArn: SUB_ARN, Protocol: 'sqs', Endpoint: Q }] }
          : {}
      );
      return withStackRecords(records, () =>
        new SNSTopicProvider().update('Parent', TOPIC, 'AWS::SNS::Topic', {}, { Subscription: [{ Protocol: 'sqs', Endpoint: Q }] })
      );
    };
    await run(view('AWS::SNS::Subscription'));
    expect(names()).not.toContain('UnsubscribeCommand');
    await run(view('AWS::SNS::Subscription', undefined, `${SUB_ARN}-other`));
    expect(names()).toContain('UnsubscribeCommand');
  });

  const EIP = '192.0.2.1|eipalloc-1';
  it.each([
    // [child, live association, the address is kept, AWS is asked]
    ['the instance the parent dropped', { InstanceId: 'i-1' }, { AssociationId: 'eipassoc-9' }, true, false],
    ['another instance', { InstanceId: 'i-2' }, { AssociationId: 'eipassoc-9' }, false, true],
    ['an interface the address is on', { NetworkInterfaceId: 'eni-1' }, { AssociationId: 'eipassoc-9', NetworkInterfaceId: 'eni-1' }, true, true],
    ['an interface, under its own association', { NetworkInterfaceId: 'eni-1' }, { AssociationId: 'eipassoc-1' }, true, true],
    ['an interface the address left', { NetworkInterfaceId: 'eni-1' }, { AssociationId: 'eipassoc-9', NetworkInterfaceId: 'eni-2' }, false, true],
    ['a redacted instance', { InstanceId: '***' }, { AssociationId: 'eipassoc-9' }, false, true],
  ])('EIP: a surviving association naming %s', async (_what, target, live, kept, asked) => {
    send.mockResolvedValue({ Addresses: [live] });
    await withStackRecords(view('AWS::EC2::EIPAssociation', { AllocationId: 'eipalloc-1', ...target }), () =>
      new EC2Provider().update('Parent', EIP, 'AWS::EC2::EIP', {}, { InstanceId: 'i-1' })
    );
    expect(names().includes('DisassociateAddressCommand')).toBe(!kept);
    expect(names().includes('DescribeAddressesCommand')).toBe(asked);
  });

  const A = '2001:db8:0:1::/64';
  const B = '2001:db8:0:2::/64';
  const FROM_POOL = { SubnetId: 'subnet-1', Ipv6NetmaskLength: 64 };
  it.each([
    ['the block the parent dropped', { SubnetId: 'subnet-1', Ipv6CidrBlock: A }, A, 'subnet-cidr-assoc-9', true],
    ['another block', { SubnetId: 'subnet-1', Ipv6CidrBlock: A }, B, 'subnet-cidr-assoc-9', false],
    ['a pool, under its own association', FROM_POOL, B, 'subnet-cidr-assoc-1', true],
    ['a pool, its association gone', FROM_POOL, B, 'subnet-cidr-assoc-9', false],
  ])('Subnet: a surviving SubnetCidrBlock naming %s', async (_what, child, dropped, liveId, kept) => {
    let associated = true;
    send.mockImplementation(async (cmd: { constructor: { name: string } }) => {
      if (cmd.constructor.name === 'DisassociateSubnetCidrBlockCommand') associated = false;
      return {
        Subnets: [
          {
            SubnetId: 'subnet-1',
            Ipv6CidrBlockAssociationSet: [
              { AssociationId: liveId, Ipv6CidrBlock: dropped, Ipv6CidrBlockState: { State: associated ? 'associated' : 'disassociated' } },
            ],
          },
        ],
      };
    });
    await withStackRecords(view('AWS::EC2::SubnetCidrBlock', child), () =>
      new EC2Provider().update('Parent', 'subnet-1', 'AWS::EC2::Subnet', { VpcId: 'vpc-1' }, { VpcId: 'vpc-1', Ipv6CidrBlock: dropped })
    );
    expect(names().includes('DisassociateSubnetCidrBlockCommand')).toBe(!kept);
  });

  it('Subnet: a block the parent still declares is changed', async () => {
    const provider = new EC2Provider();
    const change = vi.spyOn(provider, 'updateSubnetIpv6CidrBlock').mockResolvedValue(new Set());
    await withStackRecords(view('AWS::EC2::SubnetCidrBlock'), () =>
      provider.update('Parent', 'subnet-1', 'AWS::EC2::Subnet', { VpcId: 'vpc-1', Ipv6CidrBlock: B }, { VpcId: 'vpc-1', Ipv6CidrBlock: A })
    );
    expect(change).toHaveBeenCalledTimes(1);
  });

  describe.each([
    ['AWS::EC2::EIP', 'AWS::EC2::EIPAssociation', EIP, 'InstanceId', { AllocationId: 'eipalloc-1' }, 'i-1', 'i-2', { NetworkInterfaceId: 'eni-1' }],
    ['AWS::EC2::Subnet', 'AWS::EC2::SubnetCidrBlock', 'subnet-1', 'Ipv6CidrBlock', { SubnetId: 'subnet-1' }, A, B, { Ipv6NetmaskLength: 64 }],
  ])('%s through Cloud Control', (parentType, childType, id, key, ref, value, another, unnamed) => {
    /** The previous side and context the update is planned from. */
    const planned = async (child: Bag, liveId = 'none', desired: Bag = {}, unsettled = false) => {
      const provider = new CloudControlProvider();
      const plan = vi.spyOn(provider, 'updateInIdLogScope').mockResolvedValue({ physicalId: id, wasReplaced: false });
      vi.spyOn(provider, 'assertRecordedRegionAgainstClient').mockResolvedValue(undefined as never);
      send.mockResolvedValue({
        Addresses: [{ AssociationId: liveId }],
        Subnets: [{ Ipv6CidrBlockAssociationSet: [{ AssociationId: liveId, Ipv6CidrBlockState: { State: 'associated' } }] }],
      });
      await withStackRecords(view(childType, { ...ref, ...child }), () =>
        provider.update('Parent', id, parentType, desired, { [key]: value, Tags: [] }, {
          unsettledProperties: new Set(unsettled ? [key, 'Tags'] : ['Tags']),
        } as never)
      );
      const [, , , , previous, context] = plan.mock.calls[0]!;
      return { previous, unsettled: [...context!.unsettledProperties!] };
    };
    const kept = { previous: { Tags: [] }, unsettled: ['Tags'] };
    const removed = { previous: { [key]: value, Tags: [] }, unsettled: ['Tags'] };

    it('sends no removal of what the surviving child holds, and reads nothing', async () => {
      expect(await planned({ [key]: value })).toEqual(kept);
      expect(await planned({ [key]: value }, 'none', {}, true)).toEqual(kept);
      expect(names()).toEqual([]);
    });
    it('sends the removal when the child names another value, and a change of a declared one', async () => {
      expect(await planned({ [key]: another })).toEqual(removed);
      expect(await planned({ [key]: value }, 'none', { [key]: another })).toEqual(removed);
      expect(names()).toEqual([]);
    });
    it('asks AWS when the child names no value', async () => {
      expect(await planned(unnamed, CASES[childType]!.childId)).toEqual(kept);
      expect(await planned(unnamed, 'another-association')).toEqual(removed);
    });
  });

  it('Instance: does not detach a volume a surviving attachment holds, unless it re-attaches elsewhere', () => {
    const plan = (records: typeof none, desired: unknown) =>
      withStackRecords(records, () => {
        const out = {} as InstanceMemberPlan;
        new EC2Provider().planInstanceVolumes(
          'Parent', 'i-1', 'AWS::EC2::Instance',
          { Volumes: desired }, { Volumes: [{ VolumeId: 'vol-1', Device: '/dev/sdf' }] },
          out, () => true
        );
        return out.volumes?.detach ?? [];
      });
    expect(plan(view('AWS::EC2::VolumeAttachment'), undefined)).toEqual([]);
    expect(plan(view('AWS::EC2::VolumeAttachment'), [{ VolumeId: 'vol-1', Device: '/dev/sdg' }])).toHaveLength(1);
    expect(plan(none, undefined)).toHaveLength(1);
  });
});
