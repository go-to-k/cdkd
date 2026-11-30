import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';
import { CreateRouteCommand, DeleteRouteCommand, ReplaceRouteCommand } from '@aws-sdk/client-ec2';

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

import { EC2Provider } from '../../../src/provisioning/providers/ec2-provider.js';
import {
  narrowRevertRouteTargets,
  routeTargetParams,
} from '../../../src/provisioning/providers/ec2/network-support.js';

/**
 * go-to-k/cdkd#7356: a `cdkd drift --revert` of a route whose target was
 * switched out of band to another target KIND builds its desired bag from the
 * AWS snapshot (live `GatewayId`) with the restored `VpcPeeringConnectionId`
 * overlaid. `ReplaceRoute` accepts exactly one target, so only the restored one
 * may be sent.
 */
describe('EC2 Route drift --revert sends only the restored target (#7356)', () => {
  let provider: EC2Provider;

  beforeEach(() => {
    vi.clearAllMocks();
    mockSend.mockResolvedValue({});
    provider = new EC2Provider();
  });

  const RTB = 'rtb-1';
  const DEST = '10.72.0.0/16';
  const PHYSICAL_ID = `${RTB}|${DEST}`;
  const targetKeys = Object.keys(routeTargetParams({}));

  const replaceInputs = (): Array<Record<string, unknown>> =>
    mockSend.mock.calls
      .map((c) => c[0])
      .filter((c): c is ReplaceRouteCommand => c instanceof ReplaceRouteCommand)
      .map((c) => c.input as unknown as Record<string, unknown>);
  const sentTargets = (input: Record<string, unknown>): string[] =>
    targetKeys.filter((key) => input[key] !== undefined);

  it('sends the restored peering target, not the live gateway the revert bag also holds', async () => {
    const live = { RouteTableId: RTB, DestinationCidrBlock: DEST, GatewayId: 'igw-live' };
    const desired = { ...live, VpcPeeringConnectionId: 'pcx-1' };

    await provider.update('PcxRoute', PHYSICAL_ID, 'AWS::EC2::Route', desired, live, {
      desiredFromAwsReadback: true,
    });

    const [input] = replaceInputs();
    expect(replaceInputs()).toHaveLength(1);
    expect(input?.['VpcPeeringConnectionId']).toBe('pcx-1');
    expect(sentTargets(input ?? {})).toEqual(['VpcPeeringConnectionId']);
    const others = mockSend.mock.calls.map((c) => c[0]);
    expect(others.some((c) => c instanceof DeleteRouteCommand || c instanceof CreateRouteCommand)).toBe(
      false
    );
  });

  // Every ordered pair of distinct target kinds: the restored one is sent alone.
  const pairs = targetKeys.flatMap((restored) =>
    targetKeys.filter((liveKey) => liveKey !== restored).map((liveKey) => [restored, liveKey] as const)
  );
  it.each(pairs)('restores %s over a live %s', async (restored, liveKey) => {
    const live = { RouteTableId: RTB, DestinationCidrBlock: DEST, [liveKey]: 'live-target' };
    const desired = { ...live, [restored]: 'restored-target' };

    await provider.update('R', PHYSICAL_ID, 'AWS::EC2::Route', desired, live, {
      desiredFromAwsReadback: true,
    });

    const [input] = replaceInputs();
    expect(sentTargets(input ?? {})).toEqual([restored]);
    expect(input?.[restored]).toBe('restored-target');
  });

  it('keeps an instance route coherent: the live companion interface id is dropped', async () => {
    // AWS reports an instance-target route with BOTH InstanceId and its ENI.
    const live = {
      RouteTableId: RTB,
      DestinationCidrBlock: DEST,
      InstanceId: 'i-moved',
      NetworkInterfaceId: 'eni-moved',
    };
    const desired = { ...live, InstanceId: 'i-recorded' };

    await provider.update('R', PHYSICAL_ID, 'AWS::EC2::Route', desired, live, {
      desiredFromAwsReadback: true,
    });

    expect(sentTargets(replaceInputs()[0] ?? {})).toEqual(['InstanceId']);
  });

  it('does not narrow a template-path update (the template refusal rules stay as they were)', () => {
    const live = { RouteTableId: RTB, DestinationCidrBlock: DEST, GatewayId: 'igw-live' };
    const desired = { ...live, VpcPeeringConnectionId: 'pcx-1' };
    // Unit level: the helper is only applied under desiredFromAwsReadback;
    // assert the provider path without the flag still sends both (AWS refuses).
    return provider
      .update('R', PHYSICAL_ID, 'AWS::EC2::Route', desired, live, {})
      .then(() => {
        expect(sentTargets(replaceInputs()[0] ?? {}).sort()).toEqual(
          ['GatewayId', 'VpcPeeringConnectionId'].sort()
        );
      });
  });

  describe('narrowRevertRouteTargets', () => {
    it('returns the bag by identity with one target', () => {
      const bag = { RouteTableId: RTB, GatewayId: 'igw-1' };
      expect(narrowRevertRouteTargets(bag, {})).toBe(bag);
    });

    it('returns the bag by identity when no target or two targets differ from the live side', () => {
      const bag = { GatewayId: 'igw-1', NatGatewayId: 'nat-1' };
      expect(narrowRevertRouteTargets(bag, { GatewayId: 'igw-1', NatGatewayId: 'nat-1' })).toBe(bag);
      expect(narrowRevertRouteTargets(bag, {})).toBe(bag);
    });

    it('never mutates its input', () => {
      const bag = { GatewayId: 'igw-live', VpcPeeringConnectionId: 'pcx-1' };
      const narrowed = narrowRevertRouteTargets(bag, { GatewayId: 'igw-live' });
      expect(narrowed).toEqual({ VpcPeeringConnectionId: 'pcx-1' });
      expect(bag).toEqual({ GatewayId: 'igw-live', VpcPeeringConnectionId: 'pcx-1' });
    });
  });
});
