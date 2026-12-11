/**
 * go-to-k/cdkd#7989: `cdkd drift --revert` of a drifted CREATE-ONLY property
 * (an `AWS::EC2::VPCDHCPOptionsAssociation` re-associated out of band). Putting
 * it back is a replacement, which a drift revert never runs (#6638), and Cloud
 * Control refuses the patch ("createOnlyProperties [/properties/DhcpOptionsId]
 * cannot be updated"), so the revert used to send it, count a retryable AWS
 * failure and tell the user to re-run --revert forever. On the Cloud Control
 * route it is refused in the plan and before any update, with the re-create
 * remedy; an SDK provider keeps deciding its own create-only paths.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vite-plus/test';

// go-to-k/cdkd#7025 step 6: this file's fake AWS keeps answering the drifted
// read after an update, so the post-revert re-read is stubbed out here; it is
// covered by `tests/unit/cli/drift-revert-verify-7025.test.ts`.
vi.mock('../../../src/cli/commands/drift/revert-verify.js', () => ({
  verifyRevertedStack: vi.fn(async () => ({ notApplied: 0, unverified: 0 })),
}));
import type { StackState } from '../../../src/types/state.js';

const logLines = vi.hoisted(() => [] as string[]);
vi.mock('../../../src/utils/logger.js', async () => {
  const { currentLogLineMasker: sink } = await import('../../../src/utils/log-line-masker.js');
  const push =
    (level: string) =>
    (...args: unknown[]): void => {
      const line = args.map(String).join(' ');
      logLines.push(`${level} ${sink()?.(line) ?? line}`);
    };
  const make = (): Record<string, unknown> => ({
    setLevel: vi.fn(),
    debug: push('debug'),
    info: push('info'),
    warn: push('warn'),
    error: push('error'),
    child: () => make(),
  });
  return { reserveStdoutForPayload: vi.fn(), getLogger: () => make() };
});
vi.mock('../../../src/cli/config-loader.js', () => ({
  resolveStateBucketWithDefault: vi.fn(async () => 'test-bucket'),
}));

const mockSecretsManagerSend = vi.hoisted(() => vi.fn(async () => ({ SecretString: 'unused' })));
vi.mock('../../../src/utils/aws-clients.js', () => ({
  AwsClients: vi.fn(() => ({
    get s3() {
      return {};
    },
    destroy: vi.fn(),
  })),
  setAwsClients: vi.fn(),
  runWithStackAwsClients: (_clients: unknown, fn: () => unknown) => fn(),
  getAwsClients: () => ({ secretsManager: { send: mockSecretsManagerSend } }),
}));

const mockGetState = vi.fn<() => Promise<{ state: StackState; etag: string } | null>>();
vi.mock('../../../src/state/s3-state-backend.js', () => ({
  S3StateBackend: vi.fn(() => ({
    destroyClient: vi.fn(),
    getState: mockGetState,
    listStacks: vi.fn(async () => [{ stackName: 'TestStack', region: 'us-east-1' }]),
    verifyBucketExists: vi.fn(async () => undefined),
    saveState: vi.fn(async () => '"etag-2"'),
  })),
}));
vi.mock('../../../src/state/lock-manager.js', () => ({
  LockManager: vi.fn(() => ({
    acquireLock: vi.fn(async () => true),
    releaseLock: vi.fn(async () => undefined),
  })),
}));

const route = vi.hoisted(() => ({ provisionedBy: 'cc-api' }));
const provider = {
  readCurrentState: vi.fn(),
  update: vi.fn(),
};
vi.mock('../../../src/provisioning/provider-registry.js', () => ({
  ProviderRegistry: vi.fn(() => ({
    getProvider: () => provider,
    getProviderFor: () => ({ provider, provisionedBy: route.provisionedBy }),
    shouldSkipResource: () => false,
    setCustomResourceResponseBucket: vi.fn(),
  })),
}));
vi.mock('../../../src/provisioning/register-providers.js', () => ({
  loadProviderClasses: vi.fn(async () => ({})),
  registerAllProviders: vi.fn(),
}));
vi.mock('../../../src/provisioning/cloud-control-provider.js', () => ({
  CloudControlProvider: vi.fn(() => ({
    readCurrentState: vi.fn(async () => undefined),
  })),
}));
vi.mock('../../../src/provisioning/read-only-properties.js', () => ({
  getReadOnlyPropertyPaths: vi.fn(async () => ['Arn', 'SecretArn']),
}));
const mockEmulatorMiss = vi.hoisted(() => vi.fn((_type: string) => false));
const mockSnapshot = vi.hoisted(() =>
  vi.fn<(type: string) => ReadonlySet<string> | undefined>(() => undefined)
);
const mockTryWriteOnly = vi.hoisted(() =>
  vi.fn<(type: string) => Promise<ReadonlySet<string> | undefined>>()
);
vi.mock('../../../src/provisioning/write-only-properties.js', () => ({
  // drift --revert must take the live variant: it re-asks, then answers from
  // the snapshot itself (#7240, #8015).
  tryGetTopLevelWriteOnlyProperties: vi.fn(async () => {
    throw new Error('drift --revert called the snapshot-backed write-only lookup');
  }),
  tryGetLiveTopLevelWriteOnlyProperties: mockTryWriteOnly,
  isWriteOnlyEmulatorRegistryMissType: mockEmulatorMiss,
  getSnapshotTopLevelWriteOnlyProperties: mockSnapshot,
  getTopLevelKeysHoldingUnreadableCreateOnly: vi.fn(() => new Set()),
  getWriteOnlyKeysKeptWhenOmittedOnRevert: vi.fn(() => new Set()),
  getSettledWriteOnlyPropertyPaths: () => [],
}));


const mockCachedCreateOnly = vi.hoisted(() =>
  vi.fn<(type: string) => Promise<ReadonlyArray<readonly string[]>> | undefined>()
);
const mockLiveCreateOnly = vi.hoisted(() =>
  vi.fn<(type: string) => Promise<ReadonlyArray<readonly string[]>>>()
);
vi.mock('../../../src/provisioning/create-only-properties.js', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  cachedCreateOnlyPropertyPaths: mockCachedCreateOnly,
  getCreateOnlyPropertyPaths: mockLiveCreateOnly,
}));

import { createDriftCommand } from '../../../src/cli/commands/drift.js';
import { REVERT_RECREATE_REMEDY } from '../../../src/provisioning/revert-no-replace.js';
import { lookupDriftedCreateOnlyPaths } from '../../../src/cli/commands/drift/revert-create-only.js';

const TYPE = 'AWS::EC2::VPCDHCPOptionsAssociation';
const CREATE_ONLY = [['DhcpOptionsId'], ['VpcId']];

function stack(): { state: StackState; etag: string } {
  const props = { DhcpOptionsId: 'dopt-1', VpcId: 'vpc-1' };
  return {
    state: {
      version: 3,
      stackName: 'TestStack',
      region: 'us-east-1',
      resources: {
        Assoc: {
          physicalId: 'dopt-1|vpc-1',
          resourceType: TYPE,
          provisionedBy: 'cc-api',
          properties: props,
          observedProperties: props,
        },
      },
      outputs: {},
      lastModified: 0,
    },
    etag: '"etag-1"',
  };
}

let exitSpy: ReturnType<typeof vi.spyOn>;
let stdout = '';

async function runDrift(flags: string[]): Promise<void> {
  const original = process.stdout.write.bind(process.stdout);
  stdout = '';
  process.stdout.write = ((chunk: string | Uint8Array) => {
    stdout += String(chunk);
    return true;
  }) as typeof process.stdout.write;
  try {
    const cmd = createDriftCommand();
    cmd.exitOverride();
    await cmd.parseAsync(['TestStack', ...flags], { from: 'user' });
  } catch {
    // The command exits through the stubbed `process.exit`.
  } finally {
    process.stdout.write = original;
  }
}

const REASON = 'its create-only property DhcpOptionsId drifted';

describe('cdkd drift --revert refuses a drifted create-only property (go-to-k/cdkd#7989)', () => {
  beforeEach(() => {
    logLines.length = 0;
    route.provisionedBy = 'cc-api';
    mockGetState.mockReset();
    mockGetState.mockResolvedValue(stack());
    mockTryWriteOnly.mockResolvedValue(new Set());
    mockEmulatorMiss.mockReturnValue(false);
    mockSnapshot.mockReturnValue(undefined);
    mockCachedCreateOnly.mockReturnValue(Promise.resolve(CREATE_ONLY));
    mockLiveCreateOnly.mockResolvedValue(CREATE_ONLY);
    provider.readCurrentState.mockResolvedValue({ DhcpOptionsId: 'default', VpcId: 'vpc-1' });
    provider.update.mockImplementation(async (_l: string, physicalId: string) => ({
      physicalId,
      wasReplaced: false,
    }));
    exitSpy = vi.spyOn(process, 'exit').mockImplementation((() => {
      throw new Error('__exit__');
    }) as never);
  });

  afterEach(() => {
    exitSpy.mockRestore();
  });

  it('sends no update, names the re-create, never a retry, and exits non-zero', async () => {
    await runDrift(['--revert', '--yes']);
    expect(provider.update).not.toHaveBeenCalled();
    expect(stdout).toContain(`  ⊘ Assoc (${TYPE}): NOT reverted — `);
    expect(stdout).toContain(REASON);
    expect(stdout).not.toContain('→ provider.update on Assoc');
    const warn = logLines.find((l) => l.startsWith('warn') && l.includes('⊘ TestStack/Assoc'));
    expect(warn).toContain(REASON);
    expect(warn).toContain(REVERT_RECREATE_REMEDY);
    expect(logLines.some((l) => l.includes('1 update-not-supported'))).toBe(true);
    expect(logLines.some((l) => l.includes('AWS update failed'))).toBe(false);
    expect(exitSpy).toHaveBeenCalledWith(2);
  });

  it('prints the refusal in a --dry-run plan', async () => {
    await runDrift(['--revert', '--dry-run']);
    expect(provider.update).not.toHaveBeenCalled();
    expect(stdout).toContain(`  ⊘ Assoc (${TYPE}): NOT reverted — `);
    expect(stdout).toContain(REASON);
  });

  it('reverts in place when the live schema has since made the path updatable', async () => {
    mockLiveCreateOnly.mockResolvedValue([['VpcId']]);
    await runDrift(['--revert', '--yes']);
    expect(provider.update).toHaveBeenCalledTimes(1);
    expect(stdout).toContain('→ provider.update on Assoc');
    expect(stdout).not.toContain('NOT reverted');
  });

  it('leaves an SDK-routed resource to its provider (IAM keeps the name and reverts the rest)', async () => {
    route.provisionedBy = 'sdk';
    await runDrift(['--revert', '--yes']);
    expect(mockCachedCreateOnly).not.toHaveBeenCalled();
    expect(mockLiveCreateOnly).not.toHaveBeenCalled();
    expect(provider.update).toHaveBeenCalledTimes(1);
    expect(stdout).not.toContain('NOT reverted');
  });

  it('asks no live schema when the snapshot names no drifted path', async () => {
    mockCachedCreateOnly.mockReturnValue(Promise.resolve([['VpcId']]));
    await runDrift(['--revert', '--yes']);
    expect(mockLiveCreateOnly).not.toHaveBeenCalled();
    expect(provider.update).toHaveBeenCalledTimes(1);
  });

  it('asks the live schema when the snapshot lacks the type', async () => {
    mockCachedCreateOnly.mockReturnValue(undefined);
    await runDrift(['--revert', '--yes']);
    expect(mockLiveCreateOnly).toHaveBeenCalledWith(TYPE);
    expect(provider.update).not.toHaveBeenCalled();
  });

  it('never refuses a measured spec-replacement row, which the schema leaves mutable (#7070)', async () => {
    const type = 'AWS::ElastiCache::ReplicationGroup';
    const paths = [['NumNodeGroups'], ['ReplicationGroupId']];
    mockCachedCreateOnly.mockReturnValue(Promise.resolve(paths));
    mockLiveCreateOnly.mockResolvedValue(paths);
    const change = (path: string) => ({ path, stateValue: 1, awsValue: 2 });
    expect(await lookupDriftedCreateOnlyPaths(type, [change('NumNodeGroups')])).toEqual([]);
    expect(await lookupDriftedCreateOnlyPaths(type, [change('ReplicationGroupId')])).toEqual([
      'ReplicationGroupId',
    ]);
  });

  it('prints the plan line without repeating the identity', async () => {
    await runDrift(['--revert', '--dry-run']);
    expect(stdout).toContain(`  ⊘ Assoc (${TYPE}): NOT reverted — ${REASON}, so reverting it`);
    expect(stdout).not.toContain(`${TYPE} (Assoc) cannot be updated in place`);
  });
});
