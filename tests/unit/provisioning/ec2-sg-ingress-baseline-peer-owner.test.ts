import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';

const mockSend = vi.fn();

vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({
    ec2: { send: mockSend, config: { region: () => Promise.resolve('us-east-1') } },
  }),
}));

vi.mock('../../../src/utils/logger.js', () => {
  const logger = {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    child: (): unknown => logger,
  };
  return { getLogger: () => logger };
});

import { EC2Provider } from '../../../src/provisioning/providers/ec2-provider.js';

/**
 * go-to-k/cdkd#7620: a same-account SG-to-SG `AWS::EC2::SecurityGroupIngress`
 * (what CDK's `connections.allowFrom(otherSg, ...)` emits) declares no
 * `SourceSecurityGroupOwnerId`, while AWS reports the owner on every such rule.
 * The whole-rule match counted the owner, so it never held; the deploy capture
 * (`afterOwnWrite`) and the baseline refresh (no recorded `sgr-` id) both
 * answered `undefined`, no baseline was ever recorded, and every later deploy
 * printed the "one-time" schema-upgrade warning and re-read the rule.
 */
describe('EC2Provider SecurityGroupIngress baseline read with an undeclared peer owner (#7620)', () => {
  const TYPE = 'AWS::EC2::SecurityGroupIngress';
  const GROUP = 'sg-0aaaaaaaaaaaaaaaa';
  const PEER = 'sg-0bbbbbbbbbbbbbbbb';
  const OWNER = '123456789012';
  const PHYSICAL_ID = `${GROUP}|tcp|5432|5432`;
  const declared = {
    GroupId: GROUP,
    IpProtocol: 'tcp',
    FromPort: 5432,
    ToPort: 5432,
    SourceSecurityGroupId: PEER,
    Description: 'from B',
  };

  let provider: EC2Provider;

  const liveGroup = (description: string, owner = OWNER) => ({
    SecurityGroups: [
      {
        GroupId: GROUP,
        IpPermissions: [
          {
            IpProtocol: 'tcp',
            FromPort: 5432,
            ToPort: 5432,
            UserIdGroupPairs: [{ GroupId: PEER, UserId: owner, Description: description }],
          },
        ],
      },
    ],
  });

  const commandNames = (): string[] =>
    mockSend.mock.calls.map((call) => (call[0] as { constructor: { name: string } }).constructor.name);

  beforeEach(() => {
    mockSend.mockReset();
    provider = new EC2Provider();
  });

  it('records a baseline on the deploy capture, without the owner the template omits', async () => {
    mockSend.mockResolvedValueOnce(liveGroup('from B'));

    const read = await provider.readCurrentState(PHYSICAL_ID, 'In', TYPE, declared, {
      afterOwnWrite: true,
    });

    expect(read).toEqual(declared);
    expect(commandNames()).toEqual(['DescribeSecurityGroupsCommand']);
  });

  it('records a baseline on the refresh read, which carries no recorded rule id', async () => {
    mockSend.mockResolvedValueOnce(liveGroup('from B'));

    const read = await provider.readCurrentState(PHYSICAL_ID, 'In', TYPE, declared, {
      siblings: {},
    });

    expect(read).toEqual(declared);
  });

  it('still records nothing when the deploy capture reads a lagging description (#4112)', async () => {
    mockSend.mockResolvedValueOnce(liveGroup('stale description'));

    const read = await provider.readCurrentState(PHYSICAL_ID, 'In', TYPE, declared, {
      afterOwnWrite: true,
    });

    expect(read).toBeUndefined();
  });

  it('keeps comparing a DECLARED owner', async () => {
    mockSend.mockResolvedValueOnce(liveGroup('from B'));
    const withOwner = { ...declared, SourceSecurityGroupOwnerId: OWNER };
    expect(
      await provider.readCurrentState(PHYSICAL_ID, 'In', TYPE, withOwner, { afterOwnWrite: true })
    ).toEqual(withOwner);

    mockSend.mockResolvedValueOnce(liveGroup('from B', '210987654321'));
    expect(
      await provider.readCurrentState(PHYSICAL_ID, 'In', TYPE, withOwner, { afterOwnWrite: true })
    ).toBeUndefined();
  });
});

/**
 * go-to-k/cdkd#7620: a baseline written before the fix by `drift --accept`
 * from the identity fallback holds the undeclared owner the readback now
 * leaves out; the pair rule drops it from the baseline, keyed on the record's
 * declaration, so the first drift after upgrading reports nothing.
 */
describe('EC2Provider canonicalizeDriftPair SecurityGroupIngress peer owner (#7620)', () => {
  const TYPE = 'AWS::EC2::SecurityGroupIngress';
  const rule = {
    GroupId: 'sg-0aaaaaaaaaaaaaaaa',
    IpProtocol: 'tcp',
    FromPort: 5432,
    ToPort: 5432,
    SourceSecurityGroupId: 'sg-0bbbbbbbbbbbbbbbb',
    Description: 'from B',
  };
  const legacy = { ...rule, SourceSecurityGroupOwnerId: '123456789012' };

  it('drops an undeclared owner from a legacy baseline', async () => {
    const out = await new EC2Provider().canonicalizeDriftPair(TYPE, legacy, rule, rule);
    expect(out.baseline).toEqual(rule);
    expect(out.aws).toBe(rule);
  });

  it('keeps a DECLARED owner compared', async () => {
    const out = await new EC2Provider().canonicalizeDriftPair(TYPE, legacy, rule, legacy);
    expect(out.baseline).toBe(legacy);
  });

  it('returns a current-shape baseline by identity', async () => {
    const out = await new EC2Provider().canonicalizeDriftPair(TYPE, rule, rule, rule);
    expect(out.baseline).toBe(rule);
  });
});
