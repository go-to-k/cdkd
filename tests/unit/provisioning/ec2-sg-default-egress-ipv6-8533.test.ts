/**
 * go-to-k/cdkd#8533: a security group's live egress after a cdkd create or
 * update is what CloudFormation leaves (measured us-east-1): a group whose
 * template declares `SecurityGroupEgress` holds exactly the declared rules —
 * neither AWS's IPv4 `0.0.0.0/0` default nor, in a VPC with an IPv6 block, its
 * `::/0` one — and a group that declares none, `[]` included
 * (go-to-k/cdkd#8631), keeps both defaults.
 *
 * Generated over the input space: declared egress shape × VPC (IPv4 only /
 * IPv6 block) × the describe after the wiring (answers / fails / answers
 * empty) × operation (create; update from each declared or undeclared shape).
 * The EC2 fake models what was measured: a new group gets the IPv4 default and,
 * in an IPv6 VPC, the `::/0` one; a revoke naming an absent rule fails whole
 * (`InvalidPermission.NotFound`); an authorize of a present rule fails whole
 * (`InvalidPermission.Duplicate`); an IPv6 block associated later adds `::/0`
 * only to a group still holding the IPv4 default.
 */
import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';
import {
  AuthorizeSecurityGroupEgressCommand,
  CreateSecurityGroupCommand,
  DescribeSecurityGroupsCommand,
  RevokeSecurityGroupEgressCommand,
  UpdateSecurityGroupRuleDescriptionsEgressCommand,
  type IpPermission,
} from '@aws-sdk/client-ec2';

const mockSend = vi.hoisted(() => vi.fn());
const childLogger = vi.hoisted(() => ({
  debug: vi.fn(),
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  child: vi.fn(),
}));

vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({
    ec2: { send: mockSend, config: { region: () => Promise.resolve('us-east-1') } },
  }),
}));

vi.mock('../../../src/utils/logger.js', () => ({
  getLogger: () => ({ ...childLogger, child: () => childLogger }),
}));

import { EC2Provider } from '../../../src/provisioning/providers/ec2-provider.js';
import { CloudControlProvider } from '../../../src/provisioning/cloud-control-provider.js';
import { stripSiblingOwnedParentMembers } from '../../../src/provisioning/sibling-owned-members.js';
import { compareDriftReadback } from '../../../src/cli/commands/drift/compare.js';

const TYPE = 'AWS::EC2::SecurityGroup';

// ─── The EC2 fake ─────────────────────────────────────────────────

/** One live egress entry: AWS's rule identity plus its description. */
interface Entry {
  p: string;
  f?: number;
  t?: number;
  v4?: string;
  v6?: string;
  d?: string;
}
const identity = (e: Entry): string => JSON.stringify([e.p, e.f, e.t, e.v4, e.v6]);
const IPV4_DEFAULT: Entry = { p: '-1', v4: '0.0.0.0/0' };
const IPV6_DEFAULT: Entry = { p: '-1', v6: '::/0' };

function entriesOf(perms: IpPermission[] | undefined): Entry[] {
  const out: Entry[] = [];
  for (const perm of perms ?? []) {
    const base = {
      p: perm.IpProtocol!,
      ...(perm.IpProtocol !== '-1' && { f: perm.FromPort, t: perm.ToPort }),
    };
    for (const r of perm.IpRanges ?? []) out.push({ ...base, v4: r.CidrIp, d: r.Description });
    for (const r of perm.Ipv6Ranges ?? []) out.push({ ...base, v6: r.CidrIpv6, d: r.Description });
  }
  return out;
}

type DescribeMode = 'answers' | 'fails' | 'empty';

class FakeEc2 {
  readonly groups = new Map<string, Entry[]>();
  readonly calls: string[] = [];
  vpcIpv6: boolean;
  describe: DescribeMode;
  constructor(vpcIpv6: boolean, describe: DescribeMode) {
    this.vpcIpv6 = vpcIpv6;
    this.describe = describe;
  }

  /**
   * AWS associating an IPv6 block with the VPC: a group holding an all-traffic
   * `0.0.0.0/0` rule, described or not, gains `::/0` (measured: the default,
   * and one revoked then authorized again with a description); a group
   * without one gains nothing.
   */
  associateIpv6(): void {
    this.vpcIpv6 = true;
    for (const egress of this.groups.values()) {
      const has = (r: Entry): boolean => egress.some((e) => identity(e) === identity(r));
      if (has(IPV4_DEFAULT) && !has(IPV6_DEFAULT)) egress.push({ ...IPV6_DEFAULT });
    }
  }

  send = async (cmd: unknown): Promise<unknown> => {
    if (cmd instanceof CreateSecurityGroupCommand) {
      const id = `sg-${this.groups.size + 1}`;
      this.groups.set(id, [{ ...IPV4_DEFAULT }, ...(this.vpcIpv6 ? [{ ...IPV6_DEFAULT }] : [])]);
      return { GroupId: id };
    }
    if (cmd instanceof RevokeSecurityGroupEgressCommand) {
      const egress = this.groups.get(cmd.input.GroupId!)!;
      const gone = entriesOf(cmd.input.IpPermissions);
      this.calls.push(`revoke ${gone.map((e) => e.v4 ?? e.v6).join(',')}`);
      if (gone.some((g) => !egress.some((e) => identity(e) === identity(g)))) {
        throw Object.assign(
          new Error('The specified rule does not exist in this security group.'),
          { name: 'InvalidPermission.NotFound' }
        );
      }
      this.groups.set(
        cmd.input.GroupId!,
        egress.filter((e) => !gone.some((g) => identity(g) === identity(e)))
      );
      return { Return: true };
    }
    if (cmd instanceof AuthorizeSecurityGroupEgressCommand) {
      const egress = this.groups.get(cmd.input.GroupId!)!;
      const added = entriesOf(cmd.input.IpPermissions);
      this.calls.push('authorize');
      if (added.some((a) => egress.some((e) => identity(e) === identity(a)))) {
        throw Object.assign(new Error('the specified rule "peer: ::/0, ALL, ALLOW" already exists'), {
          name: 'InvalidPermission.Duplicate',
        });
      }
      egress.push(...added);
      return { Return: true };
    }
    if (cmd instanceof UpdateSecurityGroupRuleDescriptionsEgressCommand) {
      const egress = this.groups.get(cmd.input.GroupId!)!;
      for (const wanted of entriesOf(cmd.input.IpPermissions)) {
        const entry = egress.find((e) => identity(e) === identity(wanted));
        if (entry === undefined) {
          throw Object.assign(new Error('rule not found'), { name: 'InvalidPermission.NotFound' });
        }
        entry.d = wanted.d;
      }
      return { Return: true };
    }
    if (cmd instanceof DescribeSecurityGroupsCommand) {
      this.calls.push('describe');
      if (this.describe === 'fails') {
        throw Object.assign(new Error('You are not authorized'), { name: 'UnauthorizedOperation' });
      }
      if (this.describe === 'empty') return { SecurityGroups: [] };
      const id = cmd.input.GroupIds![0]!;
      return {
        SecurityGroups: [
          {
            GroupId: id,
            GroupName: 'g',
            Description: 'd',
            VpcId: 'vpc-1',
            IpPermissions: [],
            IpPermissionsEgress: this.groups.get(id)!.map(
              (e): IpPermission => ({
                IpProtocol: e.p,
                ...(e.f !== undefined && { FromPort: e.f, ToPort: e.t }),
                ...(e.v4 !== undefined && { IpRanges: [{ CidrIp: e.v4, Description: e.d }] }),
                ...(e.v6 !== undefined && { Ipv6Ranges: [{ CidrIpv6: e.v6, Description: e.d }] }),
              })
            ),
          },
        ],
      };
    }
    return {};
  };
}

// ─── The input space ──────────────────────────────────────────────

/** Declared egress shapes; `undefined` is a template declaring none. */
const SHAPES: Record<string, Array<Record<string, unknown>> | undefined> = {
  undeclared: undefined,
  empty: [],
  // aws-cdk-lib `allowAllOutbound: true`
  cdkAllowAll: [
    { CidrIp: '0.0.0.0/0', Description: 'Allow all outbound traffic by default', IpProtocol: '-1' },
  ],
  // aws-cdk-lib `allowAllOutbound: false`
  cdkNoTraffic: [
    {
      CidrIp: '255.255.255.255/32',
      Description: 'Disallow all traffic',
      FromPort: 252,
      IpProtocol: 'icmp',
      ToPort: 86,
    },
  ],
  // aws-cdk-lib `allowAllOutbound: true, allowAllIpv6Outbound: true`
  cdkAllowAllDualStack: [
    { CidrIp: '0.0.0.0/0', Description: 'Allow all outbound traffic by default', IpProtocol: '-1' },
    {
      CidrIpv6: '::/0',
      Description: 'Allow all outbound ipv6 traffic by default',
      IpProtocol: '-1',
    },
  ],
  // aws-cdk-lib `allowAllOutbound: true` plus `addEgressRule(Peer.anyIpv6(), Port.tcp(443))`
  cdkAllowAllNarrowIpv6: [
    { CidrIp: '0.0.0.0/0', Description: 'Allow all outbound traffic by default', IpProtocol: '-1' },
    { CidrIpv6: '::/0', Description: 'https', FromPort: 443, IpProtocol: 'tcp', ToPort: 443 },
  ],
  exactIpv4Default: [{ IpProtocol: '-1', CidrIp: '0.0.0.0/0' }],
  exactIpv6Default: [{ IpProtocol: '-1', CidrIpv6: '::/0' }],
  httpsOnly: [{ IpProtocol: 'tcp', FromPort: 443, ToPort: 443, CidrIp: '10.0.0.0/8' }],
};

/** Whether a shape declares egress rules; `[]` declares none (go-to-k/cdkd#8631). */
const declaresRules = (shape: string): boolean => (SHAPES[shape] ?? []).length > 0;

/** What CloudFormation leaves on the group. */
function expected(shape: string, vpcIpv6: boolean): string[] {
  const declared = SHAPES[shape];
  if (declared === undefined || declared.length === 0) {
    return [IPV4_DEFAULT, ...(vpcIpv6 ? [IPV6_DEFAULT] : [])].map(render).sort();
  }
  return entriesOf(declared.map((r) => provider.buildIpPermission(r, 'egress')) as IpPermission[])
    .map(render)
    .sort();
}
const render = (e: Entry): string => JSON.stringify({ ...e, d: e.d ?? null });

let provider: EC2Provider;
let fake: FakeEc2;

beforeEach(() => {
  vi.clearAllMocks();
  childLogger.child.mockReturnValue(childLogger);
  provider = new EC2Provider();
});

function use(vpcIpv6: boolean, describeMode: DescribeMode): FakeEc2 {
  fake = new FakeEc2(vpcIpv6, describeMode);
  mockSend.mockImplementation(fake.send);
  return fake;
}

const bag = (shape: string): Record<string, unknown> => ({
  GroupDescription: 'd',
  VpcId: 'vpc-1',
  ...(SHAPES[shape] !== undefined && { SecurityGroupEgress: SHAPES[shape] }),
});
const live = (groupId: string): string[] => fake.groups.get(groupId)!.map(render).sort();

const SHAPE_NAMES = Object.keys(SHAPES);
const VPCS = [false, true];
const DESCRIBES: DescribeMode[] = ['answers', 'fails', 'empty'];

const createCases = SHAPE_NAMES.flatMap((shape) =>
  VPCS.flatMap((vpcIpv6) => DESCRIBES.map((d) => ({ shape, vpcIpv6, describe: d })))
);
const updateCases = SHAPE_NAMES.flatMap((from) =>
  SHAPE_NAMES.filter((to) => to !== from).flatMap((to) =>
    VPCS.map((vpcIpv6) => ({ from, to, vpcIpv6 }))
  )
);

describe('security group egress after a create (go-to-k/cdkd#8533)', () => {
  it('covers the whole space', () => {
    expect(createCases).toHaveLength(SHAPE_NAMES.length * 2 * 3);
    expect(createCases.length).toBeGreaterThanOrEqual(48);
  });

  it.each(createCases)(
    '$shape in an IPv6 VPC=$vpcIpv6, describe $describe: live egress is what CloudFormation leaves',
    async ({ shape, vpcIpv6, describe: d }) => {
      use(vpcIpv6, d);
      const { physicalId } = await provider.create('Sg', TYPE, bag(shape));
      expect(live(physicalId)).toEqual(expected(shape, vpcIpv6));
    }
  );

  it.each(SHAPE_NAMES.filter((s) => !(SHAPES[s] ?? []).some((r) => r['CidrIpv6'] !== undefined)))(
    '%s in a VPC without an IPv6 block: no call for the IPv6 default once the describe answers',
    async (shape) => {
      use(false, 'answers');
      await provider.create('Sg', TYPE, bag(shape));
      expect(fake.calls.filter((c) => c === 'revoke ::/0')).toEqual([]);
    }
  );

  // A list holding an all-traffic `0.0.0.0/0` rule (cdkAllowAll,
  // exactIpv4Default) gains `::/0` from AWS itself when an IPv6 block arrives
  // later, as CloudFormation's group does; no later deploy writes the group.
  it.each(
    SHAPE_NAMES.filter(
      (s) =>
        declaresRules(s) &&
        !SHAPES[s]!.some((r) => r['IpProtocol'] === '-1' && r['CidrIp'] === '0.0.0.0/0')
    )
  )(
    '%s: an IPv6 block associated after the create adds no ::/0 rule',
    async (shape) => {
      use(false, 'answers');
      const { physicalId } = await provider.create('Sg', TYPE, bag(shape));
      fake.associateIpv6();
      expect(live(physicalId)).toEqual(expected(shape, false));
    }
  );
});

describe('security group egress after an update (go-to-k/cdkd#8533)', () => {
  it('covers the whole space', () => {
    expect(updateCases).toHaveLength(SHAPE_NAMES.length * (SHAPE_NAMES.length - 1) * 2);
  });

  it.each(updateCases)(
    '$from -> $to in an IPv6 VPC=$vpcIpv6: live egress is what CloudFormation leaves',
    async ({ from, to, vpcIpv6 }) => {
      use(vpcIpv6, 'answers');
      const { physicalId } = await provider.create('Sg', TYPE, bag(from));
      await provider.update('Sg', physicalId, TYPE, bag(to), bag(from));
      // A declared rule list removed or emptied leaves no egress at all, and
      // omitted <-> `[]` changes nothing (CloudFormation's measured answers,
      // go-to-k/cdkd#8631); otherwise the defaults or the list.
      const want = !declaresRules(to) && declaresRules(from) ? [] : expected(to, vpcIpv6);
      expect(live(physicalId)).toEqual(want);
    }
  );
});

describe('drift of a group in an IPv6 VPC (go-to-k/cdkd#8533)', () => {
  const drifted = async (shape: string, mutate?: () => void): Promise<string[]> => {
    use(true, 'answers');
    const properties = bag(shape);
    const { physicalId } = await provider.create('Sg', TYPE, properties);
    const read = async () =>
      (await provider.readCurrentState(physicalId, 'Sg', TYPE, properties)) as Record<
        string,
        unknown
      >;
    const observedProperties = await read();
    mutate?.();
    const aws = await read();
    const outcomes: Array<{ kind: string; changes?: Array<{ path: string }> }> = [];
    await compareDriftReadback({
      region: 'us-east-1',
      resolvePrincipalUniqueId: () => Promise.resolve(undefined),
      outcomes: outcomes as never,
      logger: childLogger as never,
      secretResolvers: {} as never,
      producerRegions: { regions: [], complete: true },
      stackSecretNames: new Map(),
      resource: {
        resourceType: TYPE,
        physicalId,
        properties,
        observedProperties,
        attributes: {},
      } as never,
      logicalId: 'Sg',
      provider,
      secrets: new Map(),
      printing: new Map(),
      aws,
    });
    expect(outcomes).toHaveLength(1);
    return (outcomes[0]!.changes ?? []).map((c) => c.path);
  };

  it.each(SHAPE_NAMES)('%s reads no drift right after the create', async (shape) => {
    expect(await drifted(shape)).toEqual([]);
  });

  it.each(
    SHAPE_NAMES.filter(
      (s) => declaresRules(s) && !SHAPES[s]!.some((r) => r['CidrIpv6'] !== undefined)
    )
  )(
    '%s: a ::/0 allow-all egress added out of band is drift',
    async (shape) => {
      expect(
        await drifted(shape, () => fake.groups.get('sg-1')!.push({ ...IPV6_DEFAULT, d: 'oob' }))
      ).toContain('SecurityGroupEgress');
    }
  );
});

describe('a group an earlier cdkd left holding the ::/0 default (go-to-k/cdkd#8533)', () => {
  it.each(
    SHAPE_NAMES.filter(
      (s) => declaresRules(s) && !SHAPES[s]!.some((r) => r['CidrIpv6'] !== undefined)
    )
  )('%s: the drift revert (previous = the readback) revokes it', async (shape) => {
    use(true, 'answers');
    const properties = bag(shape);
    const { physicalId } = await provider.create('Sg', TYPE, properties);
    fake.groups.get(physicalId)!.push({ ...IPV6_DEFAULT });
    const readback = (await provider.readCurrentState(physicalId, 'Sg', TYPE, properties)) as Record<
      string,
      unknown
    >;
    await provider.update('Sg', physicalId, TYPE, properties, readback, {
      desiredFromAwsReadback: true,
    } as never);
    expect(live(physicalId)).toEqual(expected(shape, true));
  });

  it('a deploy that changes another member leaves it, as CloudFormation does (measured)', async () => {
    use(true, 'answers');
    const { physicalId } = await provider.create('Sg', TYPE, bag('cdkNoTraffic'));
    fake.groups.get(physicalId)!.push({ ...IPV6_DEFAULT });
    await provider.update('Sg', physicalId, TYPE, bag('httpsOnly'), bag('cdkNoTraffic'));
    expect(live(physicalId)).toEqual([...expected('httpsOnly', true), render(IPV6_DEFAULT)].sort());
  });
});

describe('a baseline an earlier cdkd captured holding the ::/0 default (go-to-k/cdkd#8533)', () => {
  /** Drift of a group whose live egress and baseline both read `baseline`, plus `added` live only. */
  const driftWithBaseline = async (
    shape: string,
    baselineExtra: Entry[],
    liveExtra: Entry[] = []
  ): Promise<{ paths: string[]; physicalId: string; properties: Record<string, unknown> }> => {
    use(true, 'answers');
    const properties = bag(shape);
    const { physicalId } = await provider.create('Sg', TYPE, properties);
    const egress = fake.groups.get(physicalId)!;
    egress.push(...baselineExtra.map((e) => ({ ...e })));
    const read = async () =>
      (await provider.readCurrentState(physicalId, 'Sg', TYPE, properties)) as Record<
        string,
        unknown
      >;
    const observedProperties = await read();
    egress.push(...liveExtra.map((e) => ({ ...e })));
    const aws = await read();
    const outcomes: Array<{ kind: string; changes?: Array<{ path: string }> }> = [];
    await compareDriftReadback({
      region: 'us-east-1',
      resolvePrincipalUniqueId: () => Promise.resolve(undefined),
      outcomes: outcomes as never,
      logger: childLogger as never,
      secretResolvers: {} as never,
      producerRegions: { regions: [], complete: true },
      stackSecretNames: new Map(),
      resource: {
        resourceType: TYPE,
        physicalId,
        properties,
        observedProperties,
        attributes: {},
      } as never,
      logicalId: 'Sg',
      provider,
      secrets: new Map(),
      printing: new Map(),
      aws,
    });
    expect(outcomes).toHaveLength(1);
    return { paths: (outcomes[0]!.changes ?? []).map((c) => c.path), physicalId, properties };
  };

  it.each(['cdkNoTraffic', 'httpsOnly', 'cdkAllowAllNarrowIpv6'])(
    '%s: the ::/0 default in baseline and live is reported',
    async (shape) => {
      expect((await driftWithBaseline(shape, [IPV6_DEFAULT])).paths).toContain(
        'SecurityGroupEgress'
      );
    }
  );

  // A record refreshed after AWS added the rule looks the same as the one an earlier cdkd left.
  it.each(['cdkAllowAll', 'exactIpv4Default'])(
    '%s (allows all IPv4): the ::/0 default in baseline and live reads clean',
    async (shape) => {
      expect((await driftWithBaseline(shape, [IPV6_DEFAULT])).paths).toEqual([]);
    }
  );

  it.each(['cdkAllowAllDualStack', 'exactIpv6Default'])(
    '%s (declares ::/0): reads clean',
    async (shape) => {
      expect((await driftWithBaseline(shape, [])).paths).toEqual([]);
    }
  );

  it.each(['undeclared', 'empty'])(
    '%s (no egress rule declared): both defaults in baseline and live read clean',
    async (shape) => {
      expect((await driftWithBaseline(shape, [])).paths).toEqual([]);
    }
  );

  it('a described ::/0 rule in the baseline (not the default) reads clean', async () => {
    expect((await driftWithBaseline('cdkNoTraffic', [{ ...IPV6_DEFAULT, d: 'ops' }])).paths).toEqual(
      []
    );
  });

  it('an out-of-band ::/0 added after a clean capture is still reported', async () => {
    expect((await driftWithBaseline('cdkNoTraffic', [], [IPV6_DEFAULT])).paths).toContain(
      'SecurityGroupEgress'
    );
  });

  it('the pair canonicalizer changes only the baseline, and the revert it feeds revokes the rule', async () => {
    const { physicalId, properties } = await driftWithBaseline('cdkNoTraffic', [IPV6_DEFAULT]);
    const live = (await provider.readCurrentState(physicalId, 'Sg', TYPE, properties)) as Record<
      string,
      unknown
    >;
    const pair = await provider.canonicalizeDriftPair!(TYPE, live, live, properties);
    expect(pair.aws).toBe(live);
    expect(JSON.stringify(pair.baseline['SecurityGroupEgress'])).not.toContain('::/0');
    await provider.update('Sg', physicalId, TYPE, pair.baseline, live, {
      desiredFromAwsReadback: true,
    } as never);
    expect(live_(physicalId)).toEqual(expected('cdkNoTraffic', true));
  });
});

function live_(groupId: string): string[] {
  return fake.groups.get(groupId)!.map(render).sort();
}

describe('the pair canonicalizer is idempotent (go-to-k/cdkd#8533)', () => {
  // A revert records its baseline output (`revert-pair-baseline.ts`), which
  // the next drift canonicalizes again: a second pass that changed it again
  // would be phantom drift.
  const EXTRAS: Record<string, Entry[]> = {
    none: [],
    legacyDefault: [IPV6_DEFAULT],
    describedV6: [{ ...IPV6_DEFAULT, d: 'ops' }],
  };
  it.each(SHAPE_NAMES.flatMap((shape) => Object.keys(EXTRAS).map((extra) => ({ shape, extra }))))(
    '$shape with baseline extra $extra',
    async ({ shape, extra }) => {
      use(true, 'answers');
      const properties = bag(shape);
      const { physicalId } = await provider.create('Sg', TYPE, properties);
      fake.groups.get(physicalId)!.push(...EXTRAS[extra]!.map((e) => ({ ...e })));
      const b = (await provider.readCurrentState(physicalId, 'Sg', TYPE, properties)) as Record<
        string,
        unknown
      >;
      const once = await provider.canonicalizeDriftPair!(TYPE, b, b, properties);
      const twice = await provider.canonicalizeDriftPair!(TYPE, once.baseline, once.aws, properties);
      expect(twice.baseline).toEqual(once.baseline);
      expect(twice.aws).toEqual(once.aws);
    }
  );
});

describe('a drift revert of an emptied group (go-to-k/cdkd#8631)', () => {
  // The revert's previous side is the live read, never a declaration: its
  // `[]` is a group stripped out of band, and putting the defaults back is
  // the rule diff's authorize alone, never a revoke first.
  it.each(VPCS)('IPv6 VPC=%s: re-authorizes the defaults, revoking nothing', async (vpcIpv6) => {
    use(vpcIpv6, 'answers');
    const properties = bag('undeclared');
    const { physicalId } = await provider.create('Sg', TYPE, properties);
    const baseline = (await provider.readCurrentState(physicalId, 'Sg', TYPE, properties)) as Record<
      string,
      unknown
    >;
    fake.groups.set(physicalId, []);
    const emptied = (await provider.readCurrentState(physicalId, 'Sg', TYPE, properties)) as Record<
      string,
      unknown
    >;
    fake.calls.length = 0;
    await provider.update('Sg', physicalId, TYPE, baseline, emptied, {
      desiredFromAwsReadback: true,
    });
    expect(fake.calls.filter((c) => c.startsWith('revoke'))).toEqual([]);
    expect(live(physicalId)).toEqual(expected('undeclared', vpcIpv6));
  });
});

describe('an IPv6 block the VPC gains after the group was recorded (go-to-k/cdkd#8911)', () => {
  type Bag = Record<string, unknown>;
  const strip = (b: Bag, a: Bag, p: Bag) =>
    stripSiblingOwnedParentMembers(TYPE, 'sg-1', b, a, p, undefined);
  const pairs = {
    sdk: (b: Bag, a: Bag, p: Bag) => {
      const own = strip(b, a, p);
      return provider.canonicalizeDriftPair!(TYPE, own.baseline, own.aws, p);
    },
    cc: (b: Bag, a: Bag, p: Bag) => {
      const own = strip(b, a, p);
      return new CloudControlProvider().canonicalizeDriftPair(TYPE, own.baseline, own.aws, p);
    },
  };
  const PORT_22: Entry = { p: 'tcp', f: 22, t: 22, v4: '10.0.0.0/8' };

  /** Record the group in an IPv4 VPC, associate the block, then change egress outside cdkd. */
  const recorded = async (
    shape: string,
    outside: (egress: Entry[]) => Entry[] = (e) => e
  ): Promise<{ id: string; properties: Bag; baseline: Bag; aws: Bag }> => {
    use(false, 'answers');
    const properties = bag(shape);
    const { physicalId: id } = await provider.create('Sg', TYPE, properties);
    const read = async () => (await provider.readCurrentState(id, 'Sg', TYPE, properties)) as Bag;
    const baseline = await read();
    fake.associateIpv6();
    fake.groups.set(id, outside(fake.groups.get(id)!));
    return { id, properties, baseline, aws: await read() };
  };
  const egress = (b: Bag): string[] =>
    (b['SecurityGroupEgress'] as unknown[]).map((r) => JSON.stringify(r)).sort();
  const cases = SHAPE_NAMES.filter((shape) => shape !== 'cdkAllowAllNarrowIpv6').flatMap((shape) =>
    (['sdk', 'cc'] as const).map((route) => ({ shape, route }))
  );

  it.each(cases)('$shape on $route: the rule AWS added is not drift', async ({ shape, route }) => {
    const { properties, baseline, aws } = await recorded(shape);
    const pair = await pairs[route](baseline, aws, properties);
    expect(egress(pair.baseline)).toEqual(egress(pair.aws));
    const again = await pairs[route](pair.baseline, pair.aws, properties);
    expect(again.baseline).toEqual(pair.baseline);
  });

  it.each(cases)(
    '$shape on $route: another rule added outside cdkd is drift, and its revert keeps ::/0',
    async ({ shape, route }) => {
      const before = await recorded(shape);
      const want = live(before.id);
      const { id, properties, baseline, aws } = await recorded(shape, (e) => [...e, PORT_22]);
      const pair = await pairs[route](baseline, aws, properties);
      expect(egress(pair.baseline)).not.toEqual(egress(pair.aws));
      await provider.update('Sg', id, TYPE, pair.baseline, aws, {
        desiredFromAwsReadback: true,
      } as never);
      expect(live(id)).toEqual(want);
    }
  );

  it.each(cases.filter(({ shape }) => ['undeclared', 'empty', 'cdkAllowAll'].includes(shape)))(
    '$shape on $route: a described ::/0 rule is still drift',
    async ({ shape, route }) => {
      const { properties, baseline, aws } = await recorded(shape, (e) =>
        e.map((r) => (r.v6 === undefined ? r : { ...r, d: 'ops' }))
      );
      const pair = await pairs[route](baseline, aws, properties);
      expect(egress(pair.baseline)).not.toEqual(egress(pair.aws));
    }
  );

  it.each(['sdk', 'cc'] as const)(
    'a template limiting IPv6 egress on %s: the rule AWS added is drift, and its revert removes it',
    async (route) => {
      const { id, properties, baseline, aws } = await recorded('cdkAllowAllNarrowIpv6');
      expect(live(id)).toContain(render(IPV6_DEFAULT));
      const pair = await pairs[route](baseline, aws, properties);
      expect(pair.baseline).toEqual(baseline);
      await provider.update('Sg', id, TYPE, pair.baseline, aws, {
        desiredFromAwsReadback: true,
      } as never);
      expect(live(id)).toEqual(expected('cdkAllowAllNarrowIpv6', true));
    }
  );

  it.each([
    { IpProtocol: 'tcp', FromPort: 443, ToPort: 443, CidrIp: '10.0.0.0/8' },
    '***',
    [
      { IpProtocol: '-1', CidrIp: '0.0.0.0/0' },
      { IpProtocol: 'tcp', FromPort: 443, ToPort: 443, DestinationPrefixListId: 'pl-1' },
    ],
  ])(
    'a declaration that is no list, or limits egress by a prefix list (%j), keeps ::/0 reported',
    async (declared) => {
      const { baseline, aws } = await recorded('undeclared');
      const pair = await pairs.sdk(baseline, aws, {
        SecurityGroupEgress: declared,
      });
      expect(pair.baseline).toEqual(baseline);
    }
  );

  it.each(['cdkNoTraffic', 'httpsOnly'])(
    '%s: a ::/0 rule added outside cdkd is still drift, and its revert removes it',
    async (shape) => {
      for (const route of ['sdk', 'cc'] as const) {
        const { id, properties, baseline, aws } = await recorded(shape, (e) => [
          ...e,
          { ...IPV6_DEFAULT },
        ]);
        const pair = await pairs[route](baseline, aws, properties);
        expect(egress(pair.baseline)).not.toEqual(egress(pair.aws));
        await provider.update('Sg', id, TYPE, pair.baseline, aws, {
          desiredFromAwsReadback: true,
        } as never);
        expect(live(id)).toEqual(expected(shape, false));
      }
    }
  );

  it('a recorded ::/0 rule someone removed is still drift', async () => {
    const { properties, aws } = await recorded('undeclared');
    const { baseline } = await recorded('undeclared');
    const pair = await pairs.sdk(aws, baseline, properties);
    expect(egress(pair.baseline)).not.toEqual(egress(pair.aws));
  });
});
