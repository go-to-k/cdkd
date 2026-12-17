import { describe, it, expect, vi, beforeEach, afterEach } from 'vite-plus/test';

// #609 ELBv2 LoadBalancer + TargetGroup SDK-unwired property backfill.
//
// LoadBalancer: EnablePrefixForIpv6SourceNat, Ipv4IpamPoolId,
// EnforceSecurityGroupInboundRulesOnPrivateLinkTraffic,
// MinimumLoadBalancerCapacity, EnableCapacityReservationProvisionStabilize.
// TargetGroup: IpAddressType, TargetControlPort, TargetGroupAttributes,
// Targets.
//
// Every test here fails against the pre-#609 provider: none of these
// properties reached any AWS call (the silent-drop class).

const mockSend = vi.fn();

vi.mock('@aws-sdk/client-elastic-load-balancing-v2', async () => {
  const actual = await vi.importActual('@aws-sdk/client-elastic-load-balancing-v2');
  return {
    ...actual,
    ElasticLoadBalancingV2Client: vi.fn(() => ({
      send: (command: { constructor: { name: string }; input?: { Names?: unknown } }) =>
        // The by-name lookup before a create (go-to-k/cdkd#4403): the name is free.
        command.input?.Names !== undefined
          ? Promise.reject(
              Object.assign(new Error('One or more resources not found'), {
                name:
                  command.constructor.name === 'DescribeTargetGroupsCommand'
                    ? 'TargetGroupNotFoundException'
                    : 'LoadBalancerNotFoundException',
              })
            )
          : mockSend(command),
      config: { region: () => Promise.resolve('us-east-1') },
    })),
    waitUntilLoadBalancerAvailable: vi.fn(async () => ({ state: 'SUCCESS' })),
  };
});

vi.mock('../../../src/utils/logger.js', () => {
  const childLogger = {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    child: vi.fn(function (this: unknown) { return this; }),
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

import {
  ELBv2Provider,
  capacityReservationDelays,
} from '../../../src/provisioning/providers/elbv2-provider.js';
import { ResourceUpdateNotSupportedError } from '../../../src/utils/error-handler.js';
import { RESOURCE_NOT_FOUND } from '../../../src/types/resource.js';

const LB_TYPE = 'AWS::ElasticLoadBalancingV2::LoadBalancer';
const TG_TYPE = 'AWS::ElasticLoadBalancingV2::TargetGroup';
/** Never compared on any target group: write-only, or read-only members only (#8540). */
const QUIC_UNKNOWN = ['QuicCidEncryption', 'QuicCidEncryptionEnabled'];
const LB_ARN =
  'arn:aws:elasticloadbalancing:us-east-1:123456789012:loadbalancer/net/my-nlb/1234567890abcdef';
const TG_ARN =
  'arn:aws:elasticloadbalancing:us-east-1:123456789012:targetgroup/my-tg/1234567890abcdef';

/** All send calls whose command constructor matches `name`. */
function callsOf(name: string) {
  return mockSend.mock.calls.filter((c) => c[0].constructor.name === name);
}

describe('ELBv2 LoadBalancer + TargetGroup SDK-unwired props (#609)', () => {
  let provider: ELBv2Provider;

  beforeEach(() => {
    vi.clearAllMocks();
    provider = new ELBv2Provider();
    // Default dispatch: CreateLoadBalancer / CreateTargetGroup return their
    // resource; DescribeTargetGroups returns a TG; everything else returns {}.
    mockSend.mockImplementation((cmd: { constructor: { name: string } }) => {
      switch (cmd.constructor.name) {
        case 'CreateLoadBalancerCommand':
          return Promise.resolve({
            LoadBalancers: [{ LoadBalancerArn: LB_ARN, LoadBalancerName: 'my-nlb' }],
          });
        case 'CreateTargetGroupCommand':
          return Promise.resolve({
            TargetGroups: [{ TargetGroupArn: TG_ARN, TargetGroupName: 'my-tg' }],
          });
        case 'DescribeTargetGroupsCommand':
          return Promise.resolve({
            TargetGroups: [{ TargetGroupArn: TG_ARN, TargetGroupName: 'my-tg' }],
          });
        case 'DescribeCapacityReservationCommand':
          return Promise.resolve({
            CapacityReservationState: [{ State: { Code: 'provisioned' } }],
          });
        default:
          return Promise.resolve({});
      }
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  // ─── LoadBalancer create ────────────────────────────────────────────

  describe('LoadBalancer create', () => {
    it('forwards EnablePrefixForIpv6SourceNat and nests Ipv4IpamPoolId into IpamPools', async () => {
      await provider.create('MyNlb', LB_TYPE, {
        Name: 'my-nlb',
        Type: 'network',
        Subnets: ['subnet-111'],
        EnablePrefixForIpv6SourceNat: 'on',
        Ipv4IpamPoolId: 'ipam-pool-0abc',
      });

      const [createCall] = callsOf('CreateLoadBalancerCommand');
      expect(createCall[0].input.EnablePrefixForIpv6SourceNat).toBe('on');
      expect(createCall[0].input.IpamPools).toEqual({ Ipv4IpamPoolId: 'ipam-pool-0abc' });
    });

    it('applies EnforceSecurityGroupInboundRulesOnPrivateLinkTraffic via post-create SetSecurityGroups', async () => {
      await provider.create('MyNlb', LB_TYPE, {
        Name: 'my-nlb',
        Type: 'network',
        Subnets: ['subnet-111'],
        SecurityGroups: ['sg-123'],
        EnforceSecurityGroupInboundRulesOnPrivateLinkTraffic: 'on',
      });

      const [sgCall] = callsOf('SetSecurityGroupsCommand');
      expect(sgCall).toBeDefined();
      expect(sgCall[0].input).toEqual({
        LoadBalancerArn: LB_ARN,
        SecurityGroups: ['sg-123'],
        EnforceSecurityGroupInboundRulesOnPrivateLinkTraffic: 'on',
      });
    });

    it('does NOT call SetSecurityGroups when the enforce flag is absent', async () => {
      await provider.create('MyNlb', LB_TYPE, {
        Name: 'my-nlb',
        Type: 'network',
        Subnets: ['subnet-111'],
        SecurityGroups: ['sg-123'],
      });
      expect(callsOf('SetSecurityGroupsCommand')).toHaveLength(0);
    });

    it('applies MinimumLoadBalancerCapacity via post-create ModifyCapacityReservation', async () => {
      await provider.create('MyAlb', LB_TYPE, {
        Name: 'my-alb',
        Subnets: ['subnet-111'],
        MinimumLoadBalancerCapacity: { CapacityUnits: '100' },
      });

      const [capCall] = callsOf('ModifyCapacityReservationCommand');
      expect(capCall).toBeDefined();
      expect(capCall[0].input).toEqual({
        LoadBalancerArn: LB_ARN,
        MinimumLoadBalancerCapacity: { CapacityUnits: 100 },
      });
      // No stabilize flag → no DescribeCapacityReservation poll.
      expect(callsOf('DescribeCapacityReservationCommand')).toHaveLength(0);
    });

    it('waits for the reservation to provision when EnableCapacityReservationProvisionStabilize is true', async () => {
      const sleep = vi
        .spyOn(capacityReservationDelays, 'sleep')
        .mockResolvedValue(undefined);
      let describeCount = 0;
      mockSend.mockImplementation((cmd: { constructor: { name: string } }) => {
        switch (cmd.constructor.name) {
          case 'CreateLoadBalancerCommand':
            return Promise.resolve({ LoadBalancers: [{ LoadBalancerArn: LB_ARN }] });
          case 'DescribeCapacityReservationCommand':
            describeCount++;
            return Promise.resolve({
              CapacityReservationState: [
                { State: { Code: describeCount < 3 ? 'pending' : 'provisioned' } },
              ],
            });
          default:
            return Promise.resolve({});
        }
      });

      await provider.create('MyAlb', LB_TYPE, {
        Name: 'my-alb',
        Subnets: ['subnet-111'],
        MinimumLoadBalancerCapacity: { CapacityUnits: 100 },
        EnableCapacityReservationProvisionStabilize: true,
      });

      expect(describeCount).toBe(3);
      expect(sleep).toHaveBeenCalledTimes(2);
    });

    it('skips the stabilize poll under CDKD_NO_WAIT=true', async () => {
      process.env['CDKD_NO_WAIT'] = 'true';
      try {
        await provider.create('MyAlb', LB_TYPE, {
          Name: 'my-alb',
          Subnets: ['subnet-111'],
          MinimumLoadBalancerCapacity: { CapacityUnits: 100 },
          EnableCapacityReservationProvisionStabilize: true,
        });
      } finally {
        delete process.env['CDKD_NO_WAIT'];
      }
      // ModifyCapacityReservation still fires; only the poll is skipped.
      expect(callsOf('ModifyCapacityReservationCommand')).toHaveLength(1);
      expect(callsOf('DescribeCapacityReservationCommand')).toHaveLength(0);
    });

    it('warns and continues when the reservation never provisions within the bound', async () => {
      const sleep = vi
        .spyOn(capacityReservationDelays, 'sleep')
        .mockResolvedValue(undefined);
      mockSend.mockImplementation((cmd: { constructor: { name: string } }) => {
        switch (cmd.constructor.name) {
          case 'CreateLoadBalancerCommand':
            return Promise.resolve({ LoadBalancers: [{ LoadBalancerArn: LB_ARN }] });
          case 'DescribeCapacityReservationCommand':
            return Promise.resolve({
              CapacityReservationState: [{ State: { Code: 'pending' } }],
            });
          default:
            return Promise.resolve({});
        }
      });

      // Timeout is deliberately NOT a failure — the reservation keeps
      // provisioning asynchronously and ModifyCapacityReservation succeeded.
      await expect(
        provider.create('MyAlb', LB_TYPE, {
          Name: 'my-alb',
          Subnets: ['subnet-111'],
          MinimumLoadBalancerCapacity: { CapacityUnits: 100 },
          EnableCapacityReservationProvisionStabilize: true,
        })
      ).resolves.toMatchObject({ physicalId: LB_ARN });
      expect(callsOf('DescribeCapacityReservationCommand')).toHaveLength(40);
      expect(sleep).toHaveBeenCalledTimes(40);
      // No partial-create cleanup on a timeout.
      expect(callsOf('DeleteLoadBalancerCommand')).toHaveLength(0);
    });

    it('treats a transient DescribeCapacityReservation error as still-pending, not a failure', async () => {
      const sleep = vi
        .spyOn(capacityReservationDelays, 'sleep')
        .mockResolvedValue(undefined);
      let describeCount = 0;
      mockSend.mockImplementation((cmd: { constructor: { name: string } }) => {
        switch (cmd.constructor.name) {
          case 'CreateLoadBalancerCommand':
            return Promise.resolve({ LoadBalancers: [{ LoadBalancerArn: LB_ARN }] });
          case 'DescribeCapacityReservationCommand':
            describeCount++;
            if (describeCount === 1) return Promise.reject(new Error('Rate exceeded'));
            return Promise.resolve({
              CapacityReservationState: [{ State: { Code: 'provisioned' } }],
            });
          default:
            return Promise.resolve({});
        }
      });

      // A throttle mid-poll must NOT escape into the partial-create cleanup
      // (which would delete a healthy LB) — it counts as still-pending.
      await expect(
        provider.create('MyAlb', LB_TYPE, {
          Name: 'my-alb',
          Subnets: ['subnet-111'],
          MinimumLoadBalancerCapacity: { CapacityUnits: 100 },
          EnableCapacityReservationProvisionStabilize: true,
        })
      ).resolves.toMatchObject({ physicalId: LB_ARN });
      expect(describeCount).toBe(2);
      expect(sleep).toHaveBeenCalledTimes(1);
      expect(callsOf('DeleteLoadBalancerCommand')).toHaveLength(0);
    });

    it('honors the raw-YAML string spelling "true" of the stabilize flag', async () => {
      vi.spyOn(capacityReservationDelays, 'sleep').mockResolvedValue(undefined);
      await provider.create('MyAlb', LB_TYPE, {
        Name: 'my-alb',
        Subnets: ['subnet-111'],
        MinimumLoadBalancerCapacity: { CapacityUnits: 100 },
        EnableCapacityReservationProvisionStabilize: 'true',
      });
      expect(callsOf('DescribeCapacityReservationCommand').length).toBeGreaterThan(0);
    });

    it('treats an empty zonal state list as provisioned', async () => {
      const sleep = vi
        .spyOn(capacityReservationDelays, 'sleep')
        .mockResolvedValue(undefined);
      mockSend.mockImplementation((cmd: { constructor: { name: string } }) => {
        switch (cmd.constructor.name) {
          case 'CreateLoadBalancerCommand':
            return Promise.resolve({ LoadBalancers: [{ LoadBalancerArn: LB_ARN }] });
          case 'DescribeCapacityReservationCommand':
            return Promise.resolve({});
          default:
            return Promise.resolve({});
        }
      });

      await provider.create('MyAlb', LB_TYPE, {
        Name: 'my-alb',
        Subnets: ['subnet-111'],
        MinimumLoadBalancerCapacity: { CapacityUnits: 100 },
        EnableCapacityReservationProvisionStabilize: true,
      });
      expect(callsOf('DescribeCapacityReservationCommand')).toHaveLength(1);
      expect(sleep).not.toHaveBeenCalled();
    });

    it('throws and cleans up the LB when a zonal capacity reservation reports failed', async () => {
      mockSend.mockImplementation((cmd: { constructor: { name: string } }) => {
        switch (cmd.constructor.name) {
          case 'CreateLoadBalancerCommand':
            return Promise.resolve({ LoadBalancers: [{ LoadBalancerArn: LB_ARN }] });
          case 'DescribeCapacityReservationCommand':
            return Promise.resolve({
              CapacityReservationState: [
                { State: { Code: 'failed', Reason: 'InsufficientCapacity' }, AvailabilityZone: 'us-east-1a' },
              ],
            });
          default:
            return Promise.resolve({});
        }
      });

      await expect(
        provider.create('MyAlb', LB_TYPE, {
          Name: 'my-alb',
          Subnets: ['subnet-111'],
          MinimumLoadBalancerCapacity: { CapacityUnits: 100 },
          EnableCapacityReservationProvisionStabilize: true,
        })
      ).rejects.toThrow(/failed in us-east-1a\. Re-run with --verbose/);

      // Best-effort partial-create cleanup fired.
      expect(callsOf('DeleteLoadBalancerCommand')).toHaveLength(1);
    });
  });

  // ─── LoadBalancer update ────────────────────────────────────────────

  describe('LoadBalancer update', () => {
    it('re-issues SetSubnets with EnablePrefixForIpv6SourceNat when only the flag changed', async () => {
      await provider.update(
        'MyNlb',
        LB_ARN,
        LB_TYPE,
        { Subnets: ['subnet-111'], EnablePrefixForIpv6SourceNat: 'on' },
        { Subnets: ['subnet-111'], EnablePrefixForIpv6SourceNat: 'off' }
      );

      const [subnetCall] = callsOf('SetSubnetsCommand');
      expect(subnetCall).toBeDefined();
      expect(subnetCall[0].input).toEqual({
        LoadBalancerArn: LB_ARN,
        Subnets: ['subnet-111'],
        EnablePrefixForIpv6SourceNat: 'on',
      });
    });

    it('re-issues SetSecurityGroups with the enforce flag when only the flag changed', async () => {
      await provider.update(
        'MyNlb',
        LB_ARN,
        LB_TYPE,
        {
          SecurityGroups: ['sg-123'],
          EnforceSecurityGroupInboundRulesOnPrivateLinkTraffic: 'on',
        },
        {
          SecurityGroups: ['sg-123'],
          EnforceSecurityGroupInboundRulesOnPrivateLinkTraffic: 'off',
        }
      );

      const [sgCall] = callsOf('SetSecurityGroupsCommand');
      expect(sgCall).toBeDefined();
      expect(sgCall[0].input).toEqual({
        LoadBalancerArn: LB_ARN,
        SecurityGroups: ['sg-123'],
        EnforceSecurityGroupInboundRulesOnPrivateLinkTraffic: 'on',
      });
    });

    // Issue #1619: the flag is REMOVED in the same deploy that changes
    // Subnets / SecurityGroups, so the Set* call is issued WITHOUT the member.
    // A/B-verified against real AWS (us-east-1, 2026-08-12): omission RETAINS
    // the live value, so omitting is correct and re-sending is unnecessary.
    it('omits EnablePrefixForIpv6SourceNat when the flag is removed alongside a Subnets change', async () => {
      await provider.update(
        'MyNlb',
        LB_ARN,
        LB_TYPE,
        { Subnets: ['subnet-111', 'subnet-222'] },
        { Subnets: ['subnet-111'], EnablePrefixForIpv6SourceNat: 'on' }
      );

      const [subnetCall] = callsOf('SetSubnetsCommand');
      expect(subnetCall).toBeDefined();
      expect(subnetCall[0].input).toEqual({
        LoadBalancerArn: LB_ARN,
        Subnets: ['subnet-111', 'subnet-222'],
      });
      expect(subnetCall[0].input).not.toHaveProperty('EnablePrefixForIpv6SourceNat');
    });

    it('omits the enforce flag when it is removed alongside a SecurityGroups change', async () => {
      await provider.update(
        'MyNlb',
        LB_ARN,
        LB_TYPE,
        { SecurityGroups: ['sg-123', 'sg-456'] },
        {
          SecurityGroups: ['sg-123'],
          EnforceSecurityGroupInboundRulesOnPrivateLinkTraffic: 'off',
        }
      );

      const [sgCall] = callsOf('SetSecurityGroupsCommand');
      expect(sgCall).toBeDefined();
      expect(sgCall[0].input).toEqual({
        LoadBalancerArn: LB_ARN,
        SecurityGroups: ['sg-123', 'sg-456'],
      });
      expect(sgCall[0].input).not.toHaveProperty(
        'EnforceSecurityGroupInboundRulesOnPrivateLinkTraffic'
      );
    });

    // The member is spread on `new… !== undefined`, NOT on `…Changed`: an
    // UNCHANGED flag must still ride along when the companion property changes,
    // because SetSubnets / SetSecurityGroups are full-replace calls. Without
    // these two rows, mutating the spread gate to `ipv6SourceNatChanged` /
    // `enforceChanged` passes the whole suite — every other row either changes
    // the flag, removes it, or fires no call at all.
    it('still sends EnablePrefixForIpv6SourceNat when only Subnets changed', async () => {
      await provider.update(
        'MyNlb',
        LB_ARN,
        LB_TYPE,
        { Subnets: ['subnet-111', 'subnet-222'], EnablePrefixForIpv6SourceNat: 'on' },
        { Subnets: ['subnet-111'], EnablePrefixForIpv6SourceNat: 'on' }
      );

      const [subnetCall] = callsOf('SetSubnetsCommand');
      expect(subnetCall).toBeDefined();
      expect(subnetCall[0].input).toEqual({
        LoadBalancerArn: LB_ARN,
        Subnets: ['subnet-111', 'subnet-222'],
        EnablePrefixForIpv6SourceNat: 'on',
      });
    });

    it('still sends the enforce flag when only SecurityGroups changed', async () => {
      await provider.update(
        'MyNlb',
        LB_ARN,
        LB_TYPE,
        {
          SecurityGroups: ['sg-123', 'sg-456'],
          EnforceSecurityGroupInboundRulesOnPrivateLinkTraffic: 'off',
        },
        {
          SecurityGroups: ['sg-123'],
          EnforceSecurityGroupInboundRulesOnPrivateLinkTraffic: 'off',
        }
      );

      const [sgCall] = callsOf('SetSecurityGroupsCommand');
      expect(sgCall).toBeDefined();
      expect(sgCall[0].input).toEqual({
        LoadBalancerArn: LB_ARN,
        SecurityGroups: ['sg-123', 'sg-456'],
        EnforceSecurityGroupInboundRulesOnPrivateLinkTraffic: 'off',
      });
    });

    // SubnetMappings wins over Subnets when both are present, so the removal
    // arm has two shapes. The integ fixture exercises the mappings one; this
    // pins it at unit level so both send-side shapes are covered.
    it('omits EnablePrefixForIpv6SourceNat on the SubnetMappings arm too', async () => {
      await provider.update(
        'MyNlb',
        LB_ARN,
        LB_TYPE,
        { SubnetMappings: [{ SubnetId: 'subnet-111' }, { SubnetId: 'subnet-222' }] },
        {
          SubnetMappings: [{ SubnetId: 'subnet-111', SourceNatIpv6Prefix: 'auto_assigned' }],
          EnablePrefixForIpv6SourceNat: 'on',
        }
      );

      const [subnetCall] = callsOf('SetSubnetsCommand');
      expect(subnetCall).toBeDefined();
      expect(subnetCall[0].input).toEqual({
        LoadBalancerArn: LB_ARN,
        SubnetMappings: [{ SubnetId: 'subnet-111' }, { SubnetId: 'subnet-222' }],
      });
      expect(subnetCall[0].input).not.toHaveProperty('EnablePrefixForIpv6SourceNat');
    });

    // go-to-k/cdkd#6756: the drift readback carries a declared SubnetMappings
    // beside Subnets, so a `drift --revert` of a Subnets change alone holds the
    // LIVE mappings on both sides; sending them would put the out-of-band
    // subnet back. Subnets goes out then; changed mappings still win.
    it('sends Subnets when only Subnets changed, even beside unchanged SubnetMappings', async () => {
      const live = [{ SubnetId: 'subnet-111' }, { SubnetId: 'subnet-222' }, { SubnetId: 'subnet-333' }];
      await provider.update(
        'MyNlb',
        LB_ARN,
        LB_TYPE,
        { Subnets: ['subnet-111', 'subnet-222'], SubnetMappings: live },
        { Subnets: ['subnet-111', 'subnet-222', 'subnet-333'], SubnetMappings: live }
      );
      const [subnetCall] = callsOf('SetSubnetsCommand');
      expect(subnetCall[0].input).toEqual({
        LoadBalancerArn: LB_ARN,
        Subnets: ['subnet-111', 'subnet-222'],
      });

      vi.clearAllMocks();
      await provider.update(
        'MyNlb',
        LB_ARN,
        LB_TYPE,
        { Subnets: ['subnet-111', 'subnet-222'], SubnetMappings: live.slice(0, 2) },
        { Subnets: ['subnet-111', 'subnet-222', 'subnet-333'], SubnetMappings: live }
      );
      const [mappingsCall] = callsOf('SetSubnetsCommand');
      expect(mappingsCall[0].input).toEqual({
        LoadBalancerArn: LB_ARN,
        SubnetMappings: live.slice(0, 2),
      });

      // Both changed: the mappings carry what Subnets cannot, so they win.
      vi.clearAllMocks();
      await provider.update(
        'MyNlb',
        LB_ARN,
        LB_TYPE,
        { Subnets: ['subnet-111'], SubnetMappings: live.slice(0, 1) },
        { Subnets: ['subnet-111', 'subnet-222'], SubnetMappings: live.slice(0, 2) }
      );
      const [bothCall] = callsOf('SetSubnetsCommand');
      expect(bothCall[0].input).toEqual({
        LoadBalancerArn: LB_ARN,
        SubnetMappings: live.slice(0, 1),
      });
    });

    it('sets the IPAM pool via ModifyIpPools and removes it via RemoveIpamPools', async () => {
      await provider.update('MyAlb', LB_ARN, LB_TYPE, { Ipv4IpamPoolId: 'ipam-pool-0abc' }, {});
      let [ipamCall] = callsOf('ModifyIpPoolsCommand');
      expect(ipamCall[0].input).toEqual({
        LoadBalancerArn: LB_ARN,
        IpamPools: { Ipv4IpamPoolId: 'ipam-pool-0abc' },
      });

      vi.clearAllMocks();
      await provider.update('MyAlb', LB_ARN, LB_TYPE, {}, { Ipv4IpamPoolId: 'ipam-pool-0abc' });
      [ipamCall] = callsOf('ModifyIpPoolsCommand');
      expect(ipamCall[0].input).toEqual({
        LoadBalancerArn: LB_ARN,
        RemoveIpamPools: ['ipv4'],
      });
    });

    it('sets capacity via ModifyCapacityReservation and resets it on removal', async () => {
      await provider.update(
        'MyAlb',
        LB_ARN,
        LB_TYPE,
        { MinimumLoadBalancerCapacity: { CapacityUnits: 200 } },
        { MinimumLoadBalancerCapacity: { CapacityUnits: 100 } }
      );
      let [capCall] = callsOf('ModifyCapacityReservationCommand');
      expect(capCall[0].input).toEqual({
        LoadBalancerArn: LB_ARN,
        MinimumLoadBalancerCapacity: { CapacityUnits: 200 },
      });

      vi.clearAllMocks();
      await provider.update(
        'MyAlb',
        LB_ARN,
        LB_TYPE,
        {},
        { MinimumLoadBalancerCapacity: { CapacityUnits: 200 } }
      );
      [capCall] = callsOf('ModifyCapacityReservationCommand');
      expect(capCall[0].input).toEqual({
        LoadBalancerArn: LB_ARN,
        ResetCapacityReservation: true,
      });
    });

    it('runs the stabilize poll on the update path when capacity changes with the flag set', async () => {
      vi.spyOn(capacityReservationDelays, 'sleep').mockResolvedValue(undefined);
      await provider.update(
        'MyAlb',
        LB_ARN,
        LB_TYPE,
        {
          MinimumLoadBalancerCapacity: { CapacityUnits: 200 },
          EnableCapacityReservationProvisionStabilize: true,
        },
        { MinimumLoadBalancerCapacity: { CapacityUnits: 100 } }
      );
      expect(callsOf('ModifyCapacityReservationCommand')).toHaveLength(1);
      expect(callsOf('DescribeCapacityReservationCommand').length).toBeGreaterThan(0);
    });

    // Issue #1160: a key REMOVED from LoadBalancerAttributes keeps its live
    // value, because a CloudFormation update leaves it in place too (CFn A/B
    // us-east-1 2026-10-17). cdkd used to reset it (a documented default for a
    // boolean / enum key, '' for any other, issue #1609 item 1), so each row
    // below sent a ModifyLoadBalancerAttributes call before this change.
    it.each([
      ['a BOOLEAN key', 'deletion_protection.enabled', 'true'],
      ['a TRUE-defaulted key', 'routing.http2.enabled', 'false'],
      ['an ENUM key', 'routing.http.desync_mitigation_mode', 'strictest'],
      ['a NUMERIC key', 'idle_timeout.timeout_seconds', '180'],
      ['a load-balancer-dependent key', 'ipv6.deny_all_igw_traffic', 'true'],
      ['a key named __proto__', '__proto__', 'x'],
    ])('leaves a removed LoadBalancerAttribute (%s) at its live value', async (_l, key, value) => {
      await provider.update(
        'MyLb',
        LB_ARN,
        LB_TYPE,
        {},
        { LoadBalancerAttributes: [{ Key: key, Value: value }] }
      );
      expect(callsOf('ModifyLoadBalancerAttributesCommand')).toHaveLength(0);
    });

    it('sends a changed LoadBalancerAttribute and none of the keys removed beside it', async () => {
      await provider.update(
        'MyLb',
        LB_ARN,
        LB_TYPE,
        { LoadBalancerAttributes: [{ Key: 'idle_timeout.timeout_seconds', Value: '120' }] },
        {
          LoadBalancerAttributes: [
            { Key: 'idle_timeout.timeout_seconds', Value: '60' },
            { Key: 'routing.http.drop_invalid_header_fields.enabled', Value: 'true' },
          ],
        }
      );

      const [call] = callsOf('ModifyLoadBalancerAttributesCommand');
      expect(call[0].input.Attributes).toEqual([
        { Key: 'idle_timeout.timeout_seconds', Value: '120' },
      ]);
    });

    it('does NOT mass-reset when the previous side is a full readCurrentState snapshot (drift --revert)', async () => {
      // `cdkd drift --revert` calls update(..., newProperties,
      // outcome.awsProperties) — the previous side is the FULL AWS snapshot,
      // not a template. Against a state record with no observedProperties the
      // desired side is the template's one key, so every untemplated key looks
      // REMOVED. Writing any reset there would silently change deletion
      // protection / logs / HTTP/2 / WAF fail-open on a live LB.
      await provider.update('MyLb', LB_ARN, LB_TYPE, {
        LoadBalancerAttributes: [{ Key: 'idle_timeout.timeout_seconds', Value: '120' }],
      }, {
        LoadBalancerAttributes: [
          { Key: 'idle_timeout.timeout_seconds', Value: '60' },
          // Everything below is AWS-reported and sitting at its default —
          // i.e. exactly what an untemplated key looks like.
          { Key: 'deletion_protection.enabled', Value: 'false' },
          { Key: 'access_logs.s3.enabled', Value: 'false' },
          { Key: 'connection_logs.s3.enabled', Value: 'false' },
          { Key: 'routing.http2.enabled', Value: 'true' },
          { Key: 'waf.fail_open.enabled', Value: 'false' },
          { Key: 'zonal_shift.config.enabled', Value: 'false' },
          { Key: 'routing.http.desync_mitigation_mode', Value: 'defensive' },
          { Key: 'routing.http.xff_header_processing.mode', Value: 'append' },
        ],
      });

      // ONLY the genuinely changed key is submitted. No default is written
      // back for any of the eight untemplated keys.
      const [call] = callsOf('ModifyLoadBalancerAttributesCommand');
      expect(call[0].input.Attributes).toEqual([
        { Key: 'idle_timeout.timeout_seconds', Value: '120' },
      ]);
    });

    it('skips ModifyLoadBalancerAttributes when the attribute set is unchanged', async () => {
      await provider.update(
        'MyLb',
        LB_ARN,
        LB_TYPE,
        { LoadBalancerAttributes: [{ Key: 'routing.http2.enabled', Value: 'false' }] },
        { LoadBalancerAttributes: [{ Key: 'routing.http2.enabled', Value: 'false' }] }
      );
      expect(callsOf('ModifyLoadBalancerAttributesCommand')).toHaveLength(0);
    });

    it('retains a REMOVED flag: no SetSubnets / SetSecurityGroups call fires', async () => {
      // Pin the no-op polarity of the retain-on-removal decision (the
      // documented design in the provider comments): flag present before,
      // absent now, everything else unchanged → no Set* call at all.
      await provider.update(
        'MyNlb',
        LB_ARN,
        LB_TYPE,
        { Subnets: ['subnet-111'], SecurityGroups: ['sg-123'] },
        {
          Subnets: ['subnet-111'],
          SecurityGroups: ['sg-123'],
          EnablePrefixForIpv6SourceNat: 'on',
          EnforceSecurityGroupInboundRulesOnPrivateLinkTraffic: 'on',
        }
      );
      expect(callsOf('SetSubnetsCommand')).toHaveLength(0);
      expect(callsOf('SetSecurityGroupsCommand')).toHaveLength(0);
    });

    it('does not touch capacity or IPAM APIs when those properties are unchanged', async () => {
      await provider.update(
        'MyAlb',
        LB_ARN,
        LB_TYPE,
        { MinimumLoadBalancerCapacity: { CapacityUnits: 100 }, Ipv4IpamPoolId: 'ipam-pool-0abc' },
        { MinimumLoadBalancerCapacity: { CapacityUnits: 100 }, Ipv4IpamPoolId: 'ipam-pool-0abc' }
      );
      expect(callsOf('ModifyCapacityReservationCommand')).toHaveLength(0);
      expect(callsOf('ModifyIpPoolsCommand')).toHaveLength(0);
    });

    it('does not reject the update as unsupported when only the new properties changed', async () => {
      // Pin the polarity: these keys are handled now, so no
      // ResourceUpdateNotSupportedError fires (pre-fix they were unknown keys
      // ONLY because the whole property was silently dropped upstream).
      await expect(
        provider.update(
          'MyAlb',
          LB_ARN,
          LB_TYPE,
          { EnableCapacityReservationProvisionStabilize: true },
          { EnableCapacityReservationProvisionStabilize: false }
        )
      ).resolves.toEqual({ physicalId: LB_ARN, wasReplaced: false });
    });
  });

  // ─── TargetGroup create ─────────────────────────────────────────────

  describe('TargetGroup create', () => {
    it('forwards IpAddressType and TargetControlPort on CreateTargetGroup', async () => {
      await provider.create('MyTg', TG_TYPE, {
        Name: 'my-tg',
        Protocol: 'TCP',
        Port: 80,
        VpcId: 'vpc-123',
        TargetType: 'ip',
        IpAddressType: 'ipv6',
        TargetControlPort: '8443',
      });

      const [createCall] = callsOf('CreateTargetGroupCommand');
      expect(createCall[0].input.IpAddressType).toBe('ipv6');
      expect(createCall[0].input.TargetControlPort).toBe(8443);
    });

    // #8540: the refresh added QuicCidEncryptionEnabled (create-only); the
    // provider dropped it, so a QUIC target group came up unencrypted.
    it.each([
      [true, true],
      ['true', true],
      ['False', false],
    ])('forwards QuicCidEncryptionEnabled %j as %j on CreateTargetGroup', async (value, sent) => {
      await provider.create('MyTg', TG_TYPE, {
        Name: 'my-tg',
        Protocol: 'QUIC',
        Port: 443,
        VpcId: 'vpc-123',
        TargetType: 'ip',
        QuicCidEncryptionEnabled: value,
      });

      const [createCall] = callsOf('CreateTargetGroupCommand');
      expect(createCall[0].input.QuicCidEncryptionEnabled).toBe(sent);
    });

    it('omits QuicCidEncryptionEnabled when the template does not declare it', async () => {
      await provider.create('MyTg', TG_TYPE, { Name: 'my-tg', Protocol: 'TCP', Port: 80, VpcId: 'vpc-123' });
      const [createCall] = callsOf('CreateTargetGroupCommand');
      expect('QuicCidEncryptionEnabled' in createCall[0].input && createCall[0].input.QuicCidEncryptionEnabled !== undefined).toBe(false);
    });

    it('refuses a QuicCidEncryptionEnabled that is not a boolean before any call', async () => {
      await expect(
        provider.create('MyTg', TG_TYPE, {
          Name: 'my-tg',
          Protocol: 'QUIC',
          Port: 443,
          VpcId: 'vpc-123',
          QuicCidEncryptionEnabled: 'yes',
        })
      ).rejects.toThrow('QuicCidEncryptionEnabled of TargetGroup MyTg must be a boolean');
      expect(callsOf('CreateTargetGroupCommand')).toHaveLength(0);
    });

    it('applies TargetGroupAttributes and registers Targets post-create', async () => {
      await provider.create('MyTg', TG_TYPE, {
        Name: 'my-tg',
        Protocol: 'HTTP',
        Port: 80,
        VpcId: 'vpc-123',
        TargetType: 'ip',
        TargetGroupAttributes: [{ Key: 'deregistration_delay.timeout_seconds', Value: '45' }],
        Targets: [{ Id: '10.0.0.10', Port: '8080' }, { Id: '10.0.0.11' }],
      });

      const [attrCall] = callsOf('ModifyTargetGroupAttributesCommand');
      expect(attrCall[0].input).toEqual({
        TargetGroupArn: TG_ARN,
        Attributes: [{ Key: 'deregistration_delay.timeout_seconds', Value: '45' }],
      });

      const [regCall] = callsOf('RegisterTargetsCommand');
      expect(regCall[0].input).toEqual({
        TargetGroupArn: TG_ARN,
        Targets: [{ Id: '10.0.0.10', Port: 8080 }, { Id: '10.0.0.11' }],
      });
    });

    it('best-effort deletes the TG and rethrows when post-create wiring fails', async () => {
      mockSend.mockImplementation((cmd: { constructor: { name: string } }) => {
        switch (cmd.constructor.name) {
          case 'CreateTargetGroupCommand':
            return Promise.resolve({ TargetGroups: [{ TargetGroupArn: TG_ARN }] });
          case 'RegisterTargetsCommand':
            return Promise.reject(new Error('Invalid target'));
          default:
            return Promise.resolve({});
        }
      });

      await expect(
        provider.create('MyTg', TG_TYPE, {
          Name: 'my-tg',
          Protocol: 'HTTP',
          Port: 80,
          VpcId: 'vpc-123',
          TargetType: 'ip',
          Targets: [{ Id: '10.0.0.10' }],
        })
      ).rejects.toThrow('Invalid target');

      expect(callsOf('DeleteTargetGroupCommand')).toHaveLength(1);
    });
  });

  // ─── TargetGroup update ─────────────────────────────────────────────

  describe('TargetGroup update', () => {
    it('rejects a TargetControlPort change with ResourceUpdateNotSupportedError', async () => {
      await expect(
        provider.update('MyTg', TG_ARN, TG_TYPE, { TargetControlPort: 9000 }, { TargetControlPort: 8443 })
      ).rejects.toThrow(ResourceUpdateNotSupportedError);
      expect(callsOf('ModifyTargetGroupCommand')).toHaveLength(0);
    });

    it('rejects an IpAddressType change with ResourceUpdateNotSupportedError', async () => {
      await expect(
        provider.update('MyTg', TG_ARN, TG_TYPE, { IpAddressType: 'ipv6' }, { IpAddressType: 'ipv4' })
      ).rejects.toThrow(ResourceUpdateNotSupportedError);
    });

    it.each([
      ['enabled', { QuicCidEncryptionEnabled: true }, {}],
      ['disabled', { QuicCidEncryptionEnabled: false }, { QuicCidEncryptionEnabled: true }],
      ['removed', {}, { QuicCidEncryptionEnabled: true }],
    ])('rejects QuicCidEncryptionEnabled %s with ResourceUpdateNotSupportedError', async (_, next, prev) => {
      await expect(provider.update('MyTg', TG_ARN, TG_TYPE, next, prev)).rejects.toThrow(
        ResourceUpdateNotSupportedError
      );
      expect(callsOf('ModifyTargetGroupCommand')).toHaveLength(0);
    });

    it.each([
      ['a quoting difference', { QuicCidEncryptionEnabled: 'true' }, { QuicCidEncryptionEnabled: true }],
      ['an explicit default', { QuicCidEncryptionEnabled: false }, {}],
    ])('does not treat %s of QuicCidEncryptionEnabled as a change', async (_, next, prev) => {
      const result = await provider.update('MyTg', TG_ARN, TG_TYPE, next, prev);
      expect(result.wasReplaced).toBe(false);
    });

    it('does not read a drift --revert readback, which never carries write-only QuicCidEncryptionEnabled, as a change', async () => {
      const result = await provider.update(
        'MyTg',
        TG_ARN,
        TG_TYPE,
        { HealthCheckPath: '/new' },
        { QuicCidEncryptionEnabled: true, HealthCheckPath: '/old' },
        { desiredFromAwsReadback: true }
      );
      expect(result.wasReplaced).toBe(false);
    });

    it('does not treat a TargetControlPort quoting difference ("8443" vs 8443) as a change', async () => {
      const result = await provider.update(
        'MyTg',
        TG_ARN,
        TG_TYPE,
        { TargetControlPort: '8443' },
        { TargetControlPort: 8443 }
      );
      expect(result.wasReplaced).toBe(false);
    });

    it('accepts an update where the immutable keys are unchanged', async () => {
      const result = await provider.update(
        'MyTg',
        TG_ARN,
        TG_TYPE,
        { IpAddressType: 'ipv4', TargetControlPort: 8443, HealthCheckPath: '/new' },
        { IpAddressType: 'ipv4', TargetControlPort: 8443, HealthCheckPath: '/old' }
      );
      expect(result.wasReplaced).toBe(false);
      expect(callsOf('ModifyTargetGroupCommand')).toHaveLength(1);
    });

    // Issue #1160: a removed TargetGroupAttributes key keeps its live value,
    // as a CloudFormation update leaves it (CFn A/B us-east-1 2026-10-17).
    // cdkd used to send its documented default.
    it('diffs TargetGroupAttributes: a changed value is sent, a removed key keeps its live value', async () => {
      await provider.update(
        'MyTg',
        TG_ARN,
        TG_TYPE,
        { TargetGroupAttributes: [{ Key: 'deregistration_delay.timeout_seconds', Value: '60' }] },
        {
          TargetGroupAttributes: [
            { Key: 'deregistration_delay.timeout_seconds', Value: '45' },
            { Key: 'stickiness.enabled', Value: 'true' },
          ],
        }
      );

      const [attrCall] = callsOf('ModifyTargetGroupAttributesCommand');
      expect(attrCall[0].input.Attributes).toEqual([
        { Key: 'deregistration_delay.timeout_seconds', Value: '60' },
      ]);
    });

    it.each([
      ['an emptied list', { TargetGroupAttributes: [] }],
      ['a removed list', {}],
    ])('sends no ModifyTargetGroupAttributes for %s', async (_l, desired) => {
      await provider.update('MyTg', TG_ARN, TG_TYPE, desired, {
        TargetGroupAttributes: [
          { Key: 'preserve_client_ip.enabled', Value: 'false' },
          { Key: 'deregistration_delay.timeout_seconds', Value: '45' },
        ],
      });

      expect(callsOf('ModifyTargetGroupAttributesCommand')).toHaveLength(0);
    });

    it('skips ModifyTargetGroupAttributes when nothing changed', async () => {
      await provider.update(
        'MyTg',
        TG_ARN,
        TG_TYPE,
        { TargetGroupAttributes: [{ Key: 'stickiness.enabled', Value: 'true' }] },
        { TargetGroupAttributes: [{ Key: 'stickiness.enabled', Value: 'true' }] }
      );
      expect(callsOf('ModifyTargetGroupAttributesCommand')).toHaveLength(0);
    });

    it('registers added / changed targets and deregisters removed ones', async () => {
      await provider.update(
        'MyTg',
        TG_ARN,
        TG_TYPE,
        { Targets: [{ Id: '10.0.0.10', Port: 9090 }, { Id: '10.0.0.12' }] },
        { Targets: [{ Id: '10.0.0.10', Port: 8080 }, { Id: '10.0.0.11' }] }
      );

      const [regCall] = callsOf('RegisterTargetsCommand');
      expect(regCall[0].input.Targets).toEqual([
        { Id: '10.0.0.10', Port: 9090 },
        { Id: '10.0.0.12' },
      ]);
      const [deregCall] = callsOf('DeregisterTargetsCommand');
      expect(deregCall[0].input.Targets).toEqual([
        { Id: '10.0.0.10', Port: 8080 },
        { Id: '10.0.0.11' },
      ]);
    });

    it('registers BEFORE it deregisters so a re-spelled target never has zero registrations', async () => {
      // Issue #1609 item 3. The payloads above are asserted but the ORDER was
      // only a code comment — and the order IS the behavior: a target whose
      // Port changed is the same backend under two spellings, so deregistering
      // first would open a window with nothing registered. Pin the sequence,
      // not just the contents.
      await provider.update(
        'MyTg',
        TG_ARN,
        TG_TYPE,
        { Targets: [{ Id: '10.0.0.10', Port: 9090 }] },
        { Targets: [{ Id: '10.0.0.10', Port: 8080 }] }
      );

      const order = mockSend.mock.calls
        .map((c) => c[0].constructor.name)
        .filter((n) => n === 'RegisterTargetsCommand' || n === 'DeregisterTargetsCommand');
      expect(order).toEqual(['RegisterTargetsCommand', 'DeregisterTargetsCommand']);
    });

    it('deregisters every target when Targets is removed entirely', async () => {
      await provider.update(
        'MyTg',
        TG_ARN,
        TG_TYPE,
        {},
        { Targets: [{ Id: '10.0.0.10', Port: 8080 }, { Id: '10.0.0.11' }] }
      );
      expect(callsOf('RegisterTargetsCommand')).toHaveLength(0);
      const [deregCall] = callsOf('DeregisterTargetsCommand');
      expect(deregCall[0].input.Targets).toEqual([
        { Id: '10.0.0.10', Port: 8080 },
        { Id: '10.0.0.11' },
      ]);
    });

    it.each([
      ['a null entry', [null, { Id: '10.0.0.5' }]],
      ['an entry with no Id', [{ Port: 80 }, { Id: '10.0.0.5' }]],
      ['an empty Id', [{ Id: '' }, { Id: '10.0.0.5' }]],
      ['a numeric Id', [{ Id: 42 }, { Id: '10.0.0.5' }]],
    ])('refuses a desired Targets holding %s instead of dropping it (#3989)', async (_l, targets) => {
      await expect(
        provider.update('MyTg', TG_ARN, TG_TYPE, { Targets: targets }, { Targets: [{ Id: '10.0.0.5' }] })
      ).rejects.toThrow(/desired Targets of TargetGroup MyTg is not a list of targets/);
      expect(mockSend).not.toHaveBeenCalled();
    });

    it('does not call Register/DeregisterTargets when the target set is unchanged', async () => {
      await provider.update(
        'MyTg',
        TG_ARN,
        TG_TYPE,
        { Targets: [{ Id: '10.0.0.10', Port: 8080 }] },
        { Targets: [{ Id: '10.0.0.10', Port: 8080 }] }
      );
      expect(callsOf('RegisterTargetsCommand')).toHaveLength(0);
      expect(callsOf('DeregisterTargetsCommand')).toHaveLength(0);
    });
  });

  // ─── Listener update (issue #1609 item 1) ───────────────────────────

  describe('Listener update', () => {
    const LISTENER_TYPE = 'AWS::ElasticLoadBalancingV2::Listener';
    const LISTENER_ARN =
      'arn:aws:elasticloadbalancing:us-east-1:123456789012:listener/app/my-alb/abc/def';

    // Issue #1160: a removed ListenerAttributes key keeps its live value, as a
    // CloudFormation update leaves it (CFn A/B us-east-1 2026-10-17). cdkd used
    // to reset it (a documented default for a boolean key, '' for any other,
    // issue #1609 item 1), so each row sent ModifyListenerAttributes before.
    it.each([
      ['a BOOLEAN key', 'routing.http.response.server.enabled', 'false'],
      [
        'a free-form key',
        'routing.http.response.strict_transport_security.header_value',
        'max-age=31536000',
      ],
    ])('leaves a removed ListenerAttribute (%s) at its live value', async (_l, key, value) => {
      await provider.update(
        'MyListener',
        LISTENER_ARN,
        LISTENER_TYPE,
        { LoadBalancerArn: LB_ARN, DefaultActions: [], Port: 80, Protocol: 'HTTP' },
        {
          LoadBalancerArn: LB_ARN,
          DefaultActions: [],
          Port: 80,
          Protocol: 'HTTP',
          ListenerAttributes: [{ Key: key, Value: value }],
        }
      );

      expect(callsOf('ModifyListenerAttributesCommand')).toHaveLength(0);
    });

    it('sends a changed ListenerAttribute and none of the keys removed beside it', async () => {
      await provider.update(
        'MyListener',
        LISTENER_ARN,
        LISTENER_TYPE,
        {
          LoadBalancerArn: LB_ARN,
          DefaultActions: [],
          Port: 80,
          Protocol: 'HTTP',
          ListenerAttributes: [{ Key: 'routing.http.response.server.enabled', Value: 'true' }],
        },
        {
          LoadBalancerArn: LB_ARN,
          DefaultActions: [],
          Port: 80,
          Protocol: 'HTTP',
          ListenerAttributes: [
            { Key: 'routing.http.response.server.enabled', Value: 'false' },
            { Key: 'routing.http.response.x_frame_options.header_value', Value: 'DENY' },
          ],
        }
      );

      const [call] = callsOf('ModifyListenerAttributesCommand');
      expect(call[0].input.Attributes).toEqual([
        { Key: 'routing.http.response.server.enabled', Value: 'true' },
      ]);
    });
  });

  // ─── readCurrentState ───────────────────────────────────────────────

  describe('readCurrentState', () => {
    it('reads the new LoadBalancer fields, flattening IpamPools and capacity', async () => {
      mockSend.mockImplementation((cmd: { constructor: { name: string } }) => {
        switch (cmd.constructor.name) {
          case 'DescribeLoadBalancersCommand':
            return Promise.resolve({
              LoadBalancers: [
                {
                  LoadBalancerArn: LB_ARN,
                  LoadBalancerName: 'my-nlb',
                  Type: 'network',
                  EnablePrefixForIpv6SourceNat: 'on',
                  EnforceSecurityGroupInboundRulesOnPrivateLinkTraffic: 'on',
                  IpamPools: { Ipv4IpamPoolId: 'ipam-pool-0abc' },
                },
              ],
            });
          case 'DescribeCapacityReservationCommand':
            return Promise.resolve({
              MinimumLoadBalancerCapacity: { CapacityUnits: 100 },
            });
          case 'DescribeLoadBalancerAttributesCommand':
            return Promise.resolve({ Attributes: [] });
          case 'DescribeTagsCommand':
            return Promise.resolve({ TagDescriptions: [{ Tags: [] }] });
          default:
            return Promise.resolve({});
        }
      });

      const state = await provider.readCurrentState!(LB_ARN, 'MyNlb', LB_TYPE);
      expect(state).toMatchObject({
        EnablePrefixForIpv6SourceNat: 'on',
        EnforceSecurityGroupInboundRulesOnPrivateLinkTraffic: 'on',
        Ipv4IpamPoolId: 'ipam-pool-0abc',
        MinimumLoadBalancerCapacity: { CapacityUnits: 100 },
      });
    });

    it('omits MinimumLoadBalancerCapacity when no reservation is set', async () => {
      mockSend.mockImplementation((cmd: { constructor: { name: string } }) => {
        switch (cmd.constructor.name) {
          case 'DescribeLoadBalancersCommand':
            return Promise.resolve({ LoadBalancers: [{ LoadBalancerArn: LB_ARN }] });
          case 'DescribeCapacityReservationCommand':
            return Promise.resolve({ MinimumLoadBalancerCapacity: { CapacityUnits: 0 } });
          case 'DescribeLoadBalancerAttributesCommand':
            return Promise.resolve({ Attributes: [] });
          case 'DescribeTagsCommand':
            return Promise.resolve({ TagDescriptions: [{ Tags: [] }] });
          default:
            return Promise.resolve({});
        }
      });

      const state = await provider.readCurrentState!(LB_ARN, 'MyNlb', LB_TYPE);
      expect(state).not.toHaveProperty('MinimumLoadBalancerCapacity');
    });

    it('reads TargetGroup IpAddressType, TargetControlPort and sorted TargetGroupAttributes', async () => {
      mockSend.mockImplementation((cmd: { constructor: { name: string } }) => {
        switch (cmd.constructor.name) {
          case 'DescribeTargetGroupsCommand':
            return Promise.resolve({
              TargetGroups: [
                {
                  TargetGroupArn: TG_ARN,
                  TargetGroupName: 'my-tg',
                  IpAddressType: 'ipv6',
                  TargetControlPort: 8443,
                },
              ],
            });
          case 'DescribeTargetGroupAttributesCommand':
            return Promise.resolve({
              Attributes: [
                { Key: 'stickiness.enabled', Value: 'false' },
                { Key: 'deregistration_delay.timeout_seconds', Value: '45' },
              ],
            });
          case 'DescribeTargetHealthCommand':
            return Promise.resolve({
              TargetHealthDescriptions: [
                { Target: { Id: '10.0.1.10', Port: 80 }, TargetHealth: { State: 'healthy' } },
              ],
            });
          case 'DescribeTagsCommand':
            return Promise.resolve({ TagDescriptions: [{ Tags: [] }] });
          default:
            return Promise.resolve({});
        }
      });

      const state = await provider.readCurrentState!(TG_ARN, 'MyTg', TG_TYPE);
      expect(state).toMatchObject({
        IpAddressType: 'ipv6',
        TargetControlPort: 8443,
        TargetGroupAttributes: [
          { Key: 'deregistration_delay.timeout_seconds', Value: '45' },
          { Key: 'stickiness.enabled', Value: 'false' },
        ],
        // Targets ARE read back since issue #1620 — see
        // `attachRegisteredTargets` / `getDriftUnorderedPaths`.
        Targets: [{ Id: '10.0.1.10', Port: 80 }],
      });
    });

    // Issue #1609 item 4. The two reads the #609 batch added are best-effort
    // and their catch arms are TWO different decisions the happy-path tests
    // above cannot tell apart: a NotFound means the resource is gone and the
    // whole read must return `undefined` (so drift reports a deletion, not a
    // property diff), while any other failure — a missing IAM permission is
    // the realistic one — must leave the key ABSENT and the rest of the state
    // intact, because emitting a wrong value there fires false drift on every
    // single run.

    it('returns RESOURCE_NOT_FOUND when DescribeCapacityReservation reports the LB is gone', async () => {
      mockSend.mockImplementation((cmd: { constructor: { name: string } }) => {
        switch (cmd.constructor.name) {
          case 'DescribeLoadBalancersCommand':
            return Promise.resolve({ LoadBalancers: [{ LoadBalancerArn: LB_ARN }] });
          case 'DescribeCapacityReservationCommand': {
            const err = new Error('Load balancer not found');
            err.name = 'LoadBalancerNotFoundException';
            return Promise.reject(err);
          }
          default:
            return Promise.resolve({});
        }
      });

      expect(await provider.readCurrentState!(LB_ARN, 'MyNlb', LB_TYPE)).toBe(RESOURCE_NOT_FOUND);
    });

    it('rejects when DescribeCapacityReservation is denied (#6759)', async () => {
      mockSend.mockImplementation((cmd: { constructor: { name: string } }) => {
        switch (cmd.constructor.name) {
          case 'DescribeLoadBalancersCommand':
            return Promise.resolve({
              LoadBalancers: [{ LoadBalancerArn: LB_ARN, LoadBalancerName: 'my-nlb' }],
            });
          case 'DescribeCapacityReservationCommand': {
            const err = new Error('User is not authorized to perform: elasticloadbalancing:DescribeCapacityReservation');
            err.name = 'AccessDeniedException';
            return Promise.reject(err);
          }
          case 'DescribeLoadBalancerAttributesCommand':
            return Promise.resolve({ Attributes: [{ Key: 'idle_timeout.timeout_seconds', Value: '60' }] });
          case 'DescribeTagsCommand':
            return Promise.resolve({ TagDescriptions: [{ Tags: [] }] });
          default:
            return Promise.resolve({});
        }
      });

      // An omitted key is never compared, so the run reports the resource
      // not compared rather than no drift.
      await expect(provider.readCurrentState!(LB_ARN, 'MyNlb', LB_TYPE)).rejects.toThrow(
        'not authorized'
      );
    });

    it('returns RESOURCE_NOT_FOUND when DescribeTargetGroupAttributes reports the TG is gone', async () => {
      mockSend.mockImplementation((cmd: { constructor: { name: string } }) => {
        switch (cmd.constructor.name) {
          case 'DescribeTargetGroupsCommand':
            return Promise.resolve({ TargetGroups: [{ TargetGroupArn: TG_ARN }] });
          case 'DescribeTargetGroupAttributesCommand': {
            const err = new Error('Target group does not exist');
            err.name = 'TargetGroupNotFoundException';
            return Promise.reject(err);
          }
          default:
            return Promise.resolve({});
        }
      });

      expect(await provider.readCurrentState!(TG_ARN, 'MyTg', TG_TYPE)).toBe(RESOURCE_NOT_FOUND);
    });

    it('rejects when DescribeTargetGroupAttributes is denied (#6759)', async () => {
      mockSend.mockImplementation((cmd: { constructor: { name: string } }) => {
        switch (cmd.constructor.name) {
          case 'DescribeTargetGroupsCommand':
            return Promise.resolve({
              TargetGroups: [
                { TargetGroupArn: TG_ARN, TargetGroupName: 'my-tg', IpAddressType: 'ipv4' },
              ],
            });
          case 'DescribeTargetGroupAttributesCommand': {
            const err = new Error('User is not authorized to perform: elasticloadbalancing:DescribeTargetGroupAttributes');
            err.name = 'AccessDeniedException';
            return Promise.reject(err);
          }
          case 'DescribeTagsCommand':
            return Promise.resolve({ TagDescriptions: [{ Tags: [] }] });
          default:
            return Promise.resolve({});
        }
      });

      await expect(provider.readCurrentState!(TG_ARN, 'MyTg', TG_TYPE)).rejects.toThrow(
        'not authorized'
      );
    });
  });

  describe('getDriftUnknownPaths', () => {
    it('declares the write-only / unreadable paths per type', () => {
      expect(provider.getDriftUnknownPaths(LB_TYPE)).toEqual([
        'EnableCapacityReservationProvisionStabilize',
      ]);
      // `Targets` moved OUT of the TYPE-level list in issue #1620 — it is read
      // back via DescribeTargetHealth and declared UNORDERED instead. With no
      // properties bag the contract is to fall back to COMPARING.
      // #8540: the write-only QuicCidEncryptionEnabled and the read-only-only
      // QuicCidEncryption block carry no declared value to compare.
      expect(provider.getDriftUnknownPaths(TG_TYPE)).toEqual(QUIC_UNKNOWN);
      // go-to-k/cdkd#8428: a listener's OIDC client secret, through its list.
      expect(provider.getDriftUnknownPaths('AWS::ElasticLoadBalancingV2::Listener')).toEqual([
        'DefaultActions.*.AuthenticateOidcConfig.ClientSecret',
        'DefaultActions.*.AuthenticateOidcConfig.UseExistingClientSecret',
      ]);
    });
  });

  describe('getDriftUnknownPaths — per-resource Targets scoping (#1620 / #1602)', () => {
    it('COMPARES Targets when the template declares them', () => {
      expect(
        provider.getDriftUnknownPaths(TG_TYPE, { Protocol: 'HTTP', Targets: [{ Id: '10.0.0.1' }] })
      ).toEqual(QUIC_UNKNOWN);
    });

    it('IGNORES Targets when the template declares none (ECS / ASG-managed target group)', () => {
      // The #1498 class: a sibling resource registers the targets and keeps
      // re-registering as it scales. Comparing would report drift on every
      // scale event and `--revert` would deregister the live tasks.
      expect(provider.getDriftUnknownPaths(TG_TYPE, { Protocol: 'HTTP', VpcId: 'vpc-1' })).toEqual([
        'Targets',
        ...QUIC_UNKNOWN,
      ]);
    });

    it('COMPARES an explicitly EMPTY templated target list', () => {
      // `Targets: []` is a real declaration — "this target group has no
      // targets" — so a console-side registration IS drift the user wants.
      expect(provider.getDriftUnknownPaths(TG_TYPE, { Protocol: 'HTTP', Targets: [] })).toEqual(QUIC_UNKNOWN);
    });

    it('falls back to COMPARING on an absent or empty properties bag', () => {
      // Contract from `ResourceProvider.getDriftUnknownPaths`: a provider must
      // tolerate a missing bag, and hiding real drift is the worse failure.
      expect(provider.getDriftUnknownPaths(TG_TYPE, undefined)).toEqual(QUIC_UNKNOWN);
      expect(provider.getDriftUnknownPaths(TG_TYPE, {})).toEqual(QUIC_UNKNOWN);
    });

    it('does not leak the scoping onto the sibling ELBv2 types', () => {
      expect(provider.getDriftUnknownPaths(LB_TYPE, { Name: 'lb' })).toEqual([
        'EnableCapacityReservationProvisionStabilize',
      ]);
      expect(
        provider.getDriftUnknownPaths('AWS::ElasticLoadBalancingV2::Listener', { Port: 443 })
      ).toEqual([
        'DefaultActions.*.AuthenticateOidcConfig.ClientSecret',
        'DefaultActions.*.AuthenticateOidcConfig.UseExistingClientSecret',
      ]);
    });
  });

  describe('getDriftUnorderedPaths (#1620)', () => {
    it('declares TargetGroup.Targets unordered, nothing on the LB or the listener (registry rows, #8442)', () => {
      expect(provider.getDriftUnorderedPaths(TG_TYPE)).toEqual(['Targets']);
      expect(provider.getDriftUnorderedPaths(LB_TYPE)).toEqual([]);
      expect(provider.getDriftUnorderedPaths('AWS::ElasticLoadBalancingV2::Listener')).toEqual([]);
    });
  });
});
