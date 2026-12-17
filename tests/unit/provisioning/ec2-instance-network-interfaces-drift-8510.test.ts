import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';
import {
  DescribeInstancesCommand,
  DescribeVolumesCommand,
  type InstanceNetworkInterface,
} from '@aws-sdk/client-ec2';

const mockSend = vi.fn();

vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({
    ec2: { send: mockSend, config: { region: () => Promise.resolve('us-east-1') } },
  }),
}));

vi.mock('../../../src/utils/logger.js', () => {
  const childLogger = {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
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

import { EC2Provider } from '../../../src/provisioning/providers/ec2-provider.js';
import { computeDriftChanges } from '../../../src/cli/commands/drift/compare-changes.js';
import { ResourceUpdateNotSupportedError } from '../../../src/utils/error-handler.js';
import { isRefusedBeforeApplying } from '../../../src/deployment/prior-attempt-scope.js';
import type { ResourceState } from '../../../src/types/state.js';

/**
 * go-to-k/cdkd#8510: an instance's declared `NetworkInterfaces` was declared
 * drift-unknown, although DescribeInstances returns the interfaces. The read
 * now returns each declared entry's own members from the interface at its
 * DeviceIndex; the launch-time `AssociatePublicIpAddress` stays unknown.
 */

const TYPE = 'AWS::EC2::Instance';

/** The interface DescribeInstances returned for the probe (us-east-1), ids replaced. */
function liveInterface(overrides: Partial<InstanceNetworkInterface> = {}): InstanceNetworkInterface {
  return {
    Association: { IpOwnerId: 'amazon', PublicIp: '100.56.102.39' },
    Attachment: {
      AttachmentId: 'eni-attach-1',
      DeleteOnTermination: true,
      DeviceIndex: 0,
      Status: 'attached',
      NetworkCardIndex: 0,
    },
    Description: 'probe8510',
    Groups: [{ GroupId: 'sg-a', GroupName: 'default' }],
    Ipv6Addresses: [],
    NetworkInterfaceId: 'eni-0',
    PrivateIpAddress: '172.31.9.191',
    PrivateIpAddresses: [
      { Primary: true, PrivateIpAddress: '172.31.9.191' },
      { Primary: false, PrivateIpAddress: '172.31.8.7' },
    ],
    SourceDestCheck: true,
    Status: 'in-use',
    SubnetId: 'subnet-1',
    VpcId: 'vpc-1',
    InterfaceType: 'interface',
    ...overrides,
  };
}

function liveInstance(interfaces: InstanceNetworkInterface[] = [liveInterface()]): void {
  mockSend.mockImplementation((command: unknown) => {
    if (command instanceof DescribeInstancesCommand) {
      return Promise.resolve({
        Reservations: [
          {
            Instances: [
              {
                InstanceId: 'i-1',
                State: { Name: 'running' },
                ImageId: 'ami-1',
                NetworkInterfaces: interfaces,
                SecurityGroups: [{ GroupId: 'sg-a', GroupName: 'default' }],
              },
            ],
          },
        ],
      });
    }
    if (command instanceof DescribeVolumesCommand) return Promise.resolve({ Volumes: [] });
    return Promise.resolve({});
  });
}

/** The entry CDK's `associatePublicIpAddress: true` writes, stringly typed. */
const CDK_ENTRY = {
  AssociatePublicIpAddress: true,
  DeviceIndex: '0',
  GroupSet: ['sg-a'],
  SubnetId: 'subnet-1',
};
/** An entry declaring every member the read compares. */
const FULL_ENTRY = {
  ...CDK_ENTRY,
  DeleteOnTermination: 'true',
  Description: 'probe8510',
  SecondaryPrivateIpAddressCount: 1,
};

const read = async (properties: Record<string, unknown>): Promise<Record<string, unknown>> =>
  (await new EC2Provider().readCurrentState('i-1', 'Inst', TYPE, properties)) as Record<
    string,
    unknown
  >;

/** Real EC2 read, real comparison, `baseline` as the drift baseline. */
async function driftPaths(
  properties: Record<string, unknown>,
  observed?: Record<string, unknown>
): Promise<string[]> {
  const provider = new EC2Provider();
  const aws = await read(properties);
  const changes = await computeDriftChanges({
    resource: {
      resourceType: TYPE,
      physicalId: 'i-1',
      properties,
      ...(observed !== undefined && { observedProperties: observed }),
      attributes: {},
    } as unknown as ResourceState,
    logicalId: 'Inst',
    provider,
    comparisonBaseline: observed ?? properties,
    aws,
    resolvePrincipalUniqueId: async () => undefined,
  });
  return changes.map((c) => c.path);
}

describe('AWS::EC2::Instance NetworkInterfaces read back for drift (go-to-k/cdkd#8510)', () => {
  beforeEach(() => {
    mockSend.mockReset();
  });

  it("reads each declared entry's own members, in the declared spelling", async () => {
    liveInstance();
    const out = await read({ NetworkInterfaces: [FULL_ENTRY] });
    expect(out['NetworkInterfaces']).toEqual([
      {
        DeleteOnTermination: 'true',
        Description: 'probe8510',
        DeviceIndex: '0',
        GroupSet: ['sg-a'],
        SecondaryPrivateIpAddressCount: 1,
        SubnetId: 'subnet-1',
      },
    ]);
  });

  it('reads the private addresses in the declared order, and an attached interface id', async () => {
    liveInstance();
    const out = await read({
      NetworkInterfaces: [
        {
          DeviceIndex: 0,
          NetworkInterfaceId: 'eni-0',
          PrivateIpAddresses: [
            { PrivateIpAddress: '172.31.8.7', Primary: 'false' },
            { PrivateIpAddress: '172.31.9.191', Primary: true },
          ],
        },
      ],
    });
    expect(out['NetworkInterfaces']).toEqual([
      {
        DeviceIndex: 0,
        NetworkInterfaceId: 'eni-0',
        PrivateIpAddresses: [
          { PrivateIpAddress: '172.31.8.7', Primary: 'false' },
          { PrivateIpAddress: '172.31.9.191', Primary: true },
        ],
      },
    ]);
  });

  it('reads no NetworkInterfaces for a bag that declares none', async () => {
    liveInstance();
    expect(await read({ SubnetId: 'subnet-1' })).not.toHaveProperty('NetworkInterfaces');
  });

  it.each([
    ['the CDK entry', [CDK_ENTRY]],
    ['an entry declaring every compared member', [FULL_ENTRY]],
  ])('a template baseline of %s compares clean on an untouched instance', async (_l, entries) => {
    liveInstance();
    await expect(driftPaths({ NetworkInterfaces: entries })).resolves.toEqual([]);
  });

  it('a baseline captured by this read compares clean', async () => {
    liveInstance();
    const properties = { NetworkInterfaces: [FULL_ENTRY] };
    await expect(driftPaths(properties, await read(properties))).resolves.toEqual([]);
  });

  it.each([
    ['a group set swapped', { Groups: [{ GroupId: 'sg-b', GroupName: 'other' }] }],
    ['the description changed', { Description: 'changed-oob' }],
    [
      'DeleteOnTermination turned off',
      { Attachment: { ...liveInterface().Attachment, DeleteOnTermination: false } },
    ],
    [
      'the secondary address unassigned',
      { PrivateIpAddresses: [{ Primary: true, PrivateIpAddress: '172.31.9.191' }] },
    ],
    ['the subnet another one', { SubnetId: 'subnet-2' }],
  ])('reports %s out of band (measured to read back) against either baseline', async (_l, change) => {
    const properties = { NetworkInterfaces: [FULL_ENTRY] };
    liveInstance();
    const observed = await read(properties);
    liveInstance([liveInterface(change)]);
    await expect(driftPaths(properties)).resolves.toEqual(['NetworkInterfaces']);
    await expect(driftPaths(properties, observed)).resolves.toEqual(['NetworkInterfaces']);
  });

  it('reports a declared interface detached out of band', async () => {
    const second = liveInterface({
      Attachment: { ...liveInterface().Attachment, DeviceIndex: 1 },
      NetworkInterfaceId: 'eni-1',
    });
    const properties = {
      NetworkInterfaces: [CDK_ENTRY, { DeviceIndex: '1', NetworkInterfaceId: 'eni-1' }],
    };
    liveInstance([liveInterface(), second]);
    await expect(driftPaths(properties)).resolves.toEqual([]);
    liveInstance([liveInterface()]);
    await expect(driftPaths(properties)).resolves.toEqual(['NetworkInterfaces']);
  });

  it('leaves out an interface attached at an undeclared device, and members AWS fills', async () => {
    const extra = liveInterface({
      Attachment: { ...liveInterface().Attachment, DeviceIndex: 1 },
      NetworkInterfaceId: 'eni-other',
    });
    // CDK_ENTRY declares no description and no secondary address.
    liveInstance([liveInterface(), extra]);
    await expect(driftPaths({ NetworkInterfaces: [CDK_ENTRY] })).resolves.toEqual([]);
  });

  it('a baseline captured before this read returned the list compares clean, the key not compared', async () => {
    liveInstance([liveInterface({ Description: 'changed-oob' })]);
    const properties = { NetworkInterfaces: [FULL_ENTRY] };
    // An older capture: every other key read, no NetworkInterfaces.
    const { NetworkInterfaces: _dropped, ...legacy } = await read(properties);
    await expect(driftPaths(properties, legacy)).resolves.toEqual([]);
  });

  it('declares the list unknown, and reads nothing, for a declaration it cannot pair', async () => {
    liveInstance();
    const properties = { NetworkInterfaces: [{ ...CDK_ENTRY, DeviceIndex: { Ref: 'Idx' } }] };
    expect(new EC2Provider().getDriftUnknownPaths(TYPE, properties)).toContain('NetworkInterfaces');
    expect(await read(properties)).not.toHaveProperty('NetworkInterfaces');
    await expect(driftPaths(properties)).resolves.toEqual([]);
  });

  it('refuses a drift --revert of a changed interface before any call (create-only)', async () => {
    const properties = { NetworkInterfaces: [FULL_ENTRY] };
    liveInstance();
    const observed = await read(properties);
    // Control: the captured interface against an unchanged read is no change.
    mockSend.mockClear();
    await expect(
      new EC2Provider().update('Inst', 'i-1', TYPE, observed, observed, {
        desiredFromAwsReadback: true,
        removedProperties: new Set(),
      })
    ).resolves.toBeDefined();
    // Only the group set swapped out of band: the revert sends the capture back.
    liveInstance([liveInterface({ Groups: [{ GroupId: 'sg-b' }] })]);
    const aws = await read(properties);
    expect(aws['NetworkInterfaces']).not.toEqual(observed['NetworkInterfaces']);
    expect({ ...aws, NetworkInterfaces: observed['NetworkInterfaces'] }).toEqual(observed);
    mockSend.mockClear();
    const error = await new EC2Provider()
      .update('Inst', 'i-1', TYPE, observed, aws, {
        desiredFromAwsReadback: true,
        removedProperties: new Set(),
      })
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ResourceUpdateNotSupportedError);
    expect(String(error)).toContain('NetworkInterfaces');
    expect(isRefusedBeforeApplying(error, 'Inst')).toBe(true);
    expect(mockSend).not.toHaveBeenCalled();
  });

  it('reads only the declared addresses of an entry launching the rest by count', async () => {
    liveInstance();
    const properties = {
      NetworkInterfaces: [
        {
          ...CDK_ENTRY,
          PrivateIpAddresses: [{ PrivateIpAddress: '172.31.9.191', Primary: true }],
          SecondaryPrivateIpAddressCount: 1,
        },
      ],
    };
    await expect(driftPaths(properties)).resolves.toEqual([]);
    // Without the count, the read keeps the secondary address: drift.
    const { SecondaryPrivateIpAddressCount: _c, ...noCount } = properties.NetworkInterfaces[0]!;
    await expect(driftPaths({ NetworkInterfaces: [noCount] })).resolves.toEqual([
      'NetworkInterfaces',
    ]);
  });

  describe('IPv6 (measured on an Amazon-provided /56: assign and unassign each read back)', () => {
    const V6 = '2600:1f18:7231:8900::1234';
    const withV6 = (...addresses: string[]): InstanceNetworkInterface =>
      liveInterface({ Ipv6Addresses: addresses.map((a) => ({ Ipv6Address: a, IsPrimaryIpv6: false })) });

    it('reads the top-level pair from the primary interface, only where declared', async () => {
      liveInstance([withV6(V6)]);
      expect(await read({ Ipv6AddressCount: '1' })).toMatchObject({ Ipv6AddressCount: '1' });
      expect(await read({ Ipv6Addresses: [{ Ipv6Address: '2600:1F18:7231:8900:0:0:0:1234' }] })).toMatchObject({
        Ipv6Addresses: [{ Ipv6Address: '2600:1F18:7231:8900:0:0:0:1234' }],
      });
      const bare = await read({ SubnetId: 'subnet-1' });
      expect(bare).not.toHaveProperty('Ipv6Addresses');
      expect(bare).not.toHaveProperty('Ipv6AddressCount');
    });

    it.each([
      ['top-level count', { Ipv6AddressCount: 1 }, 'Ipv6AddressCount'],
      ['top-level addresses', { Ipv6Addresses: [{ Ipv6Address: V6 }] }, 'Ipv6Addresses'],
      ['entry count', { NetworkInterfaces: [{ ...CDK_ENTRY, Ipv6AddressCount: 1 }] }, 'NetworkInterfaces'],
      [
        'entry addresses',
        { NetworkInterfaces: [{ ...CDK_ENTRY, Ipv6Addresses: [{ Ipv6Address: V6 }] }] },
        'NetworkInterfaces',
      ],
    ])('%s: clean as launched, drift on an address assigned or swapped out of band', async (label, properties, path) => {
      liveInstance([withV6(V6)]);
      const observed = await read(properties);
      await expect(driftPaths(properties)).resolves.toEqual([]);
      await expect(driftPaths(properties, observed)).resolves.toEqual([]);
      liveInstance([withV6(V6, '2600:1f18:7231:8900:89fd:9578:e064:f4b3')]);
      await expect(driftPaths(properties, observed)).resolves.toEqual([path]);
      liveInstance([withV6('2600:1f18:7231:8900::5678')]);
      await expect(driftPaths(properties)).resolves.toEqual(
        // A swap keeps the count.
        label.endsWith('count') ? [] : [path]
      );
    });

    it('refuses a drift --revert of an entry address swapped out of band, before any call', async () => {
      const properties = { NetworkInterfaces: [{ ...CDK_ENTRY, Ipv6Addresses: [{ Ipv6Address: V6 }] }] };
      liveInstance([withV6(V6)]);
      const observed = await read(properties);
      liveInstance([withV6('2600:1f18:7231:8900::5678')]);
      const aws = await read(properties);
      mockSend.mockClear();
      const error = await new EC2Provider()
        .update('Inst', 'i-1', TYPE, observed, aws, { desiredFromAwsReadback: true, removedProperties: new Set() })
        .catch((e: unknown) => e);
      expect(error).toBeInstanceOf(ResourceUpdateNotSupportedError);
      expect(mockSend).not.toHaveBeenCalled();
    });
  });

  describe('ENA Express (measured on a c6gn.4xlarge and a t3.nano)', () => {
    const ena = (enabled: boolean, udp?: boolean): InstanceNetworkInterface =>
      liveInterface({
        Attachment: {
          ...liveInterface().Attachment,
          EnaSrdSpecification: {
            EnaSrdEnabled: enabled,
            ...(udp !== undefined && { EnaSrdUdpSpecification: { EnaSrdUdpEnabled: udp } }),
          },
        },
      });
    const DECLARED = {
      ...CDK_ENTRY,
      EnaSrdSpecification: { EnaSrdEnabled: 'true', EnaSrdUdpSpecification: { EnaSrdUdpEnabled: true } },
    };

    it('reads the declared flags in their spelling; clean as launched, drift when one is turned off', async () => {
      const properties = { NetworkInterfaces: [DECLARED] };
      liveInstance([ena(true, true)]);
      expect((await read(properties))['NetworkInterfaces']).toEqual([
        {
          DeviceIndex: '0',
          GroupSet: ['sg-a'],
          SubnetId: 'subnet-1',
          EnaSrdSpecification: { EnaSrdEnabled: 'true', EnaSrdUdpSpecification: { EnaSrdUdpEnabled: true } },
        },
      ]);
      const observed = await read(properties);
      await expect(driftPaths(properties)).resolves.toEqual([]);
      liveInstance([ena(true, false)]);
      await expect(driftPaths(properties, observed)).resolves.toEqual(['NetworkInterfaces']);
      liveInstance([ena(false, false)]);
      await expect(driftPaths(properties)).resolves.toEqual(['NetworkInterfaces']);
    });

    it('a declared false compares clean as reported, and {} against an interface with no block', async () => {
      liveInstance([ena(false)]);
      await expect(
        driftPaths({ NetworkInterfaces: [{ ...CDK_ENTRY, EnaSrdSpecification: { EnaSrdEnabled: false } }] })
      ).resolves.toEqual([]);
      liveInstance();
      await expect(
        driftPaths({ NetworkInterfaces: [{ ...CDK_ENTRY, EnaSrdSpecification: {} }] })
      ).resolves.toEqual([]);
      // A t3.nano launched with both flags false reports both (measured).
      liveInstance([ena(false, false)]);
      await expect(
        driftPaths({
          NetworkInterfaces: [
            {
              ...CDK_ENTRY,
              EnaSrdSpecification: { EnaSrdEnabled: false, EnaSrdUdpSpecification: { EnaSrdUdpEnabled: false } },
            },
          ],
        })
      ).resolves.toEqual([]);
    });
  });

  it('never echoes a declared IPv6 reference for a live address that does not parse', async () => {
    liveInstance([liveInterface({ Ipv6Addresses: [{ Ipv6Address: 'not-an-address' }] })]);
    const out = await read({ Ipv6Addresses: [{ Ipv6Address: '{{resolve:ssm:/v6}}' }] });
    expect(out['Ipv6Addresses']).toEqual([{ Ipv6Address: 'not-an-address' }]);
  });

  it('pairs a declared DeviceIndex with network card 0 only', async () => {
    const otherCard = liveInterface({
      Attachment: { ...liveInterface().Attachment, NetworkCardIndex: 1 },
      SubnetId: 'subnet-9',
    });
    liveInstance([otherCard, liveInterface()]);
    expect((await read({ NetworkInterfaces: [CDK_ENTRY] }))['NetworkInterfaces']).toEqual([
      { DeviceIndex: '0', GroupSet: ['sg-a'], SubnetId: 'subnet-1' },
    ]);
  });

  it('a spelling-only difference in an interface is no change to update()', async () => {
    liveInstance();
    const spelled = { ...FULL_ENTRY, DeviceIndex: 0, DeleteOnTermination: true };
    await expect(
      new EC2Provider().update(
        'Inst',
        'i-1',
        TYPE,
        { NetworkInterfaces: [spelled] },
        { NetworkInterfaces: [FULL_ENTRY] },
        { desiredFromAwsReadback: true, removedProperties: new Set() }
      )
    ).resolves.toBeDefined();
  });
});
