import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';
import type { ResourceState, StackState } from '../../../src/types/state.js';

// go-to-k/cdkd#9606: a read AWS answered without a required property is not compared, and neither
// --accept nor --revert acts on it.

const logger = vi.hoisted(() => ({ setLevel: vi.fn(), debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }));
vi.mock('../../../src/utils/logger.js', () => {
  return { reserveStdoutForPayload: vi.fn(), getLogger: () => ({ ...logger, child: () => logger }) };
});
vi.mock('../../../src/cli/config-loader.js', () => ({
  resolveStateBucketWithDefault: vi.fn(async () => 'test-bucket'),
}));
vi.mock('../../../src/utils/aws-clients.ts', () => ({
  AwsClients: vi.fn(() => ({
    get s3() {
      return {};
    },
    get iam() {
      return { send: vi.fn() };
    },
    destroy: vi.fn(),
  })),
  setAwsClients: vi.fn(),
  runWithStackAwsClients: (_clients: unknown, fn: () => unknown) => fn(),
  getAwsClients: vi.fn(),
}));

const mockGetState = vi.fn<() => Promise<{ state: StackState; etag: string } | null>>();
const mockLoadJournal = vi.fn<() => Promise<unknown>>(async () => null);
const mockSaveState = vi.fn<(s: string, r: string, state: StackState) => Promise<string>>();
vi.mock('../../../src/state/s3-state-backend.js', () => ({
  S3StateBackend: vi.fn(() => ({
    destroyClient: vi.fn(),
    getState: mockGetState,
    listStacks: vi.fn(async () => [{ stackName: 'TestStack', region: 'us-east-1' }]),
    verifyBucketExists: vi.fn(async () => undefined),
    saveState: mockSaveState,
    loadRollbackJournal: mockLoadJournal,
  })),
}));
vi.mock('../../../src/state/lock-manager.js', () => ({
  LockManager: vi.fn(() => ({
    acquireLock: vi.fn(async () => true),
    getLockInfo: vi.fn(async () => undefined),
    releaseLock: vi.fn(async () => undefined),
  })),
}));

const fallback = vi.hoisted(() => ({ readCurrentState: vi.fn() }));
const provider = vi.hoisted(() => ({
  readCurrentState: vi.fn(),
  update: vi.fn(),
  canonicalizeDriftProperties: undefined as unknown,
}));
vi.mock('../../../src/provisioning/provider-registry.js', () => ({
  ProviderRegistry: vi.fn(() => ({
    getProvider: () => provider,
    getProviderFor: () => ({ provider, provisionedBy: 'cc-api' }),
    shouldSkipResource: () => false,
    setCustomResourceResponseBucket: vi.fn(),
  })),
}));
vi.mock('../../../src/provisioning/register-providers.js', () => ({
  loadProviderClasses: vi.fn(async () => ({})),
  registerAllProviders: vi.fn(),
}));
vi.mock('../../../src/provisioning/cloud-control-provider.js', () => ({
  CloudControlProvider: vi.fn(() => fallback),
}));

import { createDriftCommand } from '../../../src/cli/commands/drift.js';
import { CloudControlProvider } from '../../../src/provisioning/cloud-control-provider.js';
import { keysMissingFromIncompleteRead } from '../../../src/provisioning/incomplete-cc-read.js';
import { type ReadCurrentStateContext, IncompleteReadError } from '../../../src/types/resource.js';

const base = { ReplicationGroupId: 'rg-1', ReplicationGroupDescription: 'd', Port: 6379 };
const record = (): ResourceState =>
  ({
    physicalId: 'rg-1',
    resourceType: 'AWS::ElastiCache::ReplicationGroup',
    provisionedBy: 'cc-api',
    properties: { ReplicationGroupDescription: 'd', Port: 6379 },
    observedProperties: { ...base },
  }) as ResourceState;
const state = (): { state: StackState; etag: string } => ({
  state: {
    version: 2,
    stackName: 'TestStack',
    region: 'us-east-1',
    resources: { M: record() },
    outputs: {},
    lastModified: 0,
  } as StackState,
  etag: '"etag-1"',
});

async function runDrift(args: string[]): Promise<string> {
  let printed = '';
  const original = process.stdout.write.bind(process.stdout);
  process.stdout.write = ((chunk: unknown) => {
    printed += String(chunk);
    return true;
  }) as typeof process.stdout.write;
  try {
    const cmd = createDriftCommand();
    cmd.exitOverride();
    await cmd.parseAsync(['TestStack', '--state-bucket', 'b', '--region', 'us-east-1', ...args], {
      from: 'user',
    });
  } catch (error) {
    // drift exits non-zero over drift (the process.exit stub throws
    // `__exit__`); anything else is a failure.
    const name = (error as { name?: string }).name;
    if (!(error instanceof Error) || (error.message !== '__exit__' && name !== 'CommanderError')) throw error;
  } finally {
    process.stdout.write = original;
  }
  return printed;
}

let exitSpy: ReturnType<typeof vi.spyOn>;
beforeEach(() => {
  mockGetState.mockReset().mockResolvedValue(state());
  mockSaveState.mockReset().mockResolvedValue('"etag-2"');
  provider.readCurrentState.mockReset();
  provider.update.mockReset();
  exitSpy = vi.spyOn(process, 'exit').mockImplementation((() => {
    throw new Error('__exit__');
  }) as never);
});
afterEach(() => exitSpy.mockRestore());

describe('a read AWS answered without a required property (go-to-k/cdkd#9606)', () => {
  beforeEach(() => {
    provider.readCurrentState.mockRejectedValue(
      new IncompleteReadError('AWS::ElastiCache::ReplicationGroup', ['ReplicationGroupDescription'])
    );
  });

  it('is reported as not compared, and says what to do', async () => {
    const printed = await runDrift([]);
    expect(printed).toContain(
      'M (AWS::ElastiCache::ReplicationGroup) — AWS returned it without ReplicationGroupDescription'
    );
    expect(printed).toContain('run again when the modification has ended');
    expect(printed).not.toContain('Port');
    expect(exitSpy).toHaveBeenCalledWith(2);
  });

  it('has a cause of its own under --json', async () => {
    const payload = JSON.stringify(JSON.parse(await runDrift(['--json'])));
    expect(payload).toContain(
      '"notCompared":[{"logicalId":"M","type":"AWS::ElastiCache::ReplicationGroup","referencesUnresolved":false,"cause":"incompleteRead"}]'
    );
    expect(payload).toContain('"drifted":[]');
  });

  it('is left alone by --accept and --revert', async () => {
    await runDrift(['--accept', '--yes']);
    await runDrift(['--revert', '--yes']);
    expect(mockSaveState).not.toHaveBeenCalled();
    expect(provider.update).not.toHaveBeenCalled();
  });

  it('does not count toward the five failures that stop reading a stack', async () => {
    const ids = ['A', 'B', 'C', 'D', 'E', 'F', 'G'];
    const { state: one, etag } = state();
    mockGetState.mockResolvedValue({
      state: { ...one, resources: Object.fromEntries(ids.map((id) => [id, record()])) },
      etag,
    });
    await runDrift([]);
    expect(provider.readCurrentState).toHaveBeenCalledTimes(ids.length);
  });
});

describe('a type no provider reads (go-to-k/cdkd#9606)', () => {
  it('hands the Cloud Control fallback the baseline, which alone proves the read incomplete', async () => {
    const { readCurrentState } = provider;
    Object.assign(provider, { readCurrentState: undefined });
    fallback.readCurrentState.mockReset().mockResolvedValue(undefined);
    try {
      await runDrift([]);
    } finally {
      Object.assign(provider, { readCurrentState });
    }
    expect(fallback.readCurrentState.mock.calls[0]?.[4]).toEqual({ driftBaseline: base });
  });
});

describe('a revert of a record with an unsettled property (go-to-k/cdkd#9606)', () => {
  it.each([
    ['a partial answer', 0, { ReplicationGroupId: 'rg-1', SnapshotRetentionLimit: 5 }],
    ['a whole answer', 1, { ...base, SnapshotRetentionLimit: 5 }],
  ])('%s to its own read sends %i', async (_name, sends, answer) => {
    Object.setPrototypeOf(provider, CloudControlProvider.prototype);
    const now = state();
    const held = now.state.resources['M']!;
    held.properties['SnapshotRetentionLimit'] = 1;
    held.observedProperties!['SnapshotRetentionLimit'] = 1;
    held.unsettledProperties = ['SnapshotRetentionLimit'];
    mockGetState.mockReset().mockResolvedValue(now);
    // Only the comparison hands a read context.
    provider.readCurrentState.mockImplementation(async (...args: unknown[]) =>
      args[4] === undefined ? answer : { ...base, SnapshotRetentionLimit: 5 }
    );
    provider.update.mockResolvedValue({ physicalId: 'rg-1', wasReplaced: false });
    try {
      await runDrift(['--revert', '--yes']);
    } finally {
      Object.setPrototypeOf(provider, Object.prototype);
    }
    expect(provider.update).toHaveBeenCalledTimes(sends);
  });
});

describe('a baseline only the journal of an unfinished deploy holds (go-to-k/cdkd#9606)', () => {
  const PARTIAL = { ReplicationGroupId: 'rg-1', Port: 6379 };
  const journal = () => ({
    segments: [
      {
        timestamp: 1,
        runId: 'one',
        operations: [
          { logicalId: 'M', changeType: 'UPDATE', resourceType: record().resourceType, physicalId: 'rg-1', previousState: record(), properties: record().properties },
        ],
      },
    ],
  });
  /** Reads as the Cloud Control provider does. */
  const answers = (answer: Record<string, unknown>) =>
    provider.readCurrentState.mockImplementation(async (...args: unknown[]) => {
      const [physicalId, logicalId, resourceType, properties, context] = args as [string, string, string, Record<string, unknown>, ReadCurrentStateContext | undefined];
      if (context === undefined) return answer;
      const missing = await keysMissingFromIncompleteRead({ logicalId, physicalId, resourceType }, answer, {
        baseline: context.driftBaseline,
        baselineFromCloudControl: context.ccApiRead,
        properties,
      });
      if (missing.length > 0) throw new IncompleteReadError(resourceType, missing);
      return answer;
    });
  const without = () => {
    const now = state();
    delete now.state.resources['M']!.observedProperties;
    return now;
  };
  beforeEach(() => {
    mockGetState.mockReset().mockImplementation(async () => without());
    mockLoadJournal.mockReset().mockImplementation(async () => journal());
  });

  it('is what a partial answer is held to, by drift, --accept and --revert', async () => {
    answers(PARTIAL);
    expect(await runDrift(['--json'])).toContain('"incompleteRead"');
    expect(mockLoadJournal).toHaveBeenCalledTimes(1);
    await runDrift(['--accept', '--yes']);
    await runDrift(['--revert', '--yes']);
    expect(mockSaveState).not.toHaveBeenCalled();
    expect(provider.update).not.toHaveBeenCalled();
  });

  it('is not looked for when the read is whole, or the record has a baseline', async () => {
    answers(base);
    await runDrift(['--json']);
    mockGetState.mockReset().mockImplementation(async () => state());
    answers(PARTIAL);
    await runDrift(['--json']);
    expect(mockLoadJournal).not.toHaveBeenCalled();
  });

  it('is judged by the template, with one warning, when drift cannot read the journal', async () => {
    mockLoadJournal.mockReset().mockRejectedValue(new Error('refused'));
    answers(PARTIAL);
    logger.warn.mockClear();
    const out = await runDrift(['--json']);
    expect(out).not.toContain('"readFailed"');
    expect(out).toContain('ReplicationGroupDescription');
    const named = () => logger.warn.mock.calls.flat().filter((line) => /rollback journal/.test(String(line)));
    expect(named()).toHaveLength(1);
    logger.warn.mockClear();
    await runDrift(['--accept', '--yes']);
    expect(mockSaveState).not.toHaveBeenCalled();
    expect(named()[0]).toContain('could not be compared');
  });

  it('a revert settles no unsettled property from a partial answer', async () => {
    Object.setPrototypeOf(provider, CloudControlProvider.prototype);
    mockGetState.mockReset().mockImplementation(async () => {
      const now = without();
      const held = now.state.resources['M']!;
      held.properties['SnapshotRetentionLimit'] = 1;
      held.unsettledProperties = ['SnapshotRetentionLimit'];
      return now;
    });
    let answer: Record<string, unknown> = { ...PARTIAL, SnapshotRetentionLimit: 5 };
    provider.readCurrentState.mockImplementation(async (...args: unknown[]) =>
      args[4] === undefined ? answer : { ...base, SnapshotRetentionLimit: 5 }
    );
    provider.update.mockResolvedValue({ physicalId: 'rg-1', wasReplaced: false });
    try {
      await runDrift(['--revert', '--yes']);
      expect(provider.update).not.toHaveBeenCalled();
      answer = { ...base, SnapshotRetentionLimit: 5 };
      await runDrift(['--revert', '--yes']);
      expect(provider.update).toHaveBeenCalledTimes(1);
    } finally {
      Object.setPrototypeOf(provider, Object.prototype);
    }
  });
});
