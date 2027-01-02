/**
 * `cdkd diff` and a CDK Stage that failed to load (issue go-to-k/cdkd#3507):
 * synthesis fails, as in the AWS CDK CLI, so no selection diffs the stacks
 * that did load. Drives the REAL commander command and reads the message the
 * user would be shown.
 */
import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';

const mockLoggerError = vi.hoisted(() => vi.fn());
const mockLoggerInfo = vi.hoisted(() => vi.fn());
vi.mock('../../../src/utils/logger.js', () => ({
  getLogger: () => ({
    setLevel: vi.fn(),
    debug: vi.fn(),
    info: mockLoggerInfo,
    warn: vi.fn(),
    error: mockLoggerError,
    child: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }),
  }),
}));

const mockSynthesize = vi.hoisted(() => vi.fn());
const mockExpandMacros = vi.hoisted(() => vi.fn(async () => undefined));
vi.mock('../../../src/synthesis/synthesizer.js', () => ({
  Synthesizer: vi.fn(() => ({
    synthesize: mockSynthesize,
    expandMacrosForStacks: mockExpandMacros,
  })),
  synthesisStatusMessage: (_app: unknown, msg: string) => msg,
}));

vi.mock('../../../src/cli/config-loader.js', () => ({
  // No cdk.json "tags" (go-to-k/cdkd#6886).
  loadCdkJson: vi.fn(() => null),
  resolveApp: vi.fn(() => 'node app.ts'),
  resolveStateBucketWithDefault: vi.fn(async () => 'test-bucket'),
  resolveUpdatePolicy: vi.fn(() => undefined),
  // The default naming (go-to-k/cdkd#7316).
  resolveSkipPrefix: vi.fn(() => true),
  resolveUseCdkBootstrapAssets: vi.fn(() => false),
}));

vi.mock('../../../src/utils/aws-clients.js', () => ({
  AwsClients: vi.fn(() => ({ s3: {}, destroy: vi.fn() })),
  setAwsClients: vi.fn(),
  getAwsClients: vi.fn(() => ({ destroy: vi.fn() })),
}));

vi.mock('../../../src/utils/role-arn.js', () => ({
  applyRoleArnIfSet: vi.fn(async () => undefined),
}));

vi.mock('../../../src/state/s3-state-backend.js', () => ({
  S3StateBackend: vi.fn(() => ({
    destroyClient: vi.fn(),
    getState: vi.fn(async () => null),
    listStacks: vi.fn(async () => []),
  })),
}));

vi.mock('../../../src/provisioning/register-providers.js', () => ({
  loadProviderClasses: vi.fn(async () => ({})),
  registerAllProviders: vi.fn(),
}));

vi.mock('../../../src/provisioning/provider-registry.js', () => ({
  ProviderRegistry: vi.fn(() => ({ getProvider: vi.fn() })),
}));

import { createDiffCommand } from '../../../src/cli/commands/diff.js';
import { stageLoadError } from '../../../src/synthesis/failed-stages.js';

/** Drive the real command and return what the user was told. */
let lastExitCode: number | undefined;
async function runDiff(argv: string[]): Promise<string> {
  lastExitCode = undefined;
  const exitSpy = vi.spyOn(process, 'exit').mockImplementation(((code?: number) => {
    lastExitCode = code;
    throw new Error('__process_exit__');
  }) as never);
  try {
    await createDiffCommand().parseAsync(argv, { from: 'user' });
  } catch (err) {
    if (!(err instanceof Error) || err.message !== '__process_exit__') throw err;
  } finally {
    exitSpy.mockRestore();
  }
  return mockLoggerError.mock.calls.map((c) => String(c[0])).join('\n');
}

function makeStack(stackName: string) {
  return {
    stackName,
    displayName: stackName,
    artifactId: stackName,
    template: { Resources: {} },
    dependencyNames: [], dependencyIds: [],
    region: 'us-east-1',
  };
}

describe('cdkd diff fails on a Stage that failed to load (issue #3507)', () => {
  beforeEach(() => {
    mockSynthesize.mockReset();
    mockLoggerError.mockReset();
    mockExpandMacros.mockClear();
  });

  it('fails with the synthesis error for every selection, before anything is diffed', async () => {
    // Each selection spelled as its own literal call, so the commander-parse
    // convention fence can count its operands.
    const expectFatal = (reported: string, label: string): void => {
      expect(lastExitCode, label).toBe(1);
      expect(reported, label).toContain(
        'Stage MyStage failed to load: ENOENT reading assembly-MyStage/manifest.json'
      );
      expect(mockExpandMacros, label).not.toHaveBeenCalled();
      mockLoggerError.mockReset();
    };
    mockSynthesize.mockRejectedValue(
      stageLoadError('MyStage', 'ENOENT reading assembly-MyStage/manifest.json')
    );

    expectFatal(await runDiff(['--all']), '--all');
    expectFatal(await runDiff([]), 'bare');
    expectFatal(await runDiff(['Top*']), 'wildcard');
    expectFatal(await runDiff(['TopStack']), 'exact');
  });

  it('reports a pattern that matched nothing with the stacks the app has', async () => {
    mockSynthesize.mockResolvedValue({
      stacks: [makeStack('TopStack')],
      manifest: {},
      assemblyDir: '/tmp/cdk.out',
    });

    const reported = await runDiff(['MyStage/Api']);

    expect(lastExitCode).toBe(1);
    expect(reported).toContain(
      'No stacks matching MyStage/Api found in assembly. Available: TopStack'
    );
  });

  it('control: --all and the single-stack auto-pick diff when synthesis succeeds', async () => {
    mockSynthesize.mockResolvedValue({
      stacks: [makeStack('TopStack')],
      manifest: {},
      assemblyDir: '/tmp/cdk.out',
    });

    await runDiff(['--all']);
    await runDiff([]);

    expect(mockExpandMacros).toHaveBeenCalledTimes(2);
    expect(mockExpandMacros).toHaveBeenCalledWith(
      [expect.objectContaining({ stackName: 'TopStack' })],
      expect.anything()
    );
  });
});

// go-to-k/cdkd#4474: `--all` diffs the app's top-level stacks only, as the
// AWS CDK CLI selects for a bare `cdk diff`, and names what it left out.
describe('cdkd diff --all selects top-level stacks only (issue #4474)', () => {
  beforeEach(() => {
    mockSynthesize.mockReset();
    mockLoggerError.mockReset();
    mockLoggerInfo.mockReset();
    mockExpandMacros.mockClear();
  });

  const stageStack = { ...makeStack('Prod-Api'), displayName: 'Prod/Api', stagePath: 'Prod' };

  it('diffs the top-level stack and names the Stage stack it left out', async () => {
    mockSynthesize.mockResolvedValue({
      stacks: [makeStack('TopStack'), stageStack],
      manifest: {},
      assemblyDir: '/tmp/cdk.out',
    });

    await runDiff(['--all']);

    expect(mockExpandMacros).toHaveBeenCalledWith(
      [expect.objectContaining({ stackName: 'TopStack' })],
      expect.anything()
    );
    expect(mockLoggerInfo.mock.calls.map((c) => String(c[0])).join('\n')).toContain(
      '--all selects top-level stacks only; 1 stack inside a CDK Stage was left out'
    );
  });

  it('refuses --all over a stage-only app', async () => {
    mockSynthesize.mockResolvedValue({ stacks: [stageStack], manifest: {}, assemblyDir: '/tmp/cdk.out' });

    const reported = await runDiff(['--all']);

    expect(lastExitCode).toBe(1);
    expect(reported).toContain('--all selects top-level stacks only, and this app has none');
    expect(mockExpandMacros).not.toHaveBeenCalled();
  });
});

// go-to-k/cdkd#5176: one Stage per region under a shared stackName is two
// stacks; a pattern selecting both diffs both, each named by its CDK path.
describe('cdkd diff of a stackName two regions share (issue #5176)', () => {
  beforeEach(() => {
    mockSynthesize.mockReset();
    mockLoggerError.mockReset();
    mockLoggerInfo.mockReset();
    mockExpandMacros.mockClear();
  });

  it('diffs both stacks and names each by its CDK path', async () => {
    mockSynthesize.mockResolvedValue({
      stacks: [
        { ...makeStack('Shared'), displayName: 'UsEast/Api', stagePath: 'UsEast' },
        {
          ...makeStack('Shared'),
          displayName: 'UsWest/Api',
          stagePath: 'UsWest',
          region: 'us-west-2',
        },
      ],
      manifest: {},
      assemblyDir: '/tmp/cdk.out',
    });

    await runDiff(['Shared']);

    expect(mockExpandMacros).toHaveBeenCalledWith(
      [
        expect.objectContaining({ displayName: 'UsEast/Api' }),
        expect.objectContaining({ displayName: 'UsWest/Api' }),
      ],
      expect.anything()
    );
    const info = mockLoggerInfo.mock.calls.map((c) => String(c[0])).join('\n');
    expect(info).toContain('Calculating diff for stack: Shared (UsEast/Api)');
    expect(info).toContain('Calculating diff for stack: Shared (UsWest/Api)');
  });
});

// go-to-k/cdkd#5807: a failed context lookup blocks the diff only for a stack
// that asked for it, as the AWS CDK CLI validates only the selected stacks.
describe('cdkd diff and a failed context lookup (issue #5807)', () => {
  beforeEach(() => {
    mockSynthesize.mockReset();
    mockLoggerError.mockReset();
    mockExpandMacros.mockClear();
  });

  const failedLookups = [{ key: 'ssm:account=1:parameterName=/p:region=us-east-1', error: 'AccessDenied' }];
  const asking = {
    ...makeStack('Asking'),
    messages: [{ level: 'error', path: '/Asking', message: 'AccessDenied' }],
  };

  it('forwards --no-lookups to the synthesizer (go-to-k/cdkd#6883)', async () => {
    mockSynthesize.mockResolvedValue({
      stacks: [makeStack('Other')],
      failedLookups: [],
      manifest: {},
      assemblyDir: '/tmp/cdk.out',
    });

    await runDiff(['Other', '--no-lookups']);

    expect(mockSynthesize.mock.calls[0]![0]).toMatchObject({ lookups: false });
  });

  it('diffs a stack that did not ask for the failed lookup', async () => {
    mockSynthesize.mockResolvedValue({
      stacks: [makeStack('Other'), asking],
      failedLookups,
      manifest: {},
      assemblyDir: '/tmp/cdk.out',
    });

    await runDiff(['Other']);

    expect(lastExitCode).toBeUndefined();
    expect(mockSynthesize.mock.calls[0]![0]).toMatchObject({ failedLookupsCheckedByCaller: true });
    expect(mockExpandMacros).toHaveBeenCalledWith(
      [expect.objectContaining({ stackName: 'Other' })],
      expect.anything()
    );
  });

  it('refuses the stack that asked for it, before anything is diffed', async () => {
    mockSynthesize.mockResolvedValue({
      stacks: [makeStack('Other'), asking],
      failedLookups,
      manifest: {},
      assemblyDir: '/tmp/cdk.out',
    });

    const reported = await runDiff(['Asking']);

    expect(lastExitCode).toBe(1);
    expect(reported).toContain('Context lookup failed: ssm:account=1:parameterName=/p:region=us-east-1: AccessDenied');
    expect(mockExpandMacros).not.toHaveBeenCalled();
  });

  it('refuses a failure no stack carries even for a stack that did not ask', async () => {
    mockSynthesize.mockResolvedValue({
      stacks: [makeStack('Other'), makeStack('Asking')],
      failedLookups,
      manifest: {},
      assemblyDir: '/tmp/cdk.out',
    });

    const reported = await runDiff(['Other']);

    expect(lastExitCode).toBe(1);
    expect(reported).toContain('Context lookup failed');
    expect(mockExpandMacros).not.toHaveBeenCalled();
  });
});
