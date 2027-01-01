/**
 * go-to-k/cdkd#8754: `cdkd drift --revert` of a Cloud Control routed resource
 * whose type Cloud Control cannot update in place (a top-level `required`
 * key that is write-only and create-only: a DataZone project's
 * `DomainIdentifier`). The revert is such an update, so it is refused in the
 * plan and in the run, and nothing is sent.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vite-plus/test';

vi.mock('../../../src/cli/commands/drift/revert-verify.js', () => ({
  verifyRevertedStack: vi.fn(async () => ({ notApplied: 0, unverified: 0 })),
}));
import type { StackState } from '../../../src/types/state.js';

const logLines = vi.hoisted(() => [] as string[]);
vi.mock('../../../src/utils/logger.js', () => {
  const push =
    (level: string) =>
    (...args: unknown[]): void => {
      logLines.push(`${level} ${args.map(String).join(' ')}`);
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

const route = vi.hoisted(() => ({ provisionedBy: 'cc-api' as 'cc-api' | 'sdk' }));
const provider = { readCurrentState: vi.fn(), update: vi.fn() };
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
  CloudControlProvider: vi.fn(() => ({ readCurrentState: vi.fn(async () => undefined) })),
}));
vi.mock('../../../src/provisioning/read-only-properties.js', () => ({
  getReadOnlyPropertyPaths: vi.fn(async () => ['Id', 'DomainId', 'CreatedAt']),
  getReadOnlyPropertyPathsWithoutLookup: () => [],
}));
vi.mock('../../../src/provisioning/write-only-properties.js', () => ({
  tryGetTopLevelWriteOnlyProperties: vi.fn(async () => new Set(['DomainIdentifier'])),
  tryGetLiveTopLevelWriteOnlyProperties: vi.fn(async () => new Set(['DomainIdentifier'])),
  getTopLevelKeysHoldingUnreadableCreateOnly: vi.fn(() => new Set(['DomainIdentifier'])),
  getWriteOnlyKeysKeptWhenOmittedOnRevert: vi.fn(() => new Set()),
  getSettledWriteOnlyPropertyPaths: () => [['DomainIdentifier']],
  getSnapshotTopLevelWriteOnlyProperties: () => new Set(['DomainIdentifier']),
}));

import { createDriftCommand } from '../../../src/cli/commands/drift.js';

const TYPE = 'AWS::DataZone::Project';

function stack(): { state: StackState; etag: string } {
  return {
    state: {
      version: 3,
      stackName: 'TestStack',
      region: 'us-east-1',
      resources: {
        Prj: {
          physicalId: 'dzd_abc|prj1',
          resourceType: TYPE,
          provisionedBy: 'cc-api',
          properties: { DomainIdentifier: 'dzd_abc', Name: 'p', Description: 'v1' },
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

describe('cdkd drift --revert of a type Cloud Control cannot update (#8754)', () => {
  beforeEach(() => {
    logLines.length = 0;
    route.provisionedBy = 'cc-api';
    mockGetState.mockResolvedValue(stack());
    provider.readCurrentState.mockResolvedValue({ Name: 'p', Description: 'oob' });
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

  it('refuses in the plan, naming the key, the cause and the next step', async () => {
    await runDrift(['--revert', '--dry-run']);
    expect(stdout).toContain(
      'NOT reverted — DomainIdentifier is declared, and Cloud Control refuses every in-place update of this type'
    );
    expect(stdout).toContain('cdkd drift --accept');
    // After a drift the template matches the record: a deploy, --replace-resource
    // included, would change nothing (#7360), so it is not offered.
    expect(stdout).not.toContain('--replace-resource');
    expect(provider.update).not.toHaveBeenCalled();
  });

  it('refuses in the run, sending nothing, counted as update-not-supported', async () => {
    await runDrift(['--revert', '--yes']);
    expect(provider.update).not.toHaveBeenCalled();
    expect(
      logLines.some(
        (l) =>
          l.startsWith('warn') &&
          l.includes('could not revert') &&
          l.includes('DomainIdentifier is declared')
      )
    ).toBe(true);
    expect(logLines.join('\n')).toContain('1 update-not-supported');
    expect(logLines.join('\n')).not.toContain('reference-unresolvable');
  });

  it('leaves a revert the route sends to an SDK provider alone', async () => {
    route.provisionedBy = 'sdk';
    await runDrift(['--revert', '--yes']);
    expect(provider.update).toHaveBeenCalledTimes(1);
  });
});
