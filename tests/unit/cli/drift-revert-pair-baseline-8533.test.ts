import { describe, it, expect, vi, beforeEach, afterEach } from 'vite-plus/test';
import type { ResourceState, StackState } from '../../../src/types/state.js';

/**
 * go-to-k/cdkd#8533: after a `cdkd drift --revert` that landed whole, the
 * drifted baseline keys a provider's `canonicalizeDriftPair` rewrote are
 * recorded into `observedProperties` (the value the revert sent), so the
 * stored baseline stops holding what AWS no longer does. A failed or partial
 * revert records nothing. Generic (a fake provider whose canonicalizer drops
 * a member) and the security-group case: the deploy-time advisory stops
 * naming the group once the revert landed.
 */

const warn = vi.hoisted(() => vi.fn());
vi.mock('../../../src/utils/logger.js', () => ({
  reserveStdoutForPayload: vi.fn(),
  getLogger: () => ({
    setLevel: vi.fn(),
    getLevel: () => 'info',
    debug: vi.fn(),
    info: vi.fn(),
    warn,
    error: vi.fn(),
    child: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }),
  }),
}));

vi.mock('../../../src/cli/config-loader.js', () => ({
  resolveStateBucketWithDefault: vi.fn(async () => 'test-bucket'),
}));

vi.mock('../../../src/utils/aws-clients.js', () => ({
  AwsClients: vi.fn(() => ({
    get s3() {
      return {};
    },
    destroy: vi.fn(),
  })),
  setAwsClients: vi.fn(),
  runWithStackAwsClients: (_clients: unknown, fn: () => unknown) => fn(),
  getAwsClients: () => ({}),
}));

const mockGetState = vi.fn<() => Promise<{ state: StackState; etag: string } | null>>();
const mockSaveState = vi.fn(async () => '"etag-2"');
const SECRET_REF =
  '{{resolve:secretsmanager:arn:aws:secretsmanager:us-east-1:123456789012:secret:Item-AbCdEf:SecretString:item::}}';
const PLAINTEXT = 'pt-item-7f3e9c';

vi.mock('../../../src/deployment/intrinsic-resolver/dynamic-refs.js', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('../../../src/deployment/intrinsic-resolver/dynamic-refs.js')>();
  return {
    ...actual,
    resolveDynamicReferences: vi.fn(
      async (_r: unknown, leaf: string, ctx: { recordedSecretValues?: Map<string, string> }) => {
        if (!leaf.includes(SECRET_REF)) return leaf;
        ctx.recordedSecretValues?.set(PLAINTEXT, SECRET_REF);
        return leaf.split(SECRET_REF).join(PLAINTEXT);
      }
    ),
  };
});

vi.mock('../../../src/state/s3-state-backend.js', () => ({
  S3StateBackend: vi.fn(() => ({
    destroyClient: vi.fn(),
    getState: mockGetState,
    listStacks: vi.fn(async () => [{ stackName: 'TestStack', region: 'us-east-1' }]),
    verifyBucketExists: vi.fn(async () => undefined),
    saveState: mockSaveState,
  })),
}));

vi.mock('../../../src/state/lock-manager.js', () => ({
  LockManager: vi.fn(() => ({
    acquireLock: vi.fn(async () => true),
    releaseLock: vi.fn(async () => undefined),
  })),
}));

const mockProvider = vi.fn<() => unknown>();
vi.mock('../../../src/provisioning/provider-registry.js', () => ({
  ProviderRegistry: vi.fn(() => ({
    getProvider: () => mockProvider(),
    getProviderFor: () => ({ provider: mockProvider(), provisionedBy: 'sdk' }),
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
import {
  legacyIpv6EgressGroups,
  legacySeparateEgressGroups,
} from '../../../src/deployment/sg-ipv6-egress-advisory.js';

const TYPE = 'AWS::RDS::DBInstance';

function stateOf(resource: ResourceState): { state: StackState; etag: string } {
  return {
    state: {
      version: 3,
      stackName: 'TestStack',
      region: 'us-east-1',
      resources: { R: resource },
      outputs: {},
      lastModified: 0,
    },
    etag: '"etag-1"',
  };
}

async function runRevert(mode = '--revert'): Promise<void> {
  const original = process.stdout.write.bind(process.stdout);
  process.stdout.write = (() => true) as typeof process.stdout.write;
  try {
    const cmd = createDriftCommand();
    cmd.exitOverride();
    const done = cmd
      .parseAsync(['TestStack', mode, '--yes'], { from: 'user' })
      .catch(() => undefined);
    for (let i = 0; i < 10; i++) await vi.advanceTimersByTimeAsync(5_000);
    await done;
  } catch {
    // The command exits through the stubbed `process.exit`.
  } finally {
    process.stdout.write = original;
  }
}


/** A provider whose pair canonicalizer drops `legacy` from the baseline's `Items`. */
function fakeProvider(update: () => Promise<unknown>) {
  let reverted = false;
  return {
    // What AWS holds: `legacy` until a revert lands.
    readCurrentState: vi.fn(async () => ({
      Items: reverted ? ['a'] : ['a', 'legacy'],
      Other: 'kept',
    })),
    canonicalizeDriftPair: vi.fn(
      async (_t: string, baseline: Record<string, unknown>, aws: Record<string, unknown>) => ({
        baseline: Array.isArray(baseline['Items'])
          ? { ...baseline, Items: (baseline['Items'] as unknown[]).filter((i) => i !== 'legacy') }
          : baseline,
        aws,
      })
    ),
    update: vi.fn(async () => {
      const result = await update();
      reverted = true;
      return result;
    }),
    create: vi.fn(),
    delete: vi.fn(),
  };
}

const legacyRecord = (): ResourceState => ({
  physicalId: 'q-1',
  resourceType: TYPE,
  properties: { Items: ['a'], Other: 'kept' },
  observedProperties: { Items: ['a', 'legacy'], Other: 'kept' },
  attributes: {},
  provisionedBy: 'sdk',
});

const savedObserved = (): Record<string, unknown> | undefined => {
  const last = mockSaveState.mock.calls.at(-1) as unknown as [string, string, StackState] | undefined;
  return last?.[2].resources['R']?.observedProperties;
};

describe('cdkd drift --revert records a pair-canonicalized baseline key (go-to-k/cdkd#8533)', () => {
  let exitSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    mockGetState.mockReset();
    mockSaveState.mockClear();
    mockProvider.mockReset();
    warn.mockClear();
    exitSpy = vi.spyOn(process, 'exit').mockImplementation((() => {
      throw new Error('__exit__');
    }) as never);
  });

  afterEach(() => {
    exitSpy.mockRestore();
    vi.useRealTimers();
  });

  it('a revert that landed records the canonicalized key; others stay', async () => {
    const provider = fakeProvider(async () => ({ physicalId: 'q-1', wasReplaced: false }));
    mockProvider.mockReturnValue(provider);
    mockGetState.mockImplementation(async () => stateOf(legacyRecord()));
    await runRevert();
    expect(provider.update).toHaveBeenCalledTimes(1);
    expect(savedObserved()).toEqual({ Items: ['a'], Other: 'kept' });
  });

  it('a failed revert records nothing', async () => {
    const provider = fakeProvider(async () => {
      throw new Error('AccessDenied');
    });
    mockProvider.mockReturnValue(provider);
    mockGetState.mockImplementation(async () => stateOf(legacyRecord()));
    await runRevert();
    expect(provider.update).toHaveBeenCalled();
    const observed = savedObserved();
    if (observed !== undefined) expect(observed).toEqual(legacyRecord().observedProperties);
  });

  it('a partial revert records nothing', async () => {
    const provider = fakeProvider(async () => ({
      physicalId: 'q-1',
      wasReplaced: false,
      outcome: 'partial',
      reason: 'something was left behind',
    }));
    mockProvider.mockReturnValue(provider);
    mockGetState.mockImplementation(async () => stateOf(legacyRecord()));
    await runRevert();
    expect(provider.update).toHaveBeenCalledTimes(1);
    const observed = savedObserved();
    if (observed !== undefined) expect(observed).toEqual(legacyRecord().observedProperties);
  });

  it('a security group an earlier cdkd left holding ::/0: the advisory stops naming it after the revert', async () => {
    const NO_TRAFFIC = {
      CidrIp: '255.255.255.255/32',
      Description: 'Disallow all traffic',
      FromPort: 252,
      IpProtocol: 'icmp',
      ToPort: 86,
    };
    const ec2 = new EC2Provider();
    const live = { SecurityGroupEgress: [NO_TRAFFIC, { IpProtocol: '-1', CidrIpv6: '::/0' }] };
    const sg: ResourceState = {
      physicalId: 'sg-1',
      resourceType: 'AWS::EC2::SecurityGroup',
      properties: { GroupDescription: 'd', SecurityGroupEgress: [NO_TRAFFIC] },
      observedProperties: { GroupDescription: 'd', ...live },
      attributes: {},
      provisionedBy: 'sdk',
    };
    expect(legacyIpv6EgressGroups({ resources: { R: sg } })).toEqual(['R']);
    const provider = {
      readCurrentState: vi.fn(async () => ({ GroupDescription: 'd', ...live })),
      canonicalizeDriftPair: ec2.canonicalizeDriftPair.bind(ec2),
      update: vi.fn(async () => ({ physicalId: 'sg-1', wasReplaced: false })),
      create: vi.fn(),
      delete: vi.fn(),
    };
    mockProvider.mockReturnValue(provider);
    mockGetState.mockImplementation(async () => stateOf(sg));
    await runRevert();
    expect(provider.update).toHaveBeenCalledTimes(1);
    const sent = provider.update.mock.calls[0] as unknown as [string, string, string, Record<string, unknown>];
    expect(JSON.stringify(sent[3]['SecurityGroupEgress'])).not.toContain('::/0');
    const observed = savedObserved()!;
    expect(observed['SecurityGroupEgress']).toEqual([NO_TRAFFIC]);
    expect(
      legacyIpv6EgressGroups({ resources: { R: { ...sg, observedProperties: observed } } })
    ).toEqual([]);
  });

  describe('a default its separate egress rules replace (go-to-k/cdkd#8915)', () => {
    const V4 = { IpProtocol: '-1', CidrIp: '0.0.0.0/0' };
    const HTTPS = { IpProtocol: 'tcp', FromPort: 443, ToPort: 443, CidrIp: '10.0.0.0/8' };
    const world = () => {
      const sg: ResourceState = {
        physicalId: 'sg-1',
        resourceType: 'AWS::EC2::SecurityGroup',
        properties: { GroupDescription: 'd' },
        observedProperties: { GroupDescription: 'd', SecurityGroupEgress: [V4] },
        attributes: {},
        provisionedBy: 'sdk',
      };
      const Https = {
        ...sg,
        physicalId: 'sgr-1',
        resourceType: 'AWS::EC2::SecurityGroupEgress',
        properties: { GroupId: 'sg-1', ...HTTPS },
        observedProperties: { GroupId: 'sg-1', ...HTTPS },
      } as ResourceState;
      const provider = {
        readCurrentState: vi.fn(async (_id: string, _lid: string, type: string) =>
          type === 'AWS::EC2::SecurityGroup'
            ? { GroupDescription: 'd', SecurityGroupEgress: [V4, HTTPS] }
            : { GroupId: 'sg-1', ...HTTPS }
        ),
        update: vi.fn(async () => ({ physicalId: 'sg-1', wasReplaced: false })),
        create: vi.fn(),
        delete: vi.fn(),
      };
      mockProvider.mockReturnValue(provider);
      mockGetState.mockImplementation(async () => {
        const answer = stateOf(sg);
        answer.state.resources['Https'] = Https;
        return answer;
      });
      return { sg, Https, provider };
    };

    it('is not sent by --revert, and leaves the baseline with it', async () => {
      const { sg, Https, provider } = world();
      expect(legacySeparateEgressGroups({ resources: { R: sg, Https } })).toEqual(['R']);
      await runRevert();
      expect(provider.update).toHaveBeenCalledTimes(1);
      const sent = provider.update.mock.calls[0] as unknown as [string, string, string, Record<string, unknown>];
      expect(JSON.stringify(sent[3]['SecurityGroupEgress'])).not.toContain('0.0.0.0/0');
      const observed = savedObserved()!;
      expect(observed['SecurityGroupEgress']).toEqual([]);
      expect(
        legacySeparateEgressGroups({
          resources: { R: { ...sg, observedProperties: observed }, Https },
        })
      ).toEqual([]);
    });

    it('--accept says drift keeps reporting it', async () => {
      world();
      await runRevert('--accept');
      expect(warn.mock.calls.map((c) => String(c[0])).join('\n')).toContain(
        'cdkd drift will keep reporting it'
      );
    });
  });

  it('a rewritten key holding a resolved secret is recorded as the expression, never the plaintext', async () => {
    let reverted = false;
    const provider = {
      // AWS holds the resolved value beside the element the canonicalizer drops.
      readCurrentState: vi.fn(async () => ({
        Items: reverted ? [PLAINTEXT] : [PLAINTEXT, 'legacy'],
        Other: 'kept',
      })),
      canonicalizeDriftPair: vi.fn(
        async (_t: string, baseline: Record<string, unknown>, aws: Record<string, unknown>) => ({
          baseline: Array.isArray(baseline['Items'])
            ? { ...baseline, Items: (baseline['Items'] as unknown[]).filter((i) => i !== 'legacy') }
            : baseline,
          aws,
        })
      ),
      update: vi.fn(async () => {
        reverted = true;
        return { physicalId: 'q-1', wasReplaced: false };
      }),
      create: vi.fn(),
      delete: vi.fn(),
    };
    mockProvider.mockReturnValue(provider);
    mockGetState.mockImplementation(async () =>
      stateOf({
        physicalId: 'q-1',
        resourceType: TYPE,
        properties: { Items: [SECRET_REF], Other: 'kept' },
        observedProperties: { Items: [SECRET_REF, 'legacy'], Other: 'kept' },
        attributes: {},
        provisionedBy: 'sdk',
      })
    );
    await runRevert();
    expect(provider.update).toHaveBeenCalledTimes(1);
    // The revert sent the resolved value, so the rewritten key it records held it.
    const sent = provider.update.mock.calls[0] as unknown as [string, string, string, Record<string, unknown>];
    expect(sent[3]['Items']).toEqual([PLAINTEXT]);
    expect(savedObserved()).toEqual({ Items: [SECRET_REF], Other: 'kept' });
    const saved = mockSaveState.mock.calls.at(-1) as unknown as [string, string, StackState];
    expect(JSON.stringify(saved[2])).not.toContain(PLAINTEXT);
  });
});
