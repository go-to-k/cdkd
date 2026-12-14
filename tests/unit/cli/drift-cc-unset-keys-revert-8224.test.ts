/**
 * go-to-k/cdkd#8224 through the real `cdkd drift` command: a Cloud Control
 * routed record whose capture listed a key as unset
 * (`ResourceState.ccUnsetKeysAtCapture`) reports that key once AWS holds a
 * value for it, in the human report and `--json`; `--accept` records the live
 * value; `--revert` sends the key absent when the type's removal is measured
 * to reset it, and otherwise refuses the resource in the plan and before any
 * update. A record without the list (captured before #8224) stays clean.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vite-plus/test';

// go-to-k/cdkd#7025 step 6: this file's fake AWS keeps answering the drifted
// read after an update, so the post-revert re-read is stubbed out here; it is
// covered by `tests/unit/cli/drift-revert-verify-7025.test.ts`.
vi.mock('../../../src/cli/commands/drift/revert-verify.js', () => ({
  verifyRevertedStack: vi.fn(async () => ({ notApplied: 0, unverified: 0 })),
}));
import type { StackState } from '../../../src/types/state.js';
import { CREATE_ONLY_PATHS_SNAPSHOT } from '../../../src/provisioning/create-only-snapshot.generated.js';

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
  getReadOnlyPropertyPaths: vi.fn(async () => ['TopicArn']),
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

const TOPIC = 'AWS::SNS::Topic';
const EXPERIMENT = 'AWS::SageMaker::Experiment';
const WORKGROUP = 'AWS::Athena::WorkGroup';

function stack(
  type: string,
  observed: Record<string, unknown>,
  unset: string[] | undefined
): { state: StackState; etag: string } {
  return {
    state: {
      version: 3,
      stackName: 'TestStack',
      region: 'us-east-1',
      resources: {
        R: {
          physicalId: 'p-1',
          resourceType: type,
          provisionedBy: 'cc-api',
          properties: {},
          observedProperties: observed,
          ...(unset !== undefined && { ccUnsetKeysAtCapture: unset }),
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

const REFUSAL = 'DisplayName was not set when cdkd recorded this resource';

// The two DisplayName removals have opposite measured verdicts (#8040).
function keptDisplayName(alsoDrifted = false): void {
  const observed = { ExperimentName: 'e', ...(alsoDrifted && { Description: 'old' }) };
  mockGetState.mockResolvedValue(stack(EXPERIMENT, observed, ['DisplayName']));
  mockCachedCreateOnly.mockReturnValue(Promise.resolve([['ExperimentName']]));
  mockLiveCreateOnly.mockResolvedValue([['ExperimentName']]);
  provider.readCurrentState.mockResolvedValue({
    ...observed, DisplayName: 'oob', ...(alsoDrifted && { Description: 'new' }),
  });
}

describe('cdkd drift on a key unset at capture (go-to-k/cdkd#8224)', () => {
  beforeEach(() => {
    logLines.length = 0;
    route.provisionedBy = 'cc-api';
    mockGetState.mockReset();
    mockGetState.mockResolvedValue(stack(TOPIC, { TopicName: 't' }, ['DisplayName', 'FifoTopic']));
    mockTryWriteOnly.mockResolvedValue(new Set());
    mockEmulatorMiss.mockReturnValue(false);
    mockSnapshot.mockReturnValue(undefined);
    mockCachedCreateOnly.mockReturnValue(Promise.resolve([['TopicName']]));
    mockLiveCreateOnly.mockResolvedValue([['TopicName']]);
    provider.readCurrentState.mockResolvedValue({ TopicName: 't', DisplayName: 'oob' });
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

  const globalClusters = [...CREATE_ONLY_PATHS_SNAPSHOT.keys()].filter((type) =>
    type.endsWith('::GlobalCluster')
  );
  it('covers the global database families that take a source cluster', () => {
    expect(globalClusters).toEqual(
      expect.arrayContaining(['AWS::RDS::GlobalCluster', 'AWS::DocDB::GlobalCluster', 'AWS::Neptune::GlobalCluster'])
    );
  });

  describe.each(globalClusters)('%s primary membership (#8303)', (type) => {
    const source = 'SourceDBClusterIdentifier';
    const parent = { GlobalClusterIdentifier: 'global' };
    const live = { ...parent, [source]: 'writer' };

    it.each([
      { capture: 'empty', observed: parent, unset: [source] },
      { capture: 'populated', observed: { ...parent, [source]: 'previous' }, unset: [] },
    ])('leaves the writer alone after a $capture capture', async ({ observed, unset }) => {
      mockGetState.mockResolvedValue(stack(type, observed, unset));
      provider.readCurrentState.mockResolvedValue(live);
      await runDrift(['--json']);
      expect(JSON.parse(stdout)[0].clean).toEqual([
        expect.objectContaining({ logicalId: 'R', type }),
      ]);
      await runDrift(['--revert', '--yes']);
      expect(provider.update).not.toHaveBeenCalled();
      expect(exitSpy).not.toHaveBeenCalledWith(1);
      expect(exitSpy).not.toHaveBeenCalledWith(2);
    });

    it('still reports a different writer when the template declares a source', async () => {
      const original = { ...parent, [source]: 'original' };
      const captured = stack(type, original, []);
      captured.state.resources['R']!.properties = original;
      mockGetState.mockResolvedValue(captured);
      provider.readCurrentState.mockResolvedValue(live);
      await runDrift(['--json']);
      expect(JSON.parse(stdout)[0].drifted[0].changes).toEqual([
        expect.objectContaining({ path: source, awsValue: 'writer' }),
      ]);
      expect(exitSpy).toHaveBeenCalledWith(1);
    });
  });

  it('reports the key AWS now holds, and exits 1', async () => {
    await runDrift([]);
    expect(stdout).toContain('DisplayName');
    expect(stdout).toContain('oob');
    expect(exitSpy).toHaveBeenCalledWith(1);
  });

  it('names it in --json with no recorded value', async () => {
    await runDrift(['--json']);
    const payload = JSON.parse(stdout) as Array<{
      drifted: Array<{ logicalId: string; changes: Array<Record<string, unknown>> }>;
    }>;
    const changes = payload[0]!.drifted.find((r) => r.logicalId === 'R')!.changes;
    expect(changes.map((c) => c['path'])).toEqual(['DisplayName']);
    expect(changes[0]!['awsValue']).toBe('oob');
    expect(changes[0]).not.toHaveProperty('stateValue');
  });

  it('stays clean for a record captured before the list existed', async () => {
    mockGetState.mockResolvedValue(stack(TOPIC, { TopicName: 't' }, undefined));
    await runDrift([]);
    expect(stdout).not.toContain('DisplayName');
    expect(exitSpy).not.toHaveBeenCalledWith(1);
  });

  it('stays clean for a value the read spells as unset', async () => {
    provider.readCurrentState.mockResolvedValue({ TopicName: 't', DisplayName: '' });
    await runDrift([]);
    expect(stdout).not.toContain('DisplayName');
    expect(exitSpy).not.toHaveBeenCalledWith(1);
  });

  it("stays clean for the schema's own default, and reports any other value", async () => {
    const type = 'AWS::ApiGateway::ApiKey';
    mockGetState.mockResolvedValue(stack(type, { Name: 'k' }, ['Enabled']));
    mockCachedCreateOnly.mockReturnValue(Promise.resolve([]));
    provider.readCurrentState.mockResolvedValue({ Name: 'k', Enabled: false });
    await runDrift([]);
    expect(stdout).not.toContain('Enabled');
    expect(exitSpy).not.toHaveBeenCalledWith(1);
    provider.readCurrentState.mockResolvedValue({ Name: 'k', Enabled: true });
    await runDrift([]);
    expect(stdout).toContain('Enabled');
    expect(exitSpy).toHaveBeenCalledWith(1);
  });

  it('--revert sends the measured SNS DisplayName reset (#8040)', async () => {
    await runDrift(['--revert', '--yes']);
    expect(provider.update).toHaveBeenCalledTimes(1);
    const [, , , sent, previous] = provider.update.mock.calls[0]!;
    expect(sent).not.toHaveProperty('DisplayName');
    expect(previous).toHaveProperty('DisplayName', 'oob');
  });

  it('--revert refuses the resource with no measured reset: no update, exit 2', async () => {
    keptDisplayName();
    await runDrift(['--revert', '--yes']);
    expect(provider.update).not.toHaveBeenCalled();
    expect(stdout).toContain(`  ⊘ R (${EXPERIMENT}): NOT reverted — ${REFUSAL}`);
    expect(stdout).not.toContain('→ provider.update on R');
    const warn = logLines.find((l) => l.startsWith('warn') && l.includes('⊘ TestStack/R'));
    expect(warn).toContain(REFUSAL);
    expect(warn).toContain('cdkd drift --accept');
    expect(exitSpy).toHaveBeenCalledWith(2);
  });

  it('--revert refuses a key AWS cannot unset, naming why (S3 versioning, #8280)', async () => {
    mockGetState.mockResolvedValue(
      stack('AWS::S3::Bucket', { BucketName: 'b' }, ['VersioningConfiguration'])
    );
    mockCachedCreateOnly.mockReturnValue(Promise.resolve([['BucketName']]));
    mockLiveCreateOnly.mockResolvedValue([['BucketName']]);
    provider.readCurrentState.mockResolvedValue({
      BucketName: 'b',
      VersioningConfiguration: { Status: 'Enabled' },
    });
    await runDrift(['--revert', '--yes']);
    expect(provider.update).not.toHaveBeenCalled();
    expect(stdout).toContain(
      'VersioningConfiguration was not set when cdkd recorded this resource and cannot be unset again: S3 cannot turn versioning off'
    );
    expect(exitSpy).toHaveBeenCalledWith(2);
  });

  it('--revert sends a key measured to reset on removal ABSENT', async () => {
    mockGetState.mockResolvedValue(stack(WORKGROUP, { Name: 'wg' }, ['Description']));
    mockCachedCreateOnly.mockReturnValue(Promise.resolve([['Name']]));
    mockLiveCreateOnly.mockResolvedValue([['Name']]);
    provider.readCurrentState.mockResolvedValue({ Name: 'wg', Description: 'oob' });
    await runDrift(['--revert', '--yes']);
    expect(provider.update).toHaveBeenCalledTimes(1);
    const [, , , sent, previous] = provider.update.mock.calls[0]!;
    expect(sent).not.toHaveProperty('Description');
    expect(previous).toHaveProperty('Description', 'oob');
    expect(stdout).not.toContain('NOT reverted');
  });

  it('--revert refuses the WHOLE resource: an ordinary drifted key beside it is not sent', async () => {
    keptDisplayName(true);
    await runDrift(['--revert', '--yes']);
    expect(provider.update).not.toHaveBeenCalled();
    expect(stdout).toContain(`  ⊘ R (${EXPERIMENT}): NOT reverted — ${REFUSAL}`);
    expect(exitSpy).toHaveBeenCalledWith(2);
  });

  it('--revert refuses a resource mixing a reset key and a refused one', async () => {
    mockGetState.mockResolvedValue(stack(WORKGROUP, { Name: 'wg' }, ['Description', 'RecursiveDeleteOption', 'WorkGroupConfiguration']));
    mockCachedCreateOnly.mockReturnValue(Promise.resolve([['Name']]));
    mockLiveCreateOnly.mockResolvedValue([['Name']]);
    provider.readCurrentState.mockResolvedValue({
      Name: 'wg',
      Description: 'oob',
      WorkGroupConfiguration: { EnforceWorkGroupConfiguration: true },
    });
    await runDrift(['--revert', '--yes']);
    expect(provider.update).not.toHaveBeenCalled();
    expect(stdout).toContain('WorkGroupConfiguration was not set when cdkd recorded this resource');
  });

  it('prints the refusal in a --dry-run plan and sends nothing', async () => {
    keptDisplayName();
    await runDrift(['--revert', '--dry-run']);
    expect(provider.update).not.toHaveBeenCalled();
    expect(stdout).toContain(`  ⊘ R (${EXPERIMENT}): NOT reverted — ${REFUSAL}`);
  });

  // End to end only: detection already reads no list off the route, so the
  // split is empty here whatever `runRevert`'s own route gate does.
  it('never refuses off the Cloud Control route (a stale list on an SDK record)', async () => {
    route.provisionedBy = 'sdk';
    keptDisplayName(true);
    await runDrift(['--revert', '--yes']);
    expect(provider.update).toHaveBeenCalledTimes(1);
    expect(stdout).not.toContain('NOT reverted');
  });

  it('a cc-api IAM role keeps reverting an out-of-band grant (#6627, never refused)', async () => {
    mockGetState.mockResolvedValue(
      stack('AWS::IAM::Role', { RoleName: 'r' }, ['ManagedPolicyArns', 'PermissionsBoundary'])
    );
    mockCachedCreateOnly.mockReturnValue(Promise.resolve([['RoleName']]));
    mockLiveCreateOnly.mockResolvedValue([['RoleName']]);
    provider.readCurrentState.mockResolvedValue({
      RoleName: 'r',
      // A sibling-written key (ManagedPolicyArns) and a grant-only key.
      ManagedPolicyArns: ['arn:aws:iam::aws:policy/AdministratorAccess'],
      PermissionsBoundary: 'arn:aws:iam::aws:policy/AdministratorAccess',
    });
    await runDrift(['--revert', '--yes']);
    expect(stdout).not.toContain('NOT reverted');
    expect(provider.update).toHaveBeenCalledTimes(1);
  });

  it('--accept records the live value in the baseline', async () => {
    await runDrift(['--accept', '--yes']);
    const { S3StateBackend } = await import('../../../src/state/s3-state-backend.js');
    const backend = (S3StateBackend as unknown as ReturnType<typeof vi.fn>).mock.results.at(-1)!
      .value as { saveState: ReturnType<typeof vi.fn> };
    const saved = backend.saveState.mock.calls.at(-1)!.find(
      (a: unknown) => (a as StackState)?.resources !== undefined
    ) as StackState;
    expect(saved.resources['R']!.observedProperties).toMatchObject({ DisplayName: 'oob' });
  });

  it('--accept of an out-of-band REMOVAL lists the key, so a later set is drift', async () => {
    mockGetState.mockResolvedValue(
      stack(TOPIC, { TopicName: 't', DisplayName: 'old' }, ['FifoTopic'])
    );
    provider.readCurrentState.mockResolvedValue({ TopicName: 't' });
    await runDrift(['--accept', '--yes']);
    const { S3StateBackend } = await import('../../../src/state/s3-state-backend.js');
    const backend = (S3StateBackend as unknown as ReturnType<typeof vi.fn>).mock.results.at(-1)!
      .value as { saveState: ReturnType<typeof vi.fn> };
    const saved = backend.saveState.mock.calls.at(-1)!.find(
      (a: unknown) => (a as StackState)?.resources !== undefined
    ) as StackState;
    expect(saved.resources['R']!.observedProperties!['DisplayName']).toBeUndefined();
    expect(saved.resources['R']!.ccUnsetKeysAtCapture).toEqual(['DisplayName', 'FifoTopic']);
  });
});
