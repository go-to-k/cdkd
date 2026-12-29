import { describe, it, expect, vi, beforeEach, afterEach } from 'vite-plus/test';
/**
 * Vitest's stdin is not a TTY and the prompt refuses non-interactive runs, so prompt cases must
 * present a TTY.
 */
import { setStdinIsTty } from '../../stdin-tty.js';
import type { ResourceState, StackState } from '../../../src/types/state.js';

/**
 * Keep the logger real and spy console.*: Vitest's console output never reaches
 * process.stdout/stderr.write.
 */

vi.mock('../../../src/cli/config-loader.js', () => ({
  resolveStateBucketWithDefault: vi.fn(async () => 'test-bucket'),
}));

const mockIamSend = vi.hoisted(() => vi.fn());
/**
 * Must resolve a secret: with an empty secrets map, masking is a no-op and the masking case proves
 * nothing.
 */
const mockSecretsManagerSend = vi.hoisted(() =>
  vi.fn(async () => ({ SecretString: JSON.stringify({ password: 'cdkd-lanec-plaintext-8f3a' }) }))
);
vi.mock('../../../src/utils/aws-clients.ts', () => ({
  AwsClients: vi.fn(() => ({
    get s3() {
      return {};
    },
    get iam() {
      return { send: mockIamSend };
    },
    destroy: vi.fn(),
  })),
  setAwsClients: vi.fn(),
  runWithStackAwsClients: (_clients: unknown, fn: () => unknown) => fn(),
  getAwsClients: () => ({
    secretsManager: { send: mockSecretsManagerSend },
    ssm: { send: vi.fn() },
  }),
}));

const mockGetState =
  vi.fn<
    (
      stackName: string,
      region: string
    ) => Promise<{ state: StackState; etag: string; migrationPending?: boolean } | null>
  >();
const mockListStacks = vi.fn<() => Promise<Array<{ stackName: string; region?: string }>>>();
const mockVerifyBucketExists = vi.fn<() => Promise<void>>();
const mockSaveState = vi.fn<() => Promise<string>>();
vi.mock('../../../src/state/s3-state-backend.js', () => ({
  S3StateBackend: vi.fn(() => ({
    destroyClient: vi.fn(),
    getState: mockGetState,
    listStacks: mockListStacks,
    verifyBucketExists: mockVerifyBucketExists,
    saveState: mockSaveState,
  })),
}));

const mockAcquireLock = vi.fn<() => Promise<boolean>>();
const mockGetLockInfo = vi.fn<() => Promise<unknown>>();
const mockReleaseLock = vi.fn<() => Promise<void>>();
vi.mock('../../../src/state/lock-manager.js', () => ({
  LockManager: vi.fn(() => ({
    acquireLock: mockAcquireLock,
    getLockInfo: mockGetLockInfo,
    releaseLock: mockReleaseLock,
  })),
}));

const mockRegistryGetProvider = vi.fn<(resourceType: string) => unknown>();
const mockRegistryShouldSkip = vi.fn<(resourceType: string) => boolean>(() => false);
const mockRegistryGetProviderFor = vi.fn<(input: { resourceType: string }) => unknown>((input) => ({
    provider: mockRegistryGetProvider(input.resourceType),
    provisionedBy: 'sdk',
  }));
vi.mock('../../../src/provisioning/provider-registry.js', () => ({
  ProviderRegistry: vi.fn(() => ({
    getProvider: mockRegistryGetProvider,
    getProviderFor: mockRegistryGetProviderFor,
    shouldSkipResource: mockRegistryShouldSkip,
    setCustomResourceResponseBucket: vi.fn(),
  })),
}));

vi.mock('../../../src/provisioning/register-providers.js', () => ({
  loadProviderClasses: vi.fn(async () => ({})),
  registerAllProviders: vi.fn(),
}));

const mockStsSend = vi.hoisted(() => vi.fn());
const mockStsDestroy = vi.hoisted(() => vi.fn());
vi.mock('@aws-sdk/client-sts', () => ({
  STSClient: vi.fn(() => ({
    send: mockStsSend,
    destroy: mockStsDestroy,
  })),
  AssumeRoleCommand: vi.fn((input: unknown) => ({ input })),
}));

/**
 * Keep readline mocked (real question() never settles under Vitest); the output sink is checked by
 * identity.
 */
const mockCreateInterface = vi.hoisted(() =>
  // The typed parameter keeps mock.calls[0][0] type-checking.
  vi.fn((_opts: { input: unknown; output: unknown }) => ({
    question: async (): Promise<string> => 'y',
    close: (): void => {},
  }))
);
vi.mock('node:readline/promises', () => ({
  createInterface: mockCreateInterface,
}));

const mockCcReadCurrentState = vi
  .fn<() => Promise<Record<string, unknown> | undefined>>(async () => undefined);
vi.mock('../../../src/provisioning/cloud-control-provider.js', () => ({
  CloudControlProvider: vi.fn(() => ({
    readCurrentState: mockCcReadCurrentState,
  })),
}));

import { createDriftCommand } from '../../../src/cli/commands/drift.js';
import { resetAccountInfoCache } from '../../../src/deployment/intrinsic-function-resolver.js';
import { getLogger, releaseStdoutForPayload } from '../../../src/utils/logger.js';
import { resetAwsClientDefaults } from '../../../src/utils/aws-client-defaults.js';
import { guardReadRetryDelays } from '../../../src/deployment/guard-read-retry.js';

guardReadRetryDelays.sleep = async () => {};

interface Streams {
  stdout: string;
  stderr: string;
  error: unknown;
}

async function runDrift(args: string[]): Promise<Streams> {
  const out: string[] = [];
  const err: string[] = [];
  const origOut = process.stdout.write.bind(process.stdout);
  const origErr = process.stderr.write.bind(process.stderr);
  process.stdout.write = ((chunk: string | Uint8Array): boolean => {
    out.push(typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf-8'));
    return true;
  }) as typeof process.stdout.write;
  process.stderr.write = ((chunk: string | Uint8Array): boolean => {
    err.push(typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf-8'));
    return true;
  }) as typeof process.stderr.write;
  const toFd1 = (line: unknown): void => void out.push(`${String(line)}\n`);
  const toFd2 = (line: unknown): void => void err.push(`${String(line)}\n`);
  const consoleSpies = [
    vi.spyOn(console, 'log').mockImplementation(toFd1),
    vi.spyOn(console, 'info').mockImplementation(toFd1),
    vi.spyOn(console, 'debug').mockImplementation(toFd1),
    vi.spyOn(console, 'warn').mockImplementation(toFd2),
    vi.spyOn(console, 'error').mockImplementation(toFd2),
  ];

  let error: unknown;
  try {
    const cmd = createDriftCommand();
    cmd.exitOverride();
    await cmd.parseAsync(args, { from: 'user' });
  } catch (e) {
    error = e;
  } finally {
    for (const spy of consoleSpies) spy.mockRestore();
    process.stdout.write = origOut;
    process.stderr.write = origErr;
  }
  return { stdout: out.join(''), stderr: err.join(''), error };
}

function stripAnsi(text: string): string {
  // eslint-disable-next-line no-control-regex
  return text.replace(/\u001b\[[0-9;]*m/g, '');
}

function resource(resourceType: string, properties: Record<string, unknown>): ResourceState {
  return { physicalId: 'phys-id', resourceType, properties };
}

function makeState(resources: Record<string, ResourceState>): {
  state: StackState;
  etag: string;
} {
  return {
    state: {
      version: 2,
      stackName: 'TestStack',
      region: 'us-east-1',
      resources,
      outputs: {},
      lastModified: 0,
    },
    etag: '"etag-1"',
  };
}

const BUCKET = 'AWS::S3::Bucket';
const QUEUE = 'AWS::SQS::Queue';
const ARGS = ['TestStack', '--state-bucket', 'b', '--region', 'us-east-1'];

function awsError(name: string, message: string): Error {
  const err = new Error(message);
  err.name = name;
  return err;
}

const CLEAN_PROVIDER = {
  readCurrentState: async (): Promise<Record<string, unknown>> => ({ QueueName: 'ok' }),
};

const DRIFTED_PROVIDER = {
  readCurrentState: async (): Promise<Record<string, unknown>> => ({
    VersioningConfiguration: { Status: 'Suspended' },
  }),
};

function driftedState(): { state: StackState; etag: string } {
  return makeState({
    Bucket1: resource(BUCKET, { VersioningConfiguration: { Status: 'Enabled' } }),
  });
}

let originalIsTTY: boolean | undefined;
beforeEach(() => {
  originalIsTTY = process.stdin.isTTY;
  setStdinIsTty(true);
});
afterEach(() => {
  // The real applyRoleArnIfSet publishes assumed credentials process-wide; reset so later cases
  // don't use them.
  resetAwsClientDefaults();
  setStdinIsTty(originalIsTTY);
});

describe('drift --json keeps stdout to the payload (issue #2230)', () => {
  let exitSpy: ReturnType<typeof vi.spyOn>;
  let envBefore: Record<string, string | undefined>;

  beforeEach(() => {
    mockGetState.mockReset();
    mockListStacks.mockReset();
    mockVerifyBucketExists.mockReset().mockResolvedValue(undefined);
    mockSaveState.mockReset().mockResolvedValue('"etag-2"');
    mockAcquireLock.mockReset().mockResolvedValue(true);
    mockGetLockInfo.mockReset().mockResolvedValue(null);
    mockReleaseLock.mockReset().mockResolvedValue(undefined);
    mockRegistryGetProvider.mockReset();
    mockRegistryShouldSkip.mockReset().mockReturnValue(false);
    mockCcReadCurrentState.mockReset().mockResolvedValue(undefined);
    mockIamSend.mockReset();
    mockStsSend.mockReset().mockResolvedValue({
      Credentials: {
        AccessKeyId: 'AKIA_LANEC_TEST',
        SecretAccessKey: 'secret-lanec-test',
        SessionToken: 'token-lanec-test',
        Expiration: new Date('2030-01-01T00:00:00.000Z'),
      },
    });
    mockStsDestroy.mockReset();
    mockCreateInterface.mockClear();
    mockSecretsManagerSend.mockClear();
    resetAccountInfoCache();
    envBefore = {
      AWS_ACCESS_KEY_ID: process.env['AWS_ACCESS_KEY_ID'],
      AWS_SECRET_ACCESS_KEY: process.env['AWS_SECRET_ACCESS_KEY'],
      AWS_SESSION_TOKEN: process.env['AWS_SESSION_TOKEN'],
    };
    exitSpy = vi.spyOn(process, 'exit').mockImplementation((() => {
      throw new Error('__exit__');
    }) as never);
    mockListStacks.mockResolvedValue([{ stackName: 'TestStack', region: 'us-east-1' }]);
  });

  afterEach(() => {
    for (const [k, v] of Object.entries(envBefore)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    exitSpy.mockRestore();
    releaseStdoutForPayload();
    getLogger().setLevel('info');
  });

  /**
   * Parse ALL of stdout: a containment check also passes when prose shares the stream with the
   * payload.
   */
  it('--json --accept on an incomplete comparison leaves stdout a single JSON document', async () => {
    mockGetState.mockResolvedValue(
      makeState({
        Bucket1: resource(BUCKET, { VersioningConfiguration: { Status: 'Enabled' } }),
        Queue: resource(QUEUE, { QueueName: 'ok' }),
      })
    );
    mockRegistryGetProvider.mockImplementation((type: string) =>
      type === QUEUE
        ? CLEAN_PROVIDER
        : {
            readCurrentState: async (): Promise<never> => {
              throw awsError('ThrottlingException', 'Rate exceeded');
            },
          }
    );

    const { stdout, stderr, error } = await runDrift([...ARGS, '--json', '--accept']);

    expect(error).toBeUndefined();
    const payload = JSON.parse(stdout) as Array<{
      stack: string;
      notCompared: Array<{ logicalId: string; cause: string }>;
    }>;
    expect(payload[0]?.notCompared).toEqual([
      { logicalId: 'Bucket1', type: BUCKET, referencesUnresolved: false, cause: 'readFailed' },
    ]);

    expect(stderr).toContain('Comparison INCOMPLETE — nothing to accept');
    expect(stderr).toContain('1 of 2 resource(s) could not be compared.');
    expect(stderr).toContain("Re-run 'cdkd drift' without --accept");
    expect(stdout).not.toContain('Comparison INCOMPLETE');
  });

  it('--json --revert on an incomplete comparison does the same, with the revert wording', async () => {
    mockGetState.mockResolvedValue(
      makeState({
        Bucket1: resource(BUCKET, { VersioningConfiguration: { Status: 'Enabled' } }),
        Queue: resource(QUEUE, { QueueName: 'ok' }),
      })
    );
    mockRegistryGetProvider.mockImplementation((type: string) =>
      type === QUEUE
        ? CLEAN_PROVIDER
        : {
            readCurrentState: async (): Promise<never> => {
              throw awsError('ThrottlingException', 'Rate exceeded');
            },
          }
    );

    const { stdout, stderr } = await runDrift([...ARGS, '--json', '--revert']);

    expect(() => JSON.parse(stdout)).not.toThrow();
    expect(stderr).toContain('Comparison INCOMPLETE — nothing to revert');
    expect(stderr).toContain("Re-run 'cdkd drift' without --revert");
  });

  it('--json --accept with nothing to do puts the no-drift line on stderr', async () => {
    mockGetState.mockResolvedValue(makeState({ Queue: resource(QUEUE, { QueueName: 'ok' }) }));
    mockRegistryGetProvider.mockReturnValue(CLEAN_PROVIDER);

    const { stdout, stderr } = await runDrift([...ARGS, '--json', '--accept']);

    expect(() => JSON.parse(stdout)).not.toThrow();
    expect(stderr).toContain('No drift detected — nothing to accept.');
    expect(stdout).not.toContain('No drift detected');
  });

  it('--json --accept --dry-run puts the whole accept plan on stderr', async () => {
    mockGetState.mockResolvedValue(driftedState());
    mockRegistryGetProvider.mockReturnValue(DRIFTED_PROVIDER);

    const { stdout, stderr } = await runDrift([...ARGS, '--json', '--accept', '--dry-run']);

    const payload = JSON.parse(stdout) as Array<{ drifted: Array<{ logicalId: string }> }>;
    expect(payload[0]?.drifted.map((d) => d.logicalId)).toEqual(['Bucket1']);

    expect(stderr).toContain('Plan (--accept): update cdkd state for TestStack (us-east-1):');
    expect(stderr).toContain('~ Bucket1 (AWS::S3::Bucket)');
    expect(stderr).toContain('VersioningConfiguration.Status: Enabled → Suspended');
    expect(stderr).toContain('--dry-run: state will NOT be written.');
    expect(stdout).not.toContain('Plan (--accept)');
    expect(stdout).not.toContain('--dry-run: state will NOT be written.');
  });

  it('--json escapes a planted CSI in a stored value and round-trips it', async () => {
    const planted = 'Enabled\u009b[2J\u2028FAKE';
    mockGetState.mockResolvedValue(
      makeState({
        Bucket1: resource(BUCKET, { VersioningConfiguration: { Status: planted } }),
      })
    );
    mockRegistryGetProvider.mockReturnValue(DRIFTED_PROVIDER);

    const { stdout } = await runDrift([...ARGS, '--json']);

    expect(stdout).not.toContain('\u009b');
    expect(stdout).not.toContain('\u2028');
    expect(stdout).toContain('\\u009b');
    expect(stdout).toContain('\\u2028');
    const payload = JSON.parse(stdout) as Array<{
      drifted: Array<{ changes: Array<{ path: string; stateValue: unknown }> }>;
    }>;
    expect(payload[0]?.drifted[0]?.changes).toContainEqual(
      expect.objectContaining({ path: 'VersioningConfiguration.Status', stateValue: planted })
    );
  });

  it('--json --revert --dry-run puts the whole revert plan on stderr', async () => {
    mockGetState.mockResolvedValue(driftedState());
    mockRegistryGetProvider.mockReturnValue(DRIFTED_PROVIDER);

    const { stdout, stderr } = await runDrift([...ARGS, '--json', '--revert', '--dry-run']);

    expect(() => JSON.parse(stdout)).not.toThrow();
    expect(stderr).toContain(
      'Plan (--revert): push cdkd state values back into AWS for TestStack (us-east-1):'
    );
    expect(stderr).toContain('→ provider.update on Bucket1 (AWS::S3::Bucket)');
    expect(stderr).toContain('--dry-run: AWS will NOT be modified.');
    expect(stdout).not.toContain('Plan (--revert)');
  });

  it('--json --accept -y puts the state-updated summary on stderr', async () => {
    mockGetState.mockResolvedValue(driftedState());
    mockRegistryGetProvider.mockReturnValue(DRIFTED_PROVIDER);

    const { stdout, stderr } = await runDrift([...ARGS, '--json', '--accept', '-y']);

    expect(() => JSON.parse(stdout)).not.toThrow();
    expect(mockSaveState).toHaveBeenCalledTimes(1);
    expect(stderr).toContain('✓ State updated for TestStack (us-east-1):');
    expect(stderr).toContain('accepted drift on 1 resource(s).');
    expect(stdout).not.toContain('✓ State updated');
  });

  it('--json --role-arn keeps the assume-role notice from a helper module off stdout', async () => {
    mockGetState.mockResolvedValue(driftedState());
    mockRegistryGetProvider.mockReturnValue(DRIFTED_PROVIDER);

    const { stdout, stderr } = await runDrift([
      ...ARGS,
      '--json',
      '--role-arn',
      'arn:aws:iam::111122223333:role/cdkd-lanec',
      '--accept',
      '--dry-run',
    ]);

    expect(mockStsSend).toHaveBeenCalledTimes(1);
    expect(stderr).toContain('Assumed role arn:aws:iam::111122223333:role/cdkd-lanec');

    expect(() => JSON.parse(stdout)).not.toThrow();
    expect(stdout).not.toContain('Assumed role');
  });

  /** Needs --role-arn: a versioning-only drift emits no DEBUG line otherwise. */
  it('--json --verbose routes a real DEBUG line to stderr, not stdout', async () => {
    mockGetState.mockResolvedValue(driftedState());
    mockRegistryGetProvider.mockReturnValue(DRIFTED_PROVIDER);

    const { stdout, stderr } = await runDrift([
      ...ARGS,
      '--json',
      '--verbose',
      '--role-arn',
      'arn:aws:iam::111122223333:role/cdkd-lanec',
      '--accept',
      '--dry-run',
    ]);

    expect(() => JSON.parse(stdout)).not.toThrow();
    expect(stripAnsi(stderr)).toMatch(
      / DEBUG \[role-arn\] Assuming role arn:aws:iam::111122223333:role\/cdkd-lanec/
    );
    expect(stripAnsi(stdout)).not.toMatch(/ DEBUG /);
  });

  it('--json attaches the confirmation prompt to stderr', async () => {
    mockGetState.mockResolvedValue(driftedState());
    mockRegistryGetProvider.mockReturnValue(DRIFTED_PROVIDER);

    const { stdout } = await runDrift([...ARGS, '--json', '--accept']);

    expect(mockCreateInterface).toHaveBeenCalledTimes(1);
    const opts = mockCreateInterface.mock.calls[0]?.[0];
    expect(opts).toBeDefined();
    expect(opts.output).toBe(process.stderr);
    expect(opts.output).not.toBe(process.stdout);
    expect(mockSaveState).toHaveBeenCalledTimes(1);
    expect(() => JSON.parse(stdout)).not.toThrow();
  });

  it('REFUSES a non-interactive --accept run and never opens the prompt', async () => {
    setStdinIsTty(undefined);
    mockGetState.mockResolvedValue(driftedState());
    mockRegistryGetProvider.mockReturnValue(DRIFTED_PROVIDER);

    const { stderr, error } = await runDrift([...ARGS, '--accept']);

    expect(error).toBeDefined();
    expect(exitSpy).toHaveBeenCalledWith(1);
    const text = stripAnsi(stderr);
    expect(text).toContain('CdkdError');
    expect(text).toContain('The cdkd drift confirmation prompt cannot run');
    expect(text).toContain('-y / --yes');
    expect(mockCreateInterface).not.toHaveBeenCalled();
    expect(mockSaveState).not.toHaveBeenCalled();
  });

  it('REFUSES a non-interactive --revert run and never calls provider.update', async () => {
    setStdinIsTty(undefined);
    const update = vi.fn();
    mockGetState.mockResolvedValue(driftedState());
    mockRegistryGetProvider.mockReturnValue({ ...DRIFTED_PROVIDER, update });

    const { stderr, error } = await runDrift([...ARGS, '--revert']);

    expect(error).toBeDefined();
    expect(exitSpy).toHaveBeenCalledWith(1);
    const text = stripAnsi(stderr);
    expect(text).toContain('CdkdError');
    expect(text).toContain('The cdkd drift confirmation prompt cannot run');
    expect(text).toContain('-y / --yes');
    expect(mockCreateInterface).not.toHaveBeenCalled();
    expect(update).not.toHaveBeenCalled();
    expect(mockSaveState).not.toHaveBeenCalled();
  });

  it('without --json the confirmation prompt stays on stdout', async () => {
    mockGetState.mockResolvedValue(driftedState());
    mockRegistryGetProvider.mockReturnValue(DRIFTED_PROVIDER);

    await runDrift([...ARGS, '--accept']);

    expect(mockCreateInterface).toHaveBeenCalledTimes(1);
    const opts = mockCreateInterface.mock.calls[0]?.[0];
    expect(opts).toBeDefined();
    expect(opts.output).toBe(process.stdout);
  });

  it('without --json the assume-role notice stays on stdout', async () => {
    mockGetState.mockResolvedValue(driftedState());
    mockRegistryGetProvider.mockReturnValue(DRIFTED_PROVIDER);

    const { stdout } = await runDrift([
      ...ARGS,
      '--role-arn',
      'arn:aws:iam::111122223333:role/cdkd-lanec',
      '--accept',
      '--dry-run',
    ]);

    expect(stdout).toContain('Assumed role arn:aws:iam::111122223333:role/cdkd-lanec');
  });

  it('--json --revert routes the preserved-tag warning block to stderr', async () => {
    mockGetState.mockResolvedValue(
      makeState({
        Svc: {
          physicalId: 'svc-1',
          resourceType: 'AWS::ECS::Service',
          properties: { Tags: [{ Key: 'Env', Value: 'prod' }] },
          observedProperties: { Tags: [{ Key: 'Env', Value: 'prod' }] },
        },
      })
    );
    mockRegistryGetProvider.mockReturnValue({
      readCurrentState: async (): Promise<Record<string, unknown>> => ({
        Tags: [
          { Key: 'Env', Value: 'dev' },
          { Key: 'AmazonECSManaged', Value: 'true' },
        ],
      }),
    });

    const { stdout, stderr } = await runDrift([...ARGS, '--json', '--revert', '--dry-run']);

    expect(() => JSON.parse(stdout)).not.toThrow();
    expect(stderr).toContain('! reverting this tag list KEEPS 1 AWS-authored tag');
    expect(stderr).toContain('Tags.AmazonECSManaged');
    expect(stderr).toContain('Every other tag reverts normally.');
    expect(stdout).not.toContain('AWS-authored tag');
    expect(stdout).not.toContain('Tags.AmazonECSManaged');
  });

  it('--json --revert routes the unbaselined-value warning block to stderr', async () => {
    mockGetState.mockResolvedValue(
      makeState({
        Table: {
          physicalId: 'tbl-1',
          resourceType: 'AWS::Glue::Table',
          properties: { Parameters: { classification: 'parquet' } },
        },
      })
    );
    mockRegistryGetProvider.mockReturnValue({
      readCurrentState: async (): Promise<Record<string, unknown>> => ({
        Parameters: { classification: 'json', metadata_location: 's3://b/metadata/00000.json' },
      }),
    });

    const { stdout, stderr } = await runDrift([...ARGS, '--json', '--revert', '--dry-run']);

    expect(() => JSON.parse(stdout)).not.toThrow();
    expect(stderr).toContain('this resource has no observed-capture baseline');
    expect(stderr).toContain('Parameters.metadata_location');
    expect(stderr).toMatch(
      /^ {6}Populate with: cdkd state refresh-observed TestStack --stack-region us-east-1 --state-bucket test-bucket$/m
    );
    expect(stderr).toContain('Populate observedProperties with the command below');
    expect(stderr).not.toContain("Run 'cdkd state refresh-observed' for this stack");
    expect(stderr).not.toMatch(/'cdkd state refresh-observed[^']*'/);
    expect(stdout).not.toContain('observed-capture baseline');
    expect(stdout).not.toContain('metadata_location');
  });

  it('WITHHOLDS the populate command for a REGION isPasteableIdent refuses', async () => {
    // Poison the region, not the name (name cases exist elsewhere); pasteableCommand alone would
    // accept this value.
    const odd = makeState({
      Table: {
        physicalId: 'tbl-1',
        resourceType: 'AWS::Glue::Table',
        properties: { Parameters: { classification: 'parquet' } },
      },
    });
    mockGetState.mockResolvedValue(odd);
    // The report's region comes from listStacks() (--stack-region only filters), so plant it in
    // the listing.
    mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack', region: 'us-east-1:1' }]);
    mockRegistryGetProvider.mockReturnValue({
      readCurrentState: async (): Promise<Record<string, unknown>> => ({
        Parameters: { classification: 'json', metadata_location: 's3://b/metadata/00000.json' },
      }),
    });

    const { stderr } = await runDrift([
      '--all',
      '--state-bucket',
      'b',
      '--region',
      'us-east-1',
      '--json',
      '--revert',
      '--dry-run',
    ]);

    expect(stderr).toContain('this resource has no observed-capture baseline');
    expect(stderr).not.toMatch(/^ *Populate with: /m);
    expect(stderr).not.toContain('cdkd state refresh-observed');
    expect(stderr).not.toContain('with the command below');
    expect(stderr).toContain('cannot be named safely in a command');
  });

  it('--json --revert masks a secret-valued path in the unbaselined block', async () => {
    mockGetState.mockResolvedValue(
      makeState({
        Table: {
          physicalId: 'tbl-1',
          resourceType: 'AWS::Glue::Table',
          properties: {
            Parameters: { classification: 'parquet' },
            Cred: '{{resolve:secretsmanager:cdkd-lanec-secret:SecretString:password}}',
          },
        },
      })
    );
    mockRegistryGetProvider.mockReturnValue({
      readCurrentState: async (): Promise<Record<string, unknown>> => ({
        Parameters: {
          classification: 'json',
          'cdkd-lanec-plaintext-8f3a': 'x',
        },
        Cred: 'cdkd-lanec-plaintext-8f3a',
      }),
    });

    const { stdout, stderr } = await runDrift([...ARGS, '--json', '--revert', '--dry-run']);

    expect(() => JSON.parse(stdout)).not.toThrow();
    expect(mockSecretsManagerSend).toHaveBeenCalledTimes(1);
    expect(stderr).toContain('this resource has no observed-capture baseline');
    expect(stderr).toContain('Parameters.***');
    expect(stderr).not.toContain('cdkd-lanec-plaintext-8f3a');
    expect(stdout).not.toContain('cdkd-lanec-plaintext-8f3a');
  });

  it('--json --revert routes both withheld warning variants to stderr', async () => {
    mockGetState.mockResolvedValue(
      makeState({
        Svc: {
          physicalId: 'svc-1',
          resourceType: 'AWS::ECS::Service',
          properties: {
            // The secret reference must stay unresolved here, so the outcome carries a
            // `notComparedCause`.
            Secret: '{{resolve:ssm-secure:/cdkd/lanec/pw:1}}',
            Tags: [{ Key: 'Env', Value: 'prod' }],
            Parameters: { classification: 'parquet' },
          },
        },
      })
    );
    mockRegistryGetProvider.mockReturnValue({
      readCurrentState: async (): Promise<Record<string, unknown>> => ({
        Secret: 'whatever-aws-returns',
        Tags: [
          { Key: 'Env', Value: 'dev' },
          { Key: 'AmazonECSManaged', Value: 'true' },
        ],
        Parameters: { classification: 'json', metadata_location: 's3://b/metadata/00000.json' },
      }),
    });

    const { stdout, stderr } = await runDrift([...ARGS, '--json', '--revert', '--dry-run']);

    expect(() => JSON.parse(stdout)).not.toThrow();
    expect(stderr).toContain('AWS-authored tag(s) will be preserved, but cdkd could not');
    expect(stderr).toContain('AWS-authored value(s) will be left untouched, but cdkd');
    expect(stderr).not.toContain('Tags.AmazonECSManaged');
    expect(stderr).not.toContain('Parameters.metadata_location');
    expect(stdout).not.toContain('will be preserved');
  });

  it('without --json the same lines stay on stdout', async () => {
    mockGetState.mockResolvedValue(driftedState());
    mockRegistryGetProvider.mockReturnValue(DRIFTED_PROVIDER);

    const { stdout } = await runDrift([...ARGS, '--accept', '--dry-run']);

    expect(stdout).toContain('Plan (--accept): update cdkd state for TestStack (us-east-1):');
    expect(stdout).toContain('--dry-run: state will NOT be written.');
  });

  it('without --json the incomplete-remediation message stays on stdout', async () => {
    mockGetState.mockResolvedValue(
      makeState({
        Bucket1: resource(BUCKET, { VersioningConfiguration: { Status: 'Enabled' } }),
        Queue: resource(QUEUE, { QueueName: 'ok' }),
      })
    );
    mockRegistryGetProvider.mockImplementation((type: string) =>
      type === QUEUE
        ? CLEAN_PROVIDER
        : {
            readCurrentState: async (): Promise<never> => {
              throw awsError('ThrottlingException', 'Rate exceeded');
            },
          }
    );

    const { stdout } = await runDrift([...ARGS, '--accept']);

    expect(stdout).toContain('Comparison INCOMPLETE — nothing to accept');
  });

  it('the --accept payload is byte-identical to the detection-only payload', async () => {
    mockGetState.mockResolvedValue(driftedState());
    mockRegistryGetProvider.mockReturnValue(DRIFTED_PROVIDER);
    const detection = await runDrift([...ARGS, '--json']);
    expect(detection.error).toBeDefined();

    mockGetState.mockResolvedValue(driftedState());
    mockRegistryGetProvider.mockReturnValue(DRIFTED_PROVIDER);
    const accept = await runDrift([...ARGS, '--json', '--accept', '--dry-run']);

    expect(accept.stdout).toBe(detection.stdout);
  });
});
