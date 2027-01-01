import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';
import type { AssemblyStack } from '../../../src/synthesis/assembly-reader.js';

// Mock Synthesizer — list.ts only uses Synthesizer.synthesize().
const mockSynthesize = vi.fn();
vi.mock('../../../src/synthesis/synthesizer.js', () => ({
  Synthesizer: vi.fn(() => ({
    synthesize: mockSynthesize,
  })),
}));

// Mock config-loader so we don't read real cdk.json.
const mockResolveApp = vi.fn();
vi.mock('../../../src/cli/config-loader.js', () => ({
  resolveApp: (cliApp?: string) => mockResolveApp(cliApp),
}));

// Mock logger so noise doesn't pollute test output. `error` is a SHARED spy:
// `withErrorHandling` reports a refusal through it, so it is the only way to
// read the message a failed run produced.
const mockLoggerError = vi.fn();
vi.mock('../../../src/utils/logger.js', () => ({
  // Issue #2280: the commands under test call this under --json; the mock
  // must export it or the import is `undefined` and the call throws.
  reserveStdoutForPayload: vi.fn(),
  getLogger: () => ({
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: mockLoggerError,
    setLevel: vi.fn(),
  }),
}));

import { createListCommand } from '../../../src/cli/commands/list.js';
import { stageLoadError } from '../../../src/synthesis/failed-stages.js';

/**
 * Helper to build a AssemblyStack with sane defaults.
 */
function makeStack(overrides: Partial<AssemblyStack> & { stackName: string }): AssemblyStack {
  return {
    artifactId: overrides.stackName,
    displayName: overrides.displayName ?? overrides.stackName,
    template: { Resources: {} },
    dependencyNames: [], dependencyIds: [],
    region: 'us-east-1',
    account: '111111111111',
    ...overrides,
  };
}

/**
 * Run the list command via Commander and capture stdout.
 *
 * Use parseAsync with `from: 'user'` so the array is treated as the
 * subcommand's own argv (no node/script prefix). exitOverride prevents
 * Commander from calling process.exit on parse errors.
 */
async function runList(
  args: string[]
): Promise<{ stdout: string; stderr: string; error?: Error }> {
  const cmd = createListCommand();
  cmd.exitOverride();

  const writeSpy = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
  // Direct replacement (rather than vi.spyOn) for stderr — under vitest's
  // output capture vi.spyOn does not always intercept process.stderr.write.
  const stderrChunks: string[] = [];
  const originalStderrWrite = process.stderr.write.bind(process.stderr);
  process.stderr.write = ((chunk: string | Uint8Array): boolean => {
    stderrChunks.push(typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf-8'));
    return true;
  }) as typeof process.stderr.write;
  const exitSpy = vi.spyOn(process, 'exit').mockImplementation(((_code?: number) => {
    throw new Error('__process.exit__');
  }) as never);
  const errorLogSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

  let error: Error | undefined;
  try {
    await cmd.parseAsync(args, { from: 'user' });
  } catch (e) {
    error = e as Error;
  }

  const stdout = writeSpy.mock.calls.map((c) => String(c[0])).join('');
  const stderr = stderrChunks.join('');

  writeSpy.mockRestore();
  process.stderr.write = originalStderrWrite;
  exitSpy.mockRestore();
  errorLogSpy.mockRestore();

  return { stdout, stderr, ...(error && { error }) };
}

describe('cdkd list', () => {
  beforeEach(() => {
    mockSynthesize.mockReset();
    mockResolveApp.mockReset();
    mockLoggerError.mockReset();
    mockResolveApp.mockReturnValue('node app.ts');
  });

  /** What `withErrorHandling` reported, joined. */
  function reportedError(): string {
    return mockLoggerError.mock.calls.map((c) => String(c[0])).join('\n');
  }

  it('prints CDK display id per line by default, with physical name in parens when it differs', async () => {
    mockSynthesize.mockResolvedValue({
      stacks: [
        // displayName === stackName: just the display path
        makeStack({ stackName: 'StackA', displayName: 'StackA' }),
        // displayName !== stackName (Stage-scoped): parens form
        makeStack({ stackName: 'MyStage-Api', displayName: 'MyStage/Api' }),
      ],
      manifest: {},
      assemblyDir: '/tmp/cdk.out',
    });

    const { stdout, error } = await runList([]);

    expect(error).toBeUndefined();
    expect(stdout).toBe('StackA\nMyStage/Api (MyStage-Api)\n');
  });

  it('orders stacks by dependency (deps first)', async () => {
    // StackA depends on StackB, so StackB must come first.
    mockSynthesize.mockResolvedValue({
      stacks: [
        makeStack({ stackName: 'StackA', dependencyNames: ['StackB'], dependencyIds: ['StackB'] }),
        makeStack({ stackName: 'StackB' }),
      ],
      manifest: {},
      assemblyDir: '/tmp/cdk.out',
    });

    const { stdout } = await runList([]);
    expect(stdout).toBe('StackB\nStackA\n');
  });

  it('orders the stack a dependency names first when it shares its stackName (#9975)', async () => {
    const pair = [
      makeStack({ stackName: 'App', artifactId: 'West', displayName: 'West', region: 'us-west-2', dependencyIds: ['East'] }),
      makeStack({ stackName: 'App', artifactId: 'East', displayName: 'East' }),
    ];
    for (const stacks of [pair, [...pair].reverse()]) {
      mockSynthesize.mockResolvedValue({ stacks, manifest: {}, assemblyDir: '/tmp/cdk.out' });
      expect((await runList([])).stdout).toBe('East (App)\nWest (App)\n');
    }
  });

  // Issue #5176: one Stage per region under a shared stackName is two stacks,
  // and `cdk ls` lists both.
  function sharedNameStacks(): AssemblyStack[] {
    return [
      makeStack({ stackName: 'Db', displayName: 'UsEast/Db', stagePath: 'UsEast' }),
      makeStack({
        stackName: 'Api',
        displayName: 'UsEast/Api',
        stagePath: 'UsEast',
        dependencyNames: ['Db'], dependencyIds: ['Db'],
      }),
      makeStack({
        stackName: 'Db',
        displayName: 'UsWest/Db',
        stagePath: 'UsWest',
        region: 'us-west-2',
      }),
      makeStack({
        stackName: 'Api',
        displayName: 'UsWest/Api',
        stagePath: 'UsWest',
        region: 'us-west-2',
        dependencyNames: ['Db'], dependencyIds: ['Db'],
      }),
    ];
  }

  it('lists every stack of a stackName two regions share, with no pattern (#5176)', async () => {
    mockSynthesize.mockResolvedValue({
      stacks: sharedNameStacks(),
      manifest: {},
      assemblyDir: '/tmp/cdk.out',
    });
    const { stdout } = await runList([]);
    expect(stdout).toBe(
      'UsEast/Db (Db)\nUsEast/Api (Api)\nUsWest/Db (Db)\nUsWest/Api (Api)\n'
    );
  });

  it('lists both stacks a shared physical name or a globstar selects (#5176)', async () => {
    mockSynthesize.mockResolvedValue({
      stacks: sharedNameStacks(),
      manifest: {},
      assemblyDir: '/tmp/cdk.out',
    });
    expect((await runList(['Api'])).stdout).toBe('UsEast/Api (Api)\nUsWest/Api (Api)\n');
    expect((await runList(['**'])).stdout).toBe(
      'UsEast/Db (Db)\nUsEast/Api (Api)\nUsWest/Db (Db)\nUsWest/Api (Api)\n'
    );
  });

  it("orders a shared-name dependency by the dependent's own Stage (#5176)", async () => {
    // Declared consumer-first: each Api must follow ITS Stage's Db.
    const [eastDb, eastApi, westDb, westApi] = sharedNameStacks();
    mockSynthesize.mockResolvedValue({
      stacks: [westApi, eastApi, westDb, eastDb],
      manifest: {},
      assemblyDir: '/tmp/cdk.out',
    });
    const { stdout } = await runList([]);
    expect(stdout).toBe('UsWest/Db (Db)\nUsWest/Api (Api)\nUsEast/Db (Db)\nUsEast/Api (Api)\n');
  });

  it('emits YAML records with --long', async () => {
    mockSynthesize.mockResolvedValue({
      stacks: [
        makeStack({
          stackName: 'MyStage-Api',
          displayName: 'MyStage/Api',
          account: '123456789012',
          region: 'us-west-2',
        }),
      ],
      manifest: {},
      assemblyDir: '/tmp/cdk.out',
    });

    const { stdout } = await runList(['--long']);

    expect(stdout).toContain('id: MyStage/Api');
    expect(stdout).toContain('name: MyStage-Api');
    // Quoted since issue #2421: an account id is a STRING in the payload, and
    // an all-digit scalar emitted bare reads back as a number — the same
    // type-fidelity defect as the unquoted `*`, in the other direction. The
    // `--json` spelling below has always kept the string; now they agree.
    expect(stdout).toContain('account: "123456789012"');
    expect(stdout).toContain('region: us-west-2');
    // No dependencies key without --show-dependencies
    expect(stdout).not.toContain('dependencies:');
  });

  it('emits JSON records with --long --json', async () => {
    mockSynthesize.mockResolvedValue({
      stacks: [
        makeStack({
          stackName: 'StackA',
          displayName: 'StackA',
          account: '111111111111',
          region: 'us-east-1',
          dependencyNames: ['StackB'], dependencyIds: ['StackB'],
        }),
        makeStack({
          stackName: 'StackB',
          displayName: 'StackB',
          account: '111111111111',
          region: 'us-east-1',
        }),
      ],
      manifest: {},
      assemblyDir: '/tmp/cdk.out',
    });

    const { stdout } = await runList(['--long', '--show-dependencies', '--json']);

    const parsed = JSON.parse(stdout) as Array<{
      id: string;
      name: string;
      environment: { account: string; region: string };
      dependencies: string[];
    }>;
    expect(parsed).toEqual([
      {
        id: 'StackB',
        name: 'StackB',
        environment: { account: '111111111111', region: 'us-east-1' },
        dependencies: [],
      },
      {
        id: 'StackA',
        name: 'StackA',
        environment: { account: '111111111111', region: 'us-east-1' },
        dependencies: ['StackB'],
      },
    ]);
  });

  it('emits dependency-only records with --show-dependencies (no --long)', async () => {
    mockSynthesize.mockResolvedValue({
      stacks: [
        makeStack({ stackName: 'StackA', dependencyNames: ['StackB'], dependencyIds: ['StackB'] }),
        makeStack({ stackName: 'StackB' }),
      ],
      manifest: {},
      assemblyDir: '/tmp/cdk.out',
    });

    const { stdout } = await runList(['--show-dependencies', '--json']);

    const parsed = JSON.parse(stdout) as Array<{ id: string; dependencies: string[] }>;
    expect(parsed).toEqual([
      { id: 'StackB', dependencies: [] },
      { id: 'StackA', dependencies: ['StackB'] },
    ]);
  });

  it('filters stacks by physical-name pattern', async () => {
    mockSynthesize.mockResolvedValue({
      stacks: [
        makeStack({ stackName: 'MyStage-Api', displayName: 'MyStage/Api' }),
        makeStack({ stackName: 'MyStage-Db', displayName: 'MyStage/Db' }),
        makeStack({ stackName: 'OtherStage-Api', displayName: 'OtherStage/Api' }),
      ],
      manifest: {},
      assemblyDir: '/tmp/cdk.out',
    });

    // An exact physical name (the cdkd extension); a glob matches the
    // hierarchical id (go-to-k/cdkd#4474).
    const { stdout } = await runList(['MyStage-Api', 'MyStage-Db']);
    expect(stdout).toBe('MyStage/Api (MyStage-Api)\nMyStage/Db (MyStage-Db)\n');
  });

  it('filters stacks by display-path wildcard', async () => {
    mockSynthesize.mockResolvedValue({
      stacks: [
        makeStack({ stackName: 'MyStage-Api', displayName: 'MyStage/Api' }),
        makeStack({ stackName: 'OtherStage-Api', displayName: 'OtherStage/Api' }),
      ],
      manifest: {},
      assemblyDir: '/tmp/cdk.out',
    });

    const { stdout } = await runList(['MyStage/*']);
    expect(stdout).toBe('MyStage/Api (MyStage-Api)\n');
  });

  it('--show-dependencies (no --long) carries the parens form in id', async () => {
    mockSynthesize.mockResolvedValue({
      stacks: [
        makeStack({
          stackName: 'MyStage-Api',
          displayName: 'MyStage/Api',
          dependencyNames: ['MyStage-Db'], dependencyIds: ['MyStage-Db'],
        }),
        makeStack({ stackName: 'MyStage-Db', displayName: 'MyStage/Db' }),
      ],
      manifest: {},
      assemblyDir: '/tmp/cdk.out',
    });

    const { stdout } = await runList(['--show-dependencies', '--json']);

    const parsed = JSON.parse(stdout) as Array<{ id: string; dependencies: string[] }>;
    expect(parsed).toEqual([
      { id: 'MyStage/Db (MyStage-Db)', dependencies: [] },
      { id: 'MyStage/Api (MyStage-Api)', dependencies: ['MyStage-Db'] },
    ]);
  });

  it('errors when no stacks match the pattern', async () => {
    mockSynthesize.mockResolvedValue({
      stacks: [makeStack({ stackName: 'StackA', displayName: 'StackA' })],
      manifest: {},
      assemblyDir: '/tmp/cdk.out',
    });

    const { error } = await runList(['DoesNotExist']);
    // withErrorHandling calls process.exit(1); our spy throws so the
    // command's exception bubbles back as the sentinel error.
    expect(error).toBeDefined();
    expect(error?.message).toBe('__process.exit__');
    expect(reportedError()).toContain('No stacks matching DoesNotExist found in assembly');
  });

  // Issue go-to-k/cdkd#3507: a Stage that failed to load fails synthesis, as
  // in the AWS CDK CLI, instead of listing the stacks that did load.
  it('fails with the synthesis error when a Stage failed to load', async () => {
    mockSynthesize.mockRejectedValue(
      stageLoadError('MyStage', 'ENOENT reading assembly-MyStage/manifest.json')
    );

    const { error } = await runList([]);

    expect(error?.message).toBe('__process.exit__');
    expect(reportedError()).toContain(
      'Stage MyStage failed to load: ENOENT reading assembly-MyStage/manifest.json'
    );
  });

  it('names an empty app when no pattern was given', async () => {
    mockSynthesize.mockResolvedValue({ stacks: [], manifest: {}, assemblyDir: '/tmp/cdk.out' });

    await runList([]);

    expect(reportedError()).toContain('No stacks found in assembly');
  });

  it('errors when --app cannot be resolved', async () => {
    mockResolveApp.mockReturnValue(undefined);

    const { error } = await runList([]);
    expect(error).toBeDefined();
    expect(error?.message).toBe('__process.exit__');
  });

  it('accepts --region without a deprecation warning (issue #6504)', async () => {
    mockSynthesize.mockResolvedValue({
      stacks: [makeStack({ stackName: 'StackA', displayName: 'StackA' })],
      manifest: {},
      assemblyDir: '/tmp/cdk.out',
    });

    const { stdout, stderr, error } = await runList(['--region', 'us-east-1']);

    expect(error).toBeUndefined();
    expect(stdout).toBe('StackA\n');
    expect(stderr).not.toMatch(/deprecat/i);
  });

  // go-to-k/cdkd#5807: a failed context lookup does not change which stacks exist.
  it('hands the failed-lookup check to the caller and still lists when a lookup failed', async () => {
    mockSynthesize.mockResolvedValue({
      stacks: [
        makeStack({
          stackName: 'StackA',
          displayName: 'StackA',
          messages: [{ level: 'error', path: '/StackA', message: 'AccessDenied' }],
        }),
      ],
      manifest: {},
      assemblyDir: '/tmp/cdk.out',
      failedLookups: [{ key: 'ssm:k', error: 'AccessDenied' }],
    });

    const { stdout, error } = await runList([]);

    expect(mockSynthesize.mock.calls[0]![0]).toMatchObject({ failedLookupsCheckedByCaller: true });
    expect(error).toBeUndefined();
    expect(stdout).toBe('StackA\n');
  });
});
