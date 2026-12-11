/**
 * go-to-k/cdkd#7240: `cdkd drift --revert` of a Cloud Control routed resource
 * whose write-only lookup (`cloudformation:DescribeType`) fails. The send bag
 * is the readback, which holds no write-only value, so an update built without
 * the lookup sends none of the template's: under a DescribeType throttle storm
 * an `AWS::Events::Connection` (BASIC) revert went out without its password and
 * Cloud Control refused it (a `Description`-only patch is refused the same way,
 * measured). The revert asks once more, then answers from cdkd's committed
 * registry snapshot (go-to-k/cdkd#7253), and refuses a type the snapshot does
 * not carry before any update, in the plan and in the run.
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

const provider = {
  readCurrentState: vi.fn(),
  update: vi.fn(),
};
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
  getSettledWriteOnlyPropertyPaths: () => [['AuthParameters', 'BasicAuthParameters', 'Password']],
}));

import { createDriftCommand } from '../../../src/cli/commands/drift.js';

const TYPE = 'AWS::Events::Connection';
const NAME = 'conn-1';
const PASSWORD = 'cdkd-basic-pw-7240';

function stack(): { state: StackState; etag: string } {
  return {
    state: {
      version: 3,
      stackName: 'TestStack',
      region: 'us-east-1',
      resources: {
        Conn: {
          physicalId: NAME,
          resourceType: TYPE,
          provisionedBy: 'cc-api',
          properties: {
            AuthorizationType: 'BASIC',
            Description: 'v1',
            AuthParameters: { BasicAuthParameters: { Username: 'u', Password: PASSWORD } },
          },
          observedProperties: {
            AuthorizationType: 'BASIC',
            Description: 'v1',
            AuthParameters: { BasicAuthParameters: { Username: 'u' } },
          },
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

const REFUSAL =
  'NOT reverted — cdkd could not read the AWS::Events::Connection schema ' +
  '(cloudformation:DescribeType failed twice), and its committed registry schema ' +
  'snapshot does not carry the type';
const SNAPSHOT_WARNING =
  "its write-only properties come from cdkd's committed registry schema snapshot";

describe('cdkd drift --revert refuses a resource whose write-only lookup failed (go-to-k/cdkd#7240)', () => {
  beforeEach(() => {
    logLines.length = 0;
    mockGetState.mockReset();
    mockGetState.mockResolvedValue(stack());
    mockTryWriteOnly.mockReset();
    mockEmulatorMiss.mockReset();
    mockEmulatorMiss.mockReturnValue(false);
    mockSnapshot.mockReset();
    mockSnapshot.mockReturnValue(undefined);
    provider.readCurrentState.mockReset();
    provider.readCurrentState.mockResolvedValue({
      AuthorizationType: 'BASIC',
      Description: 'oob',
      AuthParameters: { BasicAuthParameters: { Username: 'u' } },
    });
    provider.update.mockReset();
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

  it('sends no update when the lookup fails twice on a type the snapshot lacks, and fails the run', async () => {
    mockTryWriteOnly.mockResolvedValue(undefined);
    await runDrift(['--revert', '--yes']);
    expect(provider.update).not.toHaveBeenCalled();
    expect(mockTryWriteOnly).toHaveBeenCalledTimes(2);
    expect(logLines.some((l) => l.startsWith('warn') && l.includes(REFUSAL))).toBe(true);
    expect(stdout).toContain(`  ! Conn (${TYPE}): ${REFUSAL}`);
    expect(stdout).not.toContain('→ provider.update on Conn');
    expect(logLines.some((l) => l.includes('0 reverted') || l.includes('Revert summary'))).toBe(true);
    expect(exitSpy).toHaveBeenCalledWith(2);
    expect(`${stdout}\n${logLines.join('\n')}`).not.toContain(PASSWORD);
    expect(mockSnapshot).toHaveBeenCalledWith(TYPE);
  });

  it('reverts from the committed snapshot when the lookup fails twice on a type it carries (#7253)', async () => {
    mockTryWriteOnly.mockResolvedValue(undefined);
    mockSnapshot.mockReturnValue(new Set(['AuthParameters']));
    await runDrift(['--revert', '--yes']);
    expect(mockTryWriteOnly).toHaveBeenCalledTimes(2);
    expect(provider.update).toHaveBeenCalledTimes(1);
    const sent = provider.update.mock.calls[0]![3] as Record<string, unknown>;
    expect(sent['AuthParameters']).toEqual({
      BasicAuthParameters: { Username: 'u', Password: PASSWORD },
    });
    expect(sent['Description']).toBe('v1');
    expect(stdout).toContain("also sends the template's write-only fields of AuthParameters");
    expect(stdout).not.toContain('NOT reverted');
    expect(
      logLines.some((l) => l.startsWith('warn') && l.includes(TYPE) && l.includes(SNAPSHOT_WARNING))
    ).toBe(true);
    expect(`${stdout}\n${logLines.join('\n')}`).not.toContain(PASSWORD);
  });

  it('a snapshot entry with no write-only path reverts with none re-sent (#7253)', async () => {
    mockTryWriteOnly.mockResolvedValue(undefined);
    mockSnapshot.mockReturnValue(new Set());
    await runDrift(['--revert', '--yes']);
    expect(provider.update).toHaveBeenCalledTimes(1);
    expect(stdout).not.toContain('NOT reverted');
    expect(stdout).not.toContain("also sends the template's write-only fields");
  });

  it('prints the refusal in a --dry-run plan', async () => {
    mockTryWriteOnly.mockResolvedValue(undefined);
    await runDrift(['--revert', '--dry-run']);
    expect(provider.update).not.toHaveBeenCalled();
    expect(stdout).toContain(`  ! Conn (${TYPE}): ${REFUSAL}`);
  });

  it('reverts with the template password when the second lookup succeeds', async () => {
    mockTryWriteOnly.mockResolvedValueOnce(undefined).mockResolvedValue(new Set(['AuthParameters']));
    // The live answer wins: the snapshot is not consulted.
    mockSnapshot.mockReturnValue(new Set(['Unrelated']));
    await runDrift(['--revert', '--yes']);
    expect(mockSnapshot).not.toHaveBeenCalled();
    expect(provider.update).toHaveBeenCalledTimes(1);
    const sent = provider.update.mock.calls[0]![3] as Record<string, unknown>;
    expect(sent['AuthParameters']).toEqual({
      BasicAuthParameters: { Username: 'u', Password: PASSWORD },
    });
    expect(sent['Description']).toBe('v1');
    expect(stdout).not.toContain(REFUSAL);
  });

  it('looks the type up once when the first lookup succeeds', async () => {
    mockTryWriteOnly.mockResolvedValue(new Set(['AuthParameters']));
    await runDrift(['--revert', '--yes']);
    expect(mockTryWriteOnly).toHaveBeenCalledTimes(1);
    expect(provider.update).toHaveBeenCalledTimes(1);
  });

  it('reads an --aws-emulator registry miss as none, as the update does (#6249)', async () => {
    mockTryWriteOnly.mockResolvedValue(undefined);
    mockEmulatorMiss.mockReturnValue(true);
    mockSnapshot.mockReturnValue(new Set(['AuthParameters']));
    await runDrift(['--revert', '--yes']);
    expect(provider.update).toHaveBeenCalledTimes(1);
    expect(stdout).not.toContain(REFUSAL);
    // Kept as #7254 left it: no snapshot answer under the emulator.
    expect(mockSnapshot).not.toHaveBeenCalled();
  });
});
