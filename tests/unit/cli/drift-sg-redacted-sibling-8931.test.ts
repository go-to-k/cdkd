import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';
import type { ResourceState, StackState } from '../../../src/types/state.js';

/**
 * go-to-k/cdkd#8931: `cdkd drift` and its write modes over a group whose separate rule holds a
 * redacted address, through the real `EC2Provider`, over a mocked EC2.
 */

vi.mock('../../../src/cli/commands/drift/revert-verify.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../src/cli/commands/drift/revert-verify.js')>();
  const verify: typeof actual.verifyRevertedStack = (stack, region, reverted, redetect, logger) =>
    actual.verifyRevertedStack(stack, region, reverted, redetect, logger, []);
  return { ...actual, verifyRevertedStack: verify };
});
const secretsManager = vi.hoisted(() => ({ send: async () => ({ SecretString: '198.51.100.7/32' }) }));
const mockEc2Send = vi.hoisted(() => vi.fn());
const lines = vi.hoisted((): string[] => []);
const saveState = vi.hoisted(() => vi.fn());

vi.mock('../../../src/utils/logger.js', () => {
  const log = (...args: unknown[]): void => void lines.push(args.map(String).join(' '));
  const logger = { setLevel: () => {}, getLevel: () => 'info', debug: log, info: log, warn: log, error: log };
  return {
    reserveStdoutForPayload: () => {},
    getLogger: () => ({ ...logger, child: () => logger }),
  };
});
vi.mock('../../../src/cli/config-loader.js', () => ({
  resolveStateBucketWithDefault: vi.fn(async () => 'test-bucket'),
}));
vi.mock('../../../src/utils/aws-clients.js', () => ({
  AwsClients: vi.fn(() => ({ s3: {}, secretsManager, ec2: { send: mockEc2Send }, destroy: vi.fn() })),
  setAwsClients: vi.fn(),
  runWithStackAwsClients: (_clients: unknown, fn: () => unknown) => fn(),
  getAwsClients: () => ({ secretsManager, ec2: { send: mockEc2Send }, ec2SingleSend: { send: mockEc2Send } }),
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
    expect(text).not.toMatch(/198\.51\.100\./);
    if (id === undefined) {
      // Without the id the sibling's rule may be on any port, another rule on its own or not.
      expect(text).toContain('SecurityGroupIngress is compared only in part');
      expect(saveState).not.toHaveBeenCalled();
      return;
    }
    expect(text).toContain('192.0.2.9/32');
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

  it('is reported, and kept by --revert, when the rule id tells it from the sibling', async () => {
    use(RULE_ID);
    const report = await drift();
    expect(report.code).toBe(1);
    expect(report.text).toContain(ADDED.cidr);
    expect(report.text).not.toContain(SECRET);
    const revert = await drift('--revert', '--yes');
    expect(revoked).toEqual([]);
    expect(authorized).toEqual([]);
    expect(revert.code).toBe(2);
    expect(revert.text).toContain('so it was kept');
    expect(revert.text).not.toContain(SECRET);
  });

  it('is dropped from an older baseline by a save, and still not revoked', async () => {
    mockGetState.mockResolvedValue({ state: record([INLINE, ADDED], HIDDEN, RULE_ID), etag: '"e"' });
    expect((await drift()).code).toBe(0);
    live = [INLINE, SIBLING, ADDED, { id: 'sgr-0d', port: 8443, cidr: '192.0.2.9/32' }];
    await drift('--revert', '--yes');
    expect(revoked).toEqual(['192.0.2.9/32']);
  });

  it('is not stored by --accept, which says so', async () => {
    use(RULE_ID);
    const { text } = await drift('--accept', '--yes');
    expect(text).toContain('was NOT recorded');
    expect(text).toContain('0 resource(s) accepted');
    expect(saveState).not.toHaveBeenCalled();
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

describe('reading the group', () => {
  const read = (sibling: Record<string, unknown>, context: Record<string, unknown> = {}) =>
    new EC2Provider().readCurrentState!(GROUP, 'Group', 'AWS::EC2::SecurityGroup', {}, {
      siblings: {
        Rule: {
          resourceType: 'AWS::EC2::SecurityGroupIngress',
          physicalId: RULE_ID,
          properties: { ...cfn(SIBLING), CidrIp: HIDDEN, GroupId: GROUP },
          attributes: { Id: RULE_ID },
          ...sibling,
        },
      },
      ...context,
    } as never) as Promise<Record<string, unknown>>;
  const moved: Live = { ...SIBLING, port: 9443 };

  it('leaves out a sibling moved to another port, found by id or not', async () => {
    live = [INLINE, moved];
    expect(JSON.stringify(await read({}))).not.toContain(SECRET);
    for (const context of [{ afterOwnWrite: true }, {}]) {
      const bag = await read({ attributes: {} }, { ...context, previousBaseline: { SecurityGroupIngress: [cfn(INLINE)] } });
      expect(bag['SecurityGroupIngress']).toEqual([cfn(INLINE)]);
    }
  });

  it('leaves out a moved sibling while another rule holds its old port and no id is known', async () => {
    live = [INLINE, ADDED, moved];
    listingError = new Error('denied');
    const previous = { driftBaseline: { SecurityGroupIngress: [cfn(INLINE)] } };
    expect((await read({}, previous))['SecurityGroupIngress']).toEqual([cfn(INLINE)]);
  });

  it('does not trust an id when only the hidden description differs between the two reads', async () => {
    const described = (Description: string, cidr: string) => ({
      IpProtocol: 'tcp',
      FromPort: 443,
      ToPort: 443,
      IpRanges: [{ CidrIp: cidr, Description }],
    });
    mockEc2Send.mockImplementation(async (cmd: { constructor: { name: string } }) =>
      cmd.constructor.name === 'DescribeSecurityGroupRulesCommand'
        ? {
            SecurityGroupRules: [
              { SecurityGroupRuleId: RULE_ID, GroupId: GROUP, IsEgress: false, IpProtocol: 'tcp', FromPort: 443, ToPort: 443, CidrIpv4: '192.0.2.2/32', Description: 'SECRET-TEXT' },
            ],
          }
        : {
            SecurityGroups: [
              { GroupId: GROUP, IpPermissions: [described('SECRET-TEXT', '192.0.2.1/32'), described('other', '192.0.2.2/32')], IpPermissionsEgress: [] },
            ],
          }
    );
    const properties = { ...cfn(SIBLING), CidrIp: '192.0.2.1/32', Description: HIDDEN, GroupId: GROUP };
    expect(JSON.stringify(await read({ properties }))).not.toContain('SECRET-TEXT');
  });

  it('does not trust an id whose rule changed after the group was read', async () => {
    live = [INLINE, SIBLING];
    mockEc2Send.mockImplementation(async (cmd: Parameters<typeof ec2>[0]) => {
      const answer = await ec2(cmd);
      if (cmd.constructor.name === 'DescribeSecurityGroupsCommand') {
        live = [INLINE, { ...SIBLING, cidr: OLD_SECRET }];
      }
      return answer;
    });
    expect(JSON.stringify(await read({}))).not.toMatch(/198\.51\.100\./);
  });

  it('is not limited by a rule that hides its group and is on another one', async () => {
    lines.length = 0;
    live = [INLINE, ADDED];
    const elsewhere = { properties: { ...cfn(SIBLING), CidrIp: HIDDEN, GroupId: HIDDEN } };
    expect((await read(elsewhere))['SecurityGroupIngress']).toEqual([INLINE, ADDED].map(cfn));
    expect(lines.join('\n')).not.toContain('is not compared or recorded');
  });
});

describe('the redacted rule itself', () => {
  const REFERENCE = '{{resolve:secretsmanager:s:SecretString}}';
  const use = (cidr: string, extra: Partial<ResourceState> = {}): void => {
    const provider = new EC2Provider();
    providerOf.mockImplementation(() => provider);
    mockGetState.mockImplementation(async () => {
      const state = record([INLINE], cidr, RULE_ID);
      Object.assign(state.resources['Rule']!, extra);
      return { state, etag: '"e"' };
    });
  };

  it.each([
    ['a reference', REFERENCE, {}],
    ['a marked mask', HIDDEN, { noEchoLeaves: [['CidrIp']] }],
  ])('is compared by its rule id when it holds %s', async (_label, cidr, extra) => {
    use(cidr, extra as Partial<ResourceState>);
    live = [INLINE, SIBLING];
    const clean = await drift();
    expect(clean.text).not.toContain('unknown');
    expect(clean.code).toBe(0);
    live = [INLINE, { ...SIBLING, port: 9443 }];
    const changed = await drift();
    expect(changed.code).toBe(1);
    expect(changed.text).toContain('9443');
    expect(clean.text + changed.text).not.toContain(SECRET);
  });

  it('reports a changed address without either value', async () => {
    use(REFERENCE);
    live = [INLINE, { ...SIBLING, cidr: OLD_SECRET }];
    const { code, text } = await drift();
    expect(code).toBe(1);
    expect(text).not.toMatch(/198\.51\.100\./);
  });

  it('stays unknown when its mask is not marked', async () => {
    use(HIDDEN);
    live = [INLINE, SIBLING];
    const { code } = await drift();
    expect(code).toBe(2);
  });
});

describe('a rule the state keeps only as an orphan', () => {
  it('is not printed, stored or revoked', async () => {
    live = [INLINE, SIBLING, { id: 'sgr-0d', port: 8443, cidr: '192.0.2.9/32' }];
    mockGetState.mockImplementation(async () => {
      const state = record([INLINE], HIDDEN, RULE_ID);
      const { Group, Rule } = state.resources;
      const orphans = [{ logicalId: 'Rule', orphanedAt: 0, state: Rule! }];
      return { state: { ...state, resources: { Group: Group! }, orphans }, etag: '"e"' };
    });
    for (const flags of [[], ['--accept', '--yes'], ['--revert', '--yes']]) {
      expect((await drift(...flags)).text).not.toContain(SECRET);
    }
    expect(revoked).toEqual(['192.0.2.9/32']);
    expect(JSON.stringify(saveState.mock.calls)).not.toContain(SECRET);
  });
});

describe('a separate rule of a stack drift cannot read (go-to-k/cdkd#8941)', () => {
  const setUp = (observed: 'recorded' | 'none'): void => {
    listStacks.mockResolvedValue(
      ['TestStack', 'Theirs'].map((stackName) => ({ stackName, region: 'us-east-1' }))
    );
    mockGetState.mockImplementation(async (name: string) => {
      if (name === 'Theirs') throw new Error('denied');
      const state = record([INLINE], HIDDEN, RULE_ID);
      const { observedProperties, ...group } = state.resources['Group']!;
      const kept = observed === 'recorded' ? { ...group, observedProperties } : group;
      return { state: { ...state, resources: { Group: kept } }, etag: '"e"' };
    });
    live = [INLINE, SIBLING];
  };
  const REMEDY = "Make that state readable ('cdkd state show <stack>' prints why it is not)";

  it.each([[[]], [['--json']], [['--accept', '--dry-run']], [['--revert', '--dry-run']]])(
    'is reported without its address: %j',
    async (flags) => {
      setUp('recorded');
      const { code, text } = await drift(...flags);
      expect(code).toBe(flags.length === 2 ? 0 : 1);
      expect(text).not.toContain(SECRET);
      expect(text).toMatch(/10\.0\.0\.0\/8[^<]*<withheld/);
      expect(text).toContain('withheld: may be a secret of a stack whose state cannot be read');
      expect(text).toContain('(Theirs)');
      expect(text).toContain(REMEDY);
    }
  );

  it('is reported by --json with the stack and the remedy in its warnings', async () => {
    setUp('recorded');
    const { text } = await drift('--json');
    const start = text.indexOf('[');
    const [report] = JSON.parse(text.slice(start, text.lastIndexOf(']') + 1)) as [{ warnings: string[] }];
    expect(report.warnings.join()).toContain('(Theirs)');
    expect(report.warnings.join()).toContain(REMEDY);
  });

  it('is skipped in the plan of --accept, as in its run', async () => {
    setUp('recorded');
    const { text } = await drift('--accept', '--dry-run');
    expect(text).toMatch(/SecurityGroupIngress: SKIPPED — it holds a member that may be a secret of another stack/);
  });

  it.each(['recorded', 'none'] as const)('is not stored by --accept (baseline: %s)', async (observed) => {
    setUp(observed);
    const { text } = await drift('--accept', '--yes');
    expect(text).toContain("not accepting 'SecurityGroupIngress'");
    expect(text).toContain('the state of Theirs could not be read');
    expect(text).not.toContain(SECRET);
    expect(JSON.stringify(saveState.mock.calls)).not.toContain(SECRET);
  });
});

describe('two stacks with a rule on one port, one of them unreadable (go-to-k/cdkd#8941)', () => {
  it('does not take the secret of the unreadable one for the redacted rule of the other', async () => {
    listStacks.mockResolvedValue(
      ['TestStack', 'Readable', 'Theirs'].map((stackName) => ({ stackName, region: 'us-east-1' }))
    );
    mockGetState.mockImplementation(async (name: string) => {
      if (name === 'Theirs') throw new Error('denied');
      const { Group, Rule } = record([INLINE], HIDDEN, RULE_ID).resources;
      const resources = name === 'TestStack' ? { Group } : { Rule };
      return { state: { ...record([], HIDDEN, RULE_ID), stackName: name, resources }, etag: '"e"' };
    });
    live = [INLINE, { ...SIBLING, cidr: OLD_SECRET }, { ...SIBLING, id: 'sgr-0c' }];
    for (const flags of [[], ['--json'], ['--accept', '--dry-run'], ['--revert', '--dry-run']]) {
      const { text } = await drift(...flags);
      expect(text, flags.join(' ')).not.toMatch(/198\.51\.100\./);
      expect(text, flags.join(' ')).toContain('<withheld');
    }
    await drift('--accept', '--yes');
    expect(JSON.stringify(saveState.mock.calls)).not.toMatch(/198\.51\.100\./);
  });
});

describe('a property an earlier deploy left unsettled', () => {
  it('is compared without the member of the redacted sibling', async () => {
    const topic = 'arn:aws:sns:us-east-1:123456789012:t';
    const own = { Protocol: 'email', Endpoint: 'ops@example.com' };
    const endpoint = 'https://secret.example.com';
    providerOf.mockReturnValue({
      readCurrentState: async (_p: string, _l: string, type: string, props: unknown) =>
        type === 'AWS::SNS::Topic'
          ? { Subscription: [own, { Protocol: 'https', Endpoint: endpoint }] }
          : props,
    });
    const state = record([], HIDDEN, undefined);
    state.resources = {
      Topic: {
        physicalId: topic,
        resourceType: 'AWS::SNS::Topic',
        properties: { Subscription: [own] },
        observedProperties: { Subscription: [own] },
        unsettledProperties: ['Subscription'],
      },
      Sub: {
        physicalId: `${topic}:1`,
        resourceType: 'AWS::SNS::Subscription',
        properties: { TopicArn: topic, Protocol: 'https', Endpoint: HIDDEN },
      },
    } as unknown as StackState['resources'];
    mockGetState.mockImplementation(async () => ({ state, etag: '"etag-1"' }));
    const { code, text } = await drift();
    expect(text).not.toContain(endpoint);
    expect(code).toBe(0);
  });
});

describe('the shapes EC2 returns, beside an ingress and an egress rule that hold a reference', () => {
  const OWNER = '123456789012';
  const REFERENCE = '{{resolve:secretsmanager:s:SecretString}}';
  const EGRESS_ID = 'sgr-0123456789abcdef1';
  const ADDED_CIDR = '10.9.0.0/16';
  const own = { IpProtocol: 'tcp', FromPort: 22, ToPort: 22, CidrIp: '10.1.0.0/16' };
  const allOut = { IpProtocol: '-1', CidrIp: '0.0.0.0/0' };

  const listed = (id: string, IsEgress: boolean, port: number, CidrIpv4: string) => ({
    SecurityGroupRuleId: id,
    GroupId: GROUP,
    GroupOwnerId: OWNER,
    IsEgress,
    IpProtocol: port === -1 ? '-1' : 'tcp',
    FromPort: port,
    ToPort: port,
    CidrIpv4,
    Tags: [],
    SecurityGroupRuleArn: `arn:aws:ec2:us-east-1:${OWNER}:security-group-rule/${id}`,
  });
  const permission = (port: number, ...cidrs: string[]) => ({
    IpProtocol: port === -1 ? '-1' : 'tcp',
    ...(port !== -1 && { FromPort: port, ToPort: port }),
    UserIdGroupPairs: [],
    IpRanges: cidrs.map((CidrIp) => ({ CidrIp })),
    Ipv6Ranges: [],
    PrefixListIds: [],
  });
  const run = async (
    declares: boolean,
    added: boolean,
    egress: {
      live?: boolean;
      recorded?: boolean;
      id?: string | undefined;
      ingressId?: string | undefined;
      other?: boolean;
    } = {},
    ...flags: string[]
  ) => {
    const { live: defaultLive = false, recorded = false, other = false } = egress;
    const egressId = 'id' in egress ? egress.id : EGRESS_ID;
    const ingressId = 'ingressId' in egress ? egress.ingressId : RULE_ID;
    const extra = added ? [ADDED_CIDR] : [];
    mockEc2Send.mockImplementation(async (cmd: { constructor: { name: string } }) =>
      cmd.constructor.name === 'DescribeSecurityGroupRulesCommand'
        ? {
            SecurityGroupRules: [
              ...(declares ? [listed('sgr-0a', false, 22, own.CidrIp)] : []),
              ...extra.map((cidr) => listed('sgr-0b', false, 6443, cidr)),
              listed(EGRESS_ID, true, 7443, SECRET),
              ...(defaultLive ? [listed('sgr-0c', true, -1, '0.0.0.0/0')] : []),
              ...(other ? [listed('sgr-0e', true, 7443, ADDED_CIDR)] : []),
              listed(RULE_ID, false, 6443, SECRET),
            ],
          }
        : {
            SecurityGroups: [
              {
                GroupId: GROUP,
                GroupName: 'A',
                Description: 'A',
                OwnerId: OWNER,
                VpcId: 'vpc-1',
                SecurityGroupArn: `arn:aws:ec2:us-east-1:${OWNER}:security-group/${GROUP}`,
                IpPermissions: [
                  ...(declares ? [permission(22, own.CidrIp)] : []),
                  permission(6443, SECRET, ...extra),
                ],
                IpPermissionsEgress: [
                  ...(defaultLive ? [permission(-1, '0.0.0.0/0')] : []),
                  permission(7443, SECRET, ...(other ? [ADDED_CIDR] : [])),
                ],
              },
            ],
          }
    );
    const provider = new EC2Provider();
    // Cloud Control, not this provider, reads an egress rule.
    const viaCloudControl = {
      readCurrentState: async (_p: string, _l: string, _t: string, recorded: object) => ({
        ...recorded,
        CidrIp: SECRET,
      }),
    };
    providerOf.mockImplementation((type: string) =>
      type === 'AWS::EC2::SecurityGroupEgress' ? viaCloudControl : provider
    );
    const state = record([], REFERENCE, RULE_ID);
    const group = state.resources['Group']!;
    const inline = declares ? [own] : [];
    group.properties = {
      GroupDescription: 'A',
      VpcId: 'vpc-1',
      ...(declares && { SecurityGroupIngress: inline }),
    };
    group.observedProperties = {
      ...group.observedProperties,
      SecurityGroupIngress: inline,
      SecurityGroupEgress: recorded ? [allOut] : [],
    };
    const separate = (kind: string, port: number, Id: string | undefined) =>
      ({
        physicalId: `${GROUP}|tcp|${port}|${port}`,
        resourceType: `AWS::EC2::SecurityGroup${kind}`,
        properties: { GroupId: GROUP, IpProtocol: 'tcp', FromPort: port, ToPort: port, CidrIp: REFERENCE },
        ...(Id && { attributes: { Id } }),
      }) as unknown as ResourceState;
    state.resources = {
      Group: group,
      SecretIngress: separate('Ingress', 6443, ingressId),
      SecretEgress: separate('Egress', 7443, egressId),
    };
    mockGetState.mockImplementation(async () => ({ state, etag: '"e"' }));
    const result = await drift(...flags);
    expect(result.text).not.toContain(SECRET);
    expect(JSON.stringify(saveState.mock.calls)).not.toContain(SECRET);
    return result;
  };
  const LIMITED = 'SecurityGroupIngress is compared only in part';

  it('reports a rule added to a group that declares ingress', async () => {
    const clean = await run(true, false);
    expect(clean.code).toBe(0);
    expect(clean.text).not.toContain('only in part');
    const { code, text } = await run(true, true);
    expect(code).toBe(1);
    expect(text).toContain(ADDED_CIDR);
  });

  it('reports a rule added to a group that declares no ingress (go-to-k/cdkd#9076)', async () => {
    const clean = await run(false, false);
    expect(clean.code).toBe(0);
    expect(clean.text).not.toContain('only in part');
    const { code, text } = await run(false, true);
    expect(code).toBe(1);
    expect(text).toContain(ADDED_CIDR);
  });

  it.each([true, false])(
    'names the secret ingress rule when no rule id tells an added one apart (declares: %s)',
    async (declares) => {
      const { code, text } = await run(declares, true, { ingressId: undefined });
      // The separate rule's own record cannot be read without the id either.
      expect(code).toBe(2);
      expect(text).toContain(LIMITED);
      expect(text).toMatch(/compared only in part — SecretIngress/);
      expect(text).not.toContain(ADDED_CIDR);
    }
  );

  it.each([true, false])(
    'reports the default egress rule the separate one replaced (recorded: %s)',
    async (recorded) => {
      const { code, text } = await run(true, false, { live: true, recorded });
      expect(code).toBe(1);
      expect(text).toContain('0.0.0.0/0');
    }
  );

  it('reports an egress rule added beside the secret one, and stores neither on --accept', async () => {
    const { code, text } = await run(true, false, { other: true });
    expect(code).toBe(1);
    expect(text).toContain(ADDED_CIDR);
    await run(true, false, { other: true }, '--accept', '--yes');
  });

  it('names the secret egress rule when no rule id tells an added one apart', async () => {
    const { code, text } = await run(true, false, { other: true, id: undefined });
    expect(code).toBe(0);
    expect(text).toMatch(/SecurityGroupEgress is compared only in part — SecretEgress/);
    expect(text).not.toContain(ADDED_CIDR);
  });
});
