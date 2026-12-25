/**
 * A property AWS refused to return is reported as not compared, never as drift, and a revert never
 * writes it.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';
import type { ResourceState, StackState } from '../../../src/types/state.js';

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
  getAwsClients: () => ({ clientsForRegion: () => ({}) }),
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
  const actual = await importOriginal<typeof import('../../../src/provisioning/write-only-properties.js')>();
  return {
    ...actual,
    tryGetTopLevelWriteOnlyProperties: vi.fn(async (type: string) =>
      actual.getSnapshotTopLevelWriteOnlyProperties(type)
    ),
  };
});

const glueSend = vi.hoisted(() => vi.fn());
vi.mock('@aws-sdk/client-glue', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@aws-sdk/client-glue')>()),
  GlueClient: function GlueClient() {
    return { send: glueSend, config: { region: async () => 'us-east-1' } };
  },
}));
vi.mock('@aws-sdk/client-sts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@aws-sdk/client-sts')>()),
  STSClient: function STSClient() {
    return { send: async () => ({ Account: '000000000000' }), config: {} };
  },
}));


import { createDriftCommand } from '../../../src/cli/commands/drift.js';
import { GlueJobProvider } from '../../../src/provisioning/providers/glue-provider.js';

const JOB = { Name: 'job', Role: 'arn:aws:iam::000000000000:role/r', Command: { Name: 'glueetl' } };
const DECLARED = { ...JOB, Tags: { team: 'a' } };
const live = { tags: {} as Record<string, string>, denied: false, role: JOB.Role };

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

const sent = (name: string) =>
  glueSend.mock.calls
    .map(([cmd]) => cmd as { constructor: { name: string }; input: Record<string, unknown> })
    .filter((cmd) => cmd.constructor.name === name)
    .map((cmd) => cmd.input);

let exitSpy: ReturnType<typeof vi.spyOn>;
const exitCode = (): number | undefined => {
  const calls = exitSpy.mock.calls;
  return calls.length === 0 ? 0 : (calls[calls.length - 1]![0] as number | undefined);
};
const driftedPaths = (out: string): string[] => {
  const [report] = JSON.parse(out) as Array<{ drifted: Array<{ changes: Array<{ path: string }> }> }>;
  return report!.drifted.flatMap((d) => d.changes.map((c) => c.path));
};

/** The state the last `--accept` / `--revert` saved, as the next run loads it. */
const lastSaved = (): { state: StackState; etag: string } => {
  const calls = saved.mock.calls;
  return { state: structuredClone(calls[calls.length - 1]![2] as StackState), etag: '"etag-2"' };
};



const job = (properties: Record<string, unknown>, extra: Partial<ResourceState> = {}) => {
  mockGetState.mockResolvedValue({
    state: {
      version: 3,
      stackName: 'TestStack',
      region: 'us-east-1',
      resources: {
        R: { physicalId: 'job', resourceType: 'AWS::Glue::Job', properties, ...extra } as ResourceState,
      },
      outputs: {},
      lastModified: 0,
    } as StackState,
    etag: '"etag-1"',
  });
};
const tagWrites = () => [...sent('UntagResourceCommand'), ...sent('TagResourceCommand')];
const unreadOf = (out: string) => {
  const [report] = JSON.parse(out) as Array<{ notCompared: Array<{ notComparedCause?: string }> }>;
  return report!.notCompared;
};

beforeEach(() => {
  logged.lines.length = 0;
  live.tags = { team: 'a' };
  live.denied = false;
  live.role = JOB.Role;
  registry.provider = new GlueJobProvider();
  saved.mockReset().mockResolvedValue('"etag-2"');
  glueSend.mockReset().mockImplementation(
    async (cmd: { constructor: { name: string }; input: Record<string, unknown> }) => {
      switch (cmd.constructor.name) {
        case 'GetJobCommand':
          return { Job: { ...structuredClone(JOB), Role: live.role } };
        case 'UpdateJobCommand':
          live.role = (cmd.input['JobUpdate'] as { Role: string }).Role;
          return {};
        case 'GetTagsCommand':
          if (live.denied) {
            throw Object.assign(new Error('not authorized to perform: glue:GetTags'), {
              name: 'AccessDeniedException',
            });
          }
          return { Tags: { ...live.tags } };
        case 'UntagResourceCommand':
          for (const key of cmd.input['TagsToRemove'] as string[]) delete live.tags[key];
          return {};
        case 'TagResourceCommand':
          Object.assign(live.tags, cmd.input['TagsToAdd']);
          return {};
        default:
          return {};
      }
    }
  );
  exitSpy = vi.spyOn(process, 'exit').mockImplementation((() => {
    throw new Error('__exit__');
  }) as never);
});
afterEach(() => {
  exitSpy.mockRestore();
});

const observed = (tags?: unknown) => ({
  observedProperties: { ...JOB, ...(tags !== undefined && { Tags: tags }) },
});
const TEAM = [{ Key: 'team', Value: 'a' }];

describe('a property this read could not get', () => {
  for (const [label, extra] of [
    ['a template baseline', {}],
    ['an observed baseline', observed(TEAM)],
  ] as const) {
    it(`${label}: is not compared, exit 2, and names the permission`, async () => {
      live.denied = true;
      job(DECLARED, extra);
      const out = await runDrift(['--json']);
      expect(driftedPaths(out)).toEqual([]);
      expect(unreadOf(out)).toHaveLength(1);
      expect(exitCode()).toBe(2);
      expect(logged.lines.join('\n')).toContain('allow glue:GetTags');
    });

    it(`${label}: a revert leaves the live tags alone`, async () => {
      live.denied = true;
      job(DECLARED, extra);
      await runDrift(['--revert', '--yes']);
      expect(tagWrites()).toEqual([]);
      expect(live.tags).toEqual({ team: 'a' });
    });
  }
});

describe('a property the capture could not read', () => {
  const missed = { ...observed(), unreadKeysAtCapture: ['Tags'] };

  it('compares a declared one with the template', async () => {
    job(DECLARED, missed);
    expect(driftedPaths(await runDrift(['--json']))).toEqual([]);
    expect(exitCode()).toBe(0);
    live.tags = { team: 'b' };
    expect(driftedPaths(await runDrift(['--json']))).not.toEqual([]);
  });

  it('reports an undeclared one as not compared', async () => {
    job(JOB, missed);
    const out = await runDrift(['--json']);
    expect(driftedPaths(out)).toEqual([]);
    expect(unreadOf(out)).toHaveLength(1);
    expect(exitCode()).toBe(2);
  });
});

describe('a record an earlier version captured as Tags: [] when the tag read failed', () => {
  // An accepted removal leaves the same record, so the tags are never called clean either.
  for (const tags of [{ team: 'a' }, { team: 'b' }]) {
    it(`does not compare live tags ${JSON.stringify(tags)}, and a revert writes none`, async () => {
      live.tags = { ...tags };
      job(DECLARED, observed([]));
      const out = await runDrift(['--json']);
      expect(driftedPaths(out)).toEqual([]);
      expect(unreadOf(out)).toHaveLength(1);
      expect(exitCode()).toBe(2);
      await runDrift(['--revert', '--yes']);
      expect(tagWrites()).toEqual([]);
    });
  }

  it('keeps an accepted removal clean', async () => {
    live.tags = {};
    job(DECLARED, observed([]));
    expect(driftedPaths(await runDrift(['--json']))).toEqual([]);
    expect(exitCode()).toBe(0);
  });
});

describe('beside a drift of another property', () => {
  const moved = { ...JOB, Role: 'arn:aws:iam::000000000000:role/old' };

  it('a revert sends that property alone', async () => {
    live.denied = true;
    job({ ...DECLARED, Role: moved.Role }, { observedProperties: { ...moved, Tags: TEAM } });
    await runDrift(['--revert', '--yes']);
    expect(sent('UpdateJobCommand')).toHaveLength(1);
    expect(tagWrites()).toEqual([]);
  });

  it('an accept that seeds a baseline records what was not read', async () => {
    live.denied = true;
    job(moved);
    await runDrift(['--accept', '--yes']);
    const next = lastSaved();
    expect(next.state.resources['R']!.unreadKeysAtCapture).toEqual(['Tags']);
    live.denied = false;
    mockGetState.mockResolvedValue(next);
    const out = await runDrift(['--json']);
    expect(driftedPaths(out)).toEqual([]);
    expect(unreadOf(out)).toHaveLength(1);
    expect(exitCode()).toBe(2);
  });
});

describe('tags the template does not declare', () => {
  it('are drift once added by hand, and a revert removes them', async () => {
    job(JOB, observed([]));
    expect(driftedPaths(await runDrift(['--json']))).toEqual(['Tags']);
    await runDrift(['--revert', '--yes']);
    expect(live.tags).toEqual({});
  });
});
