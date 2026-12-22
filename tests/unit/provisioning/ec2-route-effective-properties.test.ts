import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';

const mockSend = vi.fn();

vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({
    ec2: { send: mockSend, config: { region: () => Promise.resolve('us-east-1') } },
  }),
}));

// The child logger is built eagerly in the mock factory, so it must come from `vi.hoisted`.
const { childLogger } = vi.hoisted(() => ({
  childLogger: {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    child: vi.fn((): unknown => childLogger),
  },
}));

vi.mock('../../../src/utils/logger.js', () => {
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

describe('EC2Provider AWS::EC2::Route effectiveProperties (#1591)', () => {
  let provider: EC2Provider;

  const RESOURCE_TYPE = 'AWS::EC2::Route';
  const ROUTE_TABLE = 'rtb-123';

  beforeEach(() => {
    vi.clearAllMocks();
    provider = new EC2Provider();
    mockSend.mockResolvedValue({});
  });

  // Keep frozen and rebuilt per call: an in-place `delete` must throw, and no test may see
  // another's narrowed bag.
  const multiDestination = () =>
    Object.freeze({
      RouteTableId: ROUTE_TABLE,
      DestinationCidrBlock: '10.0.0.0/16',
      DestinationIpv6CidrBlock: '::/0',
      DestinationPrefixListId: 'pl-1234',
      GatewayId: 'igw-abc',
    }) as Record<string, unknown>;

  describe('the state-replay create arm', () => {
    it('returns the NARROWED bag, keeping only the precedence winner', async () => {
      const result = await provider.create('R', RESOURCE_TYPE, multiDestination(), {
        replayingState: true,
      });

      expect(result.effectiveProperties).toEqual({
        RouteTableId: ROUTE_TABLE,
        DestinationCidrBlock: '10.0.0.0/16',
        GatewayId: 'igw-abc',
      });
    });

    it('keeps every NON-destination property verbatim', async () => {
      const result = await provider.create(
        'R',
        RESOURCE_TYPE,
        { ...multiDestination(), NatGatewayId: 'nat-1', VpcEndpointId: 'vpce-1' },
        { replayingState: true }
      );

      expect(result.effectiveProperties).toMatchObject({
        GatewayId: 'igw-abc',
        NatGatewayId: 'nat-1',
        VpcEndpointId: 'vpce-1',
        RouteTableId: ROUTE_TABLE,
      });
    });

    it('does not MUTATE the caller’s bag', async () => {
      const desired = multiDestination();
      await provider.create('R', RESOURCE_TYPE, desired, { replayingState: true });

      expect(desired).toEqual({
        RouteTableId: ROUTE_TABLE,
        DestinationCidrBlock: '10.0.0.0/16',
        DestinationIpv6CidrBlock: '::/0',
        DestinationPrefixListId: 'pl-1234',
        GatewayId: 'igw-abc',
      });
    });

    it('still warns — recording the narrowing does not replace announcing it', async () => {
      await provider.create('R', RESOURCE_TYPE, multiDestination(), { replayingState: true });

      expect(childLogger.warn).toHaveBeenCalledWith(
        expect.stringContaining('Continuing with DestinationCidrBlock and ignoring the rest')
      );
    });
  });

  describe('the update arm — the path the drift actually reached users on', () => {
    it('returns the narrowed bag the in-place ReplaceRoute sent (#5068)', async () => {
      const result = await provider.update(
        'R',
        `${ROUTE_TABLE}|10.0.0.0/16`,
        RESOURCE_TYPE,
        multiDestination(),
        { RouteTableId: ROUTE_TABLE, DestinationCidrBlock: '10.0.0.0/16' },
        // A TEMPLATE-path update refuses a multi-destination bag, hence the readback flag.
        { desiredFromAwsReadback: true }
      );

      expect(result.effectiveProperties).toEqual({
        RouteTableId: ROUTE_TABLE,
        DestinationCidrBlock: '10.0.0.0/16',
        GatewayId: 'igw-abc',
      });
      expect(result.wasReplaced).toBe(false);
    });

    it('forwards the narrowed bag from the re-create when the bag names another route', async () => {
      const result = await provider.update(
        'R',
        `${ROUTE_TABLE}|10.9.0.0/16`,
        RESOURCE_TYPE,
        multiDestination(),
        { RouteTableId: ROUTE_TABLE, DestinationCidrBlock: '10.9.0.0/16' },
        // Must be a rollback replay: a drift revert refuses this arm.
        { replayingState: true }
      );

      expect(result.effectiveProperties).toEqual({
        RouteTableId: ROUTE_TABLE,
        DestinationCidrBlock: '10.0.0.0/16',
        GatewayId: 'igw-abc',
      });
      expect(result.wasReplaced).toBe(true);
      expect(result.physicalId).toBe(`${ROUTE_TABLE}|10.0.0.0/16`);
    });

    it('recorded bag matches what readCurrentState can return — the drift is gone', async () => {
      const result = await provider.update(
        'R',
        `${ROUTE_TABLE}|10.0.0.0/16`,
        RESOURCE_TYPE,
        multiDestination(),
        { RouteTableId: ROUTE_TABLE, DestinationCidrBlock: '10.0.0.0/16' },
        { desiredFromAwsReadback: true }
      );

      const destinationKeys = Object.keys(result.effectiveProperties ?? {}).filter((k) =>
        k.startsWith('Destination')
      );
      expect(destinationKeys).toEqual(['DestinationCidrBlock']);
    });

    it('the RECORDED key is the one that reached ReplaceRouteCommand', async () => {
      await provider.update(
        'R',
        `${ROUTE_TABLE}|10.0.0.0/16`,
        RESOURCE_TYPE,
        multiDestination(),
        { RouteTableId: ROUTE_TABLE, DestinationCidrBlock: '10.0.0.0/16' },
        { desiredFromAwsReadback: true }
      );

      const sent = mockSend.mock.calls
        .map((c) => c[0])
        .find((c) => c?.constructor?.name === 'ReplaceRouteCommand');
      expect(sent).toBeDefined();
      const sentDestinationKeys = Object.keys(sent.input).filter(
        (k) => k.startsWith('Destination') && sent.input[k] !== undefined
      );
      expect(sentDestinationKeys).toEqual(['DestinationCidrBlock']);
    });
  });

  describe('precedence: the recorded key is the one actually SENT', () => {
    it('records DestinationIpv6CidrBlock when the CIDR key is absent', async () => {
      const result = await provider.create(
        'R',
        RESOURCE_TYPE,
        {
          RouteTableId: ROUTE_TABLE,
          DestinationIpv6CidrBlock: '::/0',
          DestinationPrefixListId: 'pl-1234',
        },
        { replayingState: true }
      );

      expect(result.effectiveProperties).toEqual({
        RouteTableId: ROUTE_TABLE,
        DestinationIpv6CidrBlock: '::/0',
      });
      expect(childLogger.warn).toHaveBeenCalledWith(
        expect.stringContaining('Continuing with DestinationIpv6CidrBlock')
      );
    });
  });

  describe('no narrowing — the field stays ABSENT so the engine records the desired bag', () => {
    it('a single-destination create returns no effectiveProperties', async () => {
      const result = await provider.create('R', RESOURCE_TYPE, {
        RouteTableId: ROUTE_TABLE,
        DestinationCidrBlock: '10.0.0.0/16',
        GatewayId: 'igw-abc',
      });

      expect(result.effectiveProperties).toBeUndefined();
      expect(childLogger.warn).not.toHaveBeenCalled();
    });

    it('a single-destination update returns no effectiveProperties', async () => {
      const result = await provider.update(
        'R',
        `${ROUTE_TABLE}|10.0.0.0/16`,
        RESOURCE_TYPE,
        { RouteTableId: ROUTE_TABLE, DestinationCidrBlock: '10.0.0.0/16', GatewayId: 'igw-xyz' },
        { RouteTableId: ROUTE_TABLE, DestinationCidrBlock: '10.0.0.0/16', GatewayId: 'igw-abc' }
      );

      expect(result.effectiveProperties).toBeUndefined();
    });

    it('a TEMPLATE-path create still REFUSES rather than narrowing (#1566 unchanged)', async () => {
      await expect(provider.create('R', RESOURCE_TYPE, multiDestination())).rejects.toThrow(
        /declares more than one destination/
      );
    });
  });
});
