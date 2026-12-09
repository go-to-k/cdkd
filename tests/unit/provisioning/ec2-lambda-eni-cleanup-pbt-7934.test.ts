/**
 * Property twin of `specs/tla/esm-residue/CdkdEsmResidue.tla` (go-to-k/cdkd#7934)
 * on the real cleanup: over random interface populations in and beside the
 * security group / subnet being deleted,
 *
 * - NoForeignDelete (the cleanup's safety): a delete is sent only for an
 *   interface in the scope that Lambda's description names, or that is
 *   `available`, attached to nothing and made by Lambda's provisioning session
 *   under a role; never for an in-use, attached or anyone else's interface;
 * - NoSgFailure (CdkdEsmResidue.tla): when every interface blocking the delete
 *   is one Lambda left behind, the security group's / subnet's delete
 *   succeeds.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vite-plus/test';
import fc from 'fast-check';

const { mockSend, providerLogger } = vi.hoisted(() => ({
  mockSend: vi.fn(),
  providerLogger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), child: vi.fn() },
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

const SEED = Number(process.env['CDKD_PBT_SEED'] ?? 7934);
const NUM_RUNS = Number(process.env['CDKD_PBT_RUNS'] ?? 200);

const SG = 'sg-0aaaaaaaaaaaaaaa1';
const SUBNET = 'subnet-0aaaaaaaaaaaaaaa1';

const REQUESTERS = [
  'AROAXXXJN2LN5TCLRWLQS:eni-provisioning-session',
  'AROAZZZZZZZZZZZZZZZZZ:eni-provisioning-session',
  'AROAXXXJN2LN5TCLRWLQS:other-session',
  'AIDAXXXJN2LN5TCLRWLQS:eni-provisioning-session',
  'x:AROAXXXJN2LN5TCLRWLQS:eni-provisioning-session',
  'AROAXXXJN2LN5TCLRWLQS:eni-provisioning-session-2',
  '727180483921',
  undefined,
] as const;
const DESCRIPTIONS = [
  'd41d8cd98f00b204e9800998ecf8427e',
  'AWS Lambda VPC ENI-fn-abc',
  'AWS Lambda VPC ENI-DocDB-123456789012-uuid',
  'VPC Endpoint Interface vpce-0123',
  'my AWS Lambda VPC ENI-lookalike',
] as const;
const STATUSES = ['in-use', 'available', 'attaching', 'detaching'] as const;

const eniArb = fc.record({
  status: fc.constantFrom(...STATUSES),
  attached: fc.boolean(),
  requester: fc.constantFrom(...REQUESTERS),
  description: fc.constantFrom(...DESCRIPTIONS),
  inSg: fc.boolean(),
  inSubnet: fc.boolean(),
});

type EniSpec = typeof eniArb extends fc.Arbitrary<infer T> ? T : never;

function build(specs: ReadonlyArray<EniSpec>): NetworkInterface[] {
  return specs.map((s, i) => ({
    NetworkInterfaceId: `eni-${String(i).padStart(17, '0')}`,
    Status: s.status,
    ...(s.attached ? { Attachment: { AttachmentId: `eni-attach-${i}`, Status: 'attached' as const } } : {}),
    ...(s.requester !== undefined ? { RequesterId: s.requester } : {}),
    Description: s.description,
    Groups: [{ GroupId: s.inSg ? SG : 'sg-0ccccccccccccccc3' }],
    SubnetId: s.inSubnet ? SUBNET : 'subnet-0ccccccccccccccc3',
  }));
}

/** The oracle, written from the documented rule, not from the code. */
function mayDelete(ni: NetworkInterface): boolean {
  if (ni.Description?.startsWith('AWS Lambda VPC ENI-')) return true;
  return (
    ni.Status === 'available' &&
    ni.Attachment === undefined &&
    /^AROA[A-Z0-9]+:eni-provisioning-session$/.test(ni.RequesterId ?? '')
  );
}

function glob(value: string, pattern: string): boolean {
  const re = pattern.split('*').map((p) => p.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('.*');
  return new RegExp(`^${re}$`).test(value);
}

function field(ni: NetworkInterface, name: string): string[] {
  if (name === 'group-id') return (ni.Groups ?? []).map((g) => g.GroupId!);
  if (name === 'subnet-id') return [ni.SubnetId!];
  if (name === 'description') return [ni.Description ?? ''];
  if (name === 'status') return [ni.Status ?? ''];
  if (name === 'requester-id') return ni.RequesterId === undefined ? [] : [ni.RequesterId];
  throw new Error(`unmodelled filter ${name}`);
}

function wire(population: NetworkInterface[], deleted: string[]): void {
  const live = new Map(population.map((ni) => [ni.NetworkInterfaceId!, ni]));
  mockSend.mockImplementation((cmd: unknown) => {
    if (cmd instanceof DescribeNetworkInterfacesCommand) {
      const filters = cmd.input.Filters ?? [];
      return Promise.resolve({
        NetworkInterfaces: [...live.values()].filter((ni) =>
          filters.every((f) => f.Values!.some((v) => field(ni, f.Name!).some((x) => glob(x, v))))
        ),
      });
    }
    if (cmd instanceof DeleteNetworkInterfaceCommand) {
      const ni = live.get(cmd.input.NetworkInterfaceId!);
      deleted.push(cmd.input.NetworkInterfaceId!);
      if (ni === undefined || ni.Status !== 'available' || ni.Attachment !== undefined) {
        return Promise.reject(Object.assign(new Error('in use'), { name: 'InvalidNetworkInterface.InUse' }));
      }
      live.delete(ni.NetworkInterfaceId!);
      return Promise.resolve({});
    }
    const blocked = (scope: (ni: NetworkInterface) => boolean): boolean =>
      [...live.values()].some(scope);
    if (cmd instanceof DeleteSecurityGroupCommand) {
      return blocked((ni) => field(ni, 'group-id').includes(SG))
        ? Promise.reject(Object.assign(new Error('resource has a dependent object'), { name: 'DependencyViolation' }))
        : Promise.resolve({});
    }
    if (cmd instanceof DeleteSubnetCommand) {
      return blocked((ni) => ni.SubnetId === SUBNET)
        ? Promise.reject(Object.assign(new Error('The subnet has dependencies'), { name: 'DependencyViolation' }))
        : Promise.resolve({});
    }
    return Promise.resolve({});
  });
}

const ENTRY_POINTS = [
  { label: 'SecurityGroup', type: 'AWS::EC2::SecurityGroup', id: SG, inScope: (ni: NetworkInterface) => field(ni, 'group-id').includes(SG) },
  { label: 'Subnet', type: 'AWS::EC2::Subnet', id: SUBNET, inScope: (ni: NetworkInterface) => ni.SubnetId === SUBNET },
] as const;

describe('Lambda ENI cleanup properties (#7934, CdkdEsmResidue.tla)', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it.each(ENTRY_POINTS)('$label: NoForeignDelete and NoSgFailure over random populations', async (entry) => {
    let sawCleanable = 0;
    let sawRefused = 0;
    await fc.assert(
      fc.asyncProperty(fc.array(eniArb, { maxLength: 8 }), async (specs) => {
        vi.clearAllMocks();
        const population = build(specs);
        const deleted: string[] = [];
        wire(population, deleted);
        const done = new EC2Provider()
          .delete('X', entry.id, entry.type, undefined, { expectedRegion: 'us-east-1' })
          .then(
            () => 'ok' as const,
            () => 'failed' as const
          );
        await vi.advanceTimersByTimeAsync(10 * 60_000);
        const outcome = await done;

        // NoForeignDelete
        const byId = new Map(population.map((ni) => [ni.NetworkInterfaceId!, ni]));
        for (const id of deleted) {
          const ni = byId.get(id)!;
          expect(entry.inScope(ni), `${id} outside the scope`).toBe(true);
          expect(mayDelete(ni), `${id} ${JSON.stringify(ni)}`).toBe(true);
        }
        // NoSgFailure: blockers that are all cleanable never fail the delete.
        const blockers = population.filter(entry.inScope);
        const cleanable = (ni: NetworkInterface): boolean =>
          mayDelete(ni) && ni.Status === 'available' && ni.Attachment === undefined;
        if (blockers.every(cleanable)) {
          sawCleanable++;
          expect(outcome).toBe('ok');
        } else {
          sawRefused++;
          expect(outcome).toBe('failed');
        }
      }),
      { seed: SEED, numRuns: NUM_RUNS }
    );
    // Both arms were exercised.
    expect(sawCleanable).toBeGreaterThan(10);
    expect(sawRefused).toBeGreaterThan(10);
  });
});
