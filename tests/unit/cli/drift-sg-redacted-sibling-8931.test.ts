import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';
import type { ResourceState, StackState } from '../../../src/types/state.js';

/**
 * go-to-k/cdkd#8931: `cdkd drift` and its write modes over a group whose separate rule holds a
 * redacted address, through the real `EC2Provider`, over a mocked EC2.
 */

vi.mock('../../../src/cli/commands/drift/revert-verify.js', () => ({
  verifyRevertedStack: vi.fn(async () => ({ notApplied: 0, unverified: 0 })),
}));

const mockEc2Send = vi.hoisted(() => vi.fn());
const lines = vi.hoisted((): string[] => []);
const saveState = vi.hoisted(() => vi.fn());

vi.mock('../../../src/utils/logger.js', () => {
  const log = (...args: unknown[]): void => void lines.push(args.map(String).join(' '));
  const logger = { setLevel: () => {}, debug: log, info: log, warn: log, error: log };
  return {
    reserveStdoutForPayload: () => {},
    getLogger: () => ({ ...logger, child: () => logger }),
  };
});
vi.mock('../../../src/cli/config-loader.js', () => ({
  resolveStateBucketWithDefault: vi.fn(async () => 'test-bucket'),
}));
vi.mock('../../../src/utils/aws-clients.js', () => ({
  AwsClients: vi.fn(() => ({ s3: {}, ec2: { send: mockEc2Send }, destroy: vi.fn() })),
  setAwsClients: vi.fn(),
  runWithStackAwsClients: (_clients: unknown, fn: () => unknown) => fn(),
  getAwsClients: () => ({ ec2: { send: mockEc2Send }, ec2SingleSend: { send: mockEc2Send } }),
}));
const mockGetState = vi.hoisted(() => vi.fn());
const listStacks = vi.hoisted(() => vi.fn());
vi.mock('../../../src/state/s3-state-backend.js', () => ({
  S3StateBackend: vi.fn(() => ({
    destroyClient: vi.fn(),
    getState: mockGetState,
    listStacks,
    verifyBucketExists: vi.fn(async () => undefined),
    saveState,
  })),
}));
vi.mock('../../../src/state/lock-manager.js', () => ({
  LockManager: vi.fn(() => ({
    acquireLock: vi.fn(async () => true),
    releaseLock: vi.fn(async () => undefined),
  })),
}));
const providerOf = vi.hoisted(() => vi.fn());
vi.mock('../../../src/provisioning/provider-registry.js', () => ({
  ProviderRegistry: vi.fn(() => ({
    getProviderFor: (input: { resourceType: string }) => ({
      provider: providerOf(input.resourceType),
      provisionedBy: 'sdk',
    }),
    getProvider: providerOf,
    shouldSkipResource: () => false,
    setCustomResourceResponseBucket: vi.fn(),
  })),
}));
vi.mock('../../../src/provisioning/register-providers.js', () => ({
  loadProviderClasses: vi.fn(async () => ({})),
  registerAllProviders: vi.fn(),
}));
vi.mock('../../../src/provisioning/cloud-control-provider.js', () => ({
  CloudControlProvider: vi.fn(() => ({ readCurrentState: vi.fn(async () => undefined) })),
}));

import { createDriftCommand } from '../../../src/cli/commands/drift.js';
import { EC2Provider } from '../../../src/provisioning/providers/ec2-provider.js';

const GROUP = 'sg-0aaaaaaaaaaaaaaaa';
const SECRET = '198.51.100.7/32';
const OLD_SECRET = '198.51.100.99/32';
const RULE_ID = 'sgr-0123456789abcdef0';

interface Live {
  id: string;
  port: number;
  cidr: string;
}
const INLINE: Live = { id: 'sgr-0a', port: 22, cidr: '10.0.0.0/8' };
const SIBLING: Live = { id: RULE_ID, port: 443, cidr: SECRET };
const ADDED: Live = { id: 'sgr-0b', port: 443, cidr: '192.0.2.1/32' };

let live: Live[] = [];
let revoked: string[] = [];
let authorized: string[] = [];
let listingError: Error | undefined;

const cfn = (r: Live): Record<string, unknown> => ({
  IpProtocol: 'tcp',
  FromPort: r.port,
  ToPort: r.port,
  CidrIp: r.cidr,
});

async function ec2(cmd: { constructor: { name: string }; input: Record<string, unknown> }) {
  const name = cmd.constructor.name;
  if (name === 'DescribeSecurityGroupRulesCommand') {
    if (listingError) throw listingError;
    return {
      SecurityGroupRules: live.map((r) => ({
        SecurityGroupRuleId: r.id,
        GroupId: GROUP,
        IsEgress: false,
        IpProtocol: 'tcp',
        FromPort: r.port,
        ToPort: r.port,
        CidrIpv4: r.cidr,
      })),
    };
  }
  if (name === 'DescribeSecurityGroupsCommand') {
    return {
      SecurityGroups: [
        {
          GroupId: GROUP,
          GroupName: 'A',
          Description: 'A',
          VpcId: 'vpc-1',
          IpPermissions: live.map((r) => ({
            IpProtocol: 'tcp',
            FromPort: r.port,
            ToPort: r.port,
            IpRanges: [{ CidrIp: r.cidr }],
          })),
          IpPermissionsEgress: [],
        },
      ],
    };
  }
  const write = /^(Revoke|Authorize)SecurityGroupIngressCommand$/.exec(name);
  if (write) {
    const perm = (cmd.input['IpPermissions'] as Array<{ FromPort: number; IpRanges: Array<{ CidrIp: string }> }>)[0]!;
    const cidr = perm.IpRanges[0]!.CidrIp;
    (write[1] === 'Revoke' ? revoked : authorized).push(cidr);
    live =
      write[1] === 'Revoke'
        ? live.filter((r) => r.cidr !== cidr)
        : [...live, { id: 'sgr-0c', port: perm.FromPort, cidr }];
  }
  return {};
}

function record(baseline: Live[], cidr: string, id: string | undefined): StackState {
  const group: ResourceState = {
    physicalId: GROUP,
    resourceType: 'AWS::EC2::SecurityGroup',
    properties: { GroupDescription: 'A', VpcId: 'vpc-1', SecurityGroupIngress: [cfn(INLINE)] },
    observedProperties: {
      GroupName: 'A',
      GroupDescription: 'A',
      VpcId: 'vpc-1',
      SecurityGroupIngress: baseline.map(cfn),
      SecurityGroupEgress: [],
    },
  } as unknown as ResourceState;
  const rule = {
    physicalId: `${GROUP}|tcp|443|443`,
    resourceType: 'AWS::EC2::SecurityGroupIngress',
    properties: { ...cfn(SIBLING), GroupId: GROUP, CidrIp: cidr },
    ...(id && { attributes: { Id: id } }),
  } as unknown as ResourceState;
  return {
    version: 18,
    stackName: 'TestStack',
    region: 'us-east-1',
    resources: { Group: group, Rule: rule },
    outputs: {},
    lastModified: 0,
  } as StackState;
}

async function drift(...flags: string[]): Promise<{ code: number; text: string }> {
  const original = process.stdout.write.bind(process.stdout);
  let stdout = '';
  lines.length = 0;
  process.stdout.write = ((chunk: string | Uint8Array) => {
    stdout += String(chunk);
    return true;
  }) as typeof process.stdout.write;
  const before = exitSpy.mock.calls.length;
  try {
    const cmd = createDriftCommand();
    cmd.exitOverride();
    await cmd.parseAsync(['TestStack', ...flags], { from: 'user' });
  } catch {
    // The command exits through the stubbed `process.exit`.
  } finally {
    process.stdout.write = original;
  }
  const calls = exitSpy.mock.calls.slice(before);
  return { code: Number(calls.at(-1)?.[0] ?? 0), text: `${stdout}\n${lines.join('\n')}` };
}

let exitSpy: ReturnType<typeof vi.spyOn>;
const names = (): string[] =>
  mockEc2Send.mock.calls.map(([c]) => (c as { constructor: { name: string } }).constructor.name);

beforeEach(() => {
  revoked = [];
  authorized = [];
  listingError = undefined;
  mockEc2Send.mockImplementation(ec2);
  saveState.mockResolvedValue('"etag-2"');
  listStacks.mockResolvedValue([{ stackName: 'TestStack', region: 'us-east-1' }]);
  const provider = new EC2Provider();
  providerOf.mockImplementation((type: string) =>
    type === 'AWS::EC2::SecurityGroup'
      ? provider
      : { readCurrentState: async (_p: string, _l: string, _t: string, own: unknown) => own }
  );
  exitSpy = vi.spyOn(process, 'exit').mockImplementation((() => {
    throw new Error('__exit__');
  }) as never);
});
afterEach(() => {
  exitSpy.mockRestore();
});

// A mask, unlike a reference, needs no secret lookup in the sibling's own comparison.
const HIDDEN = '***';

describe.each([
  ['with the recorded rule id', RULE_ID],
  ['with no recorded rule id', undefined],
])('a redacted separate rule %s', (_label, id) => {
  const use = (baseline: Live[]): void => {
    mockGetState.mockImplementation(async () => ({
      state: record(baseline, HIDDEN, id),
      etag: '"etag-1"',
    }));
  };

  it('is no drift and is not printed', async () => {
    live = [INLINE, SIBLING];
    use([INLINE]);
    for (const flags of [[], ['--json']]) {
      const { code, text } = await drift(...flags);
      expect(code).toBe(0);
      expect(text).not.toContain(SECRET);
    }
  });

  it('is not printed from a baseline that already holds it, and --accept heals that', async () => {
    live = [INLINE, SIBLING, { id: 'sgr-0d', port: 8443, cidr: '192.0.2.9/32' }];
    use([INLINE, SIBLING, { ...SIBLING, cidr: OLD_SECRET }]);
    const { code, text } = await drift('--accept', '--yes');
    expect(code).toBe(0);
    expect(text).toContain('192.0.2.9/32');
    expect(text).not.toMatch(/198\.51\.100\./);
    const saved = JSON.stringify(saveState.mock.calls[0]![2]);
    expect(saved).toContain('192.0.2.9/32');
    expect(saved).not.toMatch(/198\.51\.100\./);
  });

  it('is neither revoked nor re-authorized by --revert', async () => {
    live = [SIBLING];
    use([INLINE, { ...SIBLING, cidr: OLD_SECRET }]);
    await drift('--revert', '--yes');
    expect(authorized).toEqual([INLINE.cidr]);
    expect(revoked).toEqual([]);
  });
});

describe('a rule someone added on the same protocol and port', () => {
  beforeEach(() => {
    live = [INLINE, SIBLING, ADDED];
  });
  const use = (id: string | undefined): void => {
    mockGetState.mockResolvedValue({ state: record([INLINE], HIDDEN, id), etag: '"e"' });
  };

  it('is reported and reverted when the rule id tells it from the sibling', async () => {
    use(RULE_ID);
    const report = await drift();
    expect(report.code).toBe(1);
    expect(report.text).toContain(ADDED.cidr);
    expect(report.text).not.toContain(SECRET);
    await drift('--revert', '--yes');
    expect(revoked).toEqual([ADDED.cidr]);
  });

  it('is not stored by --accept, which says so', async () => {
    use(RULE_ID);
    const { text } = await drift('--accept', '--yes');
    expect(text).toContain('was NOT recorded');
    expect(JSON.stringify(saveState.mock.calls)).not.toContain(ADDED.cidr);
  });

  it.each([
    ['the sibling has no recorded id', undefined, undefined, 'is compared only in part'],
    ['the rules cannot be listed', RULE_ID, new Error('denied'), 'could not be read with their ids'],
    ['the group no longer holds the id', 'sgr-0ff', undefined, 'may be its own is not compared'],
  ])('is not compared, with a notice, when %s', async (_l, id, error, notice) => {
    use(id);
    listingError = error;
    const { code, text } = await drift();
    expect(code).toBe(0);
    expect(text).toContain(notice);
    expect(text).not.toContain(SECRET);
  });
});

describe('a redacted rule recorded in another stack', () => {
  beforeEach(() => {
    listStacks.mockResolvedValue([
      { stackName: 'TestStack', region: 'us-east-1' },
      { stackName: 'Other', region: 'us-east-1' },
    ]);
    mockGetState.mockImplementation(async (stack: string) => {
      const state = record([INLINE, SIBLING], HIDDEN, undefined);
      const { Group, Rule } = state.resources;
      const own = stack === 'Other' ? { Rule: Rule! } : { Group: Group! };
      return { state: { ...state, stackName: stack, resources: own }, etag: '"e"' };
    });
  });

  it.each(['--accept', '--revert'])('is not stored or revoked by %s', async (mode) => {
    live = [SIBLING, { id: 'sgr-0d', port: 8443, cidr: '192.0.2.9/32' }];
    const { text } = await drift(mode, '--yes');
    expect(text).not.toContain(SECRET);
    expect(revoked).not.toContain(SECRET);
    expect(saveState).toHaveBeenCalled();
    expect(JSON.stringify(saveState.mock.calls)).not.toContain(SECRET);
  });
});

describe('AWS calls', () => {
  it('lists rules by id only for a group a redacted rule may be on', async () => {
    const provider = new EC2Provider();
    const read = (cidr: string, groupId: string, afterOwnWrite: boolean) =>
      provider.readCurrentState!(GROUP, 'Group', 'AWS::EC2::SecurityGroup', {}, {
        afterOwnWrite,
        siblings: {
          Rule: {
            resourceType: 'AWS::EC2::SecurityGroupIngress',
            physicalId: RULE_ID,
            properties: { ...cfn(SIBLING), CidrIp: cidr, GroupId: groupId },
          },
        },
      });
    live = [SIBLING];
    for (const [cidr, group, own, calls] of [
      [HIDDEN, GROUP, false, 1],
      [HIDDEN, 'sg-other', false, 0],
      [HIDDEN, GROUP, true, 0],
    ] as const) {
      mockEc2Send.mockClear();
      const bag = await read(cidr, group, own);
      expect(names().filter((n) => n === 'DescribeSecurityGroupRulesCommand')).toHaveLength(calls);
      expect(JSON.stringify(bag).includes(SECRET)).toBe(group !== GROUP);
    }
  });
});
