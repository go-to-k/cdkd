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

describe('EC2Provider AWS::EC2::SecurityGroupIngress IpProtocol effectiveProperties (#1633)', () => {
  let provider: EC2Provider;

  const RESOURCE_TYPE = 'AWS::EC2::SecurityGroupIngress';
  const GROUP_ID = 'sg-123';
  const PHYSICAL_ID = `${GROUP_ID}|tcp|443|443`;

  beforeEach(() => {
    vi.clearAllMocks();
    provider = new EC2Provider();
    mockSend.mockResolvedValue({});
  });

  // Keep frozen and rebuilt per call: an in-place write must throw, and no test may see another's
  // changes.
  const malformed = (ipProtocol: unknown) =>
    Object.freeze({
      GroupId: GROUP_ID,
      IpProtocol: ipProtocol,
      FromPort: 443,
      ToPort: 443,
      CidrIp: '10.0.0.0/16',
    }) as Record<string, unknown>;

  const sentIpProtocol = (): unknown => {
    const authorize = mockSend.mock.calls
      .map((c) => c[0])
      .find((c) => c?.constructor?.name === 'AuthorizeSecurityGroupIngressCommand');
    expect(authorize).toBeDefined();
    return authorize.input.IpPermissions[0].IpProtocol;
  };

  const REFUSAL = /declares an IpProtocol that is not a protocol name or number/;
  const writes = () =>
    mockSend.mock.calls
      .map((c) => c[0]?.constructor?.name as string)
      .filter((name) => /^(Authorize|Revoke|Modify|Update)/.test(name));

  describe('the update arm refuses a malformed protocol before the revoke (#7580)', () => {
    it.each([[''], [{}], [true], [null]])('refuses %j with no write', async (value) => {
      await expect(
        provider.update('Ingress', PHYSICAL_ID, RESOURCE_TYPE, malformed(value), {
          GroupId: GROUP_ID,
          IpProtocol: 'tcp',
          FromPort: 443,
          ToPort: 443,
          CidrIp: '10.0.0.0/8',
        })
      ).rejects.toThrow(REFUSAL);
      expect(writes()).toEqual([]);
    });

    it('on a rollback replay too', async () => {
      await expect(
        provider.update(
          'Ingress',
          PHYSICAL_ID,
          RESOURCE_TYPE,
          malformed(''),
          { GroupId: GROUP_ID, IpProtocol: 'tcp' },
          { replayingState: true }
        )
      ).rejects.toThrow(REFUSAL);
      expect(writes()).toEqual([]);
    });

    it('does not MUTATE the caller’s bag', async () => {
      const desired = malformed('');
      await expect(
        provider.update('Ingress', PHYSICAL_ID, RESOURCE_TYPE, desired, {
          GroupId: GROUP_ID,
          IpProtocol: 'tcp',
        })
      ).rejects.toThrow(REFUSAL);
      expect(desired['IpProtocol']).toBe('');
    });
  });

  describe('the create arm refuses a malformed protocol on every path (#7580)', () => {
    it('a rollback replay create sends nothing', async () => {
      await expect(
        provider.create('Ingress', RESOURCE_TYPE, malformed(null), { replayingState: true })
      ).rejects.toThrow(REFUSAL);
      expect(mockSend).not.toHaveBeenCalled();
    });

    it('a TEMPLATE-path create refuses (#1513 unchanged)', async () => {
      await expect(provider.create('Ingress', RESOURCE_TYPE, malformed(''))).rejects.toThrow(
        REFUSAL
      );
      expect(mockSend).not.toHaveBeenCalled();
    });
  });

  describe('the NUMBER arm — accepted by design, still not what state recorded', () => {
    it('records the stringified protocol a numeric template declares', async () => {
      const result = await provider.create('Ingress', RESOURCE_TYPE, {
        GroupId: GROUP_ID,
        IpProtocol: -1,
        CidrIp: '10.0.0.0/16',
      });

      expect(result.effectiveProperties?.['IpProtocol']).toBe('-1');
      expect(sentIpProtocol()).toBe('-1');
    });

    it('does NOT warn — a lossless coercion has nothing to announce', async () => {
      await provider.create('Ingress', RESOURCE_TYPE, {
        GroupId: GROUP_ID,
        IpProtocol: 6,
        CidrIp: '10.0.0.0/16',
      });

      expect(childLogger.warn).not.toHaveBeenCalled();
    });
  });

  describe('no narrowing — the field stays ABSENT so the engine records the desired bag', () => {
    it('an ordinary string protocol returns no effectiveProperties', async () => {
      const result = await provider.create('Ingress', RESOURCE_TYPE, {
        GroupId: GROUP_ID,
        IpProtocol: 'tcp',
        FromPort: 443,
        ToPort: 443,
      });

      expect(result.effectiveProperties).toBeUndefined();
      expect(childLogger.warn).not.toHaveBeenCalled();
    });

    it('an ABSENT IpProtocol is refused rather than sent as the all-traffic default (#7580)', async () => {
      await expect(
        provider.create('Ingress', RESOURCE_TYPE, { GroupId: GROUP_ID, CidrIp: '10.0.0.0/16' })
      ).rejects.toThrow(/declares no IpProtocol/);
      expect(mockSend).not.toHaveBeenCalled();
    });
  });

  describe('canonicalizeDesiredProperties — the diff-side half', () => {
    it('narrows a malformed value the same way the provisioning path does', () => {
      const canonical = provider.canonicalizeDesiredProperties(RESOURCE_TYPE, malformed(''));

      expect(canonical).toEqual({
        GroupId: GROUP_ID,
        IpProtocol: '-1',
        FromPort: 443,
        ToPort: 443,
        CidrIp: '10.0.0.0/16',
      });
    });

    it('narrows the NUMBER arm too, so a numeric template stops reading as a change', () => {
      const canonical = provider.canonicalizeDesiredProperties(RESOURCE_TYPE, {
        GroupId: GROUP_ID,
        IpProtocol: -1,
      });

      expect(canonical['IpProtocol']).toBe('-1');
    });

    it('normalizes BOTH comparison sides to the same value', () => {
      const stateSide = provider.canonicalizeDesiredProperties(RESOURCE_TYPE, {
        GroupId: GROUP_ID,
        IpProtocol: -1,
      });
      const templateSide = provider.canonicalizeDesiredProperties(RESOURCE_TYPE, {
        GroupId: GROUP_ID,
        IpProtocol: '-1',
      });

      expect(stateSide).toEqual(templateSide);
    });

    it('returns the bag UNTOUCHED for an ordinary protocol', () => {
      const properties = { GroupId: GROUP_ID, IpProtocol: 'tcp' };

      expect(provider.canonicalizeDesiredProperties(RESOURCE_TYPE, properties)).toBe(properties);
    });

    it('returns the bag UNTOUCHED when IpProtocol is absent', () => {
      const properties = { GroupId: GROUP_ID, CidrIp: '10.0.0.0/16' };

      expect(provider.canonicalizeDesiredProperties(RESOURCE_TYPE, properties)).toBe(properties);
    });

    it('never THROWS and never WARNS on a malformed value', () => {
      expect(() =>
        provider.canonicalizeDesiredProperties(RESOURCE_TYPE, malformed({ nested: true }))
      ).not.toThrow();
      expect(childLogger.warn).not.toHaveBeenCalled();
    });

    it('leaves an UNRELATED resource type alone', () => {
      const properties = { GroupDescription: 'sg', IpProtocol: '' };

      expect(provider.canonicalizeDesiredProperties('AWS::EC2::SecurityGroup', properties)).toBe(
        properties
      );
    });

    it('still narrows AWS::EC2::Route destinations (#1591 arm unchanged)', () => {
      const canonical = provider.canonicalizeDesiredProperties('AWS::EC2::Route', {
        RouteTableId: 'rtb-1',
        DestinationCidrBlock: '10.0.0.0/16',
        DestinationIpv6CidrBlock: '::/0',
      });

      expect(canonical).toEqual({ RouteTableId: 'rtb-1', DestinationCidrBlock: '10.0.0.0/16' });
    });
  });

  describe('the readback key heals PRE-#1633 records', () => {
    const liveRule = {
      IpPermissions: [
        {
          IpProtocol: '-1',
          IpRanges: [{ CidrIp: '10.0.0.0/16' }],
        },
      ],
    };

    it('matches a legacy record whose IpProtocol is the NUMBER -1', async () => {
      mockSend.mockResolvedValue({ SecurityGroups: [liveRule] });

      const read = await provider.readCurrentState!(
        `${GROUP_ID}|-1|-1|-1`,
        'Ingress',
        RESOURCE_TYPE,
        // A NUMBER on purpose: state records can hold one, while AWS always reports the protocol
        // as a string.
        { GroupId: GROUP_ID, IpProtocol: -1, CidrIp: '10.0.0.0/16' }
      );

      expect(read).toBeDefined();
      expect(read).toMatchObject({ IpProtocol: '-1', CidrIp: '10.0.0.0/16' });
    });

    it('still matches a record already holding the STRING', async () => {
      mockSend.mockResolvedValue({ SecurityGroups: [liveRule] });

      const read = await provider.readCurrentState!(
        `${GROUP_ID}|-1|-1|-1`,
        'Ingress',
        RESOURCE_TYPE,
        { GroupId: GROUP_ID, IpProtocol: '-1', CidrIp: '10.0.0.0/16' }
      );

      expect(read).toBeDefined();
    });
  });
});
