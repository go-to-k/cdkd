import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';

const mockSend = vi.fn();

vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({
    ec2: { send: mockSend, config: { region: () => Promise.resolve('us-east-1') } },
  }),
}));

// The child logger is built EAGERLY inside the factory, so it has to come from
// `vi.hoisted` for the assertions below to reference the same object.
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

/**
 * Issue #1633: `AWS::EC2::SecurityGroupIngress` `IpProtocol` reached the wire as
 * something other than what the template declared, and cdkd recorded the
 * DECLARED value — the identical shape #1591 fixed one method over.
 *
 * `createSecurityGroupIngress` warn-substituted `-1` for a malformed
 * `IpProtocol` and SENT that default (refused since go-to-k/cdkd#7580), while
 * `readSecurityGroupIngressCurrentState` can only return what AWS holds. The difference was PERMANENT phantom drift:
 * reported by every `cdkd drift`, and "repaired" by `drift --revert` into
 * another `update()` that revokes, re-authorizes and re-emits the same warning.
 *
 * Both halves of the #1591 remedy are required and both are pinned here:
 * `effectiveProperties` (state describes what AWS holds) and
 * `canonicalizeDesiredProperties` (the diff describes the same thing). The
 * second is not optional polish — `IpProtocol` is create-only on this type in
 * the registry schema, so normalizing state alone would classify the template's
 * original value as a changed IMMUTABLE property and turn a green no-op deploy
 * into a replacement whose create, receiving no context, hits the refusal.
 */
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

  // FROZEN and rebuilt per call: the "does not MUTATE the caller's bag" row
  // below is only meaningful if an in-place write THROWS rather than quietly
  // succeeding, and a shared object would let one test's narrowing satisfy
  // another's assertion.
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

  // go-to-k/cdkd#7580: a malformed `IpProtocol` used to be warn-substituted
  // with `-1` on the update and replay paths, and SENT: all protocols on every
  // port, opening the group to all traffic from the rule's source. It is now
  // refused on every path before any call, so nothing is sent or recorded.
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
    // An unquoted YAML `IpProtocol: -1` is a NUMBER and deploys fine (#1513),
    // but it is STRINGIFIED before it is sent, so the un-narrowed record
    // produced the same permanent phantom drift via a completely different
    // route — and, on the delete path, handed the EC2 API a number.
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
      // The `effectiveProperties` contract reaches for an ANNOUNCED narrowing so
      // a silent DROP cannot be laundered into a clean record. `-1` and `'-1'`
      // name the same protocol, so there is no loss and no warning; asserting
      // that keeps the two arms from being conflated.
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

      // Absent, not "equal to the desired bag": the engine's fallback is
      // `?? desiredProperties`, and an eagerly-populated field would make every
      // rule look like it narrowed.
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
      // The load-bearing property, and the one #1591 learned the hard way: a
      // record written BEFORE the narrowing existed still carries the raw
      // value, so a one-sided pass would flip the difference to a REMOVAL and
      // break exactly the population the fix exists for. Asserted as the two
      // sides agreeing, not as either side's literal shape.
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
      // Identity, not deep-equality: an ordinary rule must compare
      // byte-for-byte as before, and returning a fresh clone would be a silent
      // invitation for a future change to start rewriting it.
      const properties = { GroupId: GROUP_ID, IpProtocol: 'tcp' };

      expect(provider.canonicalizeDesiredProperties(RESOURCE_TYPE, properties)).toBe(properties);
    });

    it('returns the bag UNTOUCHED when IpProtocol is absent', () => {
      const properties = { GroupId: GROUP_ID, CidrIp: '10.0.0.0/16' };

      expect(provider.canonicalizeDesiredProperties(RESOURCE_TYPE, properties)).toBe(properties);
    });

    it('never THROWS and never WARNS on a malformed value', () => {
      // A diff must not fail, and must not double-announce: the provisioning
      // path already warns about the identical substitution, so a diff pass
      // over an unchanged resource would otherwise emit it again.
      expect(() =>
        provider.canonicalizeDesiredProperties(RESOURCE_TYPE, malformed({ nested: true }))
      ).not.toThrow();
      expect(childLogger.warn).not.toHaveBeenCalled();
    });

    it('leaves an UNRELATED resource type alone', () => {
      // The narrowing is keyed on the standalone type. The INLINE
      // `SecurityGroupIngress` rules of an `AWS::EC2::SecurityGroup` are a
      // different shape (a list, diffed per rule), and applying a top-level
      // `IpProtocol` rewrite to that bag would corrupt it.
      const properties = { GroupDescription: 'sg', IpProtocol: '' };

      expect(provider.canonicalizeDesiredProperties('AWS::EC2::SecurityGroup', properties)).toBe(
        properties
      );
    });

    it('still narrows AWS::EC2::Route destinations (#1591 arm unchanged)', () => {
      // The two arms share one method; this fences the Route arm against a
      // refactor that adds the ingress branch and drops through.
      const canonical = provider.canonicalizeDesiredProperties('AWS::EC2::Route', {
        RouteTableId: 'rtb-1',
        DestinationCidrBlock: '10.0.0.0/16',
        DestinationIpv6CidrBlock: '::/0',
      });

      expect(canonical).toEqual({ RouteTableId: 'rtb-1', DestinationCidrBlock: '10.0.0.0/16' });
    });
  });

  describe('the readback key heals PRE-#1633 records', () => {
    // A record written before this change holds the NUMBER. AWS always reports
    // the protocol as a string, so `sgRuleKey` keyed `{"p":-1}` against AWS's
    // `{"p":"-1"}`, matched nothing, and `readSecurityGroupIngressCurrentState`
    // returned undefined — `cdkd drift` reported the rule GONE, forever. And
    // because the canonicalizer now makes such a record's diff NO_CHANGE, no
    // deploy ever rewrites it either, so normalizing at the KEY is the only
    // thing that heals the existing population.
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
        // The legacy shape: a NUMBER, as written by a pre-#1633 binary.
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
