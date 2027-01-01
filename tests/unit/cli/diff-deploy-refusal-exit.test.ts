import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';
import type { StackState } from '../../../src/types/state.js';

const mockLoggerError = vi.hoisted(() => vi.fn());
const stateForDiff = vi.hoisted(() => ({ value: null as StackState | null, reads: 0 }));

vi.mock('../../../src/utils/logger.js', () => ({
  getLogger: () => ({
    setLevel: vi.fn(),
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: mockLoggerError,
    child: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }),
  }),
}));

const mockSynthesize = vi.hoisted(() => vi.fn());
vi.mock('../../../src/synthesis/synthesizer.js', () => ({
  Synthesizer: vi.fn(() => ({
    synthesize: mockSynthesize,
    expandMacrosForStacks: vi.fn(async () => undefined),
  })),
  synthesisStatusMessage: (_app: unknown, msg: string) => msg,
}));

vi.mock('../../../src/cli/config-loader.js', () => ({
  loadCdkJson: vi.fn(() => null),
  resolveApp: vi.fn(() => 'node app.ts'),
  resolveStateBucketWithDefault: vi.fn(async () => 'test-bucket'),
  resolveUpdatePolicy: vi.fn(() => undefined),
  resolveSkipPrefix: vi.fn(() => true),
  resolveUseCdkBootstrapAssets: vi.fn(() => false),
}));

vi.mock('../../../src/utils/aws-clients.js', () => ({
  AwsClients: vi.fn(() => ({ s3: {}, destroy: vi.fn() })),
  setAwsClients: vi.fn(),
  getAwsClients: vi.fn(() => ({ destroy: vi.fn() })),
  runWithStackAwsClients: vi.fn((_clients: unknown, fn: () => unknown) => fn()),
}));

vi.mock('../../../src/utils/role-arn.js', () => ({
  applyRoleArnIfSet: vi.fn(async () => undefined),
}));

vi.mock('../../../src/state/s3-state-backend.js', () => ({
  S3StateBackend: vi.fn(() => ({
    destroyClient: vi.fn(),
    getState: vi.fn(async () => {
      stateForDiff.reads += 1;
      return stateForDiff.value ? { state: stateForDiff.value, etag: 'fake' } : null;
    }),
    listStacks: vi.fn(async () => []),
  })),
}));

vi.mock('../../../src/provisioning/register-providers.js', () => ({
  loadProviderClasses: vi.fn(async () => ({})),
  registerAllProviders: vi.fn(),
}));

vi.mock('../../../src/provisioning/provider-registry.js', () => ({
  ProviderRegistry: vi.fn(() => ({ getProvider: vi.fn(), ccRouteUnavailableReason: vi.fn() })),
}));

import { createDiffCommand } from '../../../src/cli/commands/diff.js';

/**
 * The CLI catches its own error and calls process.exit: read the code from the spy and the wording
 * from the logger.
 */
async function runDiff(argv: string[]): Promise<{ code: number | undefined; said: string }> {
  let code: number | undefined;
  const exitSpy = vi.spyOn(process, 'exit').mockImplementation(((c?: number) => {
    code = c;
    throw new Error('__process_exit__');
  }) as never);
  try {
    // `{ from: 'user' }` is required: without it Commander reads the first two entries as argv0
    // and the script.
    await createDiffCommand().parseAsync(argv, { from: 'user' });
  } catch (err) {
    if (!(err instanceof Error) || err.message !== '__process_exit__') throw err;
  } finally {
    exitSpy.mockRestore();
  }
  return { code, said: mockLoggerError.mock.calls.map((c) => String(c[0])).join('\n') };
}

/** Fresh record per call: the read-only repairs mutate it in place. */
function record(resources: StackState['resources'], outputs: unknown = {}): StackState {
  return {
    stackName: 'S',
    region: 'us-east-1',
    version: 10,
    resources,
    outputs: outputs as StackState['outputs'],
    lastModified: 0,
  };
}

const torn = (): StackState['resources'] => ({
  Q: {
    physicalId: 'q',
    resourceType: 'AWS::SQS::Queue',
    properties: 'abcdef' as unknown as Record<string, unknown>,
  },
});
const healthy = (): StackState['resources'] => ({
  Q: { physicalId: 'q', resourceType: 'AWS::SQS::Queue', properties: {} },
});

describe('cdkd diff exits 3 over a repaired container the deploy refuses (go-to-k/cdkd#3335)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockSynthesize.mockResolvedValue({
      stacks: [
        {
          stackName: 'S',
          displayName: 'S',
          artifactId: 'S',
          template: { Resources: { Q: { Type: 'AWS::SQS::Queue' } } },
          dependencyNames: [], dependencyIds: [],
          assets: [],
        },
      ],
    });
    stateForDiff.value = record(torn());
  });

  for (const [label, extra] of [
    ['without --fail', [] as string[]],
    ['with --fail', ['--fail']],
    ['with --fail-on=destructive', ['--fail-on', 'destructive']],
  ] as const) {
    it(`exits 3 ${label}`, async () => {
      const { code } = await runDiff(['S', '--state-bucket', 'b', ...extra]);
      expect(code, 'the command did not exit non-zero').toBe(3);
      // Exact equality on one logged call: looser matches accept `11 blocking condition(s)` or an
      // appended clause.
      expect(mockLoggerError.mock.calls.map((c) => String(c[0]))).toContain(
        'DeployRefusalPreviewError: cdkd deploy would refuse to start: 1 blocking condition(s) reported above.'
      );
    }, 30_000);
  }

  it("exits 3 over a torn 'outputs' bag too, the other container", async () => {
    stateForDiff.value = record(healthy(), 'abcdef');
    const { code } = await runDiff(['S', '--state-bucket', 'b']);
    expect(code).toBe(3);
    expect(mockLoggerError.mock.calls.map((c) => String(c[0]))).toContain(
      'DeployRefusalPreviewError: cdkd deploy would refuse to start: 1 blocking condition(s) reported above.'
    );
  }, 30_000);

  it('--security-only prints the blocking reason itself, since it prints no diff (go-to-k/cdkd#4827)', async () => {
    stateForDiff.value = record(healthy(), 'abcdef');
    const { code } = await runDiff(['S', '--state-bucket', 'b', '--security-only']);
    expect(code).toBe(3);
    const errors = mockLoggerError.mock.calls.map((c) => String(c[0]));
    expect(errors.some((line) => line.startsWith('Blocking (S): '))).toBe(true);
  }, 30_000);

  it('renders the COUNT, not the literal 1, when two conditions fire', async () => {
    stateForDiff.value = record(torn(), 'abcdef');
    const { code } = await runDiff(['S', '--state-bucket', 'b']);
    expect(code).toBe(3);
    expect(mockLoggerError.mock.calls.map((c) => String(c[0]))).toContain(
      'DeployRefusalPreviewError: cdkd deploy would refuse to start: 2 blocking condition(s) reported above.'
    );
  }, 30_000);

  it('ranks the refusal ABOVE --fail when the record also changed', async () => {
    mockSynthesize.mockResolvedValue({
      stacks: [
        {
          stackName: 'S',
          displayName: 'S',
          artifactId: 'S',
          template: { Resources: { Q: { Type: 'AWS::SQS::Queue', Properties: { QueueName: 'q' } } } },
          dependencyNames: [], dependencyIds: [],
          assets: [],
        },
      ],
    });
    const { code } = await runDiff(['S', '--state-bucket', 'b', '--fail']);
    expect(code, '1 here would be `--fail` winning over the refusal').toBe(3);
  }, 30_000);

  for (const [label, make] of [
    ["an unreadable 'resources' bag", () => record('abcdef' as unknown as StackState['resources'])],
    ['a null resources entry', () => record({ ...healthy(), R: null as never })],
    [
      'a typeless entry with a torn properties map',
      () => record({ ...healthy(), R: { properties: 'abc' } as never }),
    ],
    [
      "an 'orphans' field that is not a list",
      () => ({ ...record(healthy()), orphans: 'abc' as unknown as StackState['orphans'] }),
    ],
    [
      "an 'orphans' record the preview cannot read",
      () => ({
        ...record(healthy()),
        orphans: [{ logicalId: 'Gone', orphanedAt: 1 }] as unknown as StackState['orphans'],
      }),
    ],
  ] as const) {
    for (const extra of [[] as string[], ['--fail']]) {
      it(`exits 3 over ${label} ${extra.length ? 'with' : 'without'} --fail (go-to-k/cdkd#3512)`, async () => {
        stateForDiff.value = make();
        const { code } = await runDiff(['S', '--state-bucket', 'b', ...extra]);
        expect(code, '1 here would be `--fail` winning, 0 the pre-fix gap').toBe(3);
        expect(mockLoggerError.mock.calls.map((c) => String(c[0]))).toContain(
          'DeployRefusalPreviewError: cdkd deploy would refuse to start: 1 blocking condition(s) reported above.'
        );
      }, 30_000);
    }
  }

  it('CONTROL: a genuinely empty {} bag exits 0, and --fail says 1 for its CREATE', async () => {
    for (const [extra, want] of [
      [[] as string[], undefined],
      [['--fail'], 1],
    ] as const) {
      stateForDiff.value = record({});
      stateForDiff.reads = 0;
      const { code } = await runDiff(['S', '--state-bucket', 'b', ...extra]);
      expect(code, `extra=${extra.join(' ')}`).toBe(want);
      expect(stateForDiff.reads).toBeGreaterThan(0);
    }
  }, 30_000);

  it('exits 0 over a healthy record, with --fail and without', async () => {
    // Also assert state was read: an `undefined` exit code alone passes if the command
    // short-circuits first.
    for (const extra of [[] as string[], ['--fail']]) {
      stateForDiff.value = record(healthy());
      stateForDiff.reads = 0;
      const { code } = await runDiff(['S', '--state-bucket', 'b', ...extra]);
      expect(code, `extra=${extra.join(' ')}`).toBeUndefined();
      expect(stateForDiff.reads, 'the walk never read the state record').toBeGreaterThan(0);
    }
  }, 30_000);
});
