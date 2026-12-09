/**
 * go-to-k/cdkd#7936: an IAM role's delete waits until Lambda has removed the
 * VPC network interfaces of an event source mapping this run deleted under
 * it. Lambda removes such an interface only while the role exists, and for
 * MSK it is released minutes after the mapping is gone: a role deleted in
 * between stranded it `available` in the cluster's security group, outside
 * the stack, for good.
 *
 * Driven through BOTH entry points: the mapping's delete (which registers,
 * per source kind) and the role's delete (which waits, and only then strips
 * the role).
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vite-plus/test';
import {
  DeleteEventSourceMappingCommand,
  GetEventSourceMappingCommand,
  ResourceNotFoundException,
} from '@aws-sdk/client-lambda';
import { DescribeNetworkInterfacesCommand } from '@aws-sdk/client-ec2';

const lambdaSend = vi.fn();
const iamSend = vi.fn();
const ec2Send = vi.fn();
const warn = vi.fn();

vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({
    lambda: { send: lambdaSend, config: { region: () => Promise.resolve('us-west-2') } },
    iam: { send: iamSend, config: { region: () => Promise.resolve('us-east-1') } },
    ec2: { send: ec2Send, config: { region: () => Promise.resolve('us-west-2') } },
  }),
}));

vi.mock('../../../src/utils/logger.js', () => {
  const logger = {
    debug: vi.fn(),
    info: vi.fn(),
    warn: (...args: unknown[]) => warn(...args),
    error: vi.fn(),
    child: vi.fn((): unknown => logger),
  };
  return { getLogger: () => logger };
});

import { LambdaEventSourceMappingProvider } from '../../../src/provisioning/providers/lambda-eventsource-provider.js';
import { IAMRoleProvider } from '../../../src/provisioning/providers/iam-role-provider.js';
import {
  noteMappingDelete,
  KIND_HAS_VPC_INTERFACES,
  ROLE_ENI_MAX_WAIT_MS,
  ROLE_ENI_POLL_INTERVAL_MS,
  pendingMappingsInRegion,
  resetPendingMappings,
} from '../../../src/provisioning/esm-role-interface-wait.js';
import { isInterruptedWaitError } from '../../../src/provisioning/interrupt-watch.js';
import {
  classifyEventSource,
  type EventSourceKind,
} from '../../../src/provisioning/providers/lambda-eventsource/shared.js';

const UUID = 'abcdef12-3456-7890-abcd-ef1234567890';
const ROLE = 'b8-eni5-role';
const ROLE_ID = 'AROAEXAMPLEROLEID1234';
const FN_ARN = 'arn:aws:lambda:us-west-2:123456789012:function:fn';
const interrupt = vi.hoisted(() => ({ on: false }));
// EC2 clients built for another region: each listing recorded with its region.
const regional = vi.hoisted(() => ({ calls: [] as Array<{ region: string; requester: unknown }> }));
vi.mock('@aws-sdk/client-ec2', async (orig) => {
  const real = await orig<typeof import('@aws-sdk/client-ec2')>();
  class EC2Client {
    readonly region: string;
    readonly config: { region: () => Promise<string> };
    constructor(o: { region: string }) {
      this.region = o.region;
      this.config = { region: () => Promise.resolve(o.region) };
    }
    send(cmd: { input?: { Filters?: Array<{ Values?: unknown[] }> } }): Promise<unknown> {
      regional.calls.push({ region: this.region, requester: cmd.input?.Filters?.[0]?.Values?.[0] });
      return Promise.resolve({ NetworkInterfaces: [] });
    }
  }
  return { ...real, EC2Client };
});
vi.mock('../../../src/provisioning/interrupt-watch.js', async (orig) => {
  const real = await orig<typeof import('../../../src/provisioning/interrupt-watch.js')>();
  return {
    ...real,
    startInterruptWatch: (label: string) => {
      const w = real.startInterruptWatch(label);
      return { ...w, isInterrupted: () => interrupt.on || w.isInterrupted() };
    },
  };
});
const REQUESTER = `${ROLE_ID}:eni-provisioning-session`;

/**
 * One mapping READ (GetEventSourceMapping's answer) per kind. A `Record` over
 * `EventSourceKind`: a kind added to the classifier fails `typecheck:test`
 * until it has a case, and every case is asserted against the table.
 */
const READS: Record<EventSourceKind, Record<string, unknown>> = {
  sqs: { EventSourceArn: 'arn:aws:sqs:us-west-2:123456789012:q' },
  kinesis: { EventSourceArn: 'arn:aws:kinesis:us-west-2:123456789012:stream/s' },
  dynamodb: {
    EventSourceArn: 'arn:aws:dynamodb:us-west-2:123456789012:table/t/stream/2026-01-01T00:00:00.000',
  },
  kafka: { EventSourceArn: 'arn:aws:kafka:us-west-2:123456789012:cluster/c/uuid-s1' },
  mq: { EventSourceArn: 'arn:aws:mq:us-west-2:123456789012:broker:b:b-uuid' },
  documentdb: {
    EventSourceArn: 'arn:aws:rds:us-west-2:123456789012:cluster:docdb',
    DocumentDBEventSourceConfig: { DatabaseName: 'db' },
  },
  unknown: { EventSourceArn: 'arn:aws:newservice:us-west-2:123456789012:thing/x' },
};
const KINDS = Object.keys(READS) as EventSourceKind[];

function notFound(): ResourceNotFoundException {
  return new ResourceNotFoundException({ message: 'not found', $metadata: {} });
}

/** A mapping that is gone on the first read after its delete. */
function lambdaWith(read: Record<string, unknown>): void {
  let deleted = false;
  lambdaSend.mockImplementation((cmd: unknown) => {
    if (cmd instanceof DeleteEventSourceMappingCommand) {
      deleted = true;
      return Promise.resolve({ UUID, State: 'Deleting' });
    }
    if (cmd instanceof GetEventSourceMappingCommand) {
      return deleted
        ? Promise.reject(notFound())
        : Promise.resolve({ UUID, State: 'Enabled', FunctionArn: FN_ARN, ...read });
    }
    return Promise.resolve({});
  });
}

let iamSent: string[];
function iamRole(): void {
  iamSend.mockImplementation(async (cmd: { constructor: { name: string } }) => {
    iamSent.push(cmd.constructor.name);
    if (cmd.constructor.name === 'GetRoleCommand') {
      return { Role: { RoleName: ROLE, RoleId: ROLE_ID } };
    }
    if (cmd.constructor.name === 'ListAttachedRolePoliciesCommand') return { AttachedPolicies: [] };
    if (cmd.constructor.name === 'ListRolePoliciesCommand') return { PolicyNames: [] };
    return {};
  });
}

/** EC2 lists the role's interfaces for `reads` listings, then none. */
function enis(reads: number): void {
  let n = 0;
  ec2Send.mockImplementation((cmd: unknown) => {
    if (!(cmd instanceof DescribeNetworkInterfacesCommand)) return Promise.resolve({});
    // Lambda's listing carries the IAM-side order: stripping before the wait
    // would show here as a strip call before the first listing.
    iamSent.push('DescribeNetworkInterfaces');
    n++;
    return Promise.resolve({
      NetworkInterfaces:
        n <= reads
          ? [
              {
                NetworkInterfaceId: 'eni-0123456789abcdef0',
                Status: 'in-use',
                RequesterId: REQUESTER,
                Groups: [{ GroupId: 'sg-0aaaaaaaaaaaaaaaa' }],
              },
              // Another requester's interface (filter ignored): never waited for.
              { NetworkInterfaceId: 'eni-0fffffffffffffff0', Status: 'in-use', RequesterId: 'AROAOTHER:x' },
            ]
          : [{ NetworkInterfaceId: 'eni-0fffffffffffffff0', Status: 'in-use', RequesterId: 'AROAOTHER:x' }],
    });
  });
}


describe('event source mapping interfaces outlive the mapping: the role waits (#7936)', () => {
  let esm: LambdaEventSourceMappingProvider;
  let role: IAMRoleProvider;

  beforeEach(() => {
    vi.clearAllMocks();
    vi.useFakeTimers();
    resetPendingMappings();
    interrupt.on = false;
    regional.calls = [];
    iamSent = [];
    esm = new LambdaEventSourceMappingProvider();
    role = new IAMRoleProvider();
    iamRole();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('the kind table covers every classified kind', () => {
    for (const kind of KINDS) expect(classifyEventSource(READS[kind])).toBe(kind);
  });

  // Generated over every kind: a kind that can have VPC interfaces registers
  // (no API call) and the role's delete waits for the interfaces under ITS
  // role id; any other kind leaves the role's delete with no EC2 call.
  it.each(KINDS)('%s: registers iff it can have VPC interfaces, and the role delete follows', async (kind) => {
    lambdaWith(READS[kind]);
    enis(2);
    await esm.delete('Esm', UUID, 'AWS::Lambda::EventSourceMapping', {}, { expectedRegion: 'us-west-2' });
    // existence read + delete + gone read: nothing extra for the registry
    expect(lambdaSend).toHaveBeenCalledTimes(3);
    expect(pendingMappingsInRegion('us-west-2')).toEqual(KIND_HAS_VPC_INTERFACES[kind] ? ['Esm'] : []);

    const done = role.delete('FnRole', ROLE, 'AWS::IAM::Role', {}, { expectedRegion: 'us-east-1' });
    await vi.advanceTimersByTimeAsync(ROLE_ENI_POLL_INTERVAL_MS * 3);
    await done;
    const listings = ec2Send.mock.calls.length;
    if (KIND_HAS_VPC_INTERFACES[kind]) {
      // Two listings with the interface, the third without it.
      expect(listings).toBe(3);
      const filter = (ec2Send.mock.calls[0]![0] as DescribeNetworkInterfacesCommand).input.Filters;
      expect(filter).toEqual([{ Name: 'requester-id', Values: [REQUESTER] }]);
      // Nothing stripped before the interfaces were gone.
      const lastListing = iamSent.lastIndexOf('DescribeNetworkInterfaces');
      const firstStrip = iamSent.indexOf('ListAttachedRolePoliciesCommand');
      expect(lastListing).toBeGreaterThan(-1);
      expect(firstStrip).toBeGreaterThan(lastListing);
    } else {
      expect(listings).toBe(0);
    }
    expect(iamSent).toContain('DeleteRoleCommand');
    expect(warn).not.toHaveBeenCalled();
  });

  it('with no mapping deleted at all, the role delete touches no EC2 client', async () => {
    enis(5);
    await role.delete('FnRole', ROLE, 'AWS::IAM::Role', {}, { expectedRegion: 'us-east-1' });
    expect(ec2Send).not.toHaveBeenCalled();
  });

  it("a role with no interface under it lists once and is deleted at once (a replaced role's successor)", async () => {
    lambdaWith(READS.kafka);
    enis(0);
    await esm.delete('Esm', UUID, 'AWS::Lambda::EventSourceMapping', {}, { expectedRegion: 'us-west-2' });
    await role.delete('FnRole', ROLE, 'AWS::IAM::Role', {}, { expectedRegion: 'us-east-1' });
    expect(ec2Send).toHaveBeenCalledTimes(1);
    expect(iamSent).toContain('DeleteRoleCommand');
    expect(warn).not.toHaveBeenCalled();
  });

  it('a mapping deleted in another region is listed there, with that region\'s client (IAM is global)', async () => {
    noteMappingDelete('eu-west-1', 'EsmEu');
    enis(0);
    await role.delete('FnRole', ROLE, 'AWS::IAM::Role', {}, { expectedRegion: 'us-east-1' });
    // Not through the run's own (us-west-2) client.
    expect(ec2Send).not.toHaveBeenCalled();
    expect(regional.calls).toEqual([{ region: 'eu-west-1', requester: REQUESTER }]);
    expect(pendingMappingsInRegion('us-west-2')).toEqual([]);
    expect(iamSent).toContain('DeleteRoleCommand');
  });

  it('mappings in two regions: each is listed once, the own region through the run\'s client', async () => {
    lambdaWith(READS.kafka);
    enis(0);
    await esm.delete('Esm', UUID, 'AWS::Lambda::EventSourceMapping', {}, { expectedRegion: 'us-west-2' });
    noteMappingDelete('eu-west-1', 'EsmEu');
    await role.delete('FnRole', ROLE, 'AWS::IAM::Role', {}, { expectedRegion: 'us-east-1' });
    expect(ec2Send).toHaveBeenCalledTimes(1);
    expect(regional.calls.map((c) => c.region)).toEqual(['eu-west-1']);
  });

  it('Ctrl-C during the wait throws an interruption and leaves the role unstripped', async () => {
    lambdaWith(READS.kafka);
    enis(Number.MAX_SAFE_INTEGER);
    await esm.delete('Esm', UUID, 'AWS::Lambda::EventSourceMapping', {}, { expectedRegion: 'us-west-2' });
    const done = role.delete('FnRole', ROLE, 'AWS::IAM::Role', {}, { expectedRegion: 'us-east-1' });
    const settled = done.then(
      () => undefined,
      (e: unknown) => e
    );
    await vi.advanceTimersByTimeAsync(ROLE_ENI_POLL_INTERVAL_MS);
    interrupt.on = true;
    await vi.advanceTimersByTimeAsync(ROLE_ENI_POLL_INTERVAL_MS * 2);
    const error = await settled;
    expect(isInterruptedWaitError(error)).toBe(true);
    // Passed through as is, never wrapped as a failed delete.
    expect(String((error as Error).message)).not.toMatch(/^Failed to delete IAM role/);
    expect(iamSent).not.toContain('ListAttachedRolePoliciesCommand');
    expect(iamSent).not.toContain('DeleteRoleCommand');
    // The warning says the role is kept, not that deleting it strands them.
    expect(String(warn.mock.calls.at(-1)?.[0])).toMatch(/on Ctrl-C the role is kept/);
  });

  it('a caller without ec2:DescribeNetworkInterfaces is not warned, and the role is deleted', async () => {
    lambdaWith(READS.kafka);
    ec2Send.mockRejectedValue(
      Object.assign(new Error('not authorized'), { name: 'UnauthorizedOperation', $metadata: {} })
    );
    await esm.delete('Esm', UUID, 'AWS::Lambda::EventSourceMapping', {}, { expectedRegion: 'us-west-2' });
    await role.delete('FnRole', ROLE, 'AWS::IAM::Role', {}, { expectedRegion: 'us-east-1' });
    expect(warn).not.toHaveBeenCalled();
    expect(iamSent).toContain('DeleteRoleCommand');
  });

  it('stops at the cap, warns naming each interface, and still deletes the role', async () => {
    lambdaWith(READS.kafka);
    enis(Number.MAX_SAFE_INTEGER);
    await esm.delete('Esm', UUID, 'AWS::Lambda::EventSourceMapping', {}, { expectedRegion: 'us-west-2' });
    const done = role.delete('FnRole', ROLE, 'AWS::IAM::Role', {}, { expectedRegion: 'us-east-1' });
    await vi.advanceTimersByTimeAsync(ROLE_ENI_MAX_WAIT_MS + ROLE_ENI_POLL_INTERVAL_MS);
    await done;
    expect(warn).toHaveBeenCalledTimes(1);
    const text = String(warn.mock.calls[0]![0]);
    expect(text).toMatch(/IAM role FnRole: cdkd stopped waiting.*Esm/);
    expect(text).toContain('eni-0123456789abcdef0 in-use in sg-0aaaaaaaaaaaaaaa');
    expect(text).not.toContain('eni-0fffffffffffffff0');
    expect(text).not.toContain(ROLE);
    expect(iamSent).toContain('DeleteRoleCommand');
  });

  it('an unreadable listing warns and lets the role be deleted', async () => {
    lambdaWith(READS.kafka);
    ec2Send.mockRejectedValue(
      Object.assign(new Error('bad filter'), { name: 'InvalidParameterValue', $metadata: {} })
    );
    await esm.delete('Esm', UUID, 'AWS::Lambda::EventSourceMapping', {}, { expectedRegion: 'us-west-2' });
    await role.delete('FnRole', ROLE, 'AWS::IAM::Role', {}, { expectedRegion: 'us-east-1' });
    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0]![0])).toMatch(/could not be read/);
    expect(iamSent).toContain('DeleteRoleCommand');
  });
});
