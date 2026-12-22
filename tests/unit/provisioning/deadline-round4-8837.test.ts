import { describe, it, expect, vi, beforeEach, afterEach } from 'vite-plus/test';

// go-to-k/cdkd#8837: a change this operation made and must put back finishes
// past the per-resource deadline, a stop never lands between a change and its
// restore, and a stopped retry reports the refusal it was retrying. Each case
// runs the real function under a real `withResourceDeadline`.

const { ec2Send, iamSend, providerLogger } = vi.hoisted(() => ({
  ec2Send: vi.fn(),
  iamSend: vi.fn(),
  providerLogger: {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    child: vi.fn(),
  },
}));

vi.mock('../../../src/utils/aws-clients.js', () => {
  const config = { region: () => Promise.resolve('us-east-1') };
  return {
    getAwsClients: () => ({
      ec2: { send: ec2Send, config },
      iam: { send: iamSend, config },
    }),
  };
});

vi.mock('../../../src/utils/logger.js', () => ({
  getLogger: () => ({ ...providerLogger, child: () => providerLogger }),
}));

import {
  AssociateSubnetCidrBlockCommand,
  DescribeSubnetsCommand,
  DisassociateSubnetCidrBlockCommand,
  ModifySubnetAttributeCommand,
} from '@aws-sdk/client-ec2';
import { DeleteRolePolicyCommand, PutRolePolicyCommand } from '@aws-sdk/client-iam';
import {
  RDSClient,
  StartDBInstanceAutomatedBackupsReplicationCommand,
  EnableHttpEndpointCommand,
} from '@aws-sdk/client-rds';
import {
  prepareClassicElbUpdate,
  type ClassicElbAttachments,
  type ClassicElbDetachInput,
  type ClassicElbPolicyClient,
} from '../../../src/provisioning/cloud-control/elb-classic-policy-detach.js';
import { runUpdateSteps } from '../../../src/provisioning/cloud-control/update-steps.js';
import type { CloudControlProvider } from '../../../src/provisioning/cloud-control-provider.js';
import { EC2Provider } from '../../../src/provisioning/providers/ec2-provider.js';
import { IAMPolicyProvider } from '../../../src/provisioning/providers/iam-policy-provider.js';
import type { RDSProvider } from '../../../src/provisioning/providers/rds-provider.js';
import {
  applyBackupReplication,
  sendHttpEndpointChange,
} from '../../../src/provisioning/providers/rds/calls.js';
import {
  isResourceDeadlineStop,
  ResourceDeadlineStoppedError,
  withResourceDeadline,
} from '../../../src/deployment/resource-deadline.js';

/** Run `work` under a deadline of `timeoutMs`, advancing fake time to the end. */
async function underDeadline<T>(
  timeoutMs: number,
  work: () => Promise<T>
): Promise<{ inner: Promise<T>; outer: Promise<T> }> {
  let inner!: Promise<T>;
  const outer = withResourceDeadline(
    () => {
      inner = work();
      return inner;
    },
    { warnAfterMs: 1, timeoutMs, onTimeout: () => new Error('deadline fired') }
  );
  const settled = Promise.allSettled([outer, inner]);
  await vi.advanceTimersByTimeAsync(3_600_000);
  await settled;
  return { inner, outer };
}

const later = <T>(ms: number, value: () => T): Promise<T> =>
  new Promise((resolve, reject) =>
    setTimeout(() => {
      try {
        resolve(value());
      } catch (error) {
        reject(error as Error);
      }
    }, ms)
  );

const caught = (p: Promise<unknown>): Promise<unknown> =>
  p.then(
    () => 'resolved',
    (e: unknown) => e
  );

const sent = (mock: ReturnType<typeof vi.fn>, ctor: abstract new (...args: never[]) => object) =>
  mock.mock.calls
    .map((c) => c[0] as { input: Record<string, unknown> })
    .filter((c) => c instanceof ctor);

beforeEach(() => {
  providerLogger.child.mockReturnValue(providerLogger);
  vi.useFakeTimers({
    toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'],
  });
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('Classic ELB listener policies under --resource-timeout (#8837)', () => {
  const sticky = (name: string, period: string) => ({
    PolicyName: name,
    PolicyType: 'LBCookieStickinessPolicyType',
    Attributes: [{ Name: 'CookieExpirationPeriod', Value: period }],
  });
  const ssl = (name: string) => ({
    PolicyName: name,
    PolicyType: 'SSLNegotiationPolicyType',
    Attributes: [{ Name: 'Reference-Security-Policy', Value: 'ELBSecurityPolicy-TLS-1-1-2017-01' }],
  });
  const listeners = (l80: string[], l443: string[]) => [
    { LoadBalancerPort: '80', InstancePort: '80', Protocol: 'HTTP', PolicyNames: l80 },
    {
      LoadBalancerPort: '443',
      InstancePort: '80',
      Protocol: 'HTTPS',
      InstanceProtocol: 'HTTP',
      SSLCertificateId: 'arn:aws:iam::123456789012:server-certificate/c',
      PolicyNames: l443,
    },
  ];
  // The #8138 fixture's rename phase: `stl` is detached and deleted before the
  // update, `stl2` / `ssl2` re-attached after it.
  const BEFORE = { Policies: [ssl('ssl'), sticky('stl', '90')], Listeners: listeners(['stl'], ['ssl']) };
  const AFTER = { Policies: [ssl('ssl2'), sticky('stl2', '90')], Listeners: listeners(['stl2'], ['ssl2']) };
  const attachments = (listener: Record<string, string[]>, stickiness: string[]): ClassicElbAttachments => ({
    backend: new Map(),
    listener: new Map(Object.entries(listener)),
    stickiness: new Set(stickiness),
  });
  const PROVIDER = { cloudControlClient: { config: { region: async () => 'us-east-1' } } };
  const input = {
    logicalId: 'Lb',
    physicalId: 'lb',
    resourceType: 'AWS::ElasticLoadBalancing::LoadBalancer',
    properties: AFTER,
    previousProperties: BEFORE,
    log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() } as unknown as ClassicElbDetachInput['log'],
  } satisfies ClassicElbDetachInput;

  /** A recording client; `slow` names the call AWS answers 5 s late. */
  const fakeClient = (slow?: 'detach') => {
    const calls: string[] = [];
    let updated = false;
    const client: ClassicElbPolicyClient = {
      describe: async () => {
        calls.push('describe');
        return updated
          ? attachments({ '80': [], '443': ['ELBSecurityPolicy-2016-08'] }, ['stl2'])
          : attachments({ '80': ['stl'], '443': ['ssl'] }, ['stl']);
      },
      setBackend: async () => undefined,
      setListener: async (_n, port, names) => {
        calls.push(`setListener ${port} [${names.join(',')}]`);
        if (slow === 'detach' && names.length === 0) await later(5_000, () => undefined);
      },
      deletePolicy: async (_n, name) => {
        calls.push(`delete ${name}`);
      },
      referencePolicyAttributes: async () => undefined,
      destroy: () => undefined,
    };
    return { client, calls, markUpdated: () => (updated = true) };
  };

  it('re-attaches after an update the deadline overtook', async () => {
    const { client, calls, markUpdated } = fakeClient();
    const send = () => later(5_000, () => (markUpdated(), undefined));
    const { inner, outer } = await underDeadline(1_000, () =>
      runUpdateSteps(PROVIDER as unknown as CloudControlProvider, input, send, async () => client)
    );
    await expect(outer).rejects.toThrow('deadline fired');
    // The swap re-attaches, then reports the deadline it ran past (runSwap).
    expect(isResourceDeadlineStop(await caught(inner))).toBe(true);
    expect(calls.slice(-2)).toEqual(['setListener 80 [stl2]', 'setListener 443 [ssl2]']);
  });

  it('detaches nothing once the deadline fired before the first detach', async () => {
    const { client, calls } = fakeClient();
    const { inner } = await underDeadline(1_000, async () => {
      await later(2_000, () => undefined);
      return prepareClassicElbUpdate(PROVIDER, input, async () => client);
    });
    expect(await caught(inner)).toBeInstanceOf(ResourceDeadlineStoppedError);
    expect(calls).toEqual(['describe']);
  });

  it('finishes the detach it started when the deadline fires between two of its writes', async () => {
    const { client, calls } = fakeClient('detach');
    const { inner } = await underDeadline(1_000, () => prepareClassicElbUpdate(PROVIDER, input, async () => client));
    expect(await caught(inner)).not.toBeInstanceOf(Error);
    expect(calls).toEqual(['describe', 'setListener 80 []', 'delete stl']);
  });
});

describe('IAM policy case-only rename with two recorded spellings under --resource-timeout (#8837)', () => {
  it('removes both spellings and puts the new one, never leaving the policy absent', async () => {
    iamSend.mockImplementation(async (cmd: unknown) =>
      cmd instanceof DeleteRolePolicyCommand && cmd.input.PolicyName === 'CasePol'
        ? later(5_000, () => ({}))
        : {}
    );
    const doc = (action: string) => ({
      Version: '2012-10-17',
      Statement: [{ Effect: 'Allow', Action: action, Resource: '*' }],
    });
    const { inner } = await underDeadline(1_000, () =>
      new IAMPolicyProvider().update(
        'P',
        'CasePol',
        'AWS::IAM::Policy',
        // The same document: a respelling alone finishes forward (a changed
        // document is put back past the deadline, round 6's X6-6).
        { PolicyName: 'casepol', PolicyDocument: doc('s3:GetObject'), Roles: ['r'] },
        { PolicyName: 'CASEPOL', PolicyDocument: doc('s3:GetObject'), Roles: ['r'] }
      )
    );
    expect(isResourceDeadlineStop(await caught(inner))).toBe(true);
    expect(sent(iamSend, DeleteRolePolicyCommand).map((c) => c.input['PolicyName'])).toEqual([
      'CasePol',
      'CASEPOL',
    ]);
    expect(sent(iamSend, PutRolePolicyCommand).map((c) => c.input['PolicyName'])).toEqual(['casepol']);
  });
});

describe('subnet IPv6 change: recovery of what this call changed only (#8837)', () => {
  const OLD = '2600:1f00:0:100::/64';
  const NEW = '2600:1f00:0:200::/64';
  const FOREIGN = '2600:1f00:0:300::/64';

  const subnet = (dns64: boolean, block: string, associationId: string) => ({
    Subnets: [
      {
        SubnetId: 'subnet-1',
        EnableDns64: dns64,
        Ipv6CidrBlockAssociationSet: [
          { AssociationId: associationId, Ipv6CidrBlock: block, Ipv6CidrBlockState: { State: 'associated' } },
        ],
      },
    ],
  });
  const change = (): Promise<unknown> =>
    new EC2Provider().updateSubnetIpv6CidrBlock('Subnet', 'subnet-1', 'AWS::EC2::Subnet', NEW);
  const dns64Writes = () =>
    sent(ec2Send, ModifySubnetAttributeCommand).map(
      (c) => (c.input['EnableDns64'] as { Value: boolean }).Value
    );

  it('turns DNS64 back on when the stop comes in the read-back after turning it off', async () => {
    let dns64 = true;
    ec2Send.mockImplementation(async (cmd: unknown) => {
      if (cmd instanceof ModifySubnetAttributeCommand) {
        dns64 = cmd.input.EnableDns64?.Value as boolean;
        return {};
      }
      // Once DNS64 is off, another party's association holds the subnet: the
      // recovery puts DNS64 back and leaves the association alone.
      if (cmd instanceof DescribeSubnetsCommand) {
        return dns64 ? subnet(dns64, OLD, 'a-1') : subnet(dns64, FOREIGN, 'a-9');
      }
      return {};
    });
    const provider = new EC2Provider();
    // The read-back of the `false` write is the wait the deadline ends.
    provider.waitForSubnetAttribute = vi.fn(async (_id: string, value: boolean | string) => {
      if (value === false) throw new ResourceDeadlineStoppedError();
    });
    const { inner } = await underDeadline(60_000, () =>
      provider.updateSubnetIpv6CidrBlock('Subnet', 'subnet-1', 'AWS::EC2::Subnet', NEW)
    );
    expect(isResourceDeadlineStop(await caught(inner))).toBe(true);
    expect(sent(ec2Send, DisassociateSubnetCidrBlockCommand)).toHaveLength(0);
    expect(sent(ec2Send, AssociateSubnetCidrBlockCommand)).toHaveLength(0);
    expect(dns64Writes()).toEqual([false, true]);
  });

  it('writes nothing when the deadline fired during the first read, before any change', async () => {
    let reads = 0;
    ec2Send.mockImplementation(async (cmd: unknown) => {
      if (cmd instanceof DescribeSubnetsCommand) {
        reads++;
        // The first read answers past the deadline; by the next, another
        // party's association holds the subnet.
        return reads === 1 ? later(5_000, () => subnet(true, OLD, 'a-1')) : subnet(true, FOREIGN, 'a-9');
      }
      return {};
    });
    const { inner } = await underDeadline(1_000, change);
    expect(isResourceDeadlineStop(await caught(inner))).toBe(true);
    expect(sent(ec2Send, ModifySubnetAttributeCommand)).toHaveLength(0);
    expect(sent(ec2Send, DisassociateSubnetCidrBlockCommand)).toHaveLength(0);
    expect(sent(ec2Send, AssociateSubnetCidrBlockCommand)).toHaveLength(0);
  });
});

describe('RDS calls retried while busy under --resource-timeout (#8837)', () => {
  const busy = (name: string) => Object.assign(new Error(`${name}: busy`), { name });

  it('Data API: a stop in the cluster wait reports the busy refusal', async () => {
    const refusal = busy('InvalidDBClusterStateFault');
    const send = vi.fn(async (_command: unknown) => {
      throw refusal;
    });
    let waits = 0;
    const self = {
      logger: providerLogger,
      getClient: () => ({ send }),
      sleep: (ms: number) => later(ms, () => undefined),
      waitForClusterState: async () => {
        waits++;
        if (waits > 1) await later(20_000, () => {
          throw new ResourceDeadlineStoppedError();
        });
      },
    } as unknown as RDSProvider;
    const { inner } = await underDeadline(10_000, () =>
      sendHttpEndpointChange.call(self, 'Cluster', 'cluster', 'arn:cluster', true)
    );
    expect(await caught(inner)).toBe(refusal);
    expect(send).toHaveBeenCalledTimes(1);
    expect(send.mock.calls[0]![0]).toBeInstanceOf(EnableHttpEndpointCommand);
  });

  it('Data API: an `available` read past the deadline resends nothing', async () => {
    const refusal = busy('InvalidResourceStateFault');
    const send = vi.fn(async (_command: unknown) => {
      throw refusal;
    });
    let waits = 0;
    const self = {
      logger: providerLogger,
      getClient: () => ({ send }),
      sleep: (ms: number) => later(ms, () => undefined),
      waitForClusterState: async () => {
        waits++;
        if (waits > 1) await later(20_000, () => undefined);
      },
    } as unknown as RDSProvider;
    const { inner } = await underDeadline(10_000, () =>
      sendHttpEndpointChange.call(self, 'Cluster', 'cluster', 'arn:cluster', true)
    );
    expect(await caught(inner)).toBe(refusal);
    expect(send).toHaveBeenCalledTimes(1);
  });

  it('backup replication: an `available` read past the deadline resends nothing', async () => {
    const refusal = busy('InvalidDBInstanceStateFault');
    const send = vi.spyOn(RDSClient.prototype, 'send').mockImplementation(async () => {
      throw refusal;
    });
    let waits = 0;
    const self = {
      logger: providerLogger,
      sleep: (ms: number) => later(ms, () => undefined),
      describeDBInstance: async () => ({ DBInstanceArn: 'arn:db', DBInstanceStatus: 'available' }),
      waitForInstanceAvailable: async () => {
        waits++;
        // The wait after the busy refusal answers `available` past the deadline.
        if (waits > 1) await later(90_000, () => undefined);
      },
      waitForInstanceState: async () => undefined,
    } as unknown as RDSProvider;
    const { inner } = await underDeadline(100_000, () =>
      applyBackupReplication.call(self, 'Db', 'db', {
        stop: false,
        start: { region: 'us-west-2', kmsKeyId: undefined, retention: undefined },
      })
    );
    expect(await caught(inner)).toBe(refusal);
    expect(send).toHaveBeenCalledTimes(1);
    expect(send.mock.calls[0]![0]).toBeInstanceOf(StartDBInstanceAutomatedBackupsReplicationCommand);
  });
});
