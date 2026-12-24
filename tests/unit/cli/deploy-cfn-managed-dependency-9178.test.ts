import { describe, it, expect, vi, beforeEach, afterEach } from 'vite-plus/test';

const errorSpy = vi.hoisted(() => vi.fn());
const infoSpy = vi.hoisted(() => vi.fn());
vi.mock('../../../src/utils/logger.js', () => ({
  getLogger: () => ({
    setLevel: vi.fn(),
    debug: vi.fn(),
    info: infoSpy,
    warn: vi.fn(),
    error: errorSpy,
    child: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }),
  }),
}));

const cfnStatus = vi.hoisted(() => ({ value: undefined as string | undefined }));
vi.mock('@aws-sdk/client-cloudformation', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@aws-sdk/client-cloudformation')>();
  return {
    ...actual,
    CloudFormationClient: vi.fn(() => ({
      send: vi.fn(async () => {
        if (cfnStatus.value === undefined) {
          throw Object.assign(new Error('Stack does not exist'), { name: 'ValidationError' });
        }
        return { Stacks: [{ StackStatus: cfnStatus.value }] };
      }),
      destroy: vi.fn(),
    })),
  };
});

vi.mock('@aws-sdk/client-sts', () => ({
  STSClient: vi.fn(() => ({
    send: vi.fn(async () => ({ Account: '111122223333' })),
    destroy: vi.fn(),
  })),
  GetCallerIdentityCommand: vi.fn(),
}));

vi.mock('../../../src/cli/config-loader.js', () => ({
  loadCdkJson: vi.fn(() => null),
  resolveApp: vi.fn(() => 'fake-app-cmd'),
  resolveCaptureObservedState: vi.fn(() => false),
  resolveUpdatePolicy: vi.fn(() => undefined),
  resolveAutoAssetStorage: vi.fn(() => false),
  resolveSkipPrefix: vi.fn(() => false),
  resolveStateBucketWithDefaultAndSource: vi.fn(async () => ({
    bucket: 'test-bucket',
    source: 'default',
  })),
  stateBucketExistenceConfirmed: vi.fn(() => true),
  resolveUseCdkBootstrapAssets: vi.fn(() => false),
  warnDeprecatedNoPrefixCliFlag: vi.fn(),
}));

vi.mock('../../../src/utils/role-arn.js', () => ({
  applyRoleArnIfSet: vi.fn(async () => undefined),
}));

const heldState = vi.hoisted(() => ({ value: new Map<string, unknown>() }));
vi.mock('../../../src/state/s3-state-backend.js', () => ({
  S3StateBackend: vi.fn(() => ({
    destroyClient: vi.fn(),
    verifyBucketExists: vi.fn(async () => undefined),
    listStacks: vi.fn(async () => []),
    getState: vi.fn(async (name: string) => heldState.value.get(name) ?? null),
  })),
}));

vi.mock('../../../src/state/export-index-store.js', () => ({
  ExportIndexStore: vi.fn(() => ({})),
}));

vi.mock('../../../src/state/lock-manager.js', () => ({
  LockManager: vi.fn(() => ({
    acquireLock: vi.fn().mockResolvedValue(true),
    releaseLock: vi.fn(),
    settleDeferredPurges: vi.fn().mockResolvedValue(undefined),
  })),
}));

vi.mock('../../../src/provisioning/provider-registry.js', () => ({
  ProviderRegistry: vi.fn(() => ({
    setCustomResourceResponseBucket: vi.fn(),
    getProvider: vi.fn(),
  })),
}));

vi.mock('../../../src/provisioning/register-providers.js', () => ({
  loadProviderClasses: vi.fn(async () => ({})),
  registerAllProviders: vi.fn(),
}));

vi.mock('../../../src/provisioning/resource-timeout-registry.js', () => ({
  setResolvedResourceTimeouts: vi.fn(),
}));

vi.mock('../../../src/provisioning/nested-stack-context.js', () => ({
  withNestedStackContext: vi.fn(async (_ctx: unknown, fn: () => Promise<unknown>) => fn()),
}));

vi.mock('../../../src/analyzer/dag-builder.js', () => ({
  DagBuilder: vi.fn(() => ({})),
}));

vi.mock('../../../src/analyzer/diff-calculator.js', () => ({
  DiffCalculator: vi.fn(() => ({})),
}));

/** Every `addAssetsToGraph` call's options, to read the node prefix and region. */
const assetGraphCalls = vi.hoisted(() => [] as { nodePrefix?: string; region: string }[]);
vi.mock('../../../src/assets/asset-publisher.js', () => ({
  AssetPublisher: vi.fn(() => ({
    addAssetsToGraph: vi.fn(
      (_graph: unknown, _path: string, opts: { nodePrefix?: string; region: string }) => {
        assetGraphCalls.push(opts);
        return [] as string[];
      }
    ),
    executeNode: vi.fn(async () => undefined),
  })),
}));

vi.mock('../../../src/assets/asset-storage.js', () => ({
  readBootstrapMarkerBody: vi.fn(async () => ({ body: null, resolvedKey: 'k' })),
  AssetModeResolver: vi.fn(() => ({
    resolve: vi.fn(async () => ({ mode: 'legacy' })),
  })),
}));

vi.mock('../../../src/assets/asset-redirect.js', async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  // A manifest with something to publish, so every stack reaches the asset
  // node prefix.
  return { ...actual, loadPublishableAssetManifest: vi.fn(() => ({ files: {} })) };
});

vi.mock('../../../src/cli/commands/prefix-migration-check.js', () => ({
  createPrefixMigrationGate: vi.fn(() => undefined),
}));

vi.mock('../../../src/cli/commands/deployment-events-run.js', () => ({
  startRunRecorder: vi.fn(() => undefined),
  recordRunOutcome: vi.fn(),
  recordRunFailed: vi.fn(),
}));

/** Each engine deploy, in order, as `<stackName>@<region of its clients>`. */
const deployed = vi.hoisted(() => [] as string[]);
const engineConstructed = vi.hoisted(() => ({ count: 0 }));
vi.mock('../../../src/deployment/deploy-engine.js', () => ({
  DeployEngine: vi.fn(() => {
    engineConstructed.count++;
    return {
      deploy: vi.fn(async (stackName: string) => {
        const { getAwsClients } = await import('../../../src/utils/aws-clients.js');
        deployed.push(`${stackName}@${getAwsClients().configuredRegion}`);
        return {
          stackName,
          created: 0,
          updated: 0,
          deleted: 0,
          deleteSkipped: 0,
          updatePartial: 0,
          unchanged: 0,
          durationMs: 1,
          outputs: {},
          attributeFallbackCount: 0,
        };
      }),
    };
  }),
}));

const synthStacks = vi.hoisted(() => ({ value: [] as unknown[] }));
vi.mock('../../../src/synthesis/synthesizer.js', () => ({
  Synthesizer: vi.fn(() => ({
    synthesize: vi.fn(async () => ({ stacks: synthStacks.value })),
    expandMacrosForStacks: vi.fn(async () => undefined),
  })),
  synthesisStatusMessage: vi.fn((_app: string, msg: string) => msg),
}));

vi.mock('../../../src/synthesis/stack-messages.js', () => ({
  processStackMessages: vi.fn(),
}));

interface FakeStack {
  stackName: string;
  displayName: string;
  stagePath?: string;
  artifactId: string;
  template: { Resources: Record<string, unknown> };
  dependencyNames: string[];
  region?: string;
  assetManifestPath?: string;
}

function stageStack(
  stage: string,
  id: string,
  stackName: string,
  region: string | undefined,
  dependencyNames: string[] = []
): FakeStack {
  return {
    stackName,
    displayName: `${stage}/${id}`,
    stagePath: stage,
    artifactId: `${stage}${id}`,
    template: { Resources: {} },
    dependencyNames,
    ...(region !== undefined && { region }),
    assetManifestPath: `/tmp/${stage}${id}.assets.json`,
  };
}

async function runDeploy(argv: string[]): Promise<{ code: number | undefined; error?: Error }> {
  const { createDeployCommand } = await import('../../../src/cli/commands/deploy.js');
  let exitCode: number | undefined;
  errorSpy.mockClear();
  const exitSpy = vi.spyOn(process, 'exit').mockImplementation(((code?: number) => {
    exitCode = code;
    throw new Error('__process_exit__');
  }) as never);
  try {
    await createDeployCommand().parseAsync(['node', 'cdkd', ...argv]);
  } catch (err) {
    if (!(err instanceof Error) || err.message !== '__process_exit__') throw err;
  } finally {
    exitSpy.mockRestore();
  }
  const printed = errorSpy.mock.calls.map((c) => c.map(String).join(' ')).join('\n');
  return { code: exitCode, ...(printed && { error: new Error(printed) }) };
}

const savedEnv: Record<string, string | undefined> = {};

describe('cdkd deploy beside a dependency CloudFormation manages (#9178)', () => {
  beforeEach(() => {
    for (const key of ['AWS_REGION', 'AWS_DEFAULT_REGION', 'CDKD_NO_LIVE']) {
      savedEnv[key] = process.env[key];
    }
    process.env['AWS_REGION'] = 'eu-west-1';
    process.env['AWS_DEFAULT_REGION'] = 'eu-west-1';
    process.env['CDKD_NO_LIVE'] = '1';
    deployed.length = 0;
    assetGraphCalls.length = 0;
    engineConstructed.count = 0;
    infoSpy.mockClear();
    heldState.value.clear();
    cfnStatus.value = 'CREATE_COMPLETE';
    synthStacks.value = [
      stageStack('S', 'Shared', 'Shared', 'us-east-1'),
      stageStack('S', 'App', 'App', 'us-east-1', ['Shared']),
    ];
  });

  afterEach(async () => {
    for (const [key, value] of Object.entries(savedEnv)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    const { resetAwsClients } = await import('../../../src/utils/aws-clients.js');
    resetAwsClients();
    vi.clearAllMocks();
  });

  const SHARED = 'Shared@us-east-1';
  const APP = 'App@us-east-1';
  const HELD = { state: { resources: { Q: {} }, outputs: {} }, etag: 'e' };
  const EMPTY = { state: { resources: {}, outputs: {} }, etag: 'e' };
  const saysLeft = (): boolean =>
    infoSpy.mock.calls.some(([line]) =>
      String(line).startsWith('Shared (us-east-1) stays with CloudFormation')
    );

  it.each([
    ['the consumer alone', ['S/App'], undefined, 'CREATE_COMPLETE', [APP], true],
    ['the consumer, an empty record', ['S/App'], EMPTY, 'CREATE_COMPLETE', [APP], true],
    ['the consumer, a producer cdkd holds', ['S/App'], HELD, 'CREATE_COMPLETE', [SHARED, APP], false],
    ['the consumer, a producer nobody has', ['S/App'], undefined, undefined, [SHARED, APP], false],
    ['both by name', ['S/App', 'S/Shared'], undefined, 'CREATE_COMPLETE', [SHARED, APP], false],
    ['-e', ['S/App', '-e'], undefined, 'CREATE_COMPLETE', [APP], false],
    ['--dry-run', ['S/App', '--dry-run'], undefined, 'CREATE_COMPLETE', [APP], true],
    [
      '--no-cfn-fallback',
      ['S/App', '--no-cfn-fallback'],
      undefined,
      'CREATE_COMPLETE',
      [SHARED, APP],
      false,
    ],
  ] as const)('%s', async (_name, argv, record, status, expected, left) => {
    if (record !== undefined) heldState.value.set('Shared', record);
    cfnStatus.value = status;
    const { code, error } = await runDeploy([...argv, '--yes']);
    expect(error).toBeUndefined();
    expect(code).toBeUndefined();
    expect(deployed).toEqual(expected);
    expect(saysLeft()).toBe(left);
    // Its assets are not published and its annotations fail nothing.
    expect(assetGraphCalls).toHaveLength(expected.length);
    const { processStackMessages } = await import('../../../src/synthesis/stack-messages.js');
    expect(vi.mocked(processStackMessages).mock.calls[0]![0]).toHaveLength(expected.length);
  });

  it('--all deploys a top-level producer CloudFormation has', async () => {
    synthStacks.value = (synthStacks.value as FakeStack[]).map(({ stagePath: _, ...rest }) => rest);
    await runDeploy(['--all', '--yes']);
    expect(deployed).toEqual([SHARED, APP]);
  });
});
