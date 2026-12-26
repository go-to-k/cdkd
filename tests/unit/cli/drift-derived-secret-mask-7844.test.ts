import { describe, it, expect, vi, beforeEach, afterEach } from 'vite-plus/test';
import type { ResourceState, StackState } from '../../../src/types/state.js';
import { resetAccountInfoCache } from '../../../src/deployment/intrinsic-function-resolver.js';
import { SECRET_MASK } from '../../../src/deployment/secret-redaction.js';

/**
 * go-to-k/cdkd#7844, the comparison side: a leaf a deploy persisted as the
 * mask because an intrinsic DERIVED it from a secret (`Fn::Select` of a
 * `Fn::Split` piece of a `{{resolve:secretsmanager:...}}` value) reads as no
 * drift while AWS still holds that piece, and the piece is never printed.
 * An edit beside the mask (another key) is still drift. The redeploy half
 * (no change planned, nothing sent) is `derived-secret-state-pbt.test.ts`.
 * Mocks as in `drift-secret-redaction.test.ts`.
 */

const errorSpy = vi.hoisted(() => vi.fn());
const warnSpy = vi.hoisted(() => vi.fn());
const infoSpy = vi.hoisted(() => vi.fn());
// The retry logger's channel: `withRetry` echoes the failing AWS error here on
// every attempt, and the payload it describes carries resolved secrets.
const debugSpy = vi.hoisted(() => vi.fn());

vi.mock('../../../src/utils/logger.js', () => ({
  // Issue #2230: `drift.ts` calls this on the `--json` path to claim stdout for
  // the payload. Absent from the mock it is `undefined`, the call throws before
  // `writeJsonReport`, and every `--json` case in the file parses an EMPTY
  // string -- which is how a missing mock export reads as a broken payload.
  reserveStdoutForPayload: vi.fn(),
  getLogger: () => ({
    setLevel: vi.fn(),
    debug: debugSpy,
    info: infoSpy,
    warn: warnSpy,
    error: errorSpy,
    child: () => ({
      debug: vi.fn(),
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
    }),
  }),
}));

vi.mock('../../../src/cli/config-loader.js', () => ({
  resolveStateBucketWithDefault: vi.fn(async () => 'test-bucket'),
}));

const SECRET_EXPR = '{{resolve:secretsmanager:cdkd-test-secret:SecretString:password::}}';
const SECRET_PLAINTEXT = 'cdkd-known-pw-123';
// A SECOND reference, to a different secret, so a test can tell "positioned
// against the right bag" from "positioned against a bag that happens to agree".
const OTHER_EXPR = '{{resolve:secretsmanager:cdkd-other-secret:SecretString:password::}}';
const OTHER_PLAINTEXT = 'cdkd-other-pw-777';
// Issue #1901's half: a PLAIN `ssm:` reference is a secret only when the
// parameter turns out to be a `SecureString`, so the drift paths have to
// inherit the resolver's TYPE-based verdict rather than any spelling rule.
const SECURE_EXPR = '{{resolve:ssm:/cdkd/test/secure}}';
const SECURE_PLAINTEXT = 'cdkd-known-secure-value-456';
// ...and its discriminator: an ssm reference of the SAME spelling whose
// parameter is a plain `String` is public config, must stay RESOLVED, and must
// never mark its path secret-bearing.
const PUBLIC_SSM_EXPR = '{{resolve:ssm:/cdkd/test/public}}';
// A spelling cdkd resolves for NOBODY: the resolver's unsupported-service arm
// warns and returns the literal, and `cdkd deploy` does the same, so AWS holds
// this string verbatim. Since issue #2482 no CloudFormation service is in that
// position (`ssm-secure` was, and resolves like `ssm` now), so the survivor is
// text that merely looks like a reference — and NOT a secret.
const UNSUPPORTED_EXPR = '{{resolve:notaservice:/cdkd/test/unsupported}}';
// What AWS holds at a look-alike position: ordinary data, never masked.
const LIVE_AT_UNSUPPORTED = 'cdkd-live-at-lookalike-000';
// Issue #2482: the CloudFormation `ssm-secure` spelling, resolved through the
// same `GetParameter` as SECURE_EXPR — the mock answers `SecureString` for this
// name, so both spellings decrypt to SECURE_PLAINTEXT.
const SSM_SECURE_EXPR = '{{resolve:ssm-secure:/cdkd/test/secure}}';
const ROTATED_SECURE_PLAINTEXT = 'cdkd-rotated-secure-value-999';
const PUBLIC_SSM_VALUE = 'cdkd-known-ssm-value';

// The drift command constructs its own `AwsClients` (s3 + iam), while the
// resolver reaches for the ambient one (secretsManager / ssm). Both come from
// this module, so one mock has to answer for both.
// Routed by SecretId so a fixture can hold TWO references resolving to
// different values — the shape a position source has to keep apart.
const mockSecretsManagerSend = vi.hoisted(() =>
  vi.fn(async (command: { input?: { SecretId?: string } }) =>
    command?.input?.SecretId === 'cdkd-other-secret'
      ? { SecretString: JSON.stringify({ password: 'cdkd-other-pw-777' }) }
      : { SecretString: JSON.stringify({ password: 'cdkd-known-pw-123' }) }
  )
);
const mockSsmSend = vi.hoisted(() =>
  vi.fn(async (command: { input?: { Name?: string } }) =>
    command?.input?.Name === '/cdkd/test/public'
      ? { Parameter: { Value: 'cdkd-known-ssm-value', Type: 'String' } }
      : { Parameter: { Value: 'cdkd-known-secure-value-456', Type: 'SecureString' } }
  )
);
vi.mock('../../../src/utils/aws-clients.js', () => ({
  AwsClients: vi.fn(() => ({
    get s3() {
      return {};
    },
    get iam() {
      return { send: vi.fn() };
    },
    destroy: vi.fn(),
  })),
  setAwsClients: vi.fn(),
  runWithStackAwsClients: (_clients: unknown, fn: () => unknown) => fn(),
  getAwsClients: () => ({
    secretsManager: { send: mockSecretsManagerSend },
    ssm: { send: mockSsmSend },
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
const mockSaveState =
  vi.fn<
    (
      stackName: string,
      region: string,
      state: StackState,
      options?: { expectedEtag?: string; migrateLegacy?: boolean }
    ) => Promise<string>
  >();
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
const mockReleaseLock = vi.fn<() => Promise<void>>();
vi.mock('../../../src/state/lock-manager.js', () => ({
  LockManager: vi.fn(() => ({
    acquireLock: mockAcquireLock,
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

vi.mock('../../../src/provisioning/cloud-control-provider.js', () => ({
  CloudControlProvider: vi.fn(() => ({
    readCurrentState: vi.fn(async () => undefined),
  })),
}));

import { createDriftCommand } from '../../../src/cli/commands/drift.js';

function captureStdout(): { output: string[]; restore: () => void } {
  const output: string[] = [];
  const original = process.stdout.write.bind(process.stdout);
  process.stdout.write = ((chunk: string | Uint8Array): boolean => {
    output.push(typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf-8'));
    return true;
  }) as typeof process.stdout.write;
  return {
    output,
    restore: () => {
      process.stdout.write = original;
    },
  };
}

async function runDrift(args: string[]): Promise<{ output: string; error: unknown }> {
  const cap = captureStdout();
  let error: unknown;
  try {
    const cmd = createDriftCommand();
    cmd.exitOverride();
    await cmd.parseAsync(args, { from: 'user' });
  } catch (e) {
    error = e;
  } finally {
    cap.restore();
  }
  return { output: cap.output.join(''), error };
}


const PIECE = 'pieceonevalue7844';
const LAMBDA_TYPE = 'AWS::Lambda::Function';

/** What a deploy writes for `PIECE: Fn::Select [0, Fn::Split ['-', <secret ref>]]`. */
function lambdaResource(derived = true): ResourceState {
  const bag = {
    FunctionName: 'fn',
    Environment: { Variables: { PIECE: SECRET_MASK, PLAIN: 'ok' } },
  };
  return {
    physicalId: 'fn',
    resourceType: LAMBDA_TYPE,
    properties: structuredClone(bag),
    observedProperties: structuredClone(bag),
    // What the deploy writes for a mask it derived by provenance.
    ...(derived && { derivedSecretLeaves: [['Environment', 'Variables', 'PIECE']] }),
    maskedPropertyFingerprints: { Environment: `sha256:${'a'.repeat(64)}` },
  };
}

function makeState(resources: Record<string, ResourceState>): { state: StackState; etag: string } {
  return {
    state: {
      version: 3,
      stackName: 'TestStack',
      region: 'us-east-1',
      resources,
      outputs: {},
      lastModified: 0,
    },
    etag: '"etag-1"',
  };
}

function awsEnv(plain = 'ok'): Record<string, unknown> {
  return { FunctionName: 'fn', Environment: { Variables: { PIECE, PLAIN: plain } } };
}

describe('cdkd drift over a leaf masked as derived from a secret (go-to-k/cdkd#7844)', () => {
  let exitSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    mockGetState.mockReset();
    mockListStacks.mockReset();
    mockVerifyBucketExists.mockReset().mockResolvedValue(undefined);
    mockSaveState.mockReset().mockResolvedValue('"etag-2"');
    mockAcquireLock.mockReset().mockResolvedValue(true);
    mockReleaseLock.mockReset().mockResolvedValue(undefined);
    mockRegistryGetProvider.mockReset();
    mockRegistryShouldSkip.mockReset().mockReturnValue(false);
    errorSpy.mockReset();
    warnSpy.mockReset();
    infoSpy.mockReset();
    debugSpy.mockReset();
    resetAccountInfoCache();
    exitSpy = vi.spyOn(process, 'exit').mockImplementation((() => {
      throw new Error('__exit__');
    }) as never);
  });

  afterEach(() => {
    exitSpy.mockRestore();
  });

  const printed = (output: string): string =>
    [output, ...[errorSpy, warnSpy, infoSpy, debugSpy].flatMap((s) => s.mock.calls.map((c) => JSON.stringify(c)))].join('\n');

  it('reports no drift where AWS holds the piece the mask stands for, and prints no piece', async () => {
    mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack', region: 'us-east-1' }]);
    mockGetState.mockResolvedValueOnce(makeState({ Consumer: lambdaResource() }));
    mockRegistryGetProvider.mockReturnValue({ readCurrentState: async () => awsEnv() });

    const { output, error } = await runDrift(['TestStack']);

    expect(error).toBeUndefined();
    expect(output).toContain('no drift detected');
    expect(exitSpy).not.toHaveBeenCalled();
    expect(printed(output)).not.toContain(PIECE);
  });

  it('a mask an older cdkd did not list is not compared either', async () => {
    mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack', region: 'us-east-1' }]);
    mockGetState.mockResolvedValueOnce(makeState({ Consumer: lambdaResource(false) }));
    mockRegistryGetProvider.mockReturnValue({ readCurrentState: async () => awsEnv() });

    const { output } = await runDrift(['TestStack']);

    expect(exitSpy).not.toHaveBeenCalled();
    expect(output).toContain('no drift detected');
    expect(output).not.toMatch(/[-+] Environment\.Variables\.PIECE/);
    expect(printed(output)).not.toContain(PIECE);
  });

  it('an uncertified position beside a derived one keeps its own class (exit 2)', async () => {
    const record = lambdaResource();
    const variables = { PIECE: SECRET_MASK, TOKEN: SECRET_EXPR, PLAIN: 'ok' };
    record.properties = { FunctionName: 'fn', Environment: { Variables: variables } };
    record.observedProperties = {
      FunctionName: 'fn',
      Environment: { Variables: { ...variables, TOKEN: SECRET_MASK } },
    };
    mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack', region: 'us-east-1' }]);
    mockGetState.mockResolvedValueOnce(makeState({ Consumer: record }));
    mockRegistryGetProvider.mockReturnValue({
      readCurrentState: async () => ({
        FunctionName: 'fn',
        Environment: { Variables: { PIECE, TOKEN: SECRET_PLAINTEXT, PLAIN: 'ok' } },
      }),
    });

    const { output } = await runDrift(['TestStack', '--json']);

    expect(exitSpy).toHaveBeenCalledWith(2);
    expect(output).toContain('uncertifiedBaseline');
    expect(printed(output)).not.toContain(PIECE);
  });

  it('still reports an edit beside the mask, without printing the piece', async () => {
    mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack', region: 'us-east-1' }]);
    mockGetState.mockResolvedValueOnce(makeState({ Consumer: lambdaResource() }));
    mockRegistryGetProvider.mockReturnValue({ readCurrentState: async () => awsEnv('edited') });

    const { output } = await runDrift(['TestStack']);

    expect(exitSpy).toHaveBeenCalledWith(1);
    expect(output).toContain('Environment.Variables.PLAIN');
    // The masked position is named as not compared, never as a change.
    expect(output).not.toMatch(/[-+] Environment\.Variables\.PIECE/);
    expect(printed(output)).not.toContain(PIECE);
  });
});
