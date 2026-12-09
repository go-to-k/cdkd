import { describe, it, expect, vi, beforeEach, afterEach } from 'vite-plus/test';

// go-to-k/cdkd#7934: an event source mapping's VPC interface whose execution
// role was deleted before Lambda removed it stays `available` for good, and
// its Description is a bare hash, so the description-only cleanup never found
// it and the security group's delete failed for 16 minutes.

const { mockSend, providerLogger } = vi.hoisted(() => ({
  mockSend: vi.fn(),
  providerLogger: {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    child: vi.fn(),
  },
}));

vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({
    ec2: { send: mockSend, config: { region: () => Promise.resolve('us-east-1') } },
  }),
}));

vi.mock('../../../src/utils/logger.js', () => ({
  getLogger: () => ({ ...providerLogger, child: () => providerLogger }),
}));

import {
  DeleteNetworkInterfaceCommand,
  DeleteSecurityGroupCommand,
  DeleteSubnetCommand,
  DescribeNetworkInterfacesCommand,
  type NetworkInterface,
} from '@aws-sdk/client-ec2';
import { EC2Provider } from '../../../src/provisioning/providers/ec2-provider.js';
import {
  cleanupLambdaEnisInScope,
  isStrandedLambdaProvisionedEni,
} from '../../../src/provisioning/providers/ec2/lambda-eni-cleanup.js';

const SG = 'sg-0aaaaaaaaaaaaaaa1';
const SUBNET = 'subnet-0aaaaaaaaaaaaaaa1';
const OTHER_SG = 'sg-0bbbbbbbbbbbbbbb2';
const OTHER_SUBNET = 'subnet-0bbbbbbbbbbbbbbb2';
const ROLE_SESSION = 'AROAXXXJN2LN5TCLRWLQS:eni-provisioning-session';
const ATTACHED = { AttachmentId: 'eni-attach-0123', Status: 'attached' as const, InstanceOwnerId: '991155373940' };

interface Eni extends NetworkInterface {
  /** Whether the cleanup may delete it. */
  readonly expectDeleted: boolean;
  readonly why: string;
}

function eni(n: number, fields: Partial<NetworkInterface>, expectDeleted: boolean, why: string): Eni {
  return {
    NetworkInterfaceId: `eni-${String(n).padStart(17, '0')}`,
    Groups: [{ GroupId: SG }],
    SubnetId: SUBNET,
    Description: 'd41d8cd98f00b204e9800998ecf8427e',
    InterfaceType: 'interface',
    ...fields,
    expectDeleted,
    why,
  };
}

/** Interfaces in (or beside) the scope being deleted. */
const POPULATION: readonly Eni[] = [
  eni(1, { Status: 'available', RequesterId: ROLE_SESSION }, true, 'the #7934 repro: stranded mapping ENI'),
  eni(2, { Status: 'available', RequesterId: 'AROAZZZZZZZZZZZZZZZZZ:eni-provisioning-session' }, true, 'MSK mapping ENI (measured)'),
  eni(3, { Status: 'in-use', RequesterId: ROLE_SESSION, Attachment: ATTACHED }, false, 'in use by a live mapping'),
  eni(4, { Status: 'available', RequesterId: ROLE_SESSION, Attachment: ATTACHED }, false, 'still attached'),
  eni(5, { Status: 'available', RequesterId: 'AROAXXXJN2LN5TCLRWLQS:some-other-session' }, false, 'another session name'),
  eni(6, { Status: 'available', RequesterId: 'AIDAXXXJN2LN5TCLRWLQS:eni-provisioning-session' }, false, 'an IAM user, not a role'),
  eni(7, { Status: 'available', RequesterId: '727180483921' }, false, 'a service account (VPC endpoint)'),
  eni(8, { Status: 'available', RequesterId: 'x:AROAXXXJN2LN5TCLRWLQS:eni-provisioning-session' }, false, 'prefix before the role id'),
  eni(9, { Status: 'available' }, false, 'no requester'),
  eni(10, { Status: 'available', RequesterId: ROLE_SESSION, Groups: [{ GroupId: OTHER_SG }], SubnetId: OTHER_SUBNET }, false, 'outside the scope'),
  eni(11, { Status: 'available', RequesterId: '079528de14df:502297076163' }, false, 'a foreign hash-described ENI'),
  // Unchanged arm: a function's interface by Lambda's description, any status.
  eni(12, { Status: 'available', Description: 'AWS Lambda VPC ENI-fn-abc', RequesterId: 'AROAYYYYYYYYYYYYYYYYY:fn' }, true, 'function ENI by description'),
];

/** EC2's filter semantics: `*` matches any run; every filter must match one of its values. */
function matches(value: string | undefined, pattern: string): boolean {
  if (value === undefined) return false;
  const re = new RegExp(`^${pattern.split('*').map((p) => p.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('.*')}$`);
  return re.test(value);
}

function filterValue(ni: NetworkInterface, name: string): string[] {
  switch (name) {
    case 'group-id':
      return (ni.Groups ?? []).map((g) => g.GroupId!);
    case 'subnet-id':
      return [ni.SubnetId!];
    case 'description':
      return [ni.Description ?? ''];
    case 'status':
      return [ni.Status ?? ''];
    case 'requester-id':
      return ni.RequesterId === undefined ? [] : [ni.RequesterId];
    default:
      throw new Error(`unmodelled filter ${name}`);
  }
}

let live: Map<string, Eni>;
const deleted: string[] = [];

function wire(blockedBy: () => boolean): void {
  mockSend.mockImplementation((cmd: unknown) => {
    if (cmd instanceof DescribeNetworkInterfacesCommand) {
      const filters = cmd.input.Filters ?? [];
      const out = [...live.values()].filter((ni) =>
        filters.every((f) => f.Values!.some((v) => filterValue(ni, f.Name!).some((x) => matches(x, v))))
      );
      return Promise.resolve({ NetworkInterfaces: out });
    }
    if (cmd instanceof DeleteNetworkInterfaceCommand) {
      const id = cmd.input.NetworkInterfaceId!;
      const ni = live.get(id);
      if (ni?.Status === 'in-use') {
        return Promise.reject(Object.assign(new Error('in use'), { name: 'InvalidNetworkInterface.InUse' }));
      }
      live.delete(id);
      deleted.push(id);
      return Promise.resolve({});
    }
    if (cmd instanceof DeleteSecurityGroupCommand) {
      return blockedBy()
        ? Promise.reject(Object.assign(new Error('resource sg has a dependent object'), { name: 'DependencyViolation' }))
        : Promise.resolve({});
    }
    if (cmd instanceof DeleteSubnetCommand) {
      return blockedBy()
        ? Promise.reject(Object.assign(new Error("The subnet 'x' has dependencies and cannot be deleted."), { name: 'DependencyViolation' }))
        : Promise.resolve({});
    }
    return Promise.resolve({});
  });
}

const ENTRY_POINTS = [
  { label: 'SecurityGroup', type: 'AWS::EC2::SecurityGroup', id: SG },
  { label: 'Subnet', type: 'AWS::EC2::Subnet', id: SUBNET },
] as const;

describe('Lambda ENI cleanup on a security group / subnet delete (#7934)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.useFakeTimers();
    deleted.length = 0;
    live = new Map(POPULATION.map((ni) => [ni.NetworkInterfaceId!, ni]));
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it.each(POPULATION)('selector: $why -> $expectDeleted', (ni) => {
    // The function-ENI arm is selected by the server-side description filter alone.
    if (ni.Description?.startsWith('AWS Lambda VPC ENI-')) return;
    const inScope = (ni.Groups ?? []).some((g) => g.GroupId === SG);
    expect(inScope && isStrandedLambdaProvisionedEni(ni)).toBe(ni.expectDeleted);
  });

  it.each(ENTRY_POINTS)(
    '$label: deletes exactly the stranded mapping ENIs (and description-matched ones), then the delete succeeds',
    async ({ type, id }) => {
      // Blocked while a stranded mapping ENI is still there.
      wire(() => live.has(POPULATION[0]!.NetworkInterfaceId!));
      const provider = new EC2Provider();
      const done = provider.delete('X', id, type, undefined, { expectedRegion: 'us-east-1' });
      await vi.advanceTimersByTimeAsync(10_000);
      await expect(done).resolves.toBeUndefined();

      const expected = POPULATION.filter((ni) => ni.expectDeleted)
        .map((ni) => ni.NetworkInterfaceId!)
        .sort();
      expect([...deleted].sort()).toEqual(expected);
    }
  );

  it.each(ENTRY_POINTS)('$label: never sends a delete for a foreign or in-use ENI', async ({ type, id }) => {
    // Never unblocked: every retry round runs the cleanup again.
    wire(() => true);
    const provider = new EC2Provider();
    const done = provider.delete('X', id, type, undefined, { expectedRegion: 'us-east-1' });
    const settled = expect(done).rejects.toThrow(/Failed to delete/);
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    await settled;

    const attempted = new Set(
      mockSend.mock.calls
        .filter((c) => c[0] instanceof DeleteNetworkInterfaceCommand)
        .map((c) => (c[0] as DeleteNetworkInterfaceCommand).input.NetworkInterfaceId)
    );
    for (const ni of POPULATION) {
      // The description arm tries any function ENI, in use or not (unchanged).
      if (!ni.expectDeleted) expect(attempted.has(ni.NetworkInterfaceId), ni.why).toBe(false);
    }
  });

  it('a throttled listing does not cost the other listing its deletes', async () => {
    wire(() => live.has(POPULATION[0]!.NetworkInterfaceId!));
    const base = mockSend.getMockImplementation()!;
    mockSend.mockImplementation((cmd: unknown) => {
      if (
        cmd instanceof DescribeNetworkInterfacesCommand &&
        (cmd.input.Filters ?? []).some((f) => f.Name === 'description')
      ) {
        return Promise.reject(Object.assign(new Error('Rate exceeded'), { name: 'RequestLimitExceeded' }));
      }
      return base(cmd);
    });
    const done = new EC2Provider().delete('X', SG, 'AWS::EC2::SecurityGroup', undefined, {
      expectedRegion: 'us-east-1',
    });
    await vi.advanceTimersByTimeAsync(10_000);
    await expect(done).resolves.toBeUndefined();
    expect(deleted).toContain(POPULATION[0]!.NetworkInterfaceId);
  });

  describe('the listing itself (direct)', () => {
    const logger = { debug: vi.fn() };
    const stranded = (n: number, fields: Partial<NetworkInterface> = {}): NetworkInterface => ({
      NetworkInterfaceId: `eni-9${String(n).padStart(16, '0')}`,
      Status: 'available',
      RequesterId: ROLE_SESSION,
      Groups: [{ GroupId: SG }],
      SubnetId: SUBNET,
      Description: 'hash',
      ...fields,
    });
    function deletesFor(pages: (token: string | undefined) => { NetworkInterfaces: NetworkInterface[]; NextToken?: string }): string[] {
      const out: string[] = [];
      mockSend.mockImplementation((cmd: unknown) => {
        if (cmd instanceof DescribeNetworkInterfacesCommand) {
          // Only the stranded-arm listing returns pages; the description arm none.
          if ((cmd.input.Filters ?? []).some((f) => f.Name === 'description')) {
            return Promise.resolve({ NetworkInterfaces: [] });
          }
          return Promise.resolve(pages(cmd.input.NextToken));
        }
        if (cmd instanceof DeleteNetworkInterfaceCommand) {
          out.push(cmd.input.NetworkInterfaceId!);
          return Promise.resolve({});
        }
        return Promise.resolve({});
      });
      return out;
    }

    it('deletes what every page lists (pagination)', async () => {
      const deletes = deletesFor((t) =>
        t === undefined
          ? { NetworkInterfaces: [stranded(1)], NextToken: 'p2' }
          : { NetworkInterfaces: [stranded(2)] }
      );
      await cleanupLambdaEnisInScope({ send: mockSend } as never, logger, 't', { name: 'group-id', id: SG });
      expect(deletes.sort()).toEqual([stranded(1).NetworkInterfaceId, stranded(2).NetworkInterfaceId].sort());
    });

    it('stops on a token cycle (A -> B -> A)', async () => {
      let calls = 0;
      deletesFor((t) => {
        calls++;
        if (calls > 10) throw new Error('pagination loops');
        return { NetworkInterfaces: [], NextToken: t === 'A' ? 'B' : 'A' };
      });
      await cleanupLambdaEnisInScope({ send: mockSend } as never, logger, 't', { name: 'group-id', id: SG });
      expect(calls).toBeLessThanOrEqual(3);
    });

    const LEAKS: Array<['group-id' | 'subnet-id', string, Partial<NetworkInterface>]> = [
      ['group-id', SG, { Groups: [{ GroupId: OTHER_SG }] }],
      ['subnet-id', SUBNET, { SubnetId: OTHER_SUBNET }],
    ];
    it.each(LEAKS)('re-checks the %s scope on the listed interface (a filter that leaks)', async (name, id, outside) => {
      const deletes = deletesFor(() => ({ NetworkInterfaces: [stranded(1, outside), stranded(2)] }));
      await cleanupLambdaEnisInScope({ send: mockSend } as never, logger, 't', { name, id });
      expect(deletes).toEqual([stranded(2).NetworkInterfaceId]);
    });
  });
});
