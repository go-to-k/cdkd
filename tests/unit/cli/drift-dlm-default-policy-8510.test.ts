import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';
import type { ResourceState, StackState } from '../../../src/types/state.js';
import type { ResourceProvider } from '../../../src/types/resource.js';
import { STATE_SCHEMA_VERSION_CURRENT } from '../../../src/types/state.js';

// go-to-k/cdkd#8510: `AWS::DLM::LifecyclePolicy` `DefaultPolicy` is no longer
// declared drift-unknown: `GetLifecyclePolicy` returns it (`DefaultPolicy: true`
// beside `PolicyDetails.ResourceType`), and the read emits it in the template's
// `VOLUME` / `INSTANCE` spelling. Real `cdkd drift`, real DLM provider, a mocked
// DLM client answering with the shape measured in us-west-2 (2026-12-17): a
// default VOLUME policy reads back `DefaultPolicy: true` and `PolicyDetails`
// `{ PolicyType, PolicyLanguage: SIMPLIFIED, ResourceType: VOLUME, ... }`, and
// `UpdateLifecyclePolicy` refuses a changed `ResourceType` ("The following
// parameter(s) cannot be updated: ResourceTypes"). A policy's type therefore
// differs from its record only when the record names another policy (an import
// through `--resource` of the other type's default policy); drift reports it,
// and a revert is refused before any write.

const logged = vi.hoisted(() => ({ lines: [] as string[] }));
vi.mock('../../../src/utils/logger.js', () => {
  const log = (...args: unknown[]) => {
    logged.lines.push(args.map(String).join(' '));
  };
  const logger = {
    setLevel: vi.fn(),
    getLevel: () => 'info',
    debug: log,
    info: log,
    warn: log,
    error: log,
  };
  return { reserveStdoutForPayload: vi.fn(), getLogger: () => ({ ...logger, child: () => logger }) };
});
vi.mock('../../../src/cli/config-loader.js', () => ({
  resolveStateBucketWithDefault: vi.fn(async () => 'test-bucket'),
}));

const dlmSend = vi.hoisted(() => vi.fn());
vi.mock('@aws-sdk/client-dlm', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@aws-sdk/client-dlm')>();
  return {
    ...actual,
    DLMClient: vi.fn(() => ({
      send: dlmSend,
      config: { region: () => Promise.resolve('us-east-1') },
    })),
  };
});
vi.mock('../../../src/utils/aws-clients.js', () => ({
  AwsClients: vi.fn(() => ({
    get s3() {
      return {};
    },
    get iam() {
      return { send: vi.fn() };
    },
    clientsForRegion: () => ({}),
    destroy: vi.fn(),
  })),
  setAwsClients: vi.fn(),
  runWithStackAwsClients: (_clients: unknown, fn: () => unknown) => fn(),
  getAwsClients: () => ({ ec2: { send: vi.fn() }, clientsForRegion: () => ({}) }),
}));

const mockGetState = vi.fn<() => Promise<{ state: StackState; etag: string } | null>>();
const saved = vi.hoisted(() => vi.fn());
vi.mock('../../../src/state/s3-state-backend.js', () => ({
  S3StateBackend: vi.fn(() => ({
    destroyClient: vi.fn(),
    getState: mockGetState,
    listStacks: vi.fn(async () => [{ stackName: 'TestStack', region: 'us-east-1' }]),
    verifyBucketExists: vi.fn(async () => undefined),
    saveState: (...args: unknown[]) => saved(...args),
  })),
}));
vi.mock('../../../src/state/lock-manager.js', () => ({
  LockManager: vi.fn(() => ({
    acquireLock: vi.fn(async () => true),
    getLockInfo: vi.fn(async () => undefined),
    releaseLock: vi.fn(async () => undefined),
  })),
}));

const registry = vi.hoisted(() => ({ provider: undefined as unknown }));
vi.mock('../../../src/provisioning/provider-registry.js', () => ({
  ProviderRegistry: vi.fn(() => ({
    getProvider: () => registry.provider,
    getProviderFor: () => ({ provider: registry.provider, provisionedBy: 'sdk' }),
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
vi.mock('../../../src/provisioning/write-only-properties.js', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('../../../src/provisioning/write-only-properties.js')>();
  return {
    ...actual,
    tryGetTopLevelWriteOnlyProperties: vi.fn(async (type: string) =>
      actual.getSnapshotTopLevelWriteOnlyProperties(type)
    ),
  };
});
vi.mock('@aws-sdk/client-sts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@aws-sdk/client-sts')>()),
  STSClient: function STSClient() {
    return { send: async () => ({ Account: '000000000000' }), config: {} };
  },
}));

import { createDriftCommand } from '../../../src/cli/commands/drift.js';
import { clearWriteOnlyDriftPathsCache } from '../../../src/cli/commands/drift/baseline-keys.js';
import { DLMLifecyclePolicyProvider } from '../../../src/provisioning/providers/dlm-lifecycle-policy-provider.js';

const TYPE = 'AWS::DLM::LifecyclePolicy';
const POLICY_ID = 'policy-0123456789abcdef1';
const ROLE = 'arn:aws:iam::123456789012:role/dlm';
/** What the live policy is: a default policy of this type, or a custom one. */
const live = vi.hoisted(() => ({ resourceType: 'VOLUME' as 'VOLUME' | 'INSTANCE' | 'CUSTOM' }));

async function runDrift(args: string[]): Promise<string> {
  const original = process.stdout.write.bind(process.stdout);
  let out = '';
  process.stdout.write = ((chunk: string | Uint8Array) => {
    out += String(chunk);
    return true;
  }) as typeof process.stdout.write;
  try {
    const cmd = createDriftCommand();
    cmd.exitOverride();
    await cmd.parseAsync(['TestStack', '--state-bucket', 'b', '--region', 'us-east-1', ...args], {
      from: 'user',
    });
  } catch {
    // drift exits through the stubbed process.exit
  } finally {
    process.stdout.write = original;
  }
  return out;
}

const writes = () =>
  dlmSend.mock.calls
    .map(([cmd]) => (cmd as { constructor: { name: string } }).constructor.name)
    .filter((name) => !name.startsWith('Get') && !name.startsWith('List'));

let exitSpy: ReturnType<typeof vi.spyOn>;
const exitCode = (): number | undefined => {
  const calls = exitSpy.mock.calls;
  return calls.length === 0 ? 0 : (calls[calls.length - 1]![0] as number | undefined);
};
const driftedPaths = (out: string): string[] => {
  const [report] = JSON.parse(out) as Array<{ drifted: Array<{ changes: Array<{ path: string }> }> }>;
  return report!.drifted.flatMap((d) => d.changes.map((c) => c.path));
};

/** A default VOLUME policy's template, shorthand form (what the L1 synthesizes). */
const DEFAULT_TEMPLATE: Record<string, unknown> = {
  ExecutionRoleArn: ROLE,
  State: 'DISABLED',
  DefaultPolicy: 'VOLUME',
  CreateInterval: 1,
  RetainInterval: 7,
};
const CUSTOM_TEMPLATE: Record<string, unknown> = {
  ExecutionRoleArn: ROLE,
  State: 'DISABLED',
  Description: 'custom',
};

const stackOf = (properties: Record<string, unknown>, extra: Partial<ResourceState> = {}) => ({
  state: {
    version: STATE_SCHEMA_VERSION_CURRENT,
    stackName: 'TestStack',
    region: 'us-east-1',
    resources: {
      Policy: {
        physicalId: POLICY_ID,
        resourceType: TYPE,
        properties,
        attributes: { Arn: `arn:aws:dlm:us-east-1:123456789012:policy/${POLICY_ID}` },
        ...extra,
      } as ResourceState,
    },
    outputs: {},
    lastModified: 0,
  } as StackState,
  etag: '"etag-1"',
});

/** The measured `GetLifecyclePolicy` answer for the live policy. */
function answer(): Record<string, unknown> {
  if (live.resourceType === 'CUSTOM') {
    return {
      Policy: {
        PolicyId: POLICY_ID,
        Description: 'custom',
        State: 'DISABLED',
        ExecutionRoleArn: ROLE,
        DefaultPolicy: false,
        Tags: {},
      },
    };
  }
  return {
    Policy: {
      PolicyId: POLICY_ID,
      State: 'DISABLED',
      ExecutionRoleArn: ROLE,
      DefaultPolicy: true,
      PolicyDetails: {
        PolicyType: 'EBS_SNAPSHOT_MANAGEMENT',
        PolicyLanguage: 'SIMPLIFIED',
        ResourceType: live.resourceType,
        CreateInterval: 1,
        RetainInterval: 7,
        CopyTags: false,
        ExtendDeletion: false,
      },
      Tags: {},
    },
  };
}

beforeEach(() => {
  logged.lines.length = 0;
  live.resourceType = 'VOLUME';
  clearWriteOnlyDriftPathsCache();
  dlmSend.mockReset().mockImplementation(async (cmd: { constructor: { name: string } }) => {
    switch (cmd.constructor.name) {
      case 'GetLifecyclePolicyCommand':
        return answer();
      default:
        return {};
    }
  });
  registry.provider = new DLMLifecyclePolicyProvider();
  saved.mockReset().mockResolvedValue('"etag-2"');
  exitSpy = vi.spyOn(process, 'exit').mockImplementation((() => {
    throw new Error('__exit__');
  }) as never);
});
afterEach(() => {
  exitSpy.mockRestore();
});

/** The record's observed baseline, as the read captured it. */
async function observedNow(properties: Record<string, unknown>): Promise<Record<string, unknown>> {
  return (await new DLMLifecyclePolicyProvider().readCurrentState(
    POLICY_ID,
    'Policy',
    TYPE,
    properties
  )) as Record<string, unknown>;
}

describe('AWS::DLM::LifecyclePolicy DefaultPolicy (go-to-k/cdkd#8510)', () => {
  it('declares DefaultPolicy drift-unknown nowhere: the read returns it', () => {
    const provider: ResourceProvider = new DLMLifecyclePolicyProvider();
    expect(provider.getDriftUnknownPaths!(TYPE, DEFAULT_TEMPLATE)).not.toContain('DefaultPolicy');
    expect(provider.getDriftUnknownPaths!(TYPE, {})).not.toContain('DefaultPolicy');
    expect(provider.getDriftUnknownPaths!(TYPE)).not.toContain('DefaultPolicy');
  });

  it('the read emits DefaultPolicy in the template spelling for a default policy, never for a custom one', async () => {
    expect(await observedNow(DEFAULT_TEMPLATE)).toMatchObject({ DefaultPolicy: 'VOLUME' });
    live.resourceType = 'INSTANCE';
    expect(await observedNow(DEFAULT_TEMPLATE)).toMatchObject({ DefaultPolicy: 'INSTANCE' });
    live.resourceType = 'CUSTOM';
    expect(await observedNow(CUSTOM_TEMPLATE)).not.toHaveProperty('DefaultPolicy');
  });

  it('an untouched default policy is clean against its template baseline', async () => {
    mockGetState.mockResolvedValue(stackOf(DEFAULT_TEMPLATE));
    expect(driftedPaths(await runDrift(['--json']))).toEqual([]);
    expect(exitCode()).toBe(0);
  });

  it('an untouched default policy is clean against an observed baseline', async () => {
    const observed = await observedNow(DEFAULT_TEMPLATE);
    mockGetState.mockResolvedValue(stackOf(DEFAULT_TEMPLATE, { observedProperties: observed }));
    expect(driftedPaths(await runDrift(['--json']))).toEqual([]);
    expect(exitCode()).toBe(0);
  });

  // No-false-drift guard: the legacy baseline's completion is pinned by the other-type case below.
  it('a legacy observed baseline (no DefaultPolicy) of an untouched policy reports nothing', async () => {
    const legacy = { ...(await observedNow(DEFAULT_TEMPLATE)) };
    delete legacy['DefaultPolicy'];
    mockGetState.mockResolvedValue(stackOf(DEFAULT_TEMPLATE, { observedProperties: legacy }));
    expect(driftedPaths(await runDrift(['--json']))).toEqual([]);
    expect(exitCode()).toBe(0);
  });

  it('an untouched custom policy is clean (no DefaultPolicy on either side)', async () => {
    live.resourceType = 'CUSTOM';
    mockGetState.mockResolvedValue(stackOf(CUSTOM_TEMPLATE));
    expect(driftedPaths(await runDrift(['--json']))).toEqual([]);
    expect(exitCode()).toBe(0);
  });

  for (const baseline of ['template', 'observed', 'legacy observed'] as const) {
    it(`a live policy of the other type is drift (${baseline} baseline), and its revert is refused before any write`, async () => {
      const extra: Partial<ResourceState> = {};
      if (baseline !== 'template') {
        const observed = { ...(await observedNow(DEFAULT_TEMPLATE)) };
        if (baseline === 'legacy observed') delete observed['DefaultPolicy'];
        extra.observedProperties = observed;
      }
      live.resourceType = 'INSTANCE';
      mockGetState.mockResolvedValue(stackOf(DEFAULT_TEMPLATE, extra));
      expect(driftedPaths(await runDrift(['--json']))).toEqual(['DefaultPolicy']);
      expect(exitCode()).toBe(1);

      exitSpy.mockClear();
      logged.lines.length = 0;
      dlmSend.mockClear();
      await runDrift(['--revert', '--yes']);
      expect(writes()).toEqual([]);
      expect(logged.lines.join('\n')).toMatch(
        /could not revert .*cannot be updated in place, so reverting it would replace it/
      );
      expect(exitCode()).not.toBe(0);
    });
  }
});
