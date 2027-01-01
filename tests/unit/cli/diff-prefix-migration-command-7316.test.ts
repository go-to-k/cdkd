/**
 * go-to-k/cdkd#7316: `cdkd diff` previews the naming `cdkd deploy` applies. On a
 * stack last deployed with `--prefix-user-supplied-names`, the default deploy
 * renames (replaces) each updated IAM role and managed policy whose name carries
 * the stack-name prefix, so the default diff shows those replacements, counts
 * them for `--fail-on destructive` and lists them in the JSON
 * `destructiveChanges`; `--prefix-user-supplied-names` (or
 * CDKD_PREFIX_USER_SUPPLIED_NAMES=true) previews the deploy that keeps the
 * prefix, which replaces nothing. Drives the REAL commander command.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vite-plus/test';

const mockLoggerError = vi.hoisted(() => vi.fn());
const logged = vi.hoisted(() => vi.fn());
vi.mock('../../../src/utils/logger.js', () => ({
  getLogger: () => ({
    setLevel: vi.fn(),
    debug: vi.fn(),
    info: logged,
    warn: vi.fn(),
    error: mockLoggerError,
    child: () => ({ debug: vi.fn(), info: logged, warn: vi.fn(), error: vi.fn() }),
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

// The real `resolveSkipPrefix` (flag, env, cdk.json): the chain under test.
vi.mock('../../../src/cli/config-loader.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../src/cli/config-loader.js')>()),
  resolveApp: vi.fn(() => 'node app.ts'),
  resolveStateBucketWithDefault: vi.fn(async () => 'test-bucket'),
  resolveUpdatePolicy: vi.fn(() => undefined),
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

const STACK = 'PfxStack';
const ARN = 'arn:aws:iam::123456789012:policy/';
const TRUST = { Version: '2012-10-17', Statement: [{ Effect: 'Allow', Action: 'sts:AssumeRole' }] };
const doc = (action: string) => ({
  Version: '2012-10-17',
  Statement: [{ Effect: 'Allow', Action: action, Resource: '*' }],
});
const record = (physicalId: string, resourceType: string, properties: Record<string, unknown>) => ({
  physicalId,
  resourceType,
  properties,
  observedProperties: properties,
  attributes: {},
  dependencies: [],
  provisionedBy: 'sdk',
});
const state = vi.hoisted(() => ({ current: null as unknown }));

vi.mock('../../../src/state/s3-state-backend.js', () => ({
  S3StateBackend: vi.fn(() => ({
    destroyClient: vi.fn(),
    getState: vi.fn(async (name: string) =>
      name === 'PfxStack' && state.current !== null ? { state: state.current, etag: 'e' } : null
    ),
    listStacks: vi.fn(async () => []),
  })),
}));

vi.mock('../../../src/provisioning/register-providers.js', () => ({
  loadProviderClasses: vi.fn(async () => ({})),
  registerAllProviders: vi.fn(),
}));

vi.mock('../../../src/provisioning/provider-registry.js', () => ({
  ProviderRegistry: vi.fn(() => ({
    getProvider: vi.fn(),
    getProviderFor: vi.fn(() => ({ provider: {}, provisionedBy: 'sdk' })),
    ccRouteUnavailableReason: vi.fn(() => undefined),
  })),
}));

import { createDiffCommand } from '../../../src/cli/commands/diff.js';

let lastExitCode: number | undefined;
let stdout = '';
async function runDiff(argv: string[]): Promise<string> {
  lastExitCode = undefined;
  stdout = '';
  const exitSpy = vi.spyOn(process, 'exit').mockImplementation(((code?: number) => {
    lastExitCode = code;
    throw new Error('__process_exit__');
  }) as never);
  const writeSpy = vi.spyOn(process.stdout, 'write').mockImplementation(((chunk: unknown) => {
    stdout += String(chunk);
    return true;
  }) as never);
  try {
    await createDiffCommand().parseAsync(argv, { from: 'user' });
  } catch (err) {
    if (!(err instanceof Error) || err.message !== '__process_exit__') throw err;
  } finally {
    exitSpy.mockRestore();
    writeSpy.mockRestore();
  }
  return mockLoggerError.mock.calls.map((c) => String(c[0])).join('\n');
}

describe('cdkd diff previews the prefix migration renames (go-to-k/cdkd#7316)', () => {
  const savedEnv = process.env['CDKD_PREFIX_USER_SUPPLIED_NAMES'];
  beforeEach(() => {
    delete process.env['CDKD_PREFIX_USER_SUPPLIED_NAMES'];
    mockLoggerError.mockReset();
    logged.mockReset();
    // As `cdkd deploy --prefix-user-supplied-names` recorded the stack.
    state.current = {
      version: 16,
      region: 'us-east-1',
      stackName: STACK,
      resources: {
        NamedRole: record(`${STACK}-my-role`, 'AWS::IAM::Role', {
          RoleName: 'my-role',
          AssumeRolePolicyDocument: TRUST,
          Description: 'v1',
        }),
        NamedMp: record(`${ARN}${STACK}-my-mp`, 'AWS::IAM::ManagedPolicy', {
          ManagedPolicyName: 'my-mp',
          PolicyDocument: doc('sqs:SendMessage'),
        }),
      },
      outputs: {},
      lastModified: 0,
    };
    // Both resources change in place in the template.
    mockSynthesize.mockResolvedValue({
      stacks: [
        {
          stackName: STACK,
          displayName: STACK,
          artifactId: STACK,
          template: {
            Resources: {
              NamedRole: {
                Type: 'AWS::IAM::Role',
                Properties: { RoleName: 'my-role', AssumeRolePolicyDocument: TRUST, Description: 'v2' },
              },
              NamedMp: {
                Type: 'AWS::IAM::ManagedPolicy',
                Properties: { ManagedPolicyName: 'my-mp', PolicyDocument: doc('sqs:ReceiveMessage') },
              },
            },
          },
          dependencyNames: [], dependencyIds: [],
          region: 'us-east-1',
        },
      ],
      manifest: {},
      assemblyDir: '/tmp/cdk.out',
    });
  });
  afterEach(() => {
    if (savedEnv === undefined) delete process.env['CDKD_PREFIX_USER_SUPPLIED_NAMES'];
    else process.env['CDKD_PREFIX_USER_SUPPLIED_NAMES'] = savedEnv;
  });

  it('counts both renames for --fail-on destructive under the default naming', async () => {
    const reported = await runDiff(['--fail-on', 'destructive']);
    expect(lastExitCode).toBe(1);
    expect(reported).toContain('Found 2 destructive change(s)');
  });

  it('prints each rename as a replacement', async () => {
    await runDiff([]);
    const text = logged.mock.calls.map((c) => String(c[0])).join('\n');
    expect(text.match(/\[requires replacement: its name drops the stack-name prefix/g)).toHaveLength(2);
    // go-to-k/cdkd#7324: the engine creates first and deletes the old copy in
    // the cleanup phase, so no early-delete note.
    expect(
      text.match(/created under the new name first, the old one deleted once the deploy succeeds, or kept under UpdateReplacePolicy: Retain\]\n/g)
    ).toHaveLength(2);
    expect(text).not.toContain("a failed deploy's rollback does not restore");
  });

  it('lists both in the JSON destructiveChanges, each change carrying the reason', async () => {
    await runDiff(['--json']);
    const [node] = JSON.parse(stdout) as Array<{
      changes: Array<{ logicalId: string; prefixRename?: string; providerReplacement?: string }>;
      destructiveChanges: Array<{ logicalId: string; impact: string; earlyDelete?: string }>;
    }>;
    expect(node!.destructiveChanges.map((c) => [c.logicalId, c.impact, c.earlyDelete])).toEqual([
      ['NamedRole', 'WILL_REPLACE', undefined],
      ['NamedMp', 'WILL_REPLACE', undefined],
    ]);
    expect(node!.changes.map((c) => [c.prefixRename, c.providerReplacement])).toEqual([
      ['drops-prefix', undefined],
      ['drops-prefix', undefined],
    ]);
  });

  it('--prefix-user-supplied-names previews the deploy that keeps the prefix: nothing destructive', async () => {
    const reported = await runDiff(['--prefix-user-supplied-names', '--fail-on', 'destructive']);
    expect(lastExitCode).toBeUndefined();
    expect(reported).toBe('');
  });

  it('CDKD_PREFIX_USER_SUPPLIED_NAMES=true previews it too', async () => {
    process.env['CDKD_PREFIX_USER_SUPPLIED_NAMES'] = 'true';
    const reported = await runDiff(['--fail-on', 'destructive']);
    expect(lastExitCode).toBeUndefined();
    expect(reported).toBe('');
  });
});
