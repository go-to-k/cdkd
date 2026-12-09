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
  GetFunctionConfigurationCommand,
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
  ANY_ROLE,
  KIND_HAS_VPC_INTERFACES,
  ROLE_ENI_MAX_WAIT_MS,
  ROLE_ENI_POLL_INTERVAL_MS,
  hasPendingMappings,
  pendingMappingsForRole,
  resetPendingMappingRoles,
  roleNameFromArn,
} from '../../../src/provisioning/esm-role-interface-wait.js';
import {
  classifyEventSource,
  type EventSourceKind,
} from '../../../src/provisioning/providers/lambda-eventsource/shared.js';

const UUID = 'abcdef12-3456-7890-abcd-ef1234567890';
const ROLE = 'b8-eni5-role';
const ROLE_ID = 'AROAEXAMPLEROLEID1234';
const FN_ARN = 'arn:aws:lambda:us-west-2:123456789012:function:fn';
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
function lambdaWith(read: Record<string, unknown>, fnRole: () => unknown): void {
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
    if (cmd instanceof GetFunctionConfigurationCommand) return Promise.resolve(fnRole());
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

const roleArn = (name: string) => `arn:aws:iam::123456789012:role/service-role/${name}`;

describe('event source mapping interfaces outlive the mapping: the role waits (#7936)', () => {
  let esm: LambdaEventSourceMappingProvider;
  let role: IAMRoleProvider;

  beforeEach(() => {
    vi.clearAllMocks();
    vi.useFakeTimers();
    resetPendingMappingRoles();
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

  it('roleNameFromArn reads the name after any path', () => {
    expect(roleNameFromArn(roleArn(ROLE))).toBe(ROLE);
    expect(roleNameFromArn(`arn:aws-cn:iam::123456789012:role/${ROLE}`)).toBe(ROLE);
    expect(roleNameFromArn('not-an-arn')).toBeUndefined();
    expect(roleNameFromArn(undefined)).toBeUndefined();
  });

  // Generated over every kind: a kind that can have VPC interfaces registers
  // (one GetFunctionConfiguration) and its role waits; any other makes no
  // extra call and its role's delete makes no EC2 call.
  it.each(KINDS)('%s: registers iff it can have VPC interfaces, and the role delete follows', async (kind) => {
    lambdaWith(READS[kind], () => ({ Role: roleArn(ROLE) }));
    enis(2);
    await esm.delete('Esm', UUID, 'AWS::Lambda::EventSourceMapping', {}, { expectedRegion: 'us-west-2' });
    const fnReads = lambdaSend.mock.calls.filter((c) => c[0] instanceof GetFunctionConfigurationCommand);
    expect(fnReads.length).toBe(KIND_HAS_VPC_INTERFACES[kind] ? 1 : 0);
    expect(pendingMappingsForRole(ROLE, 'us-west-2')).toEqual(KIND_HAS_VPC_INTERFACES[kind] ? ['Esm'] : []);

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
      // Consumed: a later delete of the same role name waits no more.
      expect(pendingMappingsForRole(ROLE, 'us-west-2')).toEqual([]);
    } else {
      expect(listings).toBe(0);
    }
    expect(iamSent).toContain('DeleteRoleCommand');
    expect(warn).not.toHaveBeenCalled();
  });

  it('a role no deleted mapping named makes no EC2 call, even with another role registered', async () => {
    lambdaWith(READS.kafka, () => ({ Role: roleArn('other-role') }));
    enis(5);
    await esm.delete('Esm', UUID, 'AWS::Lambda::EventSourceMapping', {}, { expectedRegion: 'us-west-2' });
    expect(hasPendingMappings()).toBe(true);
    await role.delete('FnRole', ROLE, 'AWS::IAM::Role', {}, { expectedRegion: 'us-east-1' });
    expect(ec2Send).not.toHaveBeenCalled();
    expect(iamSent).toContain('DeleteRoleCommand');
  });

  it('with no mapping deleted at all, the role delete touches no EC2 client', async () => {
    enis(5);
    await role.delete('FnRole', ROLE, 'AWS::IAM::Role', {}, { expectedRegion: 'us-east-1' });
    expect(ec2Send).not.toHaveBeenCalled();
  });

  it("an unreadable function role registers every role (fails toward waiting)", async () => {
    lambdaWith(READS.kafka, () => {
      throw Object.assign(new Error('denied'), { name: 'AccessDeniedException' });
    });
    enis(1);
    await esm.delete('Esm', UUID, 'AWS::Lambda::EventSourceMapping', {}, { expectedRegion: 'us-west-2' });
    expect(pendingMappingsForRole('any-role-name', 'us-west-2')).toEqual(['Esm']);
    expect(pendingMappingsForRole(ANY_ROLE, 'us-west-2')).toEqual(['Esm']);
    const done = role.delete('FnRole', ROLE, 'AWS::IAM::Role', {}, { expectedRegion: 'us-east-1' });
    await vi.advanceTimersByTimeAsync(ROLE_ENI_POLL_INTERVAL_MS * 2);
    await done;
    expect(ec2Send).toHaveBeenCalledTimes(2);
  });

  it('a mapping registered in another region does not make this region\'s role wait', async () => {
    lambdaWith(READS.kafka, () => ({ Role: roleArn(ROLE) }));
    await esm.delete('Esm', UUID, 'AWS::Lambda::EventSourceMapping', {}, { expectedRegion: 'us-west-2' });
    expect(pendingMappingsForRole(ROLE, 'eu-west-1')).toEqual([]);
  });

  it('stops at the cap, warns naming each interface, and still deletes the role', async () => {
    lambdaWith(READS.kafka, () => ({ Role: roleArn(ROLE) }));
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
    lambdaWith(READS.kafka, () => ({ Role: roleArn(ROLE) }));
    ec2Send.mockRejectedValue(
      Object.assign(new Error('not authorized'), { name: 'UnauthorizedOperation', $metadata: {} })
    );
    await esm.delete('Esm', UUID, 'AWS::Lambda::EventSourceMapping', {}, { expectedRegion: 'us-west-2' });
    await role.delete('FnRole', ROLE, 'AWS::IAM::Role', {}, { expectedRegion: 'us-east-1' });
    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0]![0])).toMatch(/could not be read/);
    expect(iamSent).toContain('DeleteRoleCommand');
  });
});
