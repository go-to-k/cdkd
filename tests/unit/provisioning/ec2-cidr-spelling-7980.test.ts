/**
 * go-to-k/cdkd#7980: EC2 stores a CIDR in ONE spelling (IPv4 host bits
 * cleared; IPv6 lower-case, compressed, host bits cleared — measured
 * us-east-1 2026-12-10, `src/provisioning/providers/ec2/cidr-spelling.ts`),
 * while a template and the route id packing it keep the user's spelling.
 *
 * Generated over the class's input space: every non-canonical spelling of a
 * set of networks, driven through EACH entry point that compares a
 * template- or id-borne CIDR with what EC2 reports — the drift read, the
 * orphan absence read, the import verification, `update()`'s in-place arm and
 * the drift comparison of every CIDR key EC2Provider reads back — and a
 * different network through the same doors, which must still differ.
 */
import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';
import {
  CreateRouteCommand,
  DeleteRouteCommand,
  DescribeRouteTablesCommand,
  ReplaceRouteCommand,
} from '@aws-sdk/client-ec2';

const { mockSend } = vi.hoisted(() => ({ mockSend: vi.fn() }));

vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => {
    const ec2 = { send: mockSend, config: { region: () => Promise.resolve('us-east-1') } };
    return { ec2, ec2SingleSend: ec2 };
  },
}));

vi.mock('../../../src/utils/logger.js', () => {
  const childLogger = {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    child: vi.fn(function (this: unknown) {
      return this;
    }),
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
import { EC2_DRIFT_CIDR_KEYS } from '../../../src/provisioning/providers/ec2/cidr-spelling.js';
import { calculateResourceDrift } from '../../../src/analyzer/drift-calculator.js';
import { RESOURCE_NOT_FOUND } from '../../../src/types/resource.js';
import type { ResourceProvider } from '../../../src/types/resource.js';

// ---- the input space, built from the canonical form so the expectation is known by construction

type Case = { family: 'v4' | 'v6'; spelling: string; canonical: string; other: string };

const v4Int = (dotted: string): number =>
  dotted.split('.').reduce((acc, octet) => ((acc << 8) | Number(octet)) >>> 0, 0);
const v4Dotted = (n: number): string =>
  [n >>> 24, (n >>> 16) & 0xff, (n >>> 8) & 0xff, n & 0xff].join('.');

const V4_NETWORKS: Array<[string, number]> = [
  ['10.9.0.0', 24],
  ['172.16.32.0', 20],
  ['192.168.1.128', 25],
  ['100.68.0.0', 18],
  ['10.0.0.0', 8],
  ['0.0.0.0', 0],
];

function v4Cases(): Case[] {
  const out: Case[] = [];
  for (const [network, prefix] of V4_NETWORKS) {
    const base = v4Int(network);
    const size = 2 ** (32 - prefix);
    const canonical = `${network}/${prefix}`;
    // The next network of the same size (the first one for /0 has no neighbour: use a /1).
    const other = prefix === 0 ? '128.0.0.0/1' : `${v4Dotted((base + size) >>> 0)}/${prefix}`;
    for (const offset of [1, 5, size - 1]) {
      out.push({
        family: 'v4',
        spelling: `${v4Dotted((base + offset) >>> 0)}/${prefix}`,
        canonical,
        other,
      });
    }
  }
  return out;
}

const V6_NETWORKS: Array<[string[], number]> = [
  // Eight groups, canonical lower-case without leading zeros.
  [['2001', 'db8', '0', '0', '0', '0', '0', '0'], 64],
  [['2001', 'db8', '1234', '5600', '0', '0', '0', '0'], 56],
  [['2600', '1f18', '40c1', 'a800', '0', '0', '0', '0'], 56],
  [['fd00', '0', '0', '0', '0', '0', '0', '0'], 8],
  [['2001', 'db8', 'abcd', '12', '0', '0', '0', '0'], 64],
];

const compress = (groups: string[]): string => {
  // RFC 5952: the longest run (>= 2) of zero groups, the first on a tie.
  let best = -1;
  let bestLen = 1;
  for (let i = 0; i < 8; ) {
    if (groups[i] !== '0') {
      i++;
      continue;
    }
    let j = i;
    while (j < 8 && groups[j] === '0') j++;
    if (j - i > bestLen) {
      best = i;
      bestLen = j - i;
    }
    i = j;
  }
  if (best < 0) return groups.join(':');
  return `${groups.slice(0, best).join(':')}::${groups.slice(best + bestLen).join(':')}`;
};

function v6Cases(): Case[] {
  const out: Case[] = [];
  for (const [groups, prefix] of V6_NETWORKS) {
    const canonical = `${compress(groups)}/${prefix}`;
    const otherGroups = [...groups];
    // Bump the group holding the prefix's last network bit.
    const g = Math.floor((prefix - 1) / 16);
    const bit = 15 - ((prefix - 1) % 16);
    otherGroups[g] = (parseInt(groups[g]!, 16) ^ (1 << bit)).toString(16);
    const other = `${compress(otherGroups)}/${prefix}`;
    const withHost = [...groups];
    withHost[7] = '5';
    const spellings = [
      `${compress(groups).toUpperCase()}/${prefix}`, // case
      `${groups.join(':')}/${prefix}`, // uncompressed
      `${groups.map((x) => x.padStart(4, '0')).join(':')}/${prefix}`, // leading zeros
      `${groups.map((x) => x.padStart(4, '0').toUpperCase()).join(':')}/${prefix}`,
      `${compress(withHost)}/${prefix}`, // host bits
      `${withHost.join(':').toUpperCase()}/${prefix}`,
    ];
    for (const spelling of spellings) out.push({ family: 'v6', spelling, canonical, other });
  }
  return out;
}

const CASES = [...v4Cases(), ...v6Cases()];
const RTB = 'rtb-0abc';
const destKey = (c: Case) =>
  c.family === 'v4' ? 'DestinationCidrBlock' : 'DestinationIpv6CidrBlock';

/** EC2 answering a table holding the canonical route, a propagated and a local one beside it. */
function answerRoutes(c: Case) {
  mockSend.mockImplementation(async (command: unknown) => {
    if (command instanceof DescribeRouteTablesCommand) {
      return {
        RouteTables: [
          {
            RouteTableId: RTB,
            Routes: [
              { DestinationCidrBlock: '10.98.0.0/16', GatewayId: 'local', Origin: 'CreateRouteTable' },
              { [destKey(c)]: c.canonical, GatewayId: 'igw-1', Origin: 'CreateRoute' },
            ],
          },
        ],
      };
    }
    return {};
  });
}

describe('EC2 CIDR spelling (#7980)', () => {
  let provider: EC2Provider;
  beforeEach(() => {
    mockSend.mockReset();
    provider = new EC2Provider();
  });

  it('generates a non-canonical input space (every spelling differs from its network)', () => {
    expect(CASES.length).toBeGreaterThanOrEqual(45);
    for (const c of CASES) {
      expect(c.spelling).not.toBe(c.canonical);
      expect(c.other).not.toBe(c.canonical);
    }
  });

  describe.each(CASES)('$spelling (EC2 holds $canonical)', (c) => {
    it('the drift read finds the live route and reports it', async () => {
      answerRoutes(c);
      const result = await provider.readCurrentState(`${RTB}|${c.spelling}`, 'R', 'AWS::EC2::Route');
      expect(result).not.toBe(RESOURCE_NOT_FOUND);
      expect(result).toMatchObject({ RouteTableId: RTB, [destKey(c)]: c.canonical, GatewayId: 'igw-1' });
    });

    it('the drift read misses a different network', async () => {
      answerRoutes(c);
      const result = await provider.readCurrentState(`${RTB}|${c.other}`, 'R', 'AWS::EC2::Route');
      expect(result).toBe(RESOURCE_NOT_FOUND);
    });

    it('the orphan absence read holds the route, and not a different network', async () => {
      answerRoutes(c);
      const absent = (dest: string) =>
        provider.readResourceAbsence(`${RTB}|${dest}`, 'AWS::EC2::Route', {
          expectedRegion: 'us-east-1',
        });
      expect(await absent(c.spelling)).toBe(false);
      expect(await absent(c.other)).toBe(true);
    });

    it('the import verification finds the route, and not a different network', async () => {
      answerRoutes(c);
      const verify = (dest: string) =>
        (
          provider as unknown as {
            verifyExplicit(l: string, t: string, id: string, p: Record<string, unknown>): Promise<unknown>;
          }
        ).verifyExplicit('R', 'AWS::EC2::Route', `${RTB}|${dest}`, {});
      expect(await verify(c.spelling)).not.toBeNull();
      expect(await verify(c.other)).toBeNull();
    });

    it.each([
      ['id spells the template, the bag EC2 (a drift --revert baseline)', 'spelling', 'canonical'],
      ['id spells EC2, the bag the template', 'canonical', 'spelling'],
    ] as const)('update() replaces the target in place when %s', async (_n, idSide, bagSide) => {
      mockSend.mockResolvedValue({});
      const key = destKey(c);
      await provider.update(
        'R',
        `${RTB}|${c[idSide]}`,
        'AWS::EC2::Route',
        { RouteTableId: RTB, [key]: c[bagSide], NatGatewayId: 'nat-2' },
        { RouteTableId: RTB, [key]: c[bagSide], GatewayId: 'igw-1' }
      );
      const sent = mockSend.mock.calls.map(([cmd]) => cmd as unknown);
      expect(sent.some((cmd) => cmd instanceof ReplaceRouteCommand)).toBe(true);
      expect(sent.some((cmd) => cmd instanceof DeleteRouteCommand)).toBe(false);
      expect(sent.some((cmd) => cmd instanceof CreateRouteCommand)).toBe(false);
    });

    const driftKeys = Object.entries(EC2_DRIFT_CIDR_KEYS).flatMap(([type, keys]) =>
      keys
        .filter((key) => /Ipv6/.test(key) === (c.family === 'v6'))
        .map((key) => [type, key] as const)
    );

    it.each(driftKeys)('%s %s: no drift for the same network, drift for another', async (type, key) => {
      const pair = (baseline: Record<string, unknown>, aws: Record<string, unknown>) =>
        (provider as ResourceProvider).canonicalizeDriftPair!(type, baseline, aws, baseline);
      const same = await pair({ [key]: c.spelling }, { [key]: c.canonical });
      expect(calculateResourceDrift(same.baseline, same.aws)).toEqual([]);
      // The recorded bag is what --revert sends and --accept keeps: never rewritten.
      expect(same.baseline).toEqual({ [key]: c.spelling });
      const moved = await pair({ [key]: c.spelling }, { [key]: c.other });
      expect(calculateResourceDrift(moved.baseline, moved.aws)).not.toEqual([]);
    });
  });

  // A table's `local` route and a propagated one at the SAME network are no
  // Route resource's (#6854), whichever spelling the id uses.
  it.each(CASES)('$spelling: a local or propagated route at the network is not the resource', async (c) => {
    mockSend.mockImplementation(async (command: unknown) =>
      command instanceof DescribeRouteTablesCommand
        ? {
            RouteTables: [
              {
                RouteTableId: RTB,
                Routes: [
                  { [destKey(c)]: c.canonical, GatewayId: 'local', Origin: 'CreateRouteTable' },
                  { [destKey(c)]: c.canonical, GatewayId: 'vgw-1', Origin: 'EnableVgwRoutePropagation' },
                ],
              },
            ],
          }
        : {}
    );
    const id = `${RTB}|${c.spelling}`;
    expect(await provider.readCurrentState(id, 'R', 'AWS::EC2::Route')).toBe(RESOURCE_NOT_FOUND);
    expect(
      await provider.readResourceAbsence(id, 'AWS::EC2::Route', { expectedRegion: 'us-east-1' })
    ).toBe(true);
    expect(
      await (
        provider as unknown as {
          verifyExplicit(l: string, t: string, i: string, p: Record<string, unknown>): Promise<unknown>;
        }
      ).verifyExplicit('R', 'AWS::EC2::Route', id, {})
    ).toBeNull();
  });

  it('update() still deletes and re-creates for a different network', async () => {
    const c = CASES[0]!;
    mockSend.mockResolvedValue({});
    await provider.update(
      'R',
      `${RTB}|${c.spelling}`,
      'AWS::EC2::Route',
      { RouteTableId: RTB, DestinationCidrBlock: c.other, GatewayId: 'igw-1' },
      { RouteTableId: RTB, DestinationCidrBlock: c.spelling, GatewayId: 'igw-1' }
    );
    const sent = mockSend.mock.calls.map(([cmd]) => cmd as unknown);
    expect(sent.some((cmd) => cmd instanceof ReplaceRouteCommand)).toBe(false);
  });

  // The population: every CIDR-valued property EC2Provider handles is compared
  // through the shared spelling arm, or by a named arm of its own.
  it('covers every CIDR property EC2Provider handles', () => {
    const OWN_ARM: Record<string, string> = {
      'AWS::EC2::Subnet#Ipv6CidrBlock': 'canonicalizeDriftPair Subnet arm (#5778)',
      'AWS::EC2::SecurityGroupIngress#CidrIp': 'withRecordedCidrSpelling (#6854)',
      'AWS::EC2::SecurityGroupIngress#CidrIpv6': 'withRecordedCidrSpelling (#6854)',
    };
    const handled = [...provider.handledProperties].flatMap(([type, keys]) =>
      [...keys].filter((k) => /Cidr/.test(k)).map((k) => `${type}#${k}`)
    );
    const covered = new Set(
      Object.entries(EC2_DRIFT_CIDR_KEYS).flatMap(([type, keys]) => keys.map((k) => `${type}#${k}`))
    );
    expect(handled.filter((id) => !covered.has(id) && OWN_ARM[id] === undefined)).toEqual([]);
    expect(handled.length).toBeGreaterThanOrEqual(9);
  });
});
