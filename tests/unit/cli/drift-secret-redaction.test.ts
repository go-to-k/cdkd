import { describe, it, expect, vi, beforeEach, afterEach } from 'vite-plus/test';
import type { ResourceState, StackState } from '../../../src/types/state.js';
import { resetAccountInfoCache } from '../../../src/deployment/intrinsic-function-resolver.js';
import { SECRET_MASK } from '../../../src/deployment/secret-redaction.js';
import { ResourceUpdateNotSupportedError } from '../../../src/utils/error-handler.js';

/**
 * Issue #1914 — `cdkd drift` and the GHSA-p5qg-v9gv-hc7w redaction.
 *
 * State stores a secret dynamic reference as its unresolved `{{resolve:...}}`
 * expression while a provider's `readCurrentState` snapshot holds the resolved
 * plaintext, and `runDriftForStack` reconciled nothing. Three coupled defects
 * fell out of that one gap, and each gets its own test here:
 *
 *   1. `--revert` handed the expression-bearing baseline straight to
 *      `provider.update`, setting the LIVE resource to the literal token.
 *   2. The comparison compared an expression against a plaintext. PR #1899 had
 *      already stopped the phantom drift half of that by making
 *      `calculateResourceDrift` SKIP any state leaf holding a `{{resolve:...}}`
 *      string — which bought quiet at the price of never detecting drift on a
 *      secret-bearing property at all. Resolving the baseline replaces the skip
 *      with a real like-for-like comparison, so a console edit of such a
 *      property is reported (and revertible) again.
 *   3. `--accept` persisted that plaintext back into `state.json`.
 *
 * The resolver is the REAL one (the AWS sends are mocked), matching
 * `rollback-executor-secret-redaction.test.ts`: it is the component that
 * decides what counts as a secret, so stubbing it would make every assertion
 * here agree with a stub rather than with the shipped rule.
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

const LAMBDA_TYPE = 'AWS::Lambda::Function';

/**
 * The consumer-Lambda shape the `secrets-dynamic-ref` integ deploys: one env
 * var carrying a secretsmanager reference beside a plain one. `properties` and
 * `observedProperties` BOTH hold the expression, which is what the deploy-time
 * redaction leaves behind (`scrubResourceRecord`).
 */
function lambdaResource(observedOverride?: Record<string, unknown>): ResourceState {
  const templateBag = {
    FunctionName: 'fn',
    Environment: { Variables: { SECRET_PASSWORD: SECRET_EXPR, PLAIN: 'ok' } },
  };
  return {
    physicalId: 'fn',
    resourceType: LAMBDA_TYPE,
    properties: JSON.parse(JSON.stringify(templateBag)) as Record<string, unknown>,
    observedProperties:
      observedOverride ?? (JSON.parse(JSON.stringify(templateBag)) as Record<string, unknown>),
  };
}

function makeState(resources: Record<string, ResourceState>): {
  state: StackState;
  etag: string;
} {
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

/** The live readback: AWS holds the RESOLVED value, never the expression. */
function awsEnv(extra: Record<string, string> = {}): Record<string, unknown> {
  return {
    FunctionName: 'fn',
    Environment: {
      Variables: { SECRET_PASSWORD: SECRET_PLAINTEXT, PLAIN: 'ok', ...extra },
    },
  };
}

describe('cdkd drift — secret dynamic references (issue #1914)', () => {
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
    mockSecretsManagerSend.mockClear();
    mockSecretsManagerSend.mockImplementation(async (command: { input?: { SecretId?: string } }) =>
      command?.input?.SecretId === 'cdkd-other-secret'
        ? { SecretString: JSON.stringify({ password: OTHER_PLAINTEXT }) }
        : { SecretString: JSON.stringify({ password: SECRET_PLAINTEXT }) }
    );
    // Re-IMPLEMENTED, not merely cleared: a test that calls
    // `mockSsmSend.mockImplementation(...)` replaces the Name-routed default
    // PERMANENTLY, so every later case inherits it and the #1901
    // SecureString/String split silently stops discriminating. `mockClear`
    // resets calls, never the implementation. Proven by re-running the
    // SecureString case after the needle-floor one: it fails.
    mockSsmSend.mockClear();
    mockSsmSend.mockImplementation(async (command: { input?: { Name?: string } }) =>
      command?.input?.Name === '/cdkd/test/public'
        ? { Parameter: { Value: PUBLIC_SSM_VALUE, Type: 'String' } }
        : { Parameter: { Value: SECURE_PLAINTEXT, Type: 'SecureString' } }
    );
    errorSpy.mockReset();
    warnSpy.mockReset();
    infoSpy.mockReset();
    debugSpy.mockReset();
    // The resolved-value cache is module-global; clearing it keeps each test's
    // `mockSecretsManagerSend` call-count assertion honest.
    resetAccountInfoCache();
    exitSpy = vi.spyOn(process, 'exit').mockImplementation((() => {
      throw new Error('__exit__');
    }) as never);
  });

  afterEach(() => {
    exitSpy.mockRestore();
  });

  // --- Defect 2: the comparison -------------------------------------------

  it('reports NO drift when the only difference is expression-vs-resolved-plaintext', async () => {
    // A REGRESSION GUARD, not a discriminator, and the distinction is worth
    // stating because the title reads like one. The pre-fix binary also
    // reported "no drift" here — its blanket skip suppressed the leaf — so
    // this case cannot tell the fix from the bug, and its
    // `not.toContain(PLAINTEXT)` is vacuous because a clean run prints no
    // values at all. What it DOES pin is that resolving the baseline did not
    // introduce phantom drift on the clean path (a resolution returning
    // ciphertext, or failing open, would red it) and that the resolution
    // actually happened, which the `toHaveBeenCalledTimes` line asserts
    // directly. The discriminating cases are the two below it.
    mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack', region: 'us-east-1' }]);
    mockGetState.mockResolvedValueOnce(makeState({ Consumer: lambdaResource() }));
    mockRegistryGetProvider.mockReturnValue({ readCurrentState: async () => awsEnv() });

    const { output, error } = await runDrift(['TestStack']);

    expect(error).toBeUndefined();
    expect(output).toContain('no drift detected');
    expect(exitSpy).not.toHaveBeenCalled();
    expect(mockSecretsManagerSend).toHaveBeenCalledTimes(1);
  });

  it('detects a console-side change to a secret-bearing property, and MASKS the AWS side', async () => {
    // Two things at once, because they are one behaviour.
    //
    // Detection is the half PR #1899's blanket skip gave up: with the state
    // leaf holding an expression the comparator returned early, so a changed
    // secret env var was invisible to `cdkd drift` and unreachable by
    // `--revert`. Resolving the baseline makes the two sides comparable again.
    //
    // Masking is what detection then requires. cdkd cannot tell an out-of-band
    // edit from the PREVIOUS version of a rotated secret — both are "a value at
    // a path known to carry a secret that is not what the reference resolves to
    // today" — so it prints neither. Only the expression itself may be shown.
    mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack', region: 'us-east-1' }]);
    mockGetState.mockResolvedValueOnce(makeState({ Consumer: lambdaResource() }));
    mockRegistryGetProvider.mockReturnValue({
      readCurrentState: async () => awsEnv({ SECRET_PASSWORD: 'tampered-in-the-console' }),
    });

    const { output } = await runDrift(['TestStack']);

    expect(exitSpy).toHaveBeenCalledWith(1);
    expect(output).toContain('Environment.Variables.SECRET_PASSWORD');
    expect(output).toContain(SECRET_MASK);
    expect(output).not.toContain('tampered-in-the-console');
    // The baseline side is shown as the expression it is stored as, never as
    // the value it resolves to.
    expect(output).toContain(SECRET_EXPR);
    expect(output).not.toContain(SECRET_PLAINTEXT);
  });

  it('MASKS the previous version of a rotated secret instead of printing it', async () => {
    // The shape that refutes "a value the map does not know is not a secret".
    // The map is built by resolving the reference NOW, so it holds the CURRENT
    // secret; a rotation leaves the deployed resource carrying the previous
    // one, which matches no key in it. That value is a real secret, it drifts
    // by construction, and a value-scan-only redaction prints it verbatim.
    const ROTATED_AWAY = 'cdkd-previous-pw-000';
    mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack', region: 'us-east-1' }]);
    mockGetState.mockResolvedValueOnce(makeState({ Consumer: lambdaResource() }));
    mockRegistryGetProvider.mockReturnValue({
      readCurrentState: async () => awsEnv({ SECRET_PASSWORD: ROTATED_AWAY }),
    });

    const { output } = await runDrift(['TestStack', '--json']);

    expect(output).not.toContain(ROTATED_AWAY);
    const payload = JSON.parse(output) as Array<{
      drifted: Array<{ changes: Array<{ path: string; awsValue: unknown }> }>;
    }>;
    // Guard before the index: a change that stops DETECTING drift must red on
    // this line, not as a `TypeError` on the next one.
    expect(payload[0]!.drifted).toHaveLength(1);
    const change = payload[0]!.drifted[0]!.changes.find(
      (c) => c.path === 'Environment.Variables.SECRET_PASSWORD'
    );
    expect(change?.awsValue).toBe(SECRET_MASK);
  });

  it('does not mask a NON-secret property that merely sits beside a secret one', async () => {
    // The other side of the position rule: masking is keyed on the PATH, so a
    // sibling key with no reference must still report its real values or the
    // report stops being useful the moment a resource holds one secret.
    mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack', region: 'us-east-1' }]);
    mockGetState.mockResolvedValueOnce(makeState({ Consumer: lambdaResource() }));
    mockRegistryGetProvider.mockReturnValue({
      readCurrentState: async () => awsEnv({ PLAIN: 'edited-in-the-console' }),
    });

    const { output } = await runDrift(['TestStack']);

    expect(output).toContain('Environment.Variables.PLAIN');
    expect(output).toContain('edited-in-the-console');
    expect(output).not.toContain(SECRET_MASK);
  });

  it('shows a declared literal that CONTAINS the secret text as written (issue #7351)', async () => {
    // `properties` keeps the template's literal (#6303) and the observed
    // baseline keeps the readback's copy of it, as the deploy persists them
    // (measured: RDS `EnableCloudwatchLogsExports: ["postgresql"]` beside the
    // generated username `postgres`). The report re-spelled both sides.
    const literal = `${SECRET_PLAINTEXT}-suffix`;
    const resource = lambdaResource({
      FunctionName: 'fn',
      LogTypes: [`${SECRET_PLAINTEXT}-suffix`],
      Environment: { Variables: { SECRET_PASSWORD: SECRET_EXPR, PLAIN: 'ok' } },
    });
    resource.properties = { ...resource.properties, LogTypes: [literal] };
    mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack', region: 'us-east-1' }]);
    mockGetState.mockResolvedValueOnce(makeState({ Consumer: resource }));
    mockRegistryGetProvider.mockReturnValue({
      readCurrentState: async () => ({
        ...awsEnv(),
        LogTypes: [literal, `${SECRET_PLAINTEXT}-edited`],
      }),
    });

    const { output } = await runDrift(['TestStack', '--json']);

    const payload = JSON.parse(output) as Array<{
      drifted: Array<{ changes: Array<{ path: string; stateValue: unknown; awsValue: unknown }> }>;
    }>;
    expect(payload[0]!.drifted).toHaveLength(1);
    const change = payload[0]!.drifted[0]!.changes.find((c) => c.path === 'LogTypes');
    expect(change?.stateValue).toEqual([literal]);
    // The readback's copy of the literal is shown; its other text is no
    // recorded literal and is still redacted.
    expect(change?.awsValue).toEqual([literal, `${SECRET_EXPR}-edited`]);
  });

  it('treats a SecureString ssm reference as secret and a String one as public (issue #1901)', async () => {
    // Both references have the SAME spelling, so nothing but the resolver's
    // TYPE verdict can separate them — and drift has to inherit it on both
    // sides: mask the SecureString path, leave the String path alone.
    mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack', region: 'us-east-1' }]);
    mockGetState.mockResolvedValueOnce(
      makeState({
        Consumer: {
          physicalId: 'fn',
          resourceType: LAMBDA_TYPE,
          properties: {
            Environment: {
              Variables: { SSM_SECURE: SECURE_EXPR, SSM_PUBLIC: PUBLIC_SSM_EXPR },
            },
          },
          observedProperties: {
            Environment: {
              Variables: { SSM_SECURE: SECURE_EXPR, SSM_PUBLIC: PUBLIC_SSM_VALUE },
            },
          },
        },
      })
    );
    mockRegistryGetProvider.mockReturnValue({
      readCurrentState: async () => ({
        Environment: {
          Variables: { SSM_SECURE: 'rotated-away-secure', SSM_PUBLIC: 'changed-in-console' },
        },
      }),
    });

    const { output } = await runDrift(['TestStack', '--json']);

    expect(output).not.toContain('rotated-away-secure');
    expect(output).not.toContain(SECURE_PLAINTEXT);
    const payload = JSON.parse(output) as Array<{
      drifted: Array<{ changes: Array<{ path: string; awsValue: unknown }> }>;
    }>;
    expect(payload[0]!.drifted).toHaveLength(1);
    const changes = payload[0]!.drifted[0]!.changes;
    expect(
      changes.find((c) => c.path === 'Environment.Variables.SSM_SECURE')?.awsValue
    ).toBe(SECRET_MASK);
    // The String parameter is public config: its real value is reported, and
    // the baseline side stays the RESOLVED value state stores for it.
    expect(
      changes.find((c) => c.path === 'Environment.Variables.SSM_PUBLIC')?.awsValue
    ).toBe('changed-in-console');
  });

  it('masks a secret nested in an ARRAY element, against the array path the comparator emits', async () => {
    // `calculateResourceDrift` compares arrays wholesale, so a secret at
    // `Tags[0].Value` surfaces as a drift on `Tags`. The secret-path walk has
    // to record it under that name or the mask misses it entirely.
    mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack', region: 'us-east-1' }]);
    mockGetState.mockResolvedValueOnce(
      makeState({
        Consumer: {
          physicalId: 'fn',
          resourceType: LAMBDA_TYPE,
          properties: { Tags: [{ Key: 'secret', Value: SECRET_EXPR }] },
          observedProperties: { Tags: [{ Key: 'secret', Value: SECRET_EXPR }] },
        },
      })
    );
    mockRegistryGetProvider.mockReturnValue({
      readCurrentState: async () => ({
        Tags: [{ Key: 'secret', Value: 'rotated-away-tag-value' }],
      }),
    });

    const { output } = await runDrift(['TestStack', '--json']);

    expect(output).not.toContain('rotated-away-tag-value');
    expect(output).not.toContain(SECRET_PLAINTEXT);
    const payload = JSON.parse(output) as Array<{
      drifted: Array<{ changes: Array<{ path: string; awsValue: unknown }> }>;
    }>;
    expect(payload[0]!.drifted).toHaveLength(1);
    expect(payload[0]!.drifted[0]!.changes[0]!.path).toBe('Tags');
    expect(payload[0]!.drifted[0]!.changes[0]!.awsValue).toBe(SECRET_MASK);
  });

  it('masks a secret that arrives as an object KEY in the readback', async () => {
    // `redactSecretsForState` walks values and never object keys, so a readback
    // whose map is KEYED by a secret renders the plaintext straight into the
    // path segment of every printer. Masked here rather than assumed
    // impossible — and a masked path also marks the change secret-bearing, so
    // `--accept` will not write a key it can no longer name.
    mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack', region: 'us-east-1' }]);
    mockGetState.mockResolvedValueOnce(makeState({ Consumer: lambdaResource() }));
    mockRegistryGetProvider.mockReturnValue({
      readCurrentState: async () => awsEnv({ [SECRET_PLAINTEXT]: 'anything' }),
    });

    const { output } = await runDrift(['TestStack']);

    expect(output).not.toContain(SECRET_PLAINTEXT);
    expect(output).toContain(`Environment.Variables.${SECRET_MASK}`);
  });

  it('makes no SecretsManager call for a stack that references no secret', async () => {
    mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack', region: 'us-east-1' }]);
    mockGetState.mockResolvedValueOnce(
      makeState({
        Bucket: {
          physicalId: 'b',
          resourceType: 'AWS::S3::Bucket',
          properties: { BucketName: 'b' },
          observedProperties: { BucketName: 'b' },
        },
      })
    );
    mockRegistryGetProvider.mockReturnValue({
      readCurrentState: async () => ({ BucketName: 'b' }),
    });

    const { output, error } = await runDrift(['TestStack']);

    expect(error).toBeUndefined();
    expect(output).toContain('no drift detected');
    expect(mockSecretsManagerSend).not.toHaveBeenCalled();
  });

  it('redacts the resolved plaintext out of the human drift REPORT', async () => {
    // A console-side copy of the secret into a second env var: the path drifts
    // for a real reason, and its AWS-current value IS the plaintext — so the
    // report has something to leak that the comparison fix alone cannot hide.
    mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack', region: 'us-east-1' }]);
    mockGetState.mockResolvedValueOnce(makeState({ Consumer: lambdaResource() }));
    mockRegistryGetProvider.mockReturnValue({
      readCurrentState: async () => awsEnv({ COPY_OF_SECRET: SECRET_PLAINTEXT }),
    });

    const { output } = await runDrift(['TestStack']);

    expect(exitSpy).toHaveBeenCalledWith(1);
    expect(output).toContain('drift detected');
    expect(output).toContain('Environment.Variables.COPY_OF_SECRET');
    // The drifted path is shown, but carrying the expression rather than the
    // value it resolves to.
    expect(output).toContain(SECRET_EXPR);
    expect(output).not.toContain(SECRET_PLAINTEXT);
    // The untouched secret env var is NOT phantom drift.
    expect(output).not.toContain('Environment.Variables.SECRET_PASSWORD');
  });

  it('redacts the resolved plaintext out of the --json drift REPORT', async () => {
    mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack', region: 'us-east-1' }]);
    mockGetState.mockResolvedValueOnce(makeState({ Consumer: lambdaResource() }));
    mockRegistryGetProvider.mockReturnValue({
      readCurrentState: async () => awsEnv({ COPY_OF_SECRET: SECRET_PLAINTEXT }),
    });

    const { output } = await runDrift(['TestStack', '--json']);

    expect(output).not.toContain(SECRET_PLAINTEXT);
    const payload = JSON.parse(output) as Array<{
      drifted: Array<{ changes: Array<{ path: string; awsValue: unknown }> }>;
    }>;
    // Guard before the index: without it a change that stops DETECTING drift
    // reds as `TypeError: cannot read '0' of undefined`, which reads as a
    // broken test rather than as the assertion this case is making.
    expect(payload[0]!.drifted).toHaveLength(1);
    const change = payload[0]!.drifted[0]!.changes.find(
      (c) => c.path === 'Environment.Variables.COPY_OF_SECRET'
    );
    expect(change?.awsValue).toBe(SECRET_EXPR);
  });

  // --- Defect 3: --accept --------------------------------------------------

  it('--accept keeps a declared literal containing the secret text and records it (issue #7351)', async () => {
    // The readback list no longer pairs with `properties`, so the
    // `state-baseline` walk value-scans it: the literal used to be written as
    // `{{resolve:...}}-suffix` and the accept warned that it was NOT recorded.
    const literal = `${SECRET_PLAINTEXT}-suffix`;
    const resource = lambdaResource({
      FunctionName: 'fn',
      LogTypes: [literal],
      Environment: { Variables: { SECRET_PASSWORD: SECRET_EXPR, PLAIN: 'ok' } },
    });
    resource.properties = { ...resource.properties, LogTypes: [literal] };
    mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack', region: 'us-east-1' }]);
    mockGetState.mockResolvedValueOnce(makeState({ Consumer: resource }));
    mockRegistryGetProvider.mockReturnValue({
      readCurrentState: async () => ({
        ...awsEnv(),
        LogTypes: [literal, 'upgrade', `${SECRET_PLAINTEXT}-edited`],
      }),
    });

    await runDrift(['TestStack', '--accept', '--yes']);

    expect(mockSaveState).toHaveBeenCalledTimes(1);
    const saved = mockSaveState.mock.calls[0]![2];
    const observed = saved.resources['Consumer']!.observedProperties as { LogTypes: unknown };
    expect(observed.LogTypes).toEqual([literal, 'upgrade', `${SECRET_EXPR}-edited`]);
    expect(JSON.stringify(saved)).not.toContain(`${SECRET_PLAINTEXT}-edited`);
    const warned = warnSpy.mock.calls.map((call) => String(call[0])).join('\n');
    expect(warned).not.toContain('was NOT recorded');
  });

  it('--accept persists the {{resolve:...}} expression, never the AWS-current plaintext', async () => {
    mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack', region: 'us-east-1' }]);
    mockGetState.mockResolvedValueOnce(makeState({ Consumer: lambdaResource() }));
    mockRegistryGetProvider.mockReturnValue({
      readCurrentState: async () => awsEnv({ COPY_OF_SECRET: SECRET_PLAINTEXT }),
    });

    await runDrift(['TestStack', '--accept', '--yes']);

    // Guarded before the index so a change that stops detecting drift reds on
    // THIS assertion rather than on a `TypeError` two lines down.
    expect(mockSaveState).toHaveBeenCalledTimes(1);
    const saved = mockSaveState.mock.calls[0]![2];
    expect(JSON.stringify(saved)).not.toContain(SECRET_PLAINTEXT);
    const observed = saved.resources['Consumer']!.observedProperties as {
      Environment: { Variables: Record<string, unknown> };
    };
    // The accepted key landed in state — the write is not a no-op — but holding
    // the expression the secret came from.
    expect(observed.Environment.Variables['COPY_OF_SECRET']).toBe(SECRET_EXPR);
    // ...and the pre-existing secret leaf was not disturbed.
    expect(observed.Environment.Variables['SECRET_PASSWORD']).toBe(SECRET_EXPR);
  });

  it('--accept redacts a secret the OBSERVED baseline never captured', async () => {
    // Issue #1900's shape reached through the observed capture: the deploy-time
    // readback did not report the key, so nothing in the drift baseline holds
    // an expression for it and a baseline-only resolution learns no plaintext
    // — while the live readback returns the real secret. The record's own
    // `properties` still names the reference, which is what makes the value
    // knowable at all.
    mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack', region: 'us-east-1' }]);
    mockGetState.mockResolvedValueOnce(
      makeState({
        Consumer: lambdaResource({
          FunctionName: 'fn',
          Environment: { Variables: { PLAIN: 'ok' } },
        }),
      })
    );
    mockRegistryGetProvider.mockReturnValue({ readCurrentState: async () => awsEnv() });

    const { output } = await runDrift(['TestStack', '--accept', '--yes']);

    expect(output).not.toContain(SECRET_PLAINTEXT);
    expect(mockSaveState).toHaveBeenCalledTimes(1);
    const saved = mockSaveState.mock.calls[0]![2];
    expect(JSON.stringify(saved)).not.toContain(SECRET_PLAINTEXT);
    const observed = saved.resources['Consumer']!.observedProperties as {
      Environment: { Variables: Record<string, unknown> };
    };
    expect(observed.Environment.Variables['SECRET_PASSWORD']).toBe(SECRET_EXPR);
  });

  it('--accept REFUSES a secret-bearing path whose AWS value it could not identify', async () => {
    // The value the report had to mask is not a value — it is the statement
    // that cdkd cannot say what AWS holds there. Persisting `***` would corrupt
    // the baseline and make the next deploy push the literal mask at AWS, so
    // the path is left as state has it and the user is told which one and why.
    // The drift keeps being reported, which is honest: `--revert` can fix it,
    // `--accept` cannot.
    mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack', region: 'us-east-1' }]);
    mockGetState.mockResolvedValueOnce(makeState({ Consumer: lambdaResource() }));
    mockRegistryGetProvider.mockReturnValue({
      readCurrentState: async () => awsEnv({ SECRET_PASSWORD: 'tampered-in-the-console' }),
    });

    await runDrift(['TestStack', '--accept', '--yes']);

    expect(mockSaveState).toHaveBeenCalledTimes(1);
    const saved = mockSaveState.mock.calls[0]![2];
    const observed = saved.resources['Consumer']!.observedProperties as {
      Environment: { Variables: Record<string, unknown> };
    };
    expect(observed.Environment.Variables['SECRET_PASSWORD']).toBe(SECRET_EXPR);
    expect(JSON.stringify(saved)).not.toContain(SECRET_MASK);
    expect(JSON.stringify(saved)).not.toContain('tampered-in-the-console');
    expect(JSON.stringify(saved)).not.toContain(SECRET_PLAINTEXT);
    const refusal = warnSpy.mock.calls
      .map((c) => (typeof c[0] === 'string' ? c[0] : ''))
      .find((m) => m.includes('not accepting') && m.includes('SECRET_PASSWORD'));
    expect(refusal).toBeDefined();
    // go-to-k/cdkd#3307's remedy for this site, closed through
    // go-to-k/cdkd#3436's fold-in: the command names the stack AND the region,
    // on a labelled line of its own, gated by `isPasteableIdent` in
    // conjunction with the command gate. `for this stack` named neither.
    expect(refusal).toMatch(
      /^Revert with: cdkd drift TestStack --stack-region us-east-1 --revert$/m
    );
    expect(refusal).toContain('Push the referenced value back to AWS with the command below');
    // And nothing runnable inside a prose quoted span -- the go-to-k/cdkd#3363
    // shape M14 pinned in both directions. The block still carries the
    // property path and the resource type, which is why the command rides a
    // line of its own rather than the sentence.
    expect(refusal).not.toContain(`Run 'cdkd drift --revert' for this stack`);
    expect(refusal).not.toMatch(/'cdkd drift[^']*--revert[^']*'/);
  });

  it('WITHHOLDS the revert command when the target cannot be named safely', async () => {
    // The other direction of go-to-k/cdkd#3307's site-2 remedy, and the one
    // that decides whether `mayNameTarget` is real. A review of an earlier
    // revision of this lane found the first attempt at this case never reached
    // `acceptRefusalReason` at all -- it drove an ordinary unmasked change and
    // asserted on a non-empty stderr, which any message satisfies. This one
    // reuses the masked-secret setup above so the refusal genuinely fires.
    //
    // `Test:Stack` renders exactly and is neither option- nor pattern-shaped,
    // so the command gate alone would NAME it; `isPasteableIdent` is what
    // refuses it, because exactness keeps a `:` and an identifier carrying one
    // can spell a label and forge it once the terminal wraps
    // (`.claude/rules/state-malformed-containers.md`, go-to-k/cdkd#3328).
    //
    // Withheld is SILENCE, not a hole: this block already displays the stack
    // name in its first field, so a hole beside it invites the operator to
    // fill it from a name the block shows.
    const odd = makeState({ Consumer: lambdaResource() });
    odd.state.stackName = 'Test:Stack';
    mockListStacks.mockResolvedValueOnce([{ stackName: 'Test:Stack', region: 'us-east-1' }]);
    mockGetState.mockResolvedValueOnce(odd);
    mockRegistryGetProvider.mockReturnValue({
      readCurrentState: async () => awsEnv({ SECRET_PASSWORD: 'tampered-in-the-console' }),
    });

    await runDrift(['--all', '--accept', '--yes']);

    const refusal = warnSpy.mock.calls
      .map((c) => (typeof c[0] === 'string' ? c[0] : ''))
      .find((m) => m.includes('not accepting') && m.includes('SECRET_PASSWORD'));
    // The POSITIVE control: the refusal really fired, so the negatives below
    // cannot be satisfied by the path never being taken.
    expect(refusal, 'the accept refusal did not fire -- the negatives below would be vacuous')
      .toBeDefined();
    // No labelled line, and no hole standing in for one.
    expect(refusal).not.toMatch(/^Revert with: /m);
    expect(refusal).not.toContain("cdkd drift '<stack>'");
    // The prose falls back to the fixed literal that names the command but no
    // target, so nothing in it came from the record.
    expect(refusal).toContain(`Run 'cdkd drift --revert' for this stack`);
  });

  it('--accept still records the NON-secret paths in the same run', async () => {
    // The refusal is per-PATH, not per-resource: a resource carrying one
    // unidentifiable secret must not become un-acceptable in every other
    // respect, or the flag stops working the moment a stack holds a reference.
    mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack', region: 'us-east-1' }]);
    mockGetState.mockResolvedValueOnce(makeState({ Consumer: lambdaResource() }));
    mockRegistryGetProvider.mockReturnValue({
      readCurrentState: async () =>
        awsEnv({ SECRET_PASSWORD: 'tampered-in-the-console', PLAIN: 'edited' }),
    });

    await runDrift(['TestStack', '--accept', '--yes']);

    expect(mockSaveState).toHaveBeenCalledTimes(1);
    const observed = mockSaveState.mock.calls[0]![2].resources['Consumer']!
      .observedProperties as { Environment: { Variables: Record<string, unknown> } };
    expect(observed.Environment.Variables['PLAIN']).toBe('edited');
    expect(observed.Environment.Variables['SECRET_PASSWORD']).toBe(SECRET_EXPR);
  });

  it('--accept re-redacts a plaintext an OLDER binary already wrote into the baseline', async () => {
    // The state a user has TODAY after running `cdkd drift --accept` on a
    // pre-fix binary: `observedProperties` holds the resolved secret while
    // `properties` still holds the expression. Accepting an UNRELATED key
    // re-persists that whole bag, so the plaintext round-trips unless the write
    // is redacted — and it is not reachable through `changes`, which is why
    // redacting the drift entries alone does not cover it.
    mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack', region: 'us-east-1' }]);
    mockGetState.mockResolvedValueOnce(
      makeState({
        Consumer: lambdaResource({
          FunctionName: 'fn',
          Environment: { Variables: { SECRET_PASSWORD: SECRET_PLAINTEXT, PLAIN: 'ok' } },
        }),
      })
    );
    mockRegistryGetProvider.mockReturnValue({
      readCurrentState: async () => awsEnv({ PLAIN: 'edited-in-the-console' }),
    });

    await runDrift(['TestStack', '--accept', '--yes']);

    expect(mockSaveState).toHaveBeenCalledTimes(1);
    const saved = mockSaveState.mock.calls[0]![2];
    expect(JSON.stringify(saved)).not.toContain(SECRET_PLAINTEXT);
    const observed = saved.resources['Consumer']!.observedProperties as {
      Environment: { Variables: Record<string, unknown> };
    };
    expect(observed.Environment.Variables['SECRET_PASSWORD']).toBe(SECRET_EXPR);
    // The unrelated accept still happened — the redaction is not a veto.
    expect(observed.Environment.Variables['PLAIN']).toBe('edited-in-the-console');
  });

  it('--accept re-redacts a ROTATED-AWAY plaintext the secrets map cannot name', async () => {
    // The same pre-fix state, one rotation later: the stored plaintext is last
    // week's secret, so it is a key in NO map built by resolving the reference
    // today. Only the POSITION — `properties` holding the expression at that
    // leaf — can name it, which is what makes the positioned form of the
    // `--accept` redaction load-bearing rather than a duplicate of the value
    // scan.
    mockSecretsManagerSend.mockImplementation(async () => ({
      SecretString: JSON.stringify({ password: 'cdkd-rotated-in-pw-999' }),
    }));
    mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack', region: 'us-east-1' }]);
    mockGetState.mockResolvedValueOnce(
      makeState({
        Consumer: lambdaResource({
          FunctionName: 'fn',
          Environment: { Variables: { SECRET_PASSWORD: SECRET_PLAINTEXT, PLAIN: 'ok' } },
        }),
      })
    );
    mockRegistryGetProvider.mockReturnValue({
      readCurrentState: async () => ({
        FunctionName: 'fn',
        Environment: {
          Variables: { SECRET_PASSWORD: SECRET_PLAINTEXT, PLAIN: 'edited-in-the-console' },
        },
      }),
    });

    await runDrift(['TestStack', '--accept', '--yes']);

    expect(mockSaveState).toHaveBeenCalledTimes(1);
    const saved = mockSaveState.mock.calls[0]![2];
    expect(JSON.stringify(saved)).not.toContain(SECRET_PLAINTEXT);
    const observed = saved.resources['Consumer']!.observedProperties as {
      Environment: { Variables: Record<string, unknown> };
    };
    expect(observed.Environment.Variables['SECRET_PASSWORD']).toBe(SECRET_EXPR);
  });

  // --- Defect 1: --revert --------------------------------------------------

  it('--revert hands provider.update the RESOLVED secret, not the literal expression', async () => {
    const update = vi.fn().mockResolvedValue({ physicalId: 'fn' });
    mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack', region: 'us-east-1' }]);
    mockGetState.mockResolvedValueOnce(makeState({ Consumer: lambdaResource() }));
    mockRegistryGetProvider.mockReturnValue({
      readCurrentState: async () => awsEnv({ SECRET_PASSWORD: 'tampered-in-the-console' }),
      update,
    });

    await runDrift(['TestStack', '--revert', '--yes']);

    expect(update).toHaveBeenCalledTimes(1);
    const sent = update.mock.calls[0]![3] as {
      Environment: { Variables: Record<string, unknown> };
    };
    expect(sent.Environment.Variables['SECRET_PASSWORD']).toBe(SECRET_PLAINTEXT);
    expect(JSON.stringify(sent)).not.toContain('{{resolve:');
  });

  // Issue #1932 item 3. `--revert` is the THIRD caller that hands a provider a
  // bag re-resolved back to plaintext (the other two are the deploy engine and
  // the rollback executor), so it must offer the same masking capability or a
  // provider warning naming a mis-shaped property value prints the secret --
  // on the one command a user reaches for when something is already wrong.
  // The bag is provably plaintext here: the test above asserts exactly that.
  // Issue #1160: removal is judged template-vs-template. The previous side of
  // a revert is the AWS READBACK, so nothing reads as removed, and a provider's
  // `withRemovalDefaults` must not inject a reset because the readback holds a
  // value the recorded template never declared.
  it('--revert tells the provider nothing was removed (issue #1160)', async () => {
    const update = vi.fn().mockResolvedValue({ physicalId: 'fn' });
    mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack', region: 'us-east-1' }]);
    mockGetState.mockResolvedValueOnce(makeState({ Consumer: lambdaResource() }));
    mockRegistryGetProvider.mockReturnValue({
      readCurrentState: async () => awsEnv({ SECRET_PASSWORD: 'tampered-in-the-console' }),
      update,
    });

    await runDrift(['TestStack', '--revert', '--yes']);

    const context = update.mock.calls[0]![5] as { removedProperties?: ReadonlySet<string> };
    expect(context.removedProperties).toEqual(new Set());
  });

  it('--revert hands provider.update a WORKING secret masker (issue #1932 item 3)', async () => {
    const update = vi.fn().mockResolvedValue({ physicalId: 'fn' });
    mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack', region: 'us-east-1' }]);
    mockGetState.mockResolvedValueOnce(makeState({ Consumer: lambdaResource() }));
    mockRegistryGetProvider.mockReturnValue({
      readCurrentState: async () => awsEnv({ SECRET_PASSWORD: 'tampered-in-the-console' }),
      update,
    });

    await runDrift(['TestStack', '--revert', '--yes']);

    const context = update.mock.calls[0]![5] as {
      desiredFromAwsReadback?: boolean;
      maskSecrets?: (text: string) => string;
      expectedRegion?: string;
    };
    expect(typeof context?.maskSecrets).toBe('function');
    // Bound to the bag THIS revert resolved into, not merely present: a masker
    // built from an empty map would satisfy a presence check and mask nothing,
    // which is the likeliest way this threading regresses.
    expect(context.maskSecrets!(`AWS rejected "${SECRET_PLAINTEXT}"`)).toBe(
      `AWS rejected "${SECRET_MASK}"`
    );
    expect(context.maskSecrets!('AWS rejected "PLAIN"')).toBe('AWS rejected "PLAIN"');
    // The masker rides ALONGSIDE the readback flag rather than replacing it --
    // dropping that flag would change which arm a provider takes on a revert.
    expect(context.desiredFromAwsReadback).toBe(true);
    // Issue #2301 item 1: and alongside the region the STATE KEY named, which
    // is what a Cloud-Control-routed provider compares its client against
    // before writing. PRESENCE only here -- this suite's only region is
    // `us-east-1`, which is also this repo's fallback, so asserting the VALUE
    // here would pass just as well against a hardcoded literal. The value is
    // fenced in `drift-cross-region-secret.test.ts`, whose region is
    // `ap-northeast-1`.
    expect(context.expectedRegion).toBeDefined();
  });

  it('--revert does not persist the plaintext a provider echoes back in effectiveProperties', async () => {
    // A narrowing (#1644): the provider drops the env var it was not able to
    // deliver and echoes the rest — including the secret cdkd had just resolved
    // for it. That echo is WRITTEN to state, so it is a redaction site.
    const update = vi.fn().mockResolvedValue({
      physicalId: 'fn',
      effectiveProperties: {
        FunctionName: 'fn',
        Environment: { Variables: { SECRET_PASSWORD: SECRET_PLAINTEXT } },
      },
    });
    mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack', region: 'us-east-1' }]);
    mockGetState.mockResolvedValueOnce(makeState({ Consumer: lambdaResource() }));
    mockRegistryGetProvider.mockReturnValue({
      readCurrentState: async () => awsEnv({ SECRET_PASSWORD: 'tampered-in-the-console' }),
      update,
    });

    await runDrift(['TestStack', '--revert', '--yes']);

    expect(mockSaveState).toHaveBeenCalledTimes(1);
    const saved = mockSaveState.mock.calls[0]![2];
    expect(JSON.stringify(saved)).not.toContain(SECRET_PLAINTEXT);
    const observed = saved.resources['Consumer']!.observedProperties as {
      Environment: { Variables: Record<string, unknown> };
    };
    // The narrowing WAS recorded (PLAIN dropped) — otherwise the redaction
    // assertion above would hold vacuously.
    expect(observed.Environment.Variables['PLAIN']).toBeUndefined();
    expect(observed.Environment.Variables['SECRET_PASSWORD']).toBe(SECRET_EXPR);
  });

  /**
   * Issue #2036: a resource carrying NO secret reference, so its per-resource
   * map stays EMPTY, with a PUBLIC ssm reference embedded in a longer leaf of
   * its baseline (the `cdkd import` warn-path shape). The drift pass resolves
   * that baseline into the same bag the two writes below redact with, and the
   * resolver files a per-bag proof for the `String` parameter, so the leaf keeps
   * the value AWS reported instead of silently taking the expression.
   */
  describe('a PUBLIC ssm mixed leaf on an empty map (issue #2036)', () => {
    const MIXED = `https://${PUBLIC_SSM_EXPR}/health`;
    const RESOLVED = 'https://cdkd-known-ssm-value/health';
    const publicOnlyResource = (): ResourceState => ({
      physicalId: 'fn',
      resourceType: LAMBDA_TYPE,
      properties: { Environment: { Variables: { URL: MIXED, PLAIN: 'ok' } } },
      observedProperties: { Environment: { Variables: { URL: MIXED, PLAIN: 'ok' } } },
    });

    it('--revert records a narrowing with the public value AWS echoed, not the expression', async () => {
      const update = vi.fn().mockResolvedValue({
        physicalId: 'fn',
        // PLAIN dropped (the narrowing), URL echoed RESOLVED.
        effectiveProperties: { Environment: { Variables: { URL: RESOLVED } } },
      });
      mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack', region: 'us-east-1' }]);
      mockGetState.mockResolvedValueOnce(makeState({ Consumer: publicOnlyResource() }));
      mockRegistryGetProvider.mockReturnValue({
        readCurrentState: async () => ({
          Environment: { Variables: { URL: RESOLVED, PLAIN: 'edited' } },
        }),
        update,
      });

      await runDrift(['TestStack', '--revert', '--yes']);

      expect(update).toHaveBeenCalledTimes(1);
      expect(mockSaveState).toHaveBeenCalledTimes(1);
      const observed = mockSaveState.mock.calls[0]![2].resources['Consumer']!
        .observedProperties as { Environment: { Variables: Record<string, unknown> } };
      // The narrowing WAS recorded, so the delta reached the redaction.
      expect(observed.Environment.Variables['PLAIN']).toBeUndefined();
      expect(observed.Environment.Variables['URL']).toBe(RESOLVED);
    });

    it('--accept records the public value when AWS holds exactly the proven value', async () => {
      // The baseline is STALE at that leaf while `properties` still spells the
      // expression, so drift sees a change and `--accept` writes AWS's value:
      // the source with the proven public value in place. Kept, not the
      // expression.
      mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack', region: 'us-east-1' }]);
      mockGetState.mockResolvedValueOnce(
        makeState({
          Consumer: {
            ...publicOnlyResource(),
            observedProperties: {
              Environment: { Variables: { URL: 'https://stale/health', PLAIN: 'ok' } },
            },
          },
        })
      );
      mockRegistryGetProvider.mockReturnValue({
        readCurrentState: async () => ({
          Environment: { Variables: { URL: RESOLVED, PLAIN: 'ok' } },
        }),
      });

      await runDrift(['TestStack', '--accept', '--yes']);

      expect(mockSaveState).toHaveBeenCalledTimes(1);
      const observed = mockSaveState.mock.calls[0]![2].resources['Consumer']!
        .observedProperties as { Environment: { Variables: Record<string, unknown> } };
      expect(observed.Environment.Variables['URL']).toBe(RESOLVED);
      expect(warnSpy.mock.calls.flat().join('\n')).not.toContain('was NOT recorded');
    });

    it('--accept keeps the EXPRESSION when AWS holds a value the proof does not vouch for', async () => {
      // The parameter is public TODAY, but AWS holds a different value at the
      // leaf. Nothing says what that value is, so it is not recorded.
      const MOVED = 'https://moved-host/health';
      mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack', region: 'us-east-1' }]);
      mockGetState.mockResolvedValueOnce(makeState({ Consumer: publicOnlyResource() }));
      mockRegistryGetProvider.mockReturnValue({
        readCurrentState: async () => ({
          Environment: { Variables: { URL: MOVED, PLAIN: 'ok' } },
        }),
      });

      await runDrift(['TestStack', '--accept', '--yes']);

      expect(mockSaveState).toHaveBeenCalledTimes(1);
      const saved = mockSaveState.mock.calls[0]![2];
      const observed = saved.resources['Consumer']!.observedProperties as {
        Environment: { Variables: Record<string, unknown> };
      };
      expect(observed.Environment.Variables['URL']).toBe(MIXED);
      expect(JSON.stringify(saved)).not.toContain('moved-host');
    });
  });

  it('--revert records the narrowing against the baseline it RESOLVED, not against properties', async () => {
    // The two bags disagree at the secret leaf: `properties` names one
    // reference and the observed baseline (which is what a revert resolves and
    // sends) names another. Positioning the provider's echo against
    // `properties` writes the WRONG expression into state — the #1904
    // wrong-reference class on a write path, and the next deploy then pushes a
    // secret nobody asked for.
    const update = vi.fn().mockResolvedValue({
      physicalId: 'fn',
      effectiveProperties: {
        Environment: { Variables: { SECRET_PASSWORD: OTHER_PLAINTEXT } },
      },
    });
    mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack', region: 'us-east-1' }]);
    mockGetState.mockResolvedValueOnce(
      makeState({
        Consumer: {
          physicalId: 'fn',
          resourceType: LAMBDA_TYPE,
          properties: { Environment: { Variables: { SECRET_PASSWORD: SECRET_EXPR, PLAIN: 'ok' } } },
          observedProperties: {
            Environment: { Variables: { SECRET_PASSWORD: OTHER_EXPR, PLAIN: 'ok' } },
          },
        },
      })
    );
    mockRegistryGetProvider.mockReturnValue({
      readCurrentState: async () => ({
        Environment: { Variables: { SECRET_PASSWORD: OTHER_PLAINTEXT, PLAIN: 'edited' } },
      }),
      update,
    });

    await runDrift(['TestStack', '--revert', '--yes']);

    expect(update).toHaveBeenCalledTimes(1);
    expect(mockSaveState).toHaveBeenCalledTimes(1);
    const observed = mockSaveState.mock.calls[0]![2].resources['Consumer']!
      .observedProperties as { Environment: { Variables: Record<string, unknown> } };
    expect(observed.Environment.Variables['SECRET_PASSWORD']).toBe(OTHER_EXPR);
    expect(JSON.stringify(mockSaveState.mock.calls[0]![2])).not.toContain(OTHER_PLAINTEXT);
  });

  it('the --revert PLAN masks a secret-carrying key in the PRESERVED-tag list', async () => {
    // The sibling of the unbaselined-key list, printed on the OTHER branch
    // (issue #1501, observed-capture baseline) and built from `awsProperties`
    // in the same way. Fencing only one of the two leaves the other free to
    // regress.
    mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack', region: 'us-east-1' }]);
    mockGetState.mockResolvedValueOnce(
      makeState({
        Consumer: {
          physicalId: 'fn',
          resourceType: LAMBDA_TYPE,
          properties: { Tags: [{ Key: 'a', Value: SECRET_EXPR }] },
          observedProperties: { Tags: [{ Key: 'a', Value: SECRET_EXPR }] },
        },
      })
    );
    mockRegistryGetProvider.mockReturnValue({
      readCurrentState: async () => ({
        Tags: [
          { Key: 'a', Value: 'drifted' },
          { Key: `aws:${SECRET_PLAINTEXT}`, Value: 'service-authored' },
        ],
      }),
      update: vi.fn().mockResolvedValue({ physicalId: 'fn' }),
    });

    const { output } = await runDrift(['TestStack', '--revert', '--dry-run']);

    expect(output).not.toContain(SECRET_PLAINTEXT);
    // BOTH polarities of the withhold flag (the repo's "pin both polarities of
    // a threaded flag" rule): this resource resolves cleanly, so the #1501
    // pre-confirmation warning must still PRINT. Without this, hard-wiring the
    // predicate to "withhold" suppresses that advisory for every user, with CI
    // green.
    expect(output).toContain('reverting this tag list KEEPS');
    expect(output).toContain('ECS needs AmazonECSManaged');
    expect(output).not.toContain('withheld');
  });

  it('masks the AWS error text a failed revert reports', async () => {
    // The update payload carries the RESOLVED secret, and AWS routinely quotes
    // the offending property value back in a validation error. Same fence
    // `deploy-engine.ts` puts on its own provider calls.
    const update = vi
      .fn()
      .mockRejectedValue(
        new Error(`ValidationException: invalid value '${SECRET_PLAINTEXT}' for SECRET_PASSWORD`)
      );
    mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack', region: 'us-east-1' }]);
    mockGetState.mockResolvedValueOnce(makeState({ Consumer: lambdaResource() }));
    mockRegistryGetProvider.mockReturnValue({
      readCurrentState: async () => awsEnv({ PLAIN: 'edited' }),
      update,
    });

    await runDrift(['TestStack', '--revert', '--yes']);

    const reported = errorSpy.mock.calls.map((c) => String(c[0])).join('\n');
    expect(reported).toContain('AWS update failed');
    expect(reported).not.toContain(SECRET_PLAINTEXT);
    expect(reported).toContain(SECRET_MASK);
  });

  it('--accept refuses a key it cannot NAME, and does not insert a `***` key', async () => {
    // The path half of the refusal, which the value check alone cannot reach:
    // `redactDriftValue` lets `undefined` through unmasked (an absent key
    // discloses nothing), so at a MASKED path with an absent AWS value
    // `setAtPath` would create a key literally named `***` rather than removing
    // the real one.
    mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack', region: 'us-east-1' }]);
    mockGetState.mockResolvedValueOnce(
      makeState({
        Consumer: lambdaResource({
          FunctionName: 'fn',
          Environment: { Variables: { [SECRET_PLAINTEXT]: 'was-here', PLAIN: 'ok' } },
        }),
      })
    );
    // AWS no longer has the secret-named key, so `awsValue` is `undefined`.
    mockRegistryGetProvider.mockReturnValue({ readCurrentState: async () => awsEnv() });

    const { output } = await runDrift(['TestStack', '--accept', '--yes']);

    // Nothing PRINTED carries the plaintext...
    expect(output).not.toContain(SECRET_PLAINTEXT);
    expect(mockSaveState).toHaveBeenCalledTimes(1);
    const saved = mockSaveState.mock.calls[0]![2];
    const observed = saved.resources['Consumer']!.observedProperties as {
      Environment: { Variables: Record<string, unknown> };
    };
    // ...no `***`-named key was invented...
    expect(Object.keys(observed.Environment.Variables)).not.toContain(SECRET_MASK);
    // ...and the pre-existing key is left exactly as state already had it.
    // NOTE the accepted limitation this pins: accepting would have REMOVED that
    // key (AWS no longer reports it), so refusing keeps a plaintext KEY in
    // state that a write could have cleared. Refusing is still the right side
    // of the trade — the alternative is inventing a `***` key — and no
    // redaction pass can help, since they all walk values and never keys.
    expect(Object.keys(observed.Environment.Variables)).toContain(SECRET_PLAINTEXT);
    expect(
      warnSpy.mock.calls.some(
        (c) => typeof c[0] === 'string' && c[0].includes('cannot name the key')
      )
    ).toBe(true);
  });

  it('the --accept SUMMARY says 0 accepted when every drifted change was refused', async () => {
    // Issue #1958: the summary counted drifted OUTCOMES, not accepted changes,
    // so a resource whose every change hit `acceptRefusalReason` still reported
    // `accepted drift on 1 resource(s)` — while the per-change warnings just
    // above said the opposite. The write itself still happens (it carries the
    // positioned re-redaction), so suppressing the line is not the fix; saying
    // what it did is.
    mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack', region: 'us-east-1' }]);
    mockGetState.mockResolvedValueOnce(makeState({ Consumer: lambdaResource() }));
    mockRegistryGetProvider.mockReturnValue({
      readCurrentState: async () => awsEnv({ SECRET_PASSWORD: 'tampered-in-the-console' }),
    });

    await runDrift(['TestStack', '--accept', '--yes']);

    // The write DID happen — otherwise "the count is wrong" would be untestable
    // here and the assertion below would pass over a run that saved nothing.
    expect(mockSaveState).toHaveBeenCalledTimes(1);
    const info = infoSpy.mock.calls.map((c) => String(c[0])).join('\n');
    expect(info).toContain('0 resource(s) accepted');
    expect(info).not.toContain('accepted drift on');
  });

  it('POSITIVE CONTROL: the --accept summary still counts a resource that DID accept something', async () => {
    // The other polarity, so a fix that hard-wired `0 accepted` is caught: the
    // same resource with a NON-secret path drifting accepts that path and the
    // count reports it.
    mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack', region: 'us-east-1' }]);
    mockGetState.mockResolvedValueOnce(makeState({ Consumer: lambdaResource() }));
    mockRegistryGetProvider.mockReturnValue({
      readCurrentState: async () => awsEnv({ SECRET_PASSWORD: SECRET_PLAINTEXT, PLAIN: 'edited' }),
    });

    await runDrift(['TestStack', '--accept', '--yes']);

    expect(mockSaveState).toHaveBeenCalledTimes(1);
    const info = infoSpy.mock.calls.map((c) => String(c[0])).join('\n');
    expect(info).toContain('accepted drift on 1 resource(s)');
    expect(info).not.toContain('0 resource(s) accepted');
  });

  it('the --accept summary COUNTS, rather than reporting one-or-none', async () => {
    // Two drifted resources, both accepting, so the summary must say TWO.
    // Without this the count is only ever pinned at zero-vs-nonzero: measured,
    // replacing `acceptedResourceCount++` with `= 1` survived all 268 cases
    // across the five drift suites (issue #1958 review). A summary that
    // silently reports `1 resource(s)` over a five-resource accept is the same
    // class of wrong claim as the one this whole change removes.
    mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack', region: 'us-east-1' }]);
    mockGetState.mockResolvedValueOnce(
      makeState({ Consumer: lambdaResource(), Second: lambdaResource() })
    );
    mockRegistryGetProvider.mockReturnValue({
      readCurrentState: async () => awsEnv({ SECRET_PASSWORD: SECRET_PLAINTEXT, PLAIN: 'edited' }),
    });

    await runDrift(['TestStack', '--accept', '--yes']);

    const info = infoSpy.mock.calls.map((c) => String(c[0])).join('\n');
    expect(info).toContain('accepted drift on 2 resource(s)');
  });

  it('...and EXCLUDES a resource whose every change was refused, rather than counting rows', async () => {
    // The MIXED stack, which is the shape the count exists for and which
    // neither the all-refused case nor the single-resource positive control can
    // see. One resource drifts at a public path AND at the secret one; its
    // neighbour drifts ONLY at the secret path, because its baseline already
    // carries the edited public value. Two resources DRIFTED, one RECORDED
    // something, and the summary owes the second number: counting outcomes
    // reports 2 here, which is the pre-fix bug at a stack that is not wholly
    // refused.
    mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack', region: 'us-east-1' }]);
    mockGetState.mockResolvedValueOnce(
      makeState({
        Accepts: lambdaResource(),
        Refuses: lambdaResource({
          FunctionName: 'fn',
          Environment: { Variables: { SECRET_PASSWORD: SECRET_EXPR, PLAIN: 'edited' } },
        }),
      })
    );
    mockRegistryGetProvider.mockReturnValue({
      readCurrentState: async () =>
        awsEnv({ SECRET_PASSWORD: 'tampered-in-the-console', PLAIN: 'edited' }),
    });

    await runDrift(['TestStack', '--accept', '--yes']);

    expect(mockSaveState).toHaveBeenCalledTimes(1);
    const info = infoSpy.mock.calls.map((c) => String(c[0])).join('\n');
    expect(info).toContain('accepted drift on 1 resource(s)');
    expect(info).not.toContain('accepted drift on 2 resource(s)');
  });

  it('the --accept PLAN header does not promise an update when every line is SKIPPED', async () => {
    // Issue #1958: the header announced `update cdkd state for <stack>` over a
    // body that is nothing but `SKIPPED` lines — the plan promising the write
    // the shared predicate had just refused. The resources stay LISTED, because
    // each line's refusal reason is the actionable half.
    mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack', region: 'us-east-1' }]);
    mockGetState.mockResolvedValueOnce(makeState({ Consumer: lambdaResource() }));
    mockRegistryGetProvider.mockReturnValue({
      readCurrentState: async () => awsEnv({ SECRET_PASSWORD: 'tampered-in-the-console' }),
    });

    const { output } = await runDrift(['TestStack', '--accept', '--dry-run']);

    expect(output).toContain('no accepted values will be written to cdkd state for TestStack');
    expect(output).not.toContain('Plan (--accept): update cdkd state for TestStack');
    // ...and it does NOT claim state.json is untouched (issue #1958 review).
    // The real run over this same input takes the lock, bumps `lastModified`
    // and rewrites the bag; the first cut said `NOTHING will be written`, which
    // a `--dry-run` reader takes to mean the file is not touched at all.
    expect(output).toContain('the run still writes the positioned re-redaction');
    expect(output).not.toContain('NOTHING will be written');
    // The body is still there, with its reason.
    expect(output).toContain('Environment.Variables.SECRET_PASSWORD: SKIPPED');
    expect(mockSaveState).not.toHaveBeenCalled();
  });

  it('the --accept PLAN and the real run say the SAME thing about the write (issue #1958 review)', async () => {
    // The two messages are written twenty-four hundred lines apart and are the
    // only two statements cdkd makes about what an all-refused `--accept` does.
    // They drifted apart once already — the plan said `NOTHING will be written`
    // while the run said `this write carried only the positioned re-redaction`
    // — so both are pinned here, over ONE input, in one test that fails if
    // either side is reworded on its own.
    const provider = {
      readCurrentState: async (): Promise<Record<string, unknown>> =>
        awsEnv({ SECRET_PASSWORD: 'tampered-in-the-console' }),
    };

    mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack', region: 'us-east-1' }]);
    mockGetState.mockResolvedValueOnce(makeState({ Consumer: lambdaResource() }));
    mockRegistryGetProvider.mockReturnValue(provider);
    const { output: planned } = await runDrift(['TestStack', '--accept', '--dry-run']);

    mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack', region: 'us-east-1' }]);
    mockGetState.mockResolvedValueOnce(makeState({ Consumer: lambdaResource() }));
    mockRegistryGetProvider.mockReturnValue(provider);
    await runDrift(['TestStack', '--accept', '--yes']);
    const info = infoSpy.mock.calls.map((c) => String(c[0])).join('\n');

    // The run DID write, which is the fact the plan has to agree with.
    expect(mockSaveState).toHaveBeenCalledTimes(1);
    expect(info).toContain('positioned re-redaction');
    expect(planned).toContain('positioned re-redaction');
    // ...and the PLAN does not claim the file is left alone. Asserted on the
    // plan only: that wording never existed on the run's summary, so the same
    // line over `info` cannot fail and pins nothing (issue #1958 review). What
    // the summary owes is its own claim, which is the count.
    expect(planned).not.toContain('NOTHING will be written');
    expect(info).toContain('0 resource(s) accepted');
  });

  it('POSITIVE CONTROL: the --accept PLAN header still promises the update when a line will be written', async () => {
    mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack', region: 'us-east-1' }]);
    mockGetState.mockResolvedValueOnce(makeState({ Consumer: lambdaResource() }));
    mockRegistryGetProvider.mockReturnValue({
      readCurrentState: async () => awsEnv({ SECRET_PASSWORD: SECRET_PLAINTEXT, PLAIN: 'edited' }),
    });

    const { output } = await runDrift(['TestStack', '--accept', '--dry-run']);

    expect(output).toContain('Plan (--accept): update cdkd state for TestStack');
    expect(output).not.toContain('no accepted values will be written');
  });

  it('--accept --dry-run prints the SAME refusal the real run will make', async () => {
    // A plan that promises a write the run refuses is worse than either
    // behaviour on its own, so both ask one predicate.
    mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack', region: 'us-east-1' }]);
    mockGetState.mockResolvedValueOnce(makeState({ Consumer: lambdaResource() }));
    mockRegistryGetProvider.mockReturnValue({
      readCurrentState: async () => awsEnv({ SECRET_PASSWORD: 'tampered-in-the-console' }),
    });

    const { output } = await runDrift(['TestStack', '--accept', '--dry-run']);

    expect(output).toContain('Environment.Variables.SECRET_PASSWORD: SKIPPED');
    expect(output).not.toContain('tampered-in-the-console');
    expect(mockSaveState).not.toHaveBeenCalled();
  });

  it('the --revert PLAN masks an AWS-authored key that carries a secret', async () => {
    // `findRevertUnbaselinedAwsKeys` builds its path names straight from
    // `awsProperties`, the one bag on this path deliberately left unredacted —
    // so the secret-as-object-key case leaks through the plan rather than
    // through the diff lines.
    mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack', region: 'us-east-1' }]);
    mockGetState.mockResolvedValueOnce(
      makeState({
        Consumer: {
          physicalId: 'fn',
          resourceType: LAMBDA_TYPE,
          // No observedProperties: that is what puts `--revert` on the
          // raw-TEMPLATE baseline and makes the plan print the unbaselined-key
          // block at all (issue #1626).
          properties: { Environment: { Variables: { SECRET_PASSWORD: SECRET_EXPR } } },
        },
      })
    );
    mockRegistryGetProvider.mockReturnValue({
      readCurrentState: async () => ({
        Environment: { Variables: { SECRET_PASSWORD: 'tampered', [SECRET_PLAINTEXT]: 'v' } },
      }),
      update: vi.fn().mockResolvedValue({ physicalId: 'fn' }),
    });

    const { output } = await runDrift(['TestStack', '--revert', '--dry-run']);

    expect(output).not.toContain(SECRET_PLAINTEXT);
    // BOTH polarities, like its preserved-tag sibling (issue #1958). The
    // `not.toContain` alone is satisfied by a plan that never printed the
    // unbaselined block at all — the masking would then be untested and the
    // assertion would pass over its removal. This pins that the block DID print
    // and that the secret-shaped key reached it as a mask.
    expect(output).toContain('has no observed-capture baseline');
    // PATH-SHAPED, not the bare mask (issue #1958 review). The drift line above
    // prints `Environment.Variables.SECRET_PASSWORD: *** -> ***` whatever this
    // block does, so `toContain(SECRET_MASK)` is satisfied either way and pins
    // nothing — the very anti-pattern this lane exists to remove. Only the
    // unbaselined-key list can emit a mask in the KEY position of a path.
    expect(output).toContain(`Environment.Variables.${SECRET_MASK}`);
  });

  it('--accept does not descend arrays positionally when redacting the persisted bag', async () => {
    // `STATE_SOURCED_READBACK_RULES` turns array descent OFF because the bag is
    // an AWS readback and AWS does not preserve list order. With it ON, these
    // two REVERSED lists line up index-for-index and each element is persisted
    // holding the OTHER reference's expression — the #1904 wrong-reference
    // class, arriving through the accept write.
    mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack', region: 'us-east-1' }]);
    mockGetState.mockResolvedValueOnce(
      makeState({
        Consumer: {
          physicalId: 'fn',
          resourceType: LAMBDA_TYPE,
          properties: {
            Tags: [{ Value: SECRET_EXPR }, { Value: OTHER_EXPR }],
            Timeout: 3,
          },
          // Pre-fix shape (plaintext), and in the OPPOSITE order.
          observedProperties: {
            Tags: [{ Value: OTHER_PLAINTEXT }, { Value: SECRET_PLAINTEXT }],
            Timeout: 3,
          },
        },
      })
    );
    mockRegistryGetProvider.mockReturnValue({
      readCurrentState: async () => ({
        Tags: [{ Value: OTHER_PLAINTEXT }, { Value: SECRET_PLAINTEXT }],
        Timeout: 10,
      }),
    });

    await runDrift(['TestStack', '--accept', '--yes']);

    expect(mockSaveState).toHaveBeenCalledTimes(1);
    const saved = mockSaveState.mock.calls[0]![2];
    const observed = saved.resources['Consumer']!.observedProperties as {
      Tags: Array<{ Value: string }>;
      Timeout: number;
    };
    // Each element keeps ITS OWN expression, matched by value, not by index.
    expect(observed.Tags[0]!.Value).toBe(OTHER_EXPR);
    expect(observed.Tags[1]!.Value).toBe(SECRET_EXPR);
    // ...and the unrelated accept still happened.
    expect(observed.Timeout).toBe(10);
  });

  it('--revert positions the narrowing on a value the secrets map cannot name', async () => {
    // The provider echoes a value that is neither what cdkd sent nor anything
    // in the map — the rotated-away class on the narrowing path. Only the
    // POSITION (the resolved baseline holding the expression at that leaf) can
    // name it; a value scan persists the stale string verbatim.
    const update = vi.fn().mockResolvedValue({
      physicalId: 'fn',
      effectiveProperties: {
        Environment: { Variables: { SECRET_PASSWORD: 'stale-echo-not-in-the-map' } },
      },
    });
    mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack', region: 'us-east-1' }]);
    mockGetState.mockResolvedValueOnce(makeState({ Consumer: lambdaResource() }));
    mockRegistryGetProvider.mockReturnValue({
      readCurrentState: async () => awsEnv({ PLAIN: 'edited' }),
      update,
    });

    await runDrift(['TestStack', '--revert', '--yes']);

    expect(mockSaveState).toHaveBeenCalledTimes(1);
    const observed = mockSaveState.mock.calls[0]![2].resources['Consumer']!.observedProperties as {
      Environment: { Variables: Record<string, unknown> };
    };
    expect(observed.Environment.Variables['SECRET_PASSWORD']).toBe(SECRET_EXPR);
    expect(JSON.stringify(mockSaveState.mock.calls[0]![2])).not.toContain(
      'stale-echo-not-in-the-map'
    );
  });

  it('--revert does not descend arrays positionally when redacting the narrowing', async () => {
    // The narrowing delta descends from `buildRevertNewProperties`'s merge with
    // the AWS-CURRENT snapshot, so a top-level key that did not drift comes
    // back from AWS and may be REORDERED. `STATE_DERIVED_RULES` (what the
    // rollback executor uses on its own echo, where the whole bag really was
    // produced by resolving the source) would line these two equal-length lists
    // up index-for-index and persist each element holding the OTHER
    // reference's expression.
    const update = vi.fn().mockResolvedValue({
      physicalId: 'fn',
      // Reordered relative to the baseline, which is exactly what an AWS
      // readback is entitled to do.
      effectiveProperties: {
        Tags: [{ Value: OTHER_PLAINTEXT }, { Value: SECRET_PLAINTEXT }],
      },
    });
    mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack', region: 'us-east-1' }]);
    mockGetState.mockResolvedValueOnce(
      makeState({
        Consumer: {
          physicalId: 'fn',
          resourceType: LAMBDA_TYPE,
          properties: { Tags: [{ Value: SECRET_EXPR }, { Value: OTHER_EXPR }] },
          observedProperties: { Tags: [{ Value: SECRET_EXPR }, { Value: OTHER_EXPR }] },
        },
      })
    );
    mockRegistryGetProvider.mockReturnValue({
      readCurrentState: async () => ({ Tags: [{ Value: 'drifted-a' }, { Value: 'drifted-b' }] }),
      update,
    });

    await runDrift(['TestStack', '--revert', '--yes']);

    expect(update).toHaveBeenCalledTimes(1);
    expect(mockSaveState).toHaveBeenCalledTimes(1);
    const observed = mockSaveState.mock.calls[0]![2].resources['Consumer']!
      .observedProperties as { Tags: Array<{ Value: string }> };
    // Each element keeps ITS OWN expression, matched by value rather than index.
    expect(observed.Tags[0]!.Value).toBe(OTHER_EXPR);
    expect(observed.Tags[1]!.Value).toBe(SECRET_EXPR);
  });

  it('masks the AWS error text of an update-not-supported revert', async () => {
    const err = new ResourceUpdateNotSupportedError(
      LAMBDA_TYPE,
      'Consumer',
      `the current value '${SECRET_PLAINTEXT}' is immutable`
    );
    const update = vi.fn().mockRejectedValue(err);
    mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack', region: 'us-east-1' }]);
    mockGetState.mockResolvedValueOnce(makeState({ Consumer: lambdaResource() }));
    mockRegistryGetProvider.mockReturnValue({
      readCurrentState: async () => awsEnv({ PLAIN: 'edited' }),
      update,
    });

    await runDrift(['TestStack', '--revert', '--yes']);

    const warned = warnSpy.mock.calls.map((c) => String(c[0])).join('\n');
    expect(warned).toContain('could not revert');
    expect(warned).not.toContain(SECRET_PLAINTEXT);
    // go-to-k/cdkd#7362: a refusal that is not the revert's own goes to the
    // debug log (its remedy is a deploy-path one); it is masked there too.
    const debugged = debugSpy.mock.calls.map((c) => String(c[0])).join('\n');
    expect(debugged).toContain('is immutable');
    expect(debugged).not.toContain(SECRET_PLAINTEXT);
    expect(debugged).toContain(SECRET_MASK);
  });

  it('does not mark a PUBLIC reference secret-bearing on a sub-threshold substring match', async () => {
    // `carriesRecordedSecret`'s substring branch applies the same 4-character
    // needle floor `redactSecretsForState` uses when it builds needles, and
    // this is what the floor buys. A secret resolving to `ok` is recorded
    // first; the PUBLIC ssm reference beside it then resolves to a value that
    // merely CONTAINS those two characters. Without the floor that public path
    // is marked secret-bearing, so its real value is masked out of the report
    // and `--accept` refuses it — for a plaintext `redactSecretsForState` would
    // not have substituted anyway, since its own needle builder skips it.
    mockSecretsManagerSend.mockImplementation(async () => ({
      SecretString: JSON.stringify({ password: 'ok' }),
    }));
    mockSsmSend.mockImplementation(async () => ({
      Parameter: { Value: 'looks ok here', Type: 'String' },
    }));
    mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack', region: 'us-east-1' }]);
    mockGetState.mockResolvedValueOnce(
      makeState({
        Consumer: {
          physicalId: 'fn',
          resourceType: LAMBDA_TYPE,
          // TINY first: the secret must be in the map before the public
          // reference resolves, or there is nothing for it to collide with.
          properties: {
            Environment: { Variables: { TINY: SECRET_EXPR, PUB: PUBLIC_SSM_EXPR } },
          },
          observedProperties: {
            Environment: { Variables: { TINY: SECRET_EXPR, PUB: PUBLIC_SSM_EXPR } },
          },
        },
      })
    );
    mockRegistryGetProvider.mockReturnValue({
      readCurrentState: async () => ({
        Environment: { Variables: { TINY: 'ok', PUB: 'looks ok here EDITED' } },
      }),
    });

    const { output } = await runDrift(['TestStack']);

    expect(output).toContain('looks ok here EDITED');
    expect(output).not.toContain(SECRET_MASK);
  });

  it('--revert completes its secrets map from `properties`, not only from the baseline', async () => {
    // The narrowing echo carries a secret the OBSERVED baseline never captured,
    // so the position source (that same baseline) has no leaf to copy and the
    // redaction falls to the value scan — which only knows the plaintext
    // because `properties` were resolved into the map as well.
    const update = vi.fn().mockResolvedValue({
      physicalId: 'fn',
      effectiveProperties: {
        Environment: { Variables: { PLAIN: 'ok', SECRET_PASSWORD: SECRET_PLAINTEXT } },
      },
    });
    mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack', region: 'us-east-1' }]);
    mockGetState.mockResolvedValueOnce(
      makeState({
        Consumer: {
          physicalId: 'fn',
          resourceType: LAMBDA_TYPE,
          properties: {
            Environment: { Variables: { SECRET_PASSWORD: SECRET_EXPR, PLAIN: 'ok' } },
          },
          observedProperties: { Environment: { Variables: { PLAIN: 'ok' } } },
          },
      })
    );
    mockRegistryGetProvider.mockReturnValue({
      readCurrentState: async () => ({ Environment: { Variables: { PLAIN: 'edited' } } }),
      update,
    });

    await runDrift(['TestStack', '--revert', '--yes']);

    expect(update).toHaveBeenCalledTimes(1);
    expect(mockSaveState).toHaveBeenCalledTimes(1);
    const saved = mockSaveState.mock.calls[0]![2];
    expect(JSON.stringify(saved)).not.toContain(SECRET_PLAINTEXT);
    const observed = saved.resources['Consumer']!.observedProperties as {
      Environment: { Variables: Record<string, unknown> };
    };
    expect(observed.Environment.Variables['SECRET_PASSWORD']).toBe(SECRET_EXPR);
  });

  it('does not report — or ERASE — a write-only credential AWS never returns', async () => {
    // A record with no `observedProperties` (pre-v3 state, or an import whose
    // observed capture was swallowed) whose `properties` hold a templated
    // credential. RDS / DocDB / Neptune / ElastiCache / Cognito declare no
    // `getDriftUnknownPaths`, so nothing suppresses the path — and no readback
    // returns a write-only password, so `awsValue` is absent.
    //
    // Before the fix this was three bugs at once, all introduced by resolving
    // the baseline: `calculateResourceDrift`'s `{{resolve:` skip stopped firing
    // (the state side is no longer a token), so drift was reported forever;
    // `--accept` wrote `undefined`, which `setAtPath` turns into a DELETED key,
    // erasing the reference from `properties`; and `--revert` re-pushed the
    // credential on every run.
    mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack', region: 'us-east-1' }]);
    mockGetState.mockResolvedValueOnce(
      makeState({
        Db: {
          physicalId: 'db-1',
          resourceType: 'AWS::RDS::DBInstance',
          properties: { DBInstanceClass: 'db.t3.micro', MasterUserPassword: SECRET_EXPR },
        },
      })
    );
    mockRegistryGetProvider.mockReturnValue({
      // The readback simply has no MasterUserPassword.
      readCurrentState: async () => ({ DBInstanceClass: 'db.t3.micro' }),
    });

    const { output, error } = await runDrift(['TestStack']);

    expect(error).toBeUndefined();
    expect(output).toContain('no drift detected');
    expect(output).not.toContain('MasterUserPassword');
    expect(exitSpy).not.toHaveBeenCalled();
  });

  it('reports the same write-only credential as CLEAN in --json', async () => {
    // The `--json` side of the clean arm. The human report pins it above, but
    // the machine payload is what CI gates on, and deciding clean/drifted on
    // the RAW change list produced `drifted: [{changes: []}]` there — a
    // consumer counting drifted entries would gate on a resource with nothing
    // wrong with it.
    mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack', region: 'us-east-1' }]);
    mockGetState.mockResolvedValueOnce(
      makeState({
        Db: {
          physicalId: 'db-1',
          resourceType: 'AWS::RDS::DBInstance',
          properties: { DBInstanceClass: 'db.t3.micro', MasterUserPassword: SECRET_EXPR },
        },
      })
    );
    mockRegistryGetProvider.mockReturnValue({
      readCurrentState: async () => ({ DBInstanceClass: 'db.t3.micro' }),
    });

    const { output } = await runDrift(['TestStack', '--json']);

    const payload = JSON.parse(output) as Array<{
      drifted: unknown[];
      clean: Array<{ logicalId: string }>;
    }>;
    expect(payload[0]!.drifted).toEqual([]);
    expect(payload[0]!.clean.map((c) => c.logicalId)).toContain('Db');
    expect(exitSpy).not.toHaveBeenCalled();
  });

  it('REPORTS a whole subtree vanishing from AWS, rather than dropping it as unreadable', async () => {
    // `isSecretBearingPath` matches ANCESTORS on purpose, so the drop had to be
    // narrowed to an EXACT leaf: the console's "remove all environment
    // variables" makes the readback return no `Environment` at all, and that is
    // exactly the drift a user wants to see. Pre-#1914 it WAS reported, because
    // the `{{resolve:` skip only ever covered leaf strings — so "restores the
    // pre-PR behaviour" is only true at leaf granularity.
    mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack', region: 'us-east-1' }]);
    mockGetState.mockResolvedValueOnce(makeState({ Consumer: lambdaResource() }));
    mockRegistryGetProvider.mockReturnValue({
      readCurrentState: async () => ({ FunctionName: 'fn' }),
    });

    const { output } = await runDrift(['TestStack']);

    expect(exitSpy).toHaveBeenCalledWith(1);
    expect(output).toContain('Environment');
    expect(output).not.toContain(SECRET_PLAINTEXT);
  });

  it('--accept REFUSES a vanished subtree rather than deleting the reference with it', async () => {
    // Reported, but not acceptable: `setAtPath(bag, path, undefined)` deletes
    // the key, which at or above a secret position erases the
    // `{{resolve:...}}` reference out of `properties`. That is blocker 1's
    // erasure arriving through the ancestor path instead of the leaf.
    mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack', region: 'us-east-1' }]);
    mockGetState.mockResolvedValueOnce(makeState({ Consumer: lambdaResource() }));
    mockRegistryGetProvider.mockReturnValue({
      readCurrentState: async () => ({ FunctionName: 'fn' }),
    });

    await runDrift(['TestStack', '--accept', '--yes']);

    expect(mockSaveState).toHaveBeenCalledTimes(1);
    const observed = mockSaveState.mock.calls[0]![2].resources['Consumer']!
      .observedProperties as { Environment: { Variables: Record<string, unknown> } };
    expect(observed.Environment.Variables['SECRET_PASSWORD']).toBe(SECRET_EXPR);
    expect(
      warnSpy.mock.calls.some(
        (c) => typeof c[0] === 'string' && c[0].includes('accepting an absence DELETES')
      )
    ).toBe(true);
  });

  it('--accept does not erase a write-only credential reference from state', async () => {
    // The write half of the same shape: an UNRELATED key drifts, so `--accept`
    // runs and rewrites the whole bag. The reference must survive it.
    mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack', region: 'us-east-1' }]);
    mockGetState.mockResolvedValueOnce(
      makeState({
        Db: {
          physicalId: 'db-1',
          resourceType: 'AWS::RDS::DBInstance',
          properties: { DBInstanceClass: 'db.t3.micro', MasterUserPassword: SECRET_EXPR },
        },
      })
    );
    mockRegistryGetProvider.mockReturnValue({
      readCurrentState: async () => ({ DBInstanceClass: 'db.t3.small' }),
    });

    await runDrift(['TestStack', '--accept', '--yes']);

    expect(mockSaveState).toHaveBeenCalledTimes(1);
    const saved = mockSaveState.mock.calls[0]![2];
    // go-to-k/cdkd#6125: the accepted bag is a baseline captured from the
    // readback, never `properties`, which keep the reference as they were. A
    // write-only key the readback cannot return is absent from that capture,
    // as from every observed capture.
    const observed = saved.resources['Db']!.observedProperties!;
    expect(observed).toEqual({ DBInstanceClass: 'db.t3.small' });
    expect(saved.resources['Db']!.properties).toEqual({
      DBInstanceClass: 'db.t3.micro',
      MasterUserPassword: SECRET_EXPR,
    });
    expect(JSON.stringify(saved)).not.toContain(SECRET_PLAINTEXT);
  });

  it('--revert masks a resolved ssm-secure value out of an ARRAY-nested narrowing delta (issue #2482)', async () => {
    // Until issue #2482 this shape reached the payload through
    // `preserveLiveValuesAtUnresolvedTokens`, which pinned the LIVE plaintext
    // over a surviving `ssm-secure` token and had to REGISTER it, because
    // nothing had been recorded and the narrowing delta's `descendArrays:
    // false` rules cannot position an array-nested leaf. The token now
    // RESOLVES, so the pair is recorded the ordinary way and the value scan is
    // what keeps the plaintext out of `state.json`. ECS
    // `ContainerDefinitions[].Environment[]` is the shape.
    const update = vi.fn().mockResolvedValue({
      physicalId: 'td',
      effectiveProperties: {
        // A NARROWING: the provider dropped `Name` while echoing the rest, so
        // this subtree differs from what was sent and therefore lands in the
        // #1644 delta — with the resolved plaintext still in it. Echoing the
        // sent bag verbatim would make the whole case vacuous, since
        // `collectNarrowedTopLevelKeys` only reports keys that CHANGED.
        ContainerDefinitions: [{ Environment: [{ Name: 'DB', Value: SECURE_PLAINTEXT }] }],
        Cpu: '512',
      },
    });
    mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack', region: 'us-east-1' }]);
    mockGetState.mockResolvedValueOnce(
      makeState({
        Task: {
          physicalId: 'td',
          resourceType: 'AWS::ECS::TaskDefinition',
          properties: {
            ContainerDefinitions: [
              { Name: 'app', Environment: [{ Name: 'DB', Value: SSM_SECURE_EXPR }] },
            ],
            Cpu: '256',
          },
          observedProperties: {
            ContainerDefinitions: [
              { Name: 'app', Environment: [{ Name: 'DB', Value: SSM_SECURE_EXPR }] },
            ],
            Cpu: '256',
          },
        },
      })
    );
    mockRegistryGetProvider.mockReturnValue({
      readCurrentState: async () => ({
        ContainerDefinitions: [
          { Name: 'app', Environment: [{ Name: 'DB', Value: SECURE_PLAINTEXT }] },
        ],
        Cpu: '1024',
      }),
      update,
    });

    await runDrift(['TestStack', '--revert', '--yes']);

    expect(update).toHaveBeenCalledTimes(1);
    // The payload really does carry the decrypted value — otherwise the
    // masking this test is about would have nothing to mask.
    const sent = update.mock.calls[0]![3] as {
      ContainerDefinitions: Array<{ Environment: Array<{ Value: string }> }>;
    };
    expect(sent.ContainerDefinitions[0]!.Environment[0]!.Value).toBe(SECURE_PLAINTEXT);
    expect(mockSaveState).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(mockSaveState.mock.calls[0]![2])).not.toContain(SECURE_PLAINTEXT);
  });

  it('--revert does not register a MIXED leaf, whose send string carries resolved plaintext', async () => {
    // The send leaf at a mixed position is already PARTIALLY resolved — the
    // secretsmanager half became its plaintext before the look-alike half was
    // left standing. Registering the whole leaf as the replacement expression
    // would substitute THAT into state: the GHSA class, through the mechanism
    // that exists to prevent it.
    const mixed = UNSUPPORTED_EXPR + ':' + SECRET_EXPR;
    const liveDsn = LIVE_AT_UNSUPPORTED + ':' + SECRET_PLAINTEXT;
    const update = vi.fn().mockResolvedValue({
      physicalId: 'fn',
      effectiveProperties: { Env: { DSN: liveDsn, LEVEL: 'x' } },
    });
    mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack', region: 'us-east-1' }]);
    mockGetState.mockResolvedValueOnce(
      makeState({
        Consumer: {
          physicalId: 'fn',
          resourceType: LAMBDA_TYPE,
          properties: { Env: { DSN: mixed, LEVEL: 'info' } },
          observedProperties: { Env: { DSN: mixed, LEVEL: 'info' } },
        },
      })
    );
    mockRegistryGetProvider.mockReturnValue({
      readCurrentState: async () => ({ Env: { DSN: liveDsn, LEVEL: 'debug' } }),
      update,
    });

    await runDrift(['TestStack', '--revert', '--yes']);

    expect(mockSaveState).toHaveBeenCalledTimes(1);
    const saved = JSON.stringify(mockSaveState.mock.calls[0]![2]);
    // The secretsmanager half must not land in state. Registering the send leaf
    // whole would put it there verbatim, because that leaf IS the substitution
    // `redactSecretsForState` writes in.
    expect(saved).not.toContain(SECRET_PLAINTEXT);
    // Since issue #2102 the PAYLOAD keeps AWS's value there: its resolved half
    // equals what cdkd resolved, so the live string differs from the send leaf
    // only at the look-alike token's span (ordinary data).
    expect(update).toHaveBeenCalledTimes(1);
    const sent = update.mock.calls[0]![3] as { Env: Record<string, unknown> };
    expect(sent.Env['DSN']).toBe(liveDsn);
  });

  it('--revert resolves the ssm-secure half of a MIXED leaf into the payload and masks it in the logs (issue #2482)', async () => {
    // Until issue #2482 the `ssm-secure` half SURVIVED here, and this case
    // asserted that its live plaintext reached neither the payload nor the
    // logs. The spelling now resolves like `ssm`, so the payload MUST carry the
    // decrypted value — that is the revert — while the logs still must not.
    const update = vi
      .fn()
      .mockRejectedValue(new Error('ValidationException: rejected the DSN value'));
    const mixed2 = SSM_SECURE_EXPR + ':' + SECRET_EXPR;
    mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack', region: 'us-east-1' }]);
    mockGetState.mockResolvedValueOnce(
      makeState({
        Consumer: {
          physicalId: 'fn',
          resourceType: LAMBDA_TYPE,
          properties: { Env: { DSN: mixed2, LEVEL: 'info' } },
          observedProperties: { Env: { DSN: mixed2, LEVEL: 'info' } },
        },
      })
    );
    mockRegistryGetProvider.mockReturnValue({
      readCurrentState: async () => ({
        Env: { DSN: ROTATED_SECURE_PLAINTEXT + ':' + SECRET_PLAINTEXT, LEVEL: 'debug' },
      }),
      update,
    });

    const { output } = await runDrift(['TestStack', '--revert', '--yes']);

    expect(update).toHaveBeenCalledTimes(1);
    const sent = update.mock.calls[0]![3] as { Env: Record<string, unknown> };
    expect(sent.Env['DSN']).toBe(SECURE_PLAINTEXT + ':' + SECRET_PLAINTEXT);
    // Nothing survived: the token is not reported as unresolvable.
    const warned = warnSpy.mock.calls.map((c) => String(c[0])).join('\n');
    expect(warned).not.toContain('cannot resolve');
    // ...and neither half reaches the report, the revert log or the AWS error.
    const reported = errorSpy.mock.calls.map((c) => String(c[0])).join('\n');
    for (const text of [output, warned, reported]) {
      expect(text).not.toContain(SECURE_PLAINTEXT);
      expect(text).not.toContain(SECRET_PLAINTEXT);
      expect(text).not.toContain(ROTATED_SECURE_PLAINTEXT);
    }
  });

  it('--revert does not make a NEEDLE out of a short live value', async () => {
    // `redactSecretsForState`'s whole-value branch matches at any length, so a
    // sub-floor live value registered here rewrites every unrelated delta leaf
    // equal to it into this token — the #1904 wrong-reference corruption, after
    // which the next deploy ships the literal token to AWS.
    const update = vi.fn().mockResolvedValue({
      physicalId: 'fn',
      effectiveProperties: { Env: { DB: 'ok', LEVEL: 'ok' } },
    });
    mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack', region: 'us-east-1' }]);
    mockGetState.mockResolvedValueOnce(
      makeState({
        Consumer: {
          physicalId: 'fn',
          resourceType: LAMBDA_TYPE,
          properties: { Env: { DB: UNSUPPORTED_EXPR, LEVEL: 'info' } },
          observedProperties: { Env: { DB: UNSUPPORTED_EXPR, LEVEL: 'info' } },
        },
      })
    );
    mockRegistryGetProvider.mockReturnValue({
      // The live value at the token position is 2 characters, and an unrelated
      // sibling happens to equal it.
      readCurrentState: async () => ({ Env: { DB: 'ok', LEVEL: 'debug' } }),
      update,
    });

    await runDrift(['TestStack', '--revert', '--yes']);

    expect(mockSaveState).toHaveBeenCalledTimes(1);
    const observed = mockSaveState.mock.calls[0]![2].resources['Consumer']!
      .observedProperties as { Env: Record<string, unknown> };
    // The unrelated sibling keeps its own value instead of being rewritten to
    // the token.
    expect(observed.Env['LEVEL']).toBe('ok');
  });

  it('--revert does not register a live value for a look-alike spelling', async () => {
    // A survivor is never a secret (since issue #2482 every CloudFormation
    // spelling resolves, so what survives is text that merely looks like a
    // reference); registering its live value would turn ordinary data into a
    // redaction needle.
    const ODD = '{{resolve:notaservice:/x}}';
    const update = vi.fn().mockResolvedValue({
      physicalId: 'fn',
      effectiveProperties: { Env: { DB: 'ordinary-live-value', LEVEL: 'ordinary-live-value' } },
    });
    mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack', region: 'us-east-1' }]);
    mockGetState.mockResolvedValueOnce(
      makeState({
        Consumer: {
          physicalId: 'fn',
          resourceType: LAMBDA_TYPE,
          properties: { Env: { DB: ODD, LEVEL: 'info' } },
          observedProperties: { Env: { DB: ODD, LEVEL: 'info' } },
        },
      })
    );
    mockRegistryGetProvider.mockReturnValue({
      readCurrentState: async () => ({
        Env: { DB: 'ordinary-live-value', LEVEL: 'debug' },
      }),
      update,
    });

    await runDrift(['TestStack', '--revert', '--yes']);

    expect(mockSaveState).toHaveBeenCalledTimes(1);
    const observed = mockSaveState.mock.calls[0]![2].resources['Consumer']!
      .observedProperties as { Env: Record<string, unknown> };
    expect(observed.Env['LEVEL']).toBe('ordinary-live-value');
  });

  it('--revert masks a resolved ssm-secure value out of the AWS error text (issue #2482)', async () => {
    // The error mask reads the secrets map. Until issue #2482 the payload at
    // an `ssm-secure` position carried a PINNED live plaintext the map only
    // knew about through the preservation pass's registration; the token now
    // resolves, so the pair is recorded by resolution and the mask must still
    // hold — AWS quotes the offending value back.
    const update = vi
      .fn()
      .mockRejectedValue(new Error(`ValidationException: bad value '${SECURE_PLAINTEXT}'`));
    mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack', region: 'us-east-1' }]);
    mockGetState.mockResolvedValueOnce(
      makeState({
        Task: {
          physicalId: 'td',
          resourceType: 'AWS::ECS::TaskDefinition',
          properties: { Env: { DB: SSM_SECURE_EXPR, LEVEL: 'info' } },
          observedProperties: { Env: { DB: SSM_SECURE_EXPR, LEVEL: 'info' } },
        },
      })
    );
    mockRegistryGetProvider.mockReturnValue({
      readCurrentState: async () => ({ Env: { DB: SECURE_PLAINTEXT, LEVEL: 'debug' } }),
      update,
    });

    await runDrift(['TestStack', '--revert', '--yes']);

    const reported = errorSpy.mock.calls.map((c) => String(c[0])).join('\n');
    expect(reported).toContain('AWS update failed');
    expect(reported).not.toContain(SECURE_PLAINTEXT);
    expect(reported).toContain(SECRET_MASK);
  });

  it('does not treat an arbitrary unsupported spelling as a secret', async () => {
    // No survivor is a secret by definition — since issue #2482 every
    // CloudFormation spelling resolves or throws. Text that merely LOOKS like
    // a reference must keep its real values, or the path is masked, refused by
    // `--accept`, pinned by the revert, and permanently stuck with no remedy.
    const ODD = '{{resolve:notaservice:/x}}';
    mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack', region: 'us-east-1' }]);
    mockGetState.mockResolvedValueOnce(
      makeState({
        Consumer: {
          physicalId: 'fn',
          resourceType: LAMBDA_TYPE,
          properties: { Tags: [{ Key: 'k', Value: ODD }] },
          observedProperties: { Tags: [{ Key: 'k', Value: ODD }] },
        },
      })
    );
    mockRegistryGetProvider.mockReturnValue({
      readCurrentState: async () => ({ Tags: [{ Key: 'k', Value: 'plain-edit' }] }),
    });

    const { output } = await runDrift(['TestStack']);

    expect(output).toContain('plain-edit');
    expect(output).not.toContain(SECRET_MASK);
  });

  it('withholds the revert plan key lists when ONE reference of several was unresolvable', async () => {
    // `o.secrets.size === 0` is the wrong question: this resource has a
    // resolvable secretsmanager reference (non-empty map) AND a look-alike
    // survivor, so the map exists but cannot answer for the survivor's
    // position.
    mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack', region: 'us-east-1' }]);
    mockGetState.mockResolvedValueOnce(
      makeState({
        Consumer: {
          physicalId: 'fn',
          resourceType: LAMBDA_TYPE,
          properties: {
            Secret: SECRET_EXPR,
            Secure: UNSUPPORTED_EXPR,
            Tags: [{ Key: 'a', Value: 'x' }],
          },
        },
      })
    );
    mockRegistryGetProvider.mockReturnValue({
      readCurrentState: async () => ({
        Secret: SECRET_PLAINTEXT,
        Secure: LIVE_AT_UNSUPPORTED,
        Tags: [
          { Key: 'a', Value: 'drifted' },
          { Key: 'aws:cloudformation:managed', Value: 'service' },
          // An ordinary AWS-authored key the template never declared, so the
          // plan's UNBASELINED block has something to say too — its withhold is
          // a separate branch from the preserved-tag one.
          { Key: 'extra', Value: 'authored-by-aws' },
        ],
      }),
      update: vi.fn().mockResolvedValue({ physicalId: 'fn' }),
    });

    const { output } = await runDrift(['TestStack', '--revert', '--dry-run']);

    // The withheld NOTE replaces the detail list. (The drift diff line above it
    // still prints the whole `Tags` array, which is a different surface: that
    // value is masked by `redactDriftChanges` when the map can answer, and this
    // resource's map — non-empty, but built solely from the RESOLVABLE
    // reference — has no entry for the look-alike one. That is the residual
    // named in the code, not something the plan's withhold claims to fix.)
    // A UNIQUE anchor, not the bare word (issue #1958). Both withhold notes say
    // `withheld`, so `toContain('withheld')` alone is satisfied by the
    // unbaselined block below even if the tag-list block is skipped entirely —
    // which is exactly the silent skip the code comment beside it says the
    // note exists to prevent.
    expect(output).toContain('AWS-authored tag(s) will be preserved');
    expect(output).toContain('withheld');
    expect(output).not.toContain('reverting this tag list KEEPS');
    // The unbaselined block withholds too, rather than being skipped silently:
    // its note replaces the normal detail header and the path list under it.
    // (The drift diff line above still prints the whole `Tags` array — the same
    // separate, map-dependent surface noted above.)
    expect(output).toContain('will be left untouched');
    expect(output).not.toContain('has no observed-capture baseline');
  });

  it('resolves a CFn-migrated ssm-secure record and compares it CLEAN when AWS holds the same value (issue #2482)', async () => {
    // The shape that used to be the round-3 blocker: CloudFormation resolved
    // `ssm-secure` SERVER-side, so a record adopted by `cdkd import
    // --migrate-from-cloudformation` holds the literal token in state while
    // AWS holds the plaintext — and cdkd resolved the token for nobody, so the
    // position was a survivor masked by SPELLING. The token now decrypts
    // through `GetParameter`, so the two sides simply agree.
    mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack', region: 'us-east-1' }]);
    mockGetState.mockResolvedValueOnce(
      makeState({
        Task: {
          physicalId: 'td',
          resourceType: 'AWS::ECS::TaskDefinition',
          properties: { Secrets: [{ Name: 'DB', ValueFrom: SSM_SECURE_EXPR }] },
          observedProperties: { Secrets: [{ Name: 'DB', ValueFrom: SSM_SECURE_EXPR }] },
        },
      })
    );
    mockRegistryGetProvider.mockReturnValue({
      readCurrentState: async () => ({ Secrets: [{ Name: 'DB', ValueFrom: SECURE_PLAINTEXT }] }),
    });

    const { output } = await runDrift(['TestStack', '--json']);

    // Decrypted, by name, as-is.
    expect(mockSsmSend).toHaveBeenCalled();
    expect(mockSsmSend.mock.calls[0]![0]).toMatchObject({
      input: { Name: '/cdkd/test/secure', WithDecryption: true },
    });
    const warned = warnSpy.mock.calls.map((c) => String(c[0])).join('\n');
    expect(warned).not.toContain('cannot resolve');
    expect(warned).not.toContain('Unsupported dynamic reference');
    expect(output).not.toContain(SECURE_PLAINTEXT);
    const payload = JSON.parse(output) as Array<{
      drifted: unknown[];
      clean: Array<{ logicalId: string }>;
      notCompared: unknown[];
    }>;
    expect(payload[0]!.drifted).toEqual([]);
    expect(payload[0]!.notCompared).toEqual([]);
    expect(payload[0]!.clean.map((c) => c.logicalId)).toEqual(['Task']);
  });

  it('REFUSES an ssm-secure reference to a String parameter: the resource is `refused`, exit 2 (issue #2482)', async () => {
    // The resolver's refusal is a throw, and drift's secret-resolution catch
    // degrades it to the `refused` cause — the clearable, exit-code-driving
    // one — rather than letting a public value stand in for a secret.
    const PUBLIC_UNDER_SECURE = '{{resolve:ssm-secure:/cdkd/test/public}}';
    mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack', region: 'us-east-1' }]);
    mockGetState.mockResolvedValueOnce(
      makeState({
        Consumer: {
          physicalId: 'fn',
          resourceType: LAMBDA_TYPE,
          properties: { Env: { DB: PUBLIC_UNDER_SECURE, LEVEL: 'info' } },
          observedProperties: { Env: { DB: PUBLIC_UNDER_SECURE, LEVEL: 'info' } },
        },
      })
    );
    mockRegistryGetProvider.mockReturnValue({
      readCurrentState: async () => ({ Env: { DB: PUBLIC_SSM_VALUE, LEVEL: 'info' } }),
    });

    const { output } = await runDrift(['TestStack', '--json']);

    const payload = JSON.parse(output) as Array<{
      drifted: unknown[];
      notCompared: Array<{ logicalId: string; cause: string }>;
    }>;
    expect(payload[0]!.drifted).toEqual([]);
    expect(payload[0]!.notCompared).toEqual([
      expect.objectContaining({ logicalId: 'Consumer', cause: 'refused' }),
    ]);
    expect(exitSpy).toHaveBeenCalledWith(2);
    const warned = warnSpy.mock.calls.map((c) => String(c[0])).join('\n');
    // Reported as a REFUSAL, not as "could not resolve" — the latter sends the
    // reader hunting for an IAM problem that does not exist.
    expect(warned).toContain('refused to resolve a dynamic reference');
    expect(warned).not.toContain('could not resolve the dynamic reference');
    expect(warned).toContain('ssm-secure spelling is defined for SecureString parameters only');
    expect(warned).not.toContain(PUBLIC_SSM_VALUE);
  });

  it('reports a persisted `{{resolve:<plaintext>}}` as an unresolved token, masked, even when the pass already recorded that plaintext (issue #2743)', async () => {
    // A release before the #2743 refusal persisted the token an `Fn::Sub`
    // assembled around a resolved secret. `DB` resolves the same secret FIRST,
    // so this pass holds the needle when it reaches `LEAK` -- the situation in
    // which the TEMPLATE route refuses. Persisted text must not: AWS already
    // holds it, and a refusal would take the whole resource out of the
    // comparison (and exit 2) over a token today's contract reports per leaf.
    const leaked = `{{resolve:${SECRET_PLAINTEXT}}}`;
    mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack', region: 'us-east-1' }]);
    mockGetState.mockResolvedValueOnce(
      makeState({
        Consumer: {
          physicalId: 'fn',
          resourceType: LAMBDA_TYPE,
          properties: { Env: { DB: SECRET_EXPR, LEAK: leaked } },
          observedProperties: { Env: { DB: SECRET_EXPR, LEAK: leaked } },
        },
      })
    );
    mockRegistryGetProvider.mockReturnValue({
      readCurrentState: async () => ({ Env: { DB: SECRET_PLAINTEXT, LEAK: leaked } }),
    });

    const { output } = await runDrift(['TestStack', '--json']);

    const payload = JSON.parse(output) as Array<{
      drifted: unknown[];
      notCompared: Array<{ logicalId: string; cause: string }>;
    }>;
    expect(payload[0]!.drifted).toEqual([]);
    expect(payload[0]!.notCompared).toEqual([
      expect.objectContaining({ logicalId: 'Consumer', cause: 'unresolvedToken' }),
    ]);
    const said = [warnSpy, errorSpy]
      .flatMap((spy) => spy.mock.calls.map((c) => String(c[0])))
      .concat(output)
      .join('\n');
    expect(said).not.toContain('Refusing to resolve');
    expect(said).toContain('cdkd cannot resolve {{resolve:***}}');
    expect(said).not.toContain(SECRET_PLAINTEXT);
  });

  it('a record scrubbed BEFORE the corrected template is deployed is not compared at that leaf, and the live plaintext is never displayed (issue #2743)', async () => {
    // State holds the healed text, AWS still holds `{{resolve:<plaintext>}}`.
    // The healed text is an unresolvable token, so the leaf is reported as an
    // unresolved token rather than compared: no phantom drift row, nothing for
    // `--accept` to write, and the AWS side is never printed. Measured, because
    // docs/troubleshooting.md states the consequence of this ordering.
    const healed = `{{resolve:${SECRET_EXPR}}}`;
    const live = `{{resolve:${SECRET_PLAINTEXT}}}`;
    for (const shape of ['whole', 'embedded'] as const) {
      const st = shape === 'whole' ? healed : `x-${healed}-y`;
      const aws = shape === 'whole' ? live : `x-${live}-y`;
      mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack', region: 'us-east-1' }]);
      mockGetState.mockResolvedValueOnce(
        makeState({
          Consumer: {
            physicalId: 'fn',
            resourceType: LAMBDA_TYPE,
            properties: { Env: { LEAK: st, LEVEL: 'info' } },
            observedProperties: { Env: { LEAK: st, LEVEL: 'info' } },
          },
        })
      );
      mockRegistryGetProvider.mockReturnValue({
        readCurrentState: async () => ({ Env: { LEAK: aws, LEVEL: 'info' } }),
      });
      const { output } = await runDrift(['TestStack', '--json']);
      const payload = JSON.parse(output) as Array<{
        drifted: unknown[];
        notCompared: Array<{ cause: string }>;
      }>;
      expect(payload[0]!.drifted, shape).toEqual([]);
      expect(payload[0]!.notCompared.map((n) => n.cause), shape).toEqual(['unresolvedToken']);
      expect(output, shape).not.toContain(SECRET_PLAINTEXT);
    }
    const said = [warnSpy, errorSpy].flatMap((spy) => spy.mock.calls.map((c) => String(c[0])));
    expect(said.join('\n')).not.toContain(SECRET_PLAINTEXT);
  });

  it('MASKS a rotated value at an ssm-secure position (issue #2482)', async () => {
    // The other half of the same record: AWS no longer holds what the parameter
    // decrypts to, so the array drifts — and the position is secret-bearing by
    // the ordinary recorded-pair route now, not by spelling. `diffAt` never
    // descends arrays, so the whole array lands as `awsValue`.
    mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack', region: 'us-east-1' }]);
    mockGetState.mockResolvedValueOnce(
      makeState({
        Task: {
          physicalId: 'td',
          resourceType: 'AWS::ECS::TaskDefinition',
          properties: { Secrets: [{ Name: 'DB', ValueFrom: SSM_SECURE_EXPR }] },
          observedProperties: { Secrets: [{ Name: 'DB', ValueFrom: SSM_SECURE_EXPR }] },
        },
      })
    );
    mockRegistryGetProvider.mockReturnValue({
      readCurrentState: async () => ({
        Secrets: [{ Name: 'DB', ValueFrom: ROTATED_SECURE_PLAINTEXT }],
      }),
    });

    const { output } = await runDrift(['TestStack', '--json']);

    expect(output).not.toContain(SECURE_PLAINTEXT);
    expect(output).not.toContain(ROTATED_SECURE_PLAINTEXT);
    const payload = JSON.parse(output) as Array<{
      drifted: Array<{ changes: Array<{ path: string; awsValue: unknown }> }>;
    }>;
    expect(payload[0]!.drifted).toHaveLength(1);
    expect(payload[0]!.drifted[0]!.changes[0]!.path).toBe('Secrets');
    expect(payload[0]!.drifted[0]!.changes[0]!.awsValue).toBe(SECRET_MASK);
  });

  it('--revert leaves the LIVE value alone at a look-alike token', async () => {
    // A live-AWS destructive write. A revert triggered by a SIBLING key
    // overlays the whole top-level subtree, and at a position cdkd cannot
    // compare — a token nobody resolves, with something else live there (an
    // out-of-band edit, a migrated record) — it must not push the literal
    // token over that value.
    const update = vi.fn().mockResolvedValue({ physicalId: 'td' });
    mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack', region: 'us-east-1' }]);
    mockGetState.mockResolvedValueOnce(
      makeState({
        Task: {
          physicalId: 'td',
          resourceType: 'AWS::ECS::TaskDefinition',
          properties: {
            Env: { DB: UNSUPPORTED_EXPR, LEVEL: 'info' },
          },
          observedProperties: {
            Env: { DB: UNSUPPORTED_EXPR, LEVEL: 'info' },
          },
        },
      })
    );
    mockRegistryGetProvider.mockReturnValue({
      // AWS holds something else at the token's position, and a sibling key
      // drifted so the subtree is overlaid.
      readCurrentState: async () => ({ Env: { DB: LIVE_AT_UNSUPPORTED, LEVEL: 'debug' } }),
      update,
    });

    await runDrift(['TestStack', '--revert', '--yes']);

    expect(update).toHaveBeenCalledTimes(1);
    const sent = update.mock.calls[0]![3] as { Env: Record<string, unknown> };
    // The live value survives; only the genuinely drifted sibling is reverted.
    expect(sent.Env['DB']).toBe(LIVE_AT_UNSUPPORTED);
    expect(sent.Env['LEVEL']).toBe('info');
  });

  it('--revert writes the RESOLVED ssm-secure value over an out-of-band edit and persists the expression (issue #2482)', async () => {
    // The same shape with the CloudFormation spelling, which no longer reaches
    // the preservation pass at all: the token resolves, the position drifts on
    // its own, and the revert restores what the parameter decrypts to. The
    // provider echoes a NARROWING (an extra key), so the #1644 delta is
    // persisted — and state keeps the EXPRESSION.
    const update = vi.fn().mockResolvedValue({
      physicalId: 'td',
      effectiveProperties: { Env: { DB: SECURE_PLAINTEXT, LEVEL: 'info', REGION: 'us' } },
    });
    mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack', region: 'us-east-1' }]);
    mockGetState.mockResolvedValueOnce(
      makeState({
        Task: {
          physicalId: 'td',
          resourceType: 'AWS::ECS::TaskDefinition',
          properties: { Env: { DB: SSM_SECURE_EXPR, LEVEL: 'info' } },
          observedProperties: { Env: { DB: SSM_SECURE_EXPR, LEVEL: 'info' } },
        },
      })
    );
    mockRegistryGetProvider.mockReturnValue({
      readCurrentState: async () => ({
        Env: { DB: ROTATED_SECURE_PLAINTEXT, LEVEL: 'debug' },
      }),
      update,
    });

    const { output } = await runDrift(['TestStack', '--revert', '--yes']);

    expect(update).toHaveBeenCalledTimes(1);
    const sent = update.mock.calls[0]![3] as { Env: Record<string, unknown> };
    expect(sent.Env['DB']).toBe(SECURE_PLAINTEXT);
    expect(sent.Env['LEVEL']).toBe('info');
    expect(mockSaveState).toHaveBeenCalledTimes(1);
    const saved = JSON.stringify(mockSaveState.mock.calls[0]![2]);
    expect(saved).toContain(SSM_SECURE_EXPR);
    expect(saved).not.toContain(SECURE_PLAINTEXT);
    expect(output).not.toContain(SECURE_PLAINTEXT);
    expect(output).not.toContain(ROTATED_SECURE_PLAINTEXT);
  });

  it('--revert keeps the LIVE value of a look-alike token EMBEDDED in a longer string (issue #2102)', async () => {
    // Before #2102 only a WHOLE-token leaf was preserved, so a revert triggered
    // by a sibling key wrote the literal token over this connection string.
    const update = vi.fn().mockResolvedValue({ physicalId: 'td' });
    const stateUrl = `jdbc:mysql://db/app?password=${UNSUPPORTED_EXPR}`;
    const liveUrl = `jdbc:mysql://db/app?password=${LIVE_AT_UNSUPPORTED}`;
    mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack', region: 'us-east-1' }]);
    mockGetState.mockResolvedValueOnce(
      makeState({
        Task: {
          physicalId: 'td',
          resourceType: 'AWS::ECS::TaskDefinition',
          properties: { Env: { DB: stateUrl, LEVEL: 'info' } },
          observedProperties: { Env: { DB: stateUrl, LEVEL: 'info' } },
        },
      })
    );
    mockRegistryGetProvider.mockReturnValue({
      readCurrentState: async () => ({ Env: { DB: liveUrl, LEVEL: 'debug' } }),
      update,
    });

    await runDrift(['TestStack', '--revert', '--yes']);

    expect(update).toHaveBeenCalledTimes(1);
    const sent = update.mock.calls[0]![3] as { Env: Record<string, unknown> };
    expect(sent.Env['DB']).toBe(liveUrl);
    expect(sent.Env['LEVEL']).toBe('info');
  });

  it('--revert keeps a MIXED leaf live when its resolved half matches, and persists no plaintext from the echo (issue #2102)', async () => {
    // The look-alike half is AWS's own data; the secretsmanager half is the
    // plaintext cdkd resolved, so it is a map entry everywhere the payload
    // goes — the masker, and the #1644 narrowing delta persisted below.
    const stateDb = `${UNSUPPORTED_EXPR}:${SECRET_EXPR}`;
    const liveDb = `${LIVE_AT_UNSUPPORTED}:${SECRET_PLAINTEXT}`;
    const update = vi.fn().mockResolvedValue({
      physicalId: 'td',
      effectiveProperties: { Env: { DB: liveDb, LEVEL: 'info', REGION: 'us' } },
    });
    mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack', region: 'us-east-1' }]);
    mockGetState.mockResolvedValueOnce(
      makeState({
        Task: {
          physicalId: 'td',
          resourceType: 'AWS::ECS::TaskDefinition',
          properties: { Env: { DB: stateDb, LEVEL: 'info' } },
          observedProperties: { Env: { DB: stateDb, LEVEL: 'info' } },
        },
      })
    );
    mockRegistryGetProvider.mockReturnValue({
      readCurrentState: async () => ({ Env: { DB: liveDb, LEVEL: 'debug' } }),
      update,
    });

    const { output } = await runDrift(['TestStack', '--revert', '--yes']);

    expect(update).toHaveBeenCalledTimes(1);
    const sent = update.mock.calls[0]![3] as { Env: Record<string, unknown> };
    expect(sent.Env['DB']).toBe(liveDb);
    expect(mockSaveState).toHaveBeenCalledTimes(1);
    const saved = JSON.stringify(mockSaveState.mock.calls[0]![2]);
    expect(saved).toContain('REGION');
    expect(saved).not.toContain(SECRET_PLAINTEXT);
    expect(output).not.toContain(SECRET_PLAINTEXT);
    const said = [warnSpy, errorSpy, infoSpy, debugSpy]
      .flatMap((spy) => spy.mock.calls.map((c) => String(c[0])))
      .join('\n');
    expect(said).not.toContain(SECRET_PLAINTEXT);
  });

  it('--revert never moves a ROTATED secret beside a look-alike token into the payload (issue #2102)', async () => {
    // AWS still holds the PREVIOUS secret next to the token. No map entry
    // matches it, so copying the live string in would hand an unmaskable
    // plaintext to the retry log, an AWS error text and the narrowing delta.
    const ROTATED_AWAY = 'cdkd-rotated-away-pw-2102';
    const stateDb = `${UNSUPPORTED_EXPR}:${SECRET_EXPR}`;
    const update = vi.fn().mockResolvedValue({ physicalId: 'td' });
    mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack', region: 'us-east-1' }]);
    mockGetState.mockResolvedValueOnce(
      makeState({
        Task: {
          physicalId: 'td',
          resourceType: 'AWS::ECS::TaskDefinition',
          properties: { Env: { DB: stateDb, LEVEL: 'info' } },
          observedProperties: { Env: { DB: stateDb, LEVEL: 'info' } },
        },
      })
    );
    mockRegistryGetProvider.mockReturnValue({
      readCurrentState: async () => ({
        Env: { DB: `${LIVE_AT_UNSUPPORTED}:${ROTATED_AWAY}`, LEVEL: 'debug' },
      }),
      update,
    });

    await runDrift(['TestStack', '--revert', '--yes']);

    expect(update).toHaveBeenCalledTimes(1);
    const sent = update.mock.calls[0]![3] as { Env: Record<string, unknown> };
    expect(sent.Env['DB']).toBe(`${UNSUPPORTED_EXPR}:${SECRET_PLAINTEXT}`);
    expect(JSON.stringify(sent)).not.toContain(ROTATED_AWAY);
  });

  it('--revert copies nothing when a survivor span overlaps a resolved secret spelling the same token (issue #2102)', async () => {
    // The secret's plaintext CONTAINS the look-alike token, so the send leaf
    // holds that token twice and only one occurrence is a survivor. Treating
    // both as wildcards would copy AWS's bytes from INSIDE the secret's
    // position into the payload — whatever AWS holds there, unmasked.
    mockSecretsManagerSend.mockImplementation(async () => ({
      SecretString: JSON.stringify({ password: `x${UNSUPPORTED_EXPR}y` }),
    }));
    const stateDb = `${SECRET_EXPR}-${UNSUPPORTED_EXPR}`;
    const update = vi.fn().mockResolvedValue({ physicalId: 'td' });
    mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack', region: 'us-east-1' }]);
    mockGetState.mockResolvedValueOnce(
      makeState({
        Task: {
          physicalId: 'td',
          resourceType: 'AWS::ECS::TaskDefinition',
          properties: { Env: { DB: stateDb, LEVEL: 'info' } },
          observedProperties: { Env: { DB: stateDb, LEVEL: 'info' } },
        },
      })
    );
    mockRegistryGetProvider.mockReturnValue({
      readCurrentState: async () => ({
        Env: { DB: 'xINSIDE-THE-SECRETy-live', LEVEL: 'debug' },
      }),
      update,
    });

    await runDrift(['TestStack', '--revert', '--yes']);

    expect(update).toHaveBeenCalledTimes(1);
    const sent = update.mock.calls[0]![3] as { Env: Record<string, unknown> };
    expect(sent.Env['DB']).toBe(`x${UNSUPPORTED_EXPR}y-${UNSUPPORTED_EXPR}`);
    expect(JSON.stringify(sent)).not.toContain('INSIDE-THE-SECRET');
  });

  it('masks a needle the failed-resolution clear discarded in the readFailed warning (issue #2102)', async () => {
    // The first leaf resolves and records its plaintext; the second lookup
    // fails, so the catch clears the map. A later comparison failure whose
    // text carries that plaintext must still be masked.
    mockSecretsManagerSend.mockImplementation(async (command: { input?: { SecretId?: string } }) => {
      if (command?.input?.SecretId === 'cdkd-missing-secret') {
        throw new Error('ResourceNotFoundException: Secrets Manager cannot find the secret');
      }
      return { SecretString: JSON.stringify({ password: SECRET_PLAINTEXT }) };
    });
    mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack', region: 'us-east-1' }]);
    mockGetState.mockResolvedValueOnce(
      makeState({
        Consumer: {
          physicalId: 'fn',
          resourceType: LAMBDA_TYPE,
          properties: {
            Env: {
              A: SECRET_EXPR,
              B: '{{resolve:secretsmanager:cdkd-missing-secret:SecretString:password::}}',
            },
          },
          observedProperties: {
            Env: {
              A: SECRET_EXPR,
              B: '{{resolve:secretsmanager:cdkd-missing-secret:SecretString:password::}}',
            },
          },
        },
      })
    );
    mockRegistryGetProvider.mockReturnValue({
      readCurrentState: async () => ({ Env: { A: SECRET_PLAINTEXT, B: 'x' } }),
      canonicalizeDriftPair: async () => {
        throw new Error(`comparison failed near ${SECRET_PLAINTEXT}`);
      },
    });

    const { output } = await runDrift(['TestStack', '--json']);

    const said = [warnSpy, errorSpy, infoSpy, debugSpy]
      .flatMap((spy) => spy.mock.calls.map((c) => String(c[0])))
      .join('\n');
    // The resolution really FAILED after the first leaf resolved (else the
    // map would still hold the needle and this case would prove nothing)...
    expect(mockSecretsManagerSend).toHaveBeenCalledTimes(2);
    expect(said).toContain('could not resolve the dynamic reference');
    // ...and the comparison failure really printed its masked text.
    expect(said).toContain('could not be compared');
    expect(said).toContain('comparison failed near');
    expect(said).not.toContain(SECRET_PLAINTEXT);
    expect(output).not.toContain(SECRET_PLAINTEXT);
  });

  it('masks a drifted KEY carrying a needle the failed-resolution clear discarded (issue #2102)', async () => {
    // The map is empty after the clear, but the path mask is a PRINTING masker
    // and reads the discarded needles kept as log-only ones: the key is masked,
    // its values with it, and nothing prints the plaintext.
    mockSecretsManagerSend.mockImplementation(async (command: { input?: { SecretId?: string } }) => {
      if (command?.input?.SecretId === 'cdkd-missing-secret') {
        throw new Error('ResourceNotFoundException: Secrets Manager cannot find the secret');
      }
      return { SecretString: JSON.stringify({ password: SECRET_PLAINTEXT }) };
    });
    const env = {
      A: SECRET_EXPR,
      B: '{{resolve:secretsmanager:cdkd-missing-secret:SecretString:password::}}',
      [SECRET_PLAINTEXT]: 'v1',
    };
    mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack', region: 'us-east-1' }]);
    mockGetState.mockResolvedValueOnce(
      makeState({
        Consumer: {
          physicalId: 'fn',
          resourceType: LAMBDA_TYPE,
          properties: { Env: env },
          observedProperties: { Env: env },
        },
      })
    );
    mockRegistryGetProvider.mockReturnValue({
      readCurrentState: async () => ({
        Env: { A: SECRET_PLAINTEXT, B: 'x', [SECRET_PLAINTEXT]: 'v2' },
      }),
    });

    const { output } = await runDrift(['TestStack', '--json']);

    // The resolution really failed after one leaf resolved...
    expect(mockSecretsManagerSend).toHaveBeenCalledTimes(2);
    const payload = JSON.parse(output) as Array<{
      drifted: Array<{ changes: Array<{ path: string }> }>;
    }>;
    // ...and the key's drift really was reported, masked.
    expect(payload[0]!.drifted).toHaveLength(1);
    expect(payload[0]!.drifted[0]!.changes.map((c) => c.path)).toEqual([`Env.${SECRET_MASK}`]);
    expect(output).not.toContain(SECRET_PLAINTEXT);
    const said = [warnSpy, errorSpy, infoSpy, debugSpy]
      .flatMap((spy) => spy.mock.calls.map((c) => String(c[0])))
      .join('\n');
    expect(said).not.toContain(SECRET_PLAINTEXT);

    // `--accept` refuses the masked key rather than persisting the live value.
    mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack', region: 'us-east-1' }]);
    mockGetState.mockResolvedValueOnce(
      makeState({
        Consumer: {
          physicalId: 'fn',
          resourceType: LAMBDA_TYPE,
          properties: { Env: env },
          observedProperties: { Env: env },
        },
      })
    );
    const accepted = await runDrift(['TestStack', '--accept', '--yes']);
    expect(accepted.error).toBeUndefined();
    // The run reached the write (another drifted key would be accepted), and
    // the masked key kept its recorded value.
    expect(mockSaveState).toHaveBeenCalledTimes(1);
    for (const call of mockSaveState.mock.calls) {
      const saved = JSON.stringify(call[2]);
      expect(saved).not.toContain('v2');
      expect(saved).not.toContain(SECRET_MASK);
    }
  });

  it('--revert still sends the literal where AWS has nothing at that position', async () => {
    // The residual, and it is what keeps a cdkd-DEPLOYED record behaving as it
    // did: with no live value to preserve, the token is what `cdkd deploy`
    // sends and therefore the right thing to send.
    const update = vi.fn().mockResolvedValue({ physicalId: 'fn' });
    mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack', region: 'us-east-1' }]);
    mockGetState.mockResolvedValueOnce(
      makeState({
        Consumer: {
          physicalId: 'fn',
          resourceType: LAMBDA_TYPE,
          properties: { Env: { DB: UNSUPPORTED_EXPR, LEVEL: 'info' } },
          observedProperties: { Env: { DB: UNSUPPORTED_EXPR, LEVEL: 'info' } },
        },
      })
    );
    mockRegistryGetProvider.mockReturnValue({
      readCurrentState: async () => ({ Env: { LEVEL: 'debug' } }),
      update,
    });

    await runDrift(['TestStack', '--revert', '--yes']);

    expect(update).toHaveBeenCalledTimes(1);
    const sent = update.mock.calls[0]![3] as { Env: Record<string, unknown> };
    expect(sent.Env['DB']).toBe(UNSUPPORTED_EXPR);
  });

  it('does not report a `{{resolve:...}}`-shaped substring of a resolved SECRET as unresolved', async () => {
    // `survivingDynamicReferences` scans the RESOLVED string, so a secret whose
    // plaintext happens to look like a reference would be echoed by the very
    // warning that exists to avoid printing values. Only tokens present in the
    // INPUT are reported.
    const SHAPED = '{{resolve:ssm-secure:/not/a/real/reference}}';
    mockSecretsManagerSend.mockImplementation(async () => ({
      SecretString: JSON.stringify({ password: SHAPED }),
    }));
    mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack', region: 'us-east-1' }]);
    mockGetState.mockResolvedValueOnce(makeState({ Consumer: lambdaResource() }));
    mockRegistryGetProvider.mockReturnValue({
      readCurrentState: async () => awsEnv({ SECRET_PASSWORD: SHAPED, PLAIN: 'edited' }),
    });

    await runDrift(['TestStack']);

    // The resolve REALLY happened (issue #1958). Both assertions below are
    // `not.toContain`, so a SecretsManager mock that stopped resolving would
    // satisfy them vacuously: the failure path emits `could not resolve`, which
    // does not match the `cannot resolve` needle.
    //
    // TWO checks, because the issue's prescribed one closes only half of it. A
    // mock never PRIMED is caught by the call count; a mock that is called and
    // REJECTS is not — `send` still ran once — and that is the reading under
    // which the failure wording appears at all. So the failure wording is
    // ALSO pinned absent, which is what actually says the resolve succeeded.
    expect(mockSecretsManagerSend).toHaveBeenCalledTimes(1);
    const warned = warnSpy.mock.calls.map((c) => String(c[0])).join('\n');
    expect(warned).not.toContain('cannot resolve');
    expect(warned).not.toContain('could not resolve');
    expect(warned).not.toContain(SHAPED);
  });

  it('reports a token containing `{`, which the RESOLVER matches', async () => {
    // The two regexes must agree. `intrinsic-resolver/dynamic-refs.ts` scans with
    // `[^}]+`, so `{{resolve:notaservice:/a{b}}` IS a token to it — it tries the
    // reference, warns, and leaves the literal. Scanning with `[^{}]*` here
    // would miss it, so nothing reports it: the warning is lost and the
    // resource is not marked `unresolvedToken`.
    //
    // Held inside an ARRAY for the same reason the ECS cases above are: a leaf
    // whose state side is still a token is skipped by the comparator, so the
    // only way the value reaches a report at all is a drift reported at the
    // array that contains it. The live value at a look-alike position is
    // ordinary data, so it is REPORTED, not masked.
    const BRACED = '{{resolve:notaservice:/a{b}}';
    mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack', region: 'us-east-1' }]);
    mockGetState.mockResolvedValueOnce(
      makeState({
        Task: {
          physicalId: 'td',
          resourceType: 'AWS::ECS::TaskDefinition',
          properties: { Secrets: [{ Name: 'DB', ValueFrom: BRACED }] },
          observedProperties: { Secrets: [{ Name: 'DB', ValueFrom: BRACED }] },
        },
      })
    );
    mockRegistryGetProvider.mockReturnValue({
      readCurrentState: async () => ({
        Secrets: [{ Name: 'DB', ValueFrom: LIVE_AT_UNSUPPORTED }],
      }),
    });

    const { output } = await runDrift(['TestStack', '--json']);

    const payload = JSON.parse(output) as Array<{
      drifted: Array<{ changes: Array<{ awsValue: unknown }>; referencesUnresolved: boolean }>;
    }>;
    expect(payload[0]!.drifted).toHaveLength(1);
    expect(payload[0]!.drifted[0]!.referencesUnresolved).toBe(true);
    expect(payload[0]!.drifted[0]!.changes[0]!.awsValue).toEqual([
      { Name: 'DB', ValueFrom: LIVE_AT_UNSUPPORTED },
    ]);
    expect(
      warnSpy.mock.calls.some((c) => typeof c[0] === 'string' && c[0].includes(BRACED))
    ).toBe(true);
  });

  it('marks a secret-bearing path from the BASELINE resolve alone', async () => {
    // A record with no `observedProperties` skips the `properties` pass
    // entirely, so the baseline resolve is the ONLY `secretPaths` source. A
    // rotated value at that path must still be masked.
    mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack', region: 'us-east-1' }]);
    mockGetState.mockResolvedValueOnce(
      makeState({
        Consumer: {
          physicalId: 'fn',
          resourceType: LAMBDA_TYPE,
          properties: { Environment: { Variables: { SECRET_PASSWORD: SECRET_EXPR } } },
        },
      })
    );
    mockRegistryGetProvider.mockReturnValue({
      readCurrentState: async () => ({
        Environment: { Variables: { SECRET_PASSWORD: 'cdkd-previous-pw-000' } },
      }),
    });

    const { output } = await runDrift(['TestStack', '--json']);

    expect(output).not.toContain('cdkd-previous-pw-000');
    const payload = JSON.parse(output) as Array<{
      drifted: Array<{ changes: Array<{ awsValue: unknown }> }>;
    }>;
    expect(payload[0]!.drifted).toHaveLength(1);
    expect(payload[0]!.drifted[0]!.changes[0]!.awsValue).toBe(SECRET_MASK);
  });

  it('marks a path whose leaf merely EMBEDS a secret above the needle floor', async () => {
    // The POSITIVE direction of `carriesRecordedSecret`'s substring branch,
    // which the over-marking case cannot reach: an `Fn::Sub`-shaped leaf whose
    // resolved value CONTAINS the secret rather than equalling it.
    mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack', region: 'us-east-1' }]);
    mockGetState.mockResolvedValueOnce(
      makeState({
        Consumer: {
          physicalId: 'fn',
          resourceType: LAMBDA_TYPE,
          properties: { Environment: { Variables: { DSN: `postgres://u:${SECRET_EXPR}@h/db` } } },
          observedProperties: {
            Environment: { Variables: { DSN: `postgres://u:${SECRET_EXPR}@h/db` } },
          },
        },
      })
    );
    mockRegistryGetProvider.mockReturnValue({
      readCurrentState: async () => ({
        Environment: { Variables: { DSN: 'postgres://u:cdkd-previous-pw-000@h/db' } },
      }),
    });

    const { output } = await runDrift(['TestStack', '--json']);

    expect(output).not.toContain('cdkd-previous-pw-000');
    const payload = JSON.parse(output) as Array<{
      drifted: Array<{ changes: Array<{ awsValue: unknown }> }>;
    }>;
    expect(payload[0]!.drifted).toHaveLength(1);
    expect(payload[0]!.drifted[0]!.changes[0]!.awsValue).toBe(SECRET_MASK);
  });

  it('does not refuse a legitimate `***` value at a path with no secret', async () => {
    // The refusal is keyed on the set of paths the redaction actually masked,
    // not on comparing the value to `SECRET_MASK` — otherwise a property whose
    // real value IS `***` is refused forever for no reason.
    mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack', region: 'us-east-1' }]);
    mockGetState.mockResolvedValueOnce(makeState({ Consumer: lambdaResource() }));
    mockRegistryGetProvider.mockReturnValue({
      readCurrentState: async () => awsEnv({ PLAIN: SECRET_MASK }),
    });

    await runDrift(['TestStack', '--accept', '--yes']);

    expect(mockSaveState).toHaveBeenCalledTimes(1);
    const observed = mockSaveState.mock.calls[0]![2].resources['Consumer']!
      .observedProperties as { Environment: { Variables: Record<string, unknown> } };
    expect(observed.Environment.Variables['PLAIN']).toBe(SECRET_MASK);
  });

  it('warns when an accepted value is overwritten by an unresolved reference in state', async () => {
    // A PUBLIC `{{resolve:ssm:...}}` can sit in `properties` (the `cdkd import`
    // warn path), so that path is not secret-bearing and the change IS
    // accepted — and then `trustAnyExpression` copies the source expression
    // straight over it. Silent permanent no-op unless the write is checked.
    mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack', region: 'us-east-1' }]);
    mockGetState.mockResolvedValueOnce(
      makeState({
        Consumer: {
          physicalId: 'fn',
          resourceType: LAMBDA_TYPE,
          properties: { Environment: { Variables: { PUB: PUBLIC_SSM_EXPR } } },
          observedProperties: { Environment: { Variables: { PUB: PUBLIC_SSM_VALUE } } },
        },
      })
    );
    mockRegistryGetProvider.mockReturnValue({
      readCurrentState: async () => ({
        Environment: { Variables: { PUB: 'changed-in-console' } },
      }),
    });

    await runDrift(['TestStack', '--accept', '--yes']);

    expect(
      warnSpy.mock.calls.some(
        (c) => typeof c[0] === 'string' && c[0].includes('was NOT recorded')
      )
    ).toBe(true);
  });

  it('the summary does not count a resource whose only accepted value was NOT recorded', async () => {
    // Issue #1958 item 1, ONE SITE FURTHER ALONG (review round). The count used
    // to be taken at `accepted.length`, before the not-recorded check — so this
    // resource, whose single change passes `acceptRefusalReason` and is then
    // overwritten by the positioned re-redaction, reported `accepted drift on 1
    // resource(s)` directly under the warning saying the value was not
    // recorded. Same summary-contradicts-the-warnings-above shape the item
    // exists to remove, reached through the second refusal rather than the
    // first.
    mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack', region: 'us-east-1' }]);
    mockGetState.mockResolvedValueOnce(
      makeState({
        Consumer: {
          physicalId: 'fn',
          resourceType: LAMBDA_TYPE,
          properties: { Environment: { Variables: { PUB: PUBLIC_SSM_EXPR } } },
          observedProperties: { Environment: { Variables: { PUB: PUBLIC_SSM_VALUE } } },
        },
      })
    );
    mockRegistryGetProvider.mockReturnValue({
      readCurrentState: async () => ({
        Environment: { Variables: { PUB: 'changed-in-console' } },
      }),
    });

    await runDrift(['TestStack', '--accept', '--yes']);

    // The change really was accepted at the FIRST gate — otherwise this would
    // be the already-covered `acceptRefusalReason` case rather than this one.
    const warned = warnSpy.mock.calls.map((c) => String(c[0])).join('\n');
    expect(warned).toContain('was NOT recorded');
    expect(warned).not.toContain('not accepting');
    expect(mockSaveState).toHaveBeenCalledTimes(1);
    const info = infoSpy.mock.calls.map((c) => String(c[0])).join('\n');
    expect(info).toContain('0 resource(s) accepted');
    expect(info).not.toContain('accepted drift on');
  });

  it('POSITIVE CONTROL: a resource that records SOME of its accepted values still counts', async () => {
    // The other polarity of the case above, so a count moved to the wrong side
    // of the loop — or hard-wired to zero — is caught: the same resource gains
    // a SECOND, ordinary path that survives the re-redaction, and the resource
    // is counted once even though one of its two changes was not recorded.
    mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack', region: 'us-east-1' }]);
    mockGetState.mockResolvedValueOnce(
      makeState({
        Consumer: {
          physicalId: 'fn',
          resourceType: LAMBDA_TYPE,
          properties: { Environment: { Variables: { PUB: PUBLIC_SSM_EXPR, PLAIN: 'ok' } } },
          observedProperties: {
            Environment: { Variables: { PUB: PUBLIC_SSM_VALUE, PLAIN: 'ok' } },
          },
        },
      })
    );
    mockRegistryGetProvider.mockReturnValue({
      readCurrentState: async () => ({
        Environment: { Variables: { PUB: 'changed-in-console', PLAIN: 'edited' } },
      }),
    });

    await runDrift(['TestStack', '--accept', '--yes']);

    const warned = warnSpy.mock.calls.map((c) => String(c[0])).join('\n');
    expect(warned).toContain('was NOT recorded');
    const info = infoSpy.mock.calls.map((c) => String(c[0])).join('\n');
    expect(info).toContain('accepted drift on 1 resource(s)');
    expect(info).not.toContain('0 resource(s) accepted');
  });

  it('masks the AWS error text of an effectiveProperties read failure', async () => {
    const update = vi.fn().mockResolvedValue({
      physicalId: 'fn',
      get effectiveProperties(): Record<string, unknown> {
        throw new Error(`could not serialise value '${SECRET_PLAINTEXT}'`);
      },
    });
    mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack', region: 'us-east-1' }]);
    mockGetState.mockResolvedValueOnce(makeState({ Consumer: lambdaResource() }));
    mockRegistryGetProvider.mockReturnValue({
      readCurrentState: async () => awsEnv({ PLAIN: 'edited' }),
      update,
    });

    await runDrift(['TestStack', '--revert', '--yes']);

    const warned = warnSpy.mock.calls.map((c) => String(c[0])).join('\n');
    expect(warned).toContain('effective properties could not be read');
    expect(warned).not.toContain(SECRET_PLAINTEXT);
    expect(warned).toContain(SECRET_MASK);
  });

  it('masks the retry logger, which echoes the failing call verbatim', async () => {
    // `withRetry`'s debug channel prints the AWS error on every attempt, and
    // the payload it describes carries resolved secrets. Fenced separately from
    // the final error report, which is a different call site.
    // Retryable on purpose: `withRetry` logs its "Retrying ..." line only when
    // it is actually going to retry, and that line is what carries the AWS
    // message.
    const throttled = Object.assign(
      new Error(`Rate exceeded while setting '${SECRET_PLAINTEXT}'`),
      { name: 'ThrottlingException' }
    );
    // Fails ONCE: one "Retrying ..." line is the subject, and a permanent
    // rejection sits through the whole default backoff schedule (~47s).
    const update = vi
      .fn()
      .mockRejectedValueOnce(throttled)
      .mockResolvedValue({ physicalId: 'fn' });
    mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack', region: 'us-east-1' }]);
    mockGetState.mockResolvedValueOnce(makeState({ Consumer: lambdaResource() }));
    mockRegistryGetProvider.mockReturnValue({
      readCurrentState: async () => awsEnv({ PLAIN: 'edited' }),
      update,
    });

    await runDrift(['TestStack', '--revert', '--yes']);

    expect(update).toHaveBeenCalledTimes(2);
    const debugged = debugSpy.mock.calls.map((c) => String(c[0])).join('\n');
    expect(debugged).toContain('Retrying');
    expect(debugged).not.toContain(SECRET_PLAINTEXT);
    expect(debugged).toContain(SECRET_MASK);
  });

  it('masks a VALUE at a path whose name carries a secret', async () => {
    // `nameCarriesSecret` feeds `secretBearing`, not just `maskedPaths`: a
    // readback keyed BY a secret must have its VALUE masked too, or the entry
    // reads `Environment.Variables.***: <real value>` and the pairing tells the
    // reader which key it was.
    mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack', region: 'us-east-1' }]);
    mockGetState.mockResolvedValueOnce(makeState({ Consumer: lambdaResource() }));
    mockRegistryGetProvider.mockReturnValue({
      readCurrentState: async () => awsEnv({ [SECRET_PLAINTEXT]: 'value-under-a-secret-key' }),
    });

    const { output } = await runDrift(['TestStack', '--json']);

    expect(output).not.toContain(SECRET_PLAINTEXT);
    expect(output).not.toContain('value-under-a-secret-key');
  });

  it('reports a revert it cannot perform, rather than silently skipping it', async () => {
    // `buildRevertNewProperties` keys its overlay on the TOP-LEVEL segment, so
    // a path whose first segment is the mask matches nothing and the subtree is
    // never reverted — while the plan promised it and `--accept` pointed here.
    const update = vi.fn().mockResolvedValue({ physicalId: 'fn' });
    mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack', region: 'us-east-1' }]);
    mockGetState.mockResolvedValueOnce(
      makeState({
        Consumer: lambdaResource({
          FunctionName: 'fn',
          Description: 'declared-description',
          [SECRET_PLAINTEXT]: { Nested: 'v' },
        }),
      })
    );
    mockRegistryGetProvider.mockReturnValue({
      readCurrentState: async () => ({
        FunctionName: 'fn',
        Description: 'edited-description',
        [SECRET_PLAINTEXT]: { Nested: 'w' },
      }),
      update,
    });

    const { output } = await runDrift(['TestStack', '--revert', '--yes']);

    expect(output).not.toContain(SECRET_PLAINTEXT);
    const cannot = warnSpy.mock.calls
      .map((c) => c[0])
      .filter((m): m is string => typeof m === 'string' && m.includes('cannot revert'));
    expect(cannot.length).toBe(1);
    // go-to-k/cdkd#7061: only the path whose first segment is masked is named;
    // an ordinary drifted path beside it is reverted, not listed.
    expect(cannot[0]).not.toContain('Description');
  });

  it('counts an unresolvable reference apart from an AWS update failure', async () => {
    mockSecretsManagerSend.mockImplementation(async () => {
      throw new Error('AccessDeniedException: not authorized');
    });
    mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack', region: 'us-east-1' }]);
    mockGetState.mockResolvedValueOnce(makeState({ Consumer: lambdaResource() }));
    mockRegistryGetProvider.mockReturnValue({
      readCurrentState: async () => awsEnv({ PLAIN: 'edited' }),
      update: vi.fn(),
    });

    await runDrift(['TestStack', '--revert', '--yes']);

    // The PartialFailureError goes through the shared handler, which logs and
    // then exits — so the message is on the error logger, not on the throw.
    const reported = errorSpy.mock.calls.map((c) => String(c[0])).join('\n');
    expect(reported).toContain('0 AWS update failure(s)');
    // Generic since PR 2912: the bucket also carries the #2855 intrinsic
    // refusal, whose remedy differs, so the summary defers to the
    // per-resource messages instead of prescribing the IAM-grant one.
    expect(reported).toContain('1 refused or unresolvable');
    expect(reported).toContain('names its cause and remedy');
  });

  it('--revert replays an unresolvable token as the LITERAL it was deployed as, and warns', async () => {
    // A look-alike spelling hits the resolver's unsupported-service arm, which
    // warns and returns the literal — and `cdkd deploy` resolves through that
    // same arm, so AWS is ALREADY holding the literal token and state records
    // it.
    // Replaying it is a correct no-op. Failing the resource over it would
    // abandon every other drifted property on it and exit 2 over nothing.
    const update = vi.fn().mockResolvedValue({ physicalId: 'fn' });
    mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack', region: 'us-east-1' }]);
    mockGetState.mockResolvedValueOnce(
      makeState({
        Consumer: {
          physicalId: 'fn',
          resourceType: LAMBDA_TYPE,
          properties: {
            Environment: { Variables: { SECURE: UNSUPPORTED_EXPR, PLAIN: 'ok' } },
          },
          observedProperties: {
            Environment: { Variables: { SECURE: UNSUPPORTED_EXPR, PLAIN: 'ok' } },
          },
        },
      })
    );
    mockRegistryGetProvider.mockReturnValue({
      readCurrentState: async () => ({
        Environment: { Variables: { SECURE: UNSUPPORTED_EXPR, PLAIN: 'edited' } },
      }),
      update,
    });

    await runDrift(['TestStack', '--revert', '--yes']);

    expect(update).toHaveBeenCalledTimes(1);
    const sent = update.mock.calls[0]![3] as { Environment: { Variables: Record<string, unknown> } };
    expect(sent.Environment.Variables['SECURE']).toBe(UNSUPPORTED_EXPR);
    expect(sent.Environment.Variables['PLAIN']).toBe('ok');
    expect(
      warnSpy.mock.calls.some(
        (c) =>
          // The REVERT-side warning specifically. The detection-side one names
          // the same token, so a grep for the token alone is satisfied by
          // either and the revert message could be deleted with the suite
          // still green.
          typeof c[0] === 'string' && c[0].includes('[revert]') && c[0].includes(UNSUPPORTED_EXPR)
      )
    ).toBe(true);
  });

  it('never prints a DECRYPTED sibling token when reporting an unresolvable one', async () => {
    // `resolveDynamicReferences` substitutes token by token, so a leaf holding
    // BOTH a secretsmanager reference and an unsupported one comes back with
    // the first already replaced by its plaintext. Naming the leaf in the
    // warning would print that secret — from the command whose purpose is not
    // to. Only the surviving TOKENS may be named; a token is a reference name.
    const mixed = `postgres://u:${SECRET_EXPR}@h/${UNSUPPORTED_EXPR}`;
    mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack', region: 'us-east-1' }]);
    mockGetState.mockResolvedValueOnce(
      makeState({
        Consumer: {
          physicalId: 'fn',
          resourceType: LAMBDA_TYPE,
          properties: { Environment: { Variables: { DSN: mixed, PLAIN: 'ok' } } },
          observedProperties: { Environment: { Variables: { DSN: mixed, PLAIN: 'ok' } } },
        },
      })
    );
    mockRegistryGetProvider.mockReturnValue({
      readCurrentState: async () => ({
        Environment: { Variables: { DSN: mixed, PLAIN: 'edited' } },
      }),
    });

    const { output } = await runDrift(['TestStack']);

    const warned = warnSpy.mock.calls.map((c) => String(c[0])).join('\n');
    expect(warned).toContain(UNSUPPORTED_EXPR);
    expect(warned).not.toContain(SECRET_PLAINTEXT);
    expect(output).not.toContain(SECRET_PLAINTEXT);
  });

  // --- Resolution failure: warn per resource, never abort the run ----------

  describe('when a dynamic reference cannot be resolved', () => {
    beforeEach(() => {
      mockSecretsManagerSend.mockImplementation(async () => {
        throw new Error(
          'AccessDeniedException: not authorized to perform secretsmanager:GetSecretValue'
        );
      });
    });

    it('warns and keeps going instead of aborting the whole drift run', async () => {
      // Before this issue `cdkd drift` made no secret lookups at all, so a
      // least-privilege role that was never granted `GetSecretValue` is a
      // failure mode the fix INTRODUCED. Letting it propagate would abort the
      // command over one unreadable reference on one resource.
      mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack', region: 'us-east-1' }]);
      mockGetState.mockResolvedValueOnce(
        makeState({
          Consumer: lambdaResource(),
          Bucket: {
            physicalId: 'b',
            resourceType: 'AWS::S3::Bucket',
            properties: { BucketName: 'b' },
            observedProperties: { BucketName: 'b' },
          },
        })
      );
      mockRegistryGetProvider.mockImplementation((type: string) =>
        type === LAMBDA_TYPE
          ? { readCurrentState: async () => awsEnv() }
          : { readCurrentState: async () => ({ BucketName: 'changed-out-of-band' }) }
      );

      const { output } = await runDrift(['TestStack']);

      // The unreadable resource is warned about by name...
      expect(
        warnSpy.mock.calls.some(
          (c) =>
            typeof c[0] === 'string' && c[0].includes('Consumer') && c[0].includes('NOT compared')
        )
      ).toBe(true);
      // ...its secret-bearing property is neither reported nor leaked (the
      // unresolved baseline falls back to the comparator's `{{resolve:` skip)...
      expect(output).not.toContain('Environment.Variables.SECRET_PASSWORD');
      expect(output).not.toContain(SECRET_PLAINTEXT);
      // ...and the sibling resource in the SAME stack is still compared.
      expect(output).toContain('BucketName');
      expect(exitSpy).toHaveBeenCalledWith(1);
    });

    it('masks a plaintext an EARLIER leaf resolved out of the failure message', async () => {
      // The resolution is partial: one reference succeeded and recorded its
      // plaintext before a sibling threw. The error text comes from an external
      // system whose wording cdkd does not control, so it is masked with the
      // map as it stands — which is only possible because the map is cleared
      // AFTER the log, not before.
      mockSecretsManagerSend.mockImplementation(
        async (command: { input?: { SecretId?: string } }) => {
          if (command?.input?.SecretId === 'cdkd-other-secret') {
            throw new Error(`AccessDenied while reading a secret near '${SECRET_PLAINTEXT}'`);
          }
          return { SecretString: JSON.stringify({ password: SECRET_PLAINTEXT }) };
        }
      );
      mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack', region: 'us-east-1' }]);
      mockGetState.mockResolvedValueOnce(
        makeState({
          Consumer: {
            physicalId: 'fn',
            resourceType: LAMBDA_TYPE,
            properties: { Environment: { Variables: { A: SECRET_EXPR, B: OTHER_EXPR } } },
            observedProperties: { Environment: { Variables: { A: SECRET_EXPR, B: OTHER_EXPR } } },
          },
        })
      );
      mockRegistryGetProvider.mockReturnValue({
        readCurrentState: async () => ({ Environment: { Variables: { A: 'x', B: 'y' } } }),
      });

      await runDrift(['TestStack']);

      const warned = warnSpy.mock.calls.map((c) => String(c[0])).join('\n');
      expect(warned).toContain('NOT compared');
      expect(warned).not.toContain(SECRET_PLAINTEXT);
      expect(warned).toContain(SECRET_MASK);
    });

    it('still masks by POSITION when the drift is reported above a leaf it never resolved', async () => {
      // The composition the review found. The comparator's `{{resolve:` skip
      // only re-arms for a LEAF whose state side is a string; here the observed
      // baseline lacks the parent entirely, so the drift is reported at the
      // ANCESTOR with the whole AWS subtree — plaintext included — as
      // `awsValue`. With no secrets map to scan, only the OFFLINE path seed
      // (taken from where the `{{resolve:` strings are, needing no AWS call)
      // can mask it.
      mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack', region: 'us-east-1' }]);
      mockGetState.mockResolvedValueOnce(
        makeState({
          Consumer: {
            physicalId: 'fn',
            resourceType: LAMBDA_TYPE,
            properties: {
              FunctionName: 'fn',
              Environment: { Variables: { SECRET_PASSWORD: SECRET_EXPR, PLAIN: 'ok' } },
            },
            // Captured with the container present but EMPTY — the shape the
            // top-level state-keys-only walk still descends into, so the drift
            // lands one level above the secret leaf rather than on it.
            observedProperties: { FunctionName: 'fn', Environment: {} },
          },
        })
      );
      mockRegistryGetProvider.mockReturnValue({ readCurrentState: async () => awsEnv() });

      const { output } = await runDrift(['TestStack', '--json']);

      expect(output).not.toContain(SECRET_PLAINTEXT);
      const payload = JSON.parse(output) as Array<{
        drifted: Array<{ changes: Array<{ path: string; awsValue: unknown }> }>;
      }>;
      expect(payload[0]!.drifted).toHaveLength(1);
      expect(payload[0]!.drifted[0]!.changes[0]!.path).toBe('Environment.Variables');
      expect(payload[0]!.drifted[0]!.changes[0]!.awsValue).toBe(SECRET_MASK);
    });

    it('still keeps a pre-fix plaintext out of the --accept write with no secrets map', async () => {
      // Issue #1900's offline net: with no map at all, positioning the bag
      // against the record's own `properties` is the only mechanism left — and
      // it is exactly the one that needs no secret fetch.
      mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack', region: 'us-east-1' }]);
      mockGetState.mockResolvedValueOnce(
        makeState({
          Consumer: lambdaResource({
            FunctionName: 'fn',
            Environment: { Variables: { SECRET_PASSWORD: SECRET_PLAINTEXT, PLAIN: 'ok' } },
          }),
        })
      );
      mockRegistryGetProvider.mockReturnValue({
        readCurrentState: async () => awsEnv({ PLAIN: 'edited-in-the-console' }),
      });

      await runDrift(['TestStack', '--accept', '--yes']);

      expect(mockSaveState).toHaveBeenCalledTimes(1);
      const saved = mockSaveState.mock.calls[0]![2];
      expect(JSON.stringify(saved)).not.toContain(SECRET_PLAINTEXT);
      const observed = saved.resources['Consumer']!.observedProperties as {
        Environment: { Variables: Record<string, unknown> };
      };
      expect(observed.Environment.Variables['SECRET_PASSWORD']).toBe(SECRET_EXPR);
      expect(observed.Environment.Variables['PLAIN']).toBe('edited-in-the-console');
    });

    it('fails --revert per resource rather than shipping the unresolved bag to AWS', async () => {
      // Reachable precisely BECAUSE detection degraded rather than aborting: a
      // throw is not cached, so the revert's own resolve asks again and fails
      // again. Without this arm the command would either crash or hand AWS a
      // bag it could not resolve.
      const update = vi.fn();
      mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack', region: 'us-east-1' }]);
      mockGetState.mockResolvedValueOnce(makeState({ Consumer: lambdaResource() }));
      mockRegistryGetProvider.mockReturnValue({
        readCurrentState: async () => awsEnv({ PLAIN: 'edited-in-the-console' }),
        update,
      });

      await runDrift(['TestStack', '--revert', '--yes']);

      expect(update).not.toHaveBeenCalled();
      expect(
        errorSpy.mock.calls.some(
          (c) => typeof c[0] === 'string' && c[0].includes('could not re-resolve')
        )
      ).toBe(true);
    });
  });
});

/**
 * Issue [#2274](https://github.com/go-to-k/cdkd/issues/2274) — a REDACTED
 * baseline, which is a different animal from the dynamic-reference cases above.
 *
 * A `NoEcho` custom resource's `Data` resolved into a dependent's property is
 * persisted as {@link SECRET_MASK}: there is no `{{resolve:...}}` expression to
 * store in its place, so the mask itself is what state holds. `secretPaths`
 * cannot see such a position — that set is built from dynamic-reference
 * POSITIONS — so every drift surface had to learn the value-side signal:
 *
 *   - the REPORT must not print the live plaintext AWS holds there;
 *   - `--accept` must not write that plaintext over a deliberate redaction;
 *   - `--revert` must not push the literal `***` to the live resource, which
 *     is the issue #1498 / #1501 data-corruption class and strictly worse than
 *     the disclosure the mask exists to prevent.
 */
describe('cdkd drift — a REDACTED (NoEcho custom-resource) baseline (issue #2274)', () => {
  const LIVE = 'live-noecho-plaintext-2274';
  const PARAM_TYPE = 'AWS::SSM::Parameter';
  let exitSpy: ReturnType<typeof vi.spyOn>;

  /** State as the deploy's redaction left it: the mask, and a plain sibling. */
  function maskedResource(): ResourceState {
    return {
      physicalId: '/app/token',
      resourceType: PARAM_TYPE,
      properties: { Name: '/app/token', Value: SECRET_MASK, Description: 'from-template' },
    };
  }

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
    resetAccountInfoCache();
    exitSpy = vi.spyOn(process, 'exit').mockImplementation((() => {
      throw new Error('__exit__');
    }) as never);
  });

  afterEach(() => {
    exitSpy.mockRestore();
  });

  it('MASKS the live plaintext in the report instead of printing it', async () => {
    mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack', region: 'us-east-1' }]);
    mockGetState.mockResolvedValueOnce(makeState({ Param: maskedResource() }));
    mockRegistryGetProvider.mockReturnValue({
      readCurrentState: async () => ({
        Name: '/app/token',
        Value: LIVE,
        Description: 'from-template',
      }),
    });

    const { output } = await runDrift(['TestStack']);

    expect(output).not.toContain(LIVE);
    expect(output).toContain('Value');
  });

  it('--accept REFUSES to write the live plaintext over the redaction', async () => {
    mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack', region: 'us-east-1' }]);
    mockGetState.mockResolvedValueOnce(makeState({ Param: maskedResource() }));
    mockRegistryGetProvider.mockReturnValue({
      readCurrentState: async () => ({
        Name: '/app/token',
        Value: LIVE,
        Description: 'from-template',
      }),
    });

    await runDrift(['TestStack', '--accept', '--yes']);

    // Either nothing was written at all, or what was written still holds the
    // mask — never the plaintext. Asserting the ABSENCE of the plaintext is
    // what makes this independent of whether the run finds anything else to
    // accept.
    const written = mockSaveState.mock.calls.map((c) => JSON.stringify(c[2])).join('');
    expect(written).not.toContain(LIVE);
  });

  it('--revert PRESERVES the live value instead of pushing the mask', async () => {
    const update = vi.fn().mockResolvedValue({ physicalId: '/app/token' });
    mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack', region: 'us-east-1' }]);
    mockGetState.mockResolvedValueOnce(makeState({ Param: maskedResource() }));
    mockRegistryGetProvider.mockReturnValue({
      readCurrentState: async () => ({
        Name: '/app/token',
        Value: LIVE,
        // A genuine out-of-band edit beside the masked leaf, so the revert has
        // real work to do and the case is not vacuous.
        Description: 'edited-in-the-console',
      }),
      update,
    });

    await runDrift(['TestStack', '--revert', '--yes']);

    expect(update).toHaveBeenCalledTimes(1);
    const sent = update.mock.calls[0]![3] as Record<string, unknown>;
    // THE assertion: the literal mask never reaches AWS.
    expect(sent['Value']).toBe(LIVE);
    expect(JSON.stringify(sent)).not.toContain(SECRET_MASK);
    // ...while the sibling IS reverted to the baseline.
    expect(sent['Description']).toBe('from-template');
  });

  it('--revert REFUSES the resource when AWS has nothing to preserve there', async () => {
    // No live value at the masked position, so there is no safe value to send:
    // the mask would corrupt the resource and dropping the key would delete a
    // property it may require.
    const update = vi.fn();
    mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack', region: 'us-east-1' }]);
    mockGetState.mockResolvedValueOnce(makeState({ Param: maskedResource() }));
    mockRegistryGetProvider.mockReturnValue({
      readCurrentState: async () => ({ Name: '/app/token', Description: 'from-template' }),
      update,
    });

    await runDrift(['TestStack', '--revert', '--yes']);

    expect(update).not.toHaveBeenCalled();
    expect(
      errorSpy.mock.calls.some(
        (c) => typeof c[0] === 'string' && c[0].includes('refused to revert')
      )
    ).toBe(true);
  });

  it('leaves an ORDINARY drifted property untouched (the negative case)', async () => {
    // Nothing about the mask machinery may change a resource that carries no
    // mask: the revert still pushes the baseline.
    const update = vi.fn().mockResolvedValue({ physicalId: '/app/token' });
    mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack', region: 'us-east-1' }]);
    mockGetState.mockResolvedValueOnce(
      makeState({
        Param: {
          physicalId: '/app/token',
          resourceType: PARAM_TYPE,
          properties: { Name: '/app/token', Value: 'ordinary', Description: 'from-template' },
        },
      })
    );
    mockRegistryGetProvider.mockReturnValue({
      readCurrentState: async () => ({
        Name: '/app/token',
        Value: LIVE,
        Description: 'from-template',
      }),
      update,
    });

    const { output } = await runDrift(['TestStack', '--revert', '--yes']);

    expect(update).toHaveBeenCalledTimes(1);
    expect((update.mock.calls[0]![3] as Record<string, unknown>)['Value']).toBe('ordinary');
    // ...and the report prints the live value, because nothing here is secret.
    expect(output).toContain(LIVE);
  });

  // --- Review round 2: a mask NESTED UNDER AN ARRAY ------------------------
  //
  // `calculateResourceDrift` deliberately does not descend arrays, so a masked
  // leaf at `ContainerDefinitions[0].Environment[0].Value` surfaces as ONE
  // change at path `ContainerDefinitions` whose `stateValue` is the WHOLE
  // ARRAY. Every predicate in `redactDriftChanges` was whole-value equality
  // against `SECRET_MASK`, which such a value never satisfies — so the early
  // return fired, nothing was redacted, the report printed the live plaintext,
  // and `--accept` wrote it into state. The expression class already solves
  // this by recording POSITIONS at the leaf and matching ANCESTORS
  // (`drift-secret-redaction.test.ts`'s `Tags[0].Value` case above); these
  // cases are the mask class's twin of it.
  const ECS_TYPE = 'AWS::ECS::TaskDefinition';

  function nestedMaskedResource(): ResourceState {
    return {
      physicalId: 'td:1',
      resourceType: ECS_TYPE,
      properties: {
        Family: 'app',
        ContainerDefinitions: [
          { Name: 'app', Environment: [{ Name: 'TOKEN', Value: SECRET_MASK }] },
        ],
      },
    };
  }

  function nestedLiveState(): Record<string, unknown> {
    return {
      Family: 'app',
      ContainerDefinitions: [{ Name: 'app', Environment: [{ Name: 'TOKEN', Value: LIVE }] }],
    };
  }

  it('MASKS a live plaintext whose baseline mask sits under an ARRAY', async () => {
    mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack', region: 'us-east-1' }]);
    mockGetState.mockResolvedValueOnce(makeState({ Task: nestedMaskedResource() }));
    mockRegistryGetProvider.mockReturnValue({ readCurrentState: async () => nestedLiveState() });

    const { output } = await runDrift(['TestStack', '--json']);

    // THE assertion. Reverting either half of the fix (the `carriesSecretMask`
    // disjuncts, or `collectSecretMaskPaths` seeding the positions) puts the
    // live token in this payload.
    expect(output).not.toContain(LIVE);
    const payload = JSON.parse(output) as Array<{
      drifted: Array<{ changes: Array<{ path: string; awsValue: unknown }> }>;
    }>;
    expect(payload[0]!.drifted).toHaveLength(1);
    const change = payload[0]!.drifted[0]!.changes[0]!;
    expect(change.path).toBe('ContainerDefinitions');
    expect(change.awsValue).toBe(SECRET_MASK);
  });

  it('MASKS a POSITION the reported stateValue does not itself carry', async () => {
    // The half `carriesSecretMask(change.stateValue)` structurally cannot see,
    // and therefore the case that makes `collectSecretMaskPaths` load-bearing
    // ON ITS OWN. `observedProperties` is the comparison baseline and holds an
    // EMPTY list where `properties` holds the masked leaf — a shape a
    // deploy-time capture produces routinely (the sibling resource that fills
    // the list had not run yet). The comparator reports a change on
    // `ContainerDefinitions` whose stateValue is `[]`, so no value predicate
    // can recognise it, while the AWS side is the whole live subtree with the
    // plaintext in it.
    mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack', region: 'us-east-1' }]);
    mockGetState.mockResolvedValueOnce(
      makeState({
        Task: {
          physicalId: 'td:1',
          resourceType: ECS_TYPE,
          properties: {
            Family: 'app',
            ContainerDefinitions: [
              { Name: 'app', Environment: [{ Name: 'TOKEN', Value: SECRET_MASK }] },
            ],
          },
          observedProperties: { Family: 'app', ContainerDefinitions: [] },
        },
      })
    );
    mockRegistryGetProvider.mockReturnValue({ readCurrentState: async () => nestedLiveState() });

    const { output } = await runDrift(['TestStack', '--json']);

    expect(output).not.toContain(LIVE);
    const payload = JSON.parse(output) as Array<{
      drifted: Array<{ changes: Array<{ path: string; stateValue: unknown; awsValue: unknown }> }>;
    }>;
    const change = payload[0]!.drifted[0]!.changes.find((c) => c.path === 'ContainerDefinitions')!;
    // The state side really is an empty list — the predicate under test has
    // nothing to match on, which is what makes this case discriminate.
    expect(change.stateValue).toBe(SECRET_MASK);
    expect(change.awsValue).toBe(SECRET_MASK);
  });

  it('--accept REFUSES the array-nested position instead of persisting the live value', async () => {
    mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack', region: 'us-east-1' }]);
    mockGetState.mockResolvedValueOnce(makeState({ Task: nestedMaskedResource() }));
    mockRegistryGetProvider.mockReturnValue({ readCurrentState: async () => nestedLiveState() });

    await runDrift(['TestStack', '--accept', '--yes']);

    const written = mockSaveState.mock.calls.map((c) => JSON.stringify(c[2])).join('');
    expect(written).not.toContain(LIVE);
  });

  it('names the REASON when --accept refuses a masked baseline', async () => {
    // The refusal arm was behaviour-neutral and its message was in no test, so
    // it could be deleted or reworded with nothing noticing. The wording is
    // what a user acts on: it must say cdkd does not know the value, not that
    // the reference could not be resolved (there is no reference).
    mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack', region: 'us-east-1' }]);
    mockGetState.mockResolvedValueOnce(makeState({ Param: maskedResource() }));
    mockRegistryGetProvider.mockReturnValue({
      readCurrentState: async () => ({
        Name: '/app/token',
        Value: LIVE,
        Description: 'from-template',
      }),
    });

    await runDrift(['TestStack', '--accept', '--yes']);

    const warned = warnSpy.mock.calls.map((c) => String(c[0])).join('\n');
    expect(warned).toContain('the baseline holds only the redaction mask');
    expect(warned).not.toContain(LIVE);
  });
});

describe('cdkd drift --revert — the token pass must not manufacture the mask pairing evidence (#2884 round 4)', () => {
  // The production WIRING pin for the round-4 fix: `runRevert` corroborates
  // `preserveLiveValuesAtMaskedLeaves` against the PRE-token bag. Through the
  // command, both passes run in their real order with their real arguments —
  // a helper-level test cannot catch the call site quietly handing the
  // post-token bag back in.
  const TASK_TYPE = 'AWS::ECS::TaskDefinition';
  // Whole-token spellings cdkd resolves for nobody (#2482), so they survive
  // re-resolution, are recorded as unresolved tokens, and reach
  // `preserveLiveValuesAtUnresolvedTokens`.
  const TOK_1 = '{{resolve:notaservice:/cdkd/round4/one}}';
  const TOK_2 = '{{resolve:notaservice:/cdkd/round4/two}}';
  const TOK_3 = '{{resolve:notaservice:/cdkd/round4/three}}';
  let exitSpy: ReturnType<typeof vi.spyOn>;

  /** The #2852 shape on the type's REAL property layout
   * (`ContainerDefinitions[].Environment[]`): a keyed list whose identity
   * field itself holds a surviving token, so the redaction walk masked the
   * element it could not pair. This is the identity-LAUNDERING variant — the
   * one only reachable through the production wiring, because the token pass
   * copies live `Name`s in BY INDEX before the mask pass pairs by `Name`. */
  function tokenFramedMaskedResource(): ResourceState {
    const bag = {
      ContainerDefinitions: [
        {
          Name: 'app',
          Environment: [
            { Name: TOK_1, Value: SECRET_MASK },
            { Name: TOK_2, Value: TOK_3 },
          ],
        },
      ],
      Cpu: '256',
    };
    return {
      physicalId: 'td-1',
      resourceType: TASK_TYPE,
      properties: JSON.parse(JSON.stringify(bag)) as Record<string, unknown>,
      observedProperties: JSON.parse(JSON.stringify(bag)) as Record<string, unknown>,
    };
  }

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
    resetAccountInfoCache();
    exitSpy = vi.spyOn(process, 'exit').mockImplementation((() => {
      throw new Error('__exit__');
    }) as never);
  });

  afterEach(() => {
    exitSpy.mockRestore();
  });

  it('--revert REFUSES the masked env entry whose identity the token pass rewrote', async () => {
    // On the pre-fix wiring the token pass copies live `Name`s into the token
    // identity leaves BY INDEX, and `pairedLiveItems`' keyed lookup then
    // "pairs" each element straight back to its own index — index alignment
    // wearing an identity disguise — so the mask takes live[0]'s value. The
    // fix pairs against the PRE-token bag, where the identity is the token,
    // which matches no live element: the resource is refused and nothing is
    // sent.
    const update = vi.fn();
    mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack', region: 'us-east-1' }]);
    mockGetState.mockResolvedValueOnce(makeState({ Task: tokenFramedMaskedResource() }));
    mockRegistryGetProvider.mockReturnValue({
      readCurrentState: async () => ({
        ContainerDefinitions: [
          {
            Name: 'app',
            Environment: [
              { Name: 'nb', Value: 'vb' },
              { Name: 'na', Value: 'va' },
            ],
          },
        ],
        Cpu: '256',
      }),
      update,
    });

    await runDrift(['TestStack', '--revert', '--yes']);

    expect(update).not.toHaveBeenCalled();
    const errored = errorSpy.mock.calls.map((c) => String(c[0])).join('\n');
    expect(errored).toContain('refused to revert');
    expect(errored).toContain('ContainerDefinitions[0].Environment[0].Value');
  });

  it('--revert ships a RAW SDK Uint8Array through the walks untouched — the reachability pin', async () => {
    // The write-path identity guards' reachability claim, pinned END TO END
    // rather than asserted in a comment: `readCurrentState`'s return reaches
    // `provider.update` with no JSON round-trip, so a non-plain SDK value
    // (`Uint8Array`) rides the send bag through the mask walk. Without the
    // guards it arrived as `{"0":9,"1":8,"2":7}` — the #2869 index-map
    // fabrication, written to live AWS.
    const blob = new Uint8Array([9, 8, 7]);
    const update = vi.fn().mockResolvedValue({ physicalId: 'p-1' });
    mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack', region: 'us-east-1' }]);
    mockGetState.mockResolvedValueOnce(
      makeState({
        Param: {
          physicalId: 'p-1',
          resourceType: 'AWS::SSM::Parameter',
          properties: { Name: '/app/token', Value: SECRET_MASK },
          observedProperties: { Name: '/app/token', Value: SECRET_MASK },
        },
      })
    );
    mockRegistryGetProvider.mockReturnValue({
      readCurrentState: async () => ({
        Name: '/app/token',
        Value: 'live-noecho-value-2897',
        Blob: blob,
      }),
      update,
    });

    await runDrift(['TestStack', '--revert', '--yes']);

    expect(update).toHaveBeenCalledTimes(1);
    const sent = update.mock.calls[0]![3] as Record<string, unknown>;
    // Identity, not shape: the walk must not rebuild the value at all.
    expect(sent['Blob']).toBe(blob);
    // ...and the mask itself was preserved from the live side as usual.
    expect(sent['Value']).toBe('live-noecho-value-2897');
  });
});

// ------------------------------------------------------------- #2855 --
//
// A resource refused an `observedProperties` baseline by #2842's throw arm
// leaves `properties` holding the RAW intrinsic OBJECT `cdkd import`'s warn
// path wrote. `runRevert` falls back to that bag, `resolveStateSecretExpressions`
// re-resolves only `{{resolve:...}}` STRINGS, and the measured provider routes
// all ship the object silently (SDK: raw object into the wire call; Cloud
// Control: verbatim patch value, JSON-stringified into a schema-VALID string
// for a JSON property). The revert must therefore REFUSE the resource before
// `provider.update`.
describe('cdkd drift --revert refuses an unresolved intrinsic OBJECT baseline (issue #2855)', () => {
  const PARAM_TYPE = 'AWS::SSM::Parameter';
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
    resetAccountInfoCache();
    exitSpy = vi.spyOn(process, 'exit').mockImplementation((() => {
      throw new Error('__exit__');
    }) as never);
  });

  afterEach(() => {
    exitSpy.mockRestore();
  });

  /** The #2842-refused record shape: raw intrinsic in `properties`, NO
   * `observedProperties`. */
  function rawIntrinsicResource(): ResourceState {
    return {
      physicalId: '/app/joined',
      resourceType: PARAM_TYPE,
      properties: {
        Name: '/app/joined',
        Value: { 'Fn::Join': ['', ['arn:aws:s3:::', 'bucket-from-ref']] },
        Description: 'from-template',
      },
    };
  }

  it('refuses the resource and never calls provider.update', async () => {
    const update = vi.fn();
    mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack', region: 'us-east-1' }]);
    mockGetState.mockResolvedValueOnce(makeState({ Param: rawIntrinsicResource() }));
    mockRegistryGetProvider.mockReturnValue({
      readCurrentState: async () => ({
        Name: '/app/joined',
        Value: 'the-live-resolved-value',
        Description: 'from-template',
      }),
      update,
    });

    await runDrift(['TestStack', '--revert', '--yes']);

    expect(update).not.toHaveBeenCalled();
    const errored = errorSpy.mock.calls.map((c) => String(c[0])).join('\n');
    expect(errored).toContain('refused to revert Value');
    expect(errored).toContain('unresolved CloudFormation intrinsic');
    // The remedy must name the command that actually heals the record.
    expect(errored).toContain("cdkd deploy");
  });

  it('exits 2 — counted unresolvable, not an AWS update failure', async () => {
    mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack', region: 'us-east-1' }]);
    mockGetState.mockResolvedValueOnce(makeState({ Param: rawIntrinsicResource() }));
    mockRegistryGetProvider.mockReturnValue({
      readCurrentState: async () => ({
        Name: '/app/joined',
        Value: 'the-live-resolved-value',
        Description: 'from-template',
      }),
      update: vi.fn(),
    });

    await runDrift(['TestStack', '--revert', '--yes']);

    expect(exitSpy).toHaveBeenCalledWith(2);
  });

  it('a NON-drifted key echoing an intrinsic-shaped value does NOT refuse the revert', async () => {
    // The scan is scoped to the DRIFTED top-level keys — the only ones the
    // baseline sources. A value AWS itself reports at a non-drifted key is an
    // echo: sending it back is a no-op, so refusing on it would block a
    // legitimate revert of the sibling.
    const echoed = { 'Fn::Join': ['', ['already-on', '-aws']] };
    const update = vi.fn().mockResolvedValue({ physicalId: '/app/joined' });
    mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack', region: 'us-east-1' }]);
    mockGetState.mockResolvedValueOnce(
      makeState({
        Param: {
          physicalId: '/app/joined',
          resourceType: PARAM_TYPE,
          properties: { Name: '/app/joined', Value: echoed, Description: 'from-template' },
        },
      })
    );
    mockRegistryGetProvider.mockReturnValue({
      readCurrentState: async () => ({
        Name: '/app/joined',
        // `Value` matches the record exactly → NOT drifted; only Description
        // drifts.
        Value: { 'Fn::Join': ['', ['already-on', '-aws']] },
        Description: 'edited-in-the-console',
      }),
      update,
    });

    await runDrift(['TestStack', '--revert', '--yes']);

    expect(update).toHaveBeenCalledTimes(1);
    const sent = update.mock.calls[0]![3] as Record<string, unknown>;
    expect(sent['Description']).toBe('from-template');
    // The echoed key rides through from the AWS side — a no-op, not a write
    // the baseline sourced.
    expect(sent['Value']).toEqual(echoed);
  });

  it('refuses an intrinsic an observed baseline took from the record', async () => {
    const update = vi.fn();
    mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack', region: 'us-east-1' }]);
    const raw = rawIntrinsicResource();
    mockGetState.mockResolvedValueOnce(
      makeState({ Param: { ...raw, observedProperties: structuredClone(raw.properties!) } })
    );
    mockRegistryGetProvider.mockReturnValue({
      readCurrentState: async () => ({ ...raw.properties, Value: 'the-live-resolved-value' }),
      update,
    });

    await runDrift(['TestStack', '--revert', '--yes']);

    expect(update).not.toHaveBeenCalled();
    expect(errorSpy.mock.calls.map((c) => String(c[0])).join('\n')).toContain(
      'refused to revert Value'
    );
  });

  it('refuses an intrinsic that also holds a secret reference', async () => {
    const update = vi.fn();
    const Value = { 'Fn::Join': ['', ['u:', SECRET_EXPR, { Ref: 'B' }]] };
    mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack', region: 'us-east-1' }]);
    mockGetState.mockResolvedValueOnce(
      makeState({
        Param: {
          ...rawIntrinsicResource(),
          properties: { Name: 'n', Value },
          observedProperties: { Name: 'n', Value },
        },
      })
    );
    mockRegistryGetProvider.mockReturnValue({
      readCurrentState: async () => ({ Name: 'n', Value: 'live' }),
      update,
    });

    await runDrift(['TestStack', '--revert', '--yes']);

    expect(update).not.toHaveBeenCalled();
  });

  it('refuses it where the baseline holds the list in another order', async () => {
    const update = vi.fn();
    const raw = { Key: 'a', Value: { Ref: 'B' } };
    const literal = { Key: 'b', Value: 'v' };
    mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack', region: 'us-east-1' }]);
    mockGetState.mockResolvedValueOnce(
      makeState({
        Param: {
          ...rawIntrinsicResource(),
          properties: { Name: 'n', Tags: [raw, literal] },
          observedProperties: { Name: 'n', Tags: [literal, raw] },
        },
      })
    );
    mockRegistryGetProvider.mockReturnValue({
      readCurrentState: async () => ({ Name: 'n', Tags: [literal, { Key: 'a', Value: 'live' }] }),
      update,
    });

    await runDrift(['TestStack', '--revert', '--yes']);

    expect(update).not.toHaveBeenCalled();
    expect(errorSpy.mock.calls.map((c) => String(c[0])).join('\n')).toContain('refused to revert');
  });

  it('refuses even when the overlay MERGE fuses the intrinsic with a live record', async () => {
    // PR 2912 review, round 1 major: on exactly this population
    // (`observedProperties` undefined) the overlay routes drifted keys
    // through `mergeUntemplatedValue`, whose key-merge fuses `{Ref:'X'}`
    // with a live `{A:1}` into the multi-key `{A:1, Ref:'X'}` — invisible
    // to a single-key scan of the MERGED bag. The scan therefore reads the
    // BASELINE, where the intrinsic is still single-key.
    const update = vi.fn();
    mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack', region: 'us-east-1' }]);
    mockGetState.mockResolvedValueOnce(
      makeState({
        Param: {
          physicalId: '/app/joined',
          resourceType: PARAM_TYPE,
          properties: { Name: '/app/joined', Cfg: { Ref: 'SomeResource' } },
        },
      })
    );
    mockRegistryGetProvider.mockReturnValue({
      readCurrentState: async () => ({ Name: '/app/joined', Cfg: { A: 1 } }),
      update,
    });

    await runDrift(['TestStack', '--revert', '--yes']);

    expect(update).not.toHaveBeenCalled();
    const errored = errorSpy.mock.calls.map((c) => String(c[0])).join('\n');
    expect(errored).toContain('refused to revert Cfg');
    expect(errored).toContain('unresolved CloudFormation intrinsic');
  });

  it('MASKS a secret-bearing property NAME in the intrinsic refusal message', async () => {
    // PR 2912 security review M1: the refused paths are baseline KEYS, and a
    // key can carry a resolved secret's plaintext. The message must go
    // through `maskSecretsInText` like every other reader on this path.
    const update = vi.fn();
    mockSecretsManagerSend.mockImplementation(async () => ({
      SecretString: JSON.stringify({ password: SECRET_PLAINTEXT }),
    }));
    mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack', region: 'us-east-1' }]);
    mockGetState.mockResolvedValueOnce(
      makeState({
        Param: {
          physicalId: '/app/joined',
          resourceType: PARAM_TYPE,
          properties: {
            Name: '/app/joined',
            // Resolves into the secrets map, so the masker has a needle...
            Value: SECRET_EXPR,
            // ...and the same plaintext leaked into a property NAME above an
            // intrinsic leaf, so the refusal path contains it.
            Cfg: { [SECRET_PLAINTEXT]: { Ref: 'SomeResource' } },
          },
        },
      })
    );
    mockRegistryGetProvider.mockReturnValue({
      readCurrentState: async () => ({
        Name: '/app/joined',
        Value: SECRET_PLAINTEXT,
        Cfg: { other: 1 },
      }),
      update,
    });

    await runDrift(['TestStack', '--revert', '--yes']);

    expect(update).not.toHaveBeenCalled();
    const errored = errorSpy.mock.calls.map((c) => String(c[0])).join('\n');
    expect(errored).toContain('refused to revert');
    expect(errored).not.toContain(SECRET_PLAINTEXT);
  });

  it('the refusal fires BEFORE the per-resource warnings — a refused resource is promised nothing', async () => {
    // PR 2912 round 2 (MEDIUM): the ordering claim in the code was unpinned.
    // A resource that will be REFUSED must not first emit the masked-path
    // warning ("cannot revert ... left as AWS has it") or the token warning
    // ("[revert] ... left UNCHANGED by this revert") — nothing is written at
    // all, so both promises would be false. This fixture arms BOTH warning
    // populations on the refused resource: a drifted key whose name carries
    // the mask, and a surviving unresolvable token in the baseline.
    const update = vi.fn();
    mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack', region: 'us-east-1' }]);
    mockGetState.mockResolvedValueOnce(
      makeState({
        Param: {
          physicalId: '/app/joined',
          resourceType: PARAM_TYPE,
          properties: {
            Name: '/app/joined',
            [`Tok${SECRET_MASK}Key`]: 'baseline-a',
            Value: { 'Fn::Join': ['', ['arn:aws:s3:::', 'bucket']] },
            Url: '{{resolve:notaservice:/cdkd/2912/order}}',
          },
        },
      })
    );
    mockRegistryGetProvider.mockReturnValue({
      readCurrentState: async () => ({
        Name: '/app/joined',
        [`Tok${SECRET_MASK}Key`]: 'edited-b',
        Value: 'the-live-resolved-value',
        Url: '{{resolve:notaservice:/cdkd/2912/order}}',
      }),
      update,
    });

    await runDrift(['TestStack', '--revert', '--yes']);

    expect(update).not.toHaveBeenCalled();
    const errored = errorSpy.mock.calls.map((c) => String(c[0])).join('\n');
    expect(errored).toContain('refused to revert Value');
    const warned = warnSpy.mock.calls.map((c) => String(c[0])).join('\n');
    expect(warned).not.toContain('cannot revert');
    expect(warned).not.toContain('[revert]');
  });

  it('an OBSERVED baseline is never scanned — a readback value shaped like an intrinsic reverts normally', async () => {
    // PR 2912 review: `observedProperties` is READBACK-derived, so a
    // single-key map literally named `Ref` there is a real AWS value (a
    // config map, an env var). Refusing on it would pin the resource
    // unrevertable forever — the prescribed remedy re-records the same
    // readback. The scan is therefore gated on the raw-`properties`
    // fallback, the only provenance that can hold a genuine intrinsic.
    const refShaped = { Ref: 'not-an-intrinsic-here' };
    const update = vi.fn().mockResolvedValue({ physicalId: '/app/cfg' });
    mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack', region: 'us-east-1' }]);
    mockGetState.mockResolvedValueOnce(
      makeState({
        Param: {
          physicalId: '/app/cfg',
          resourceType: PARAM_TYPE,
          properties: { Name: '/app/cfg', Cfg: refShaped, Description: 'from-template' },
          observedProperties: { Name: '/app/cfg', Cfg: refShaped, Description: 'from-template' },
        },
      })
    );
    mockRegistryGetProvider.mockReturnValue({
      readCurrentState: async () => ({
        Name: '/app/cfg',
        // `Cfg` itself drifted: AWS now reports a different single-key
        // Ref-shaped map, so the drifted subtree the overlay sources from
        // the baseline IS the intrinsic-shaped value.
        Cfg: { Ref: 'edited-in-console' },
        Description: 'from-template',
      }),
      update,
    });

    await runDrift(['TestStack', '--revert', '--yes']);

    expect(update).toHaveBeenCalledTimes(1);
    const sent = update.mock.calls[0]![3] as Record<string, unknown>;
    expect(sent['Cfg']).toEqual(refShaped);
  });

  it('the mask refusal names all THREE causes and their remedies (issue #2881)', async () => {
    // A mask in the baseline has three writers, and the record does not say
    // which: a NoEcho custom resource, the Fn::Base64 encoding of a secret
    // (#2759 / #3119), and the #2852 fail-closed walk. A message asserting the
    // NoEcho cause prescribed a nonce bump that does nothing for the other two.
    const update = vi.fn();
    mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack', region: 'us-east-1' }]);
    mockGetState.mockResolvedValueOnce(
      makeState({
        Param: {
          physicalId: '/app/token',
          resourceType: PARAM_TYPE,
          properties: { Name: '/app/token', Value: SECRET_MASK, Description: 'from-template' },
        },
      })
    );
    mockRegistryGetProvider.mockReturnValue({
      readCurrentState: async () => ({ Name: '/app/token', Description: 'from-template' }),
      update,
    });

    await runDrift(['TestStack', '--revert', '--yes']);

    expect(update).not.toHaveBeenCalled();
    const errored = errorSpy.mock.calls.map((c) => String(c[0])).join('\n');
    expect(errored).toContain('refused to revert');
    // Cause 1 + its remedy, still present for the population it was written
    // for...
    expect(errored).toContain('NoEcho custom-resource value');
    expect(errored).toContain('nonce');
    // ...cause 2, which no custom resource is behind...
    expect(errored).toContain('the Fn::Base64 encoding of a secret value');
    // ...cause 3, the one the old message misattributed...
    expect(errored).toContain('could not certify');
    // ...each non-NoEcho cause with its OWN remedy: the Base64 encoding is
    // sent again, an uncertified position is re-captured (a change need not
    // resend a value there)...
    expect(errored).toContain('which sends it the encoded value again');
    expect(errored).toContain('so its baseline is re-captured');
    // ...and the no-change deploy scoped to THIS REFUSAL, since no deploy
    // clears a NoEcho or Base64 mask itself (the --accept refusal says so).
    expect(errored).toContain('so it resolves this refusal for none of them');
    expect(errored).not.toContain('clears none of them');
    expect(errored).not.toContain('Two causes');
    // ...and no assertion of a SINGLE cause: the old parenthetical claimed the
    // mask IS a NoEcho value.
    expect(errored).not.toContain('(a NoEcho custom-resource value)');
  });
});

// -------------------------------------------------------- #2899 / #2939 --
//
// Two small `drift.ts` fixes that share this harness because each is only
// observable through the command: the private `resolveStateSecretExpressions`
// walk (#2899) and the rules constant the `--accept` / `--revert` writers
// select by destination (#2939). The third fix of the same PR, #2897's
// `deepEqualUnordered` guard, is pinned in `drift-masked-leaf-preserve.test.ts`
// through `collectNarrowedTopLevelKeys`; its `--accept` post-write observation
// had NO case here until issue #3121, because the drift normalisers flattened
// a non-plain readback value (a `Date`) to `{}` before the check ran. The
// `#3121` Date case at the end of this describe pins the persisted ISO value
// on a resource with NO recorded secret; the post-write warning itself is a
// regression guard there (see that case), and the `#2427` case after it pins
// the same persisted ISO value on a resource WITH a recorded secret.
describe('cdkd drift — the state-baseline walk and the destination-selected rules constant', () => {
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
    mockSecretsManagerSend.mockClear();
    mockSecretsManagerSend.mockImplementation(async (command: { input?: { SecretId?: string } }) =>
      command?.input?.SecretId === 'cdkd-other-secret'
        ? { SecretString: JSON.stringify({ password: OTHER_PLAINTEXT }) }
        : { SecretString: JSON.stringify({ password: SECRET_PLAINTEXT }) }
    );
    mockSsmSend.mockClear();
    mockSsmSend.mockImplementation(async (command: { input?: { Name?: string } }) =>
      command?.input?.Name === '/cdkd/test/public'
        ? { Parameter: { Value: PUBLIC_SSM_VALUE, Type: 'String' } }
        : { Parameter: { Value: SECURE_PLAINTEXT, Type: 'SecureString' } }
    );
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

  // --- #2899 -----------------------------------------------------------------
  //
  // `resolveStateSecretExpressions` rebuilt every object node onto a `{}`
  // literal. Its input is the `JSON.parse`d state baseline, the one producer
  // of an OWN `__proto__` key, and assigning that key onto a literal SETS the
  // node's prototype and DROPS the key. Two consequences chain, both pinned
  // below through `--revert`: the member vanishes from the payload
  // `provider.update` ships, and the polluted node fails `hasPlainPrototype`,
  // so the token preserve walk returns it BY IDENTITY and never reaches the
  // whole-token leaf inside it. The baseline must carry a reference for the
  // walk to rebuild at all (a reference-free bag returns by identity), so the
  // fixture keeps the secret reference beside the exotic key.
  //
  // The key sits one level DOWN (`Environment.__proto__`) beside a drifting
  // sibling: when this case was written a TOP-LEVEL `__proto__` could not
  // drift (the comparison chain's normalisers rebuilt both sides onto `{}`
  // literals and dropped it symmetrically). Issue #3121 closed that, and the
  // `#3121` cases below pin the top-level key through the command; this one
  // keeps its shape because its subject is the REVERT walk, not detection.

  /** The observed baseline as `JSON.parse` yields it: `Environment.__proto__` is an OWN key. */
  function protoKeyedBaseline(): Record<string, unknown> {
    return JSON.parse(
      '{"FunctionName":"fn","Environment":{"__proto__":{"polluted":"base"},' +
        `"Variables":{"SECRET_PASSWORD":${JSON.stringify(SECRET_EXPR)},"PLAIN":"ok",` +
        `"URL":${JSON.stringify(UNSUPPORTED_EXPR)}}}}`
    ) as Record<string, unknown>;
  }

  it('#2899: --revert ships the own __proto__ member of a rebuilt node, on an ordinary prototype', async () => {
    const baseline = protoKeyedBaseline();
    // The fixture's own guard: the input really carries the key as an OWN key.
    expect(Object.hasOwn(baseline['Environment'] as object, '__proto__')).toBe(true);
    const update = vi.fn().mockResolvedValue({ physicalId: 'fn' });
    mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack', region: 'us-east-1' }]);
    mockGetState.mockResolvedValueOnce(makeState({ Consumer: lambdaResource(baseline) }));
    mockRegistryGetProvider.mockReturnValue({
      readCurrentState: async () => ({
        FunctionName: 'fn',
        Environment: {
          Variables: {
            SECRET_PASSWORD: SECRET_PLAINTEXT,
            PLAIN: 'edited-in-the-console',
            URL: LIVE_AT_UNSUPPORTED,
          },
        },
      }),
      update,
    });

    await runDrift(['TestStack', '--revert', '--yes']);

    expect(update).toHaveBeenCalledTimes(1);
    const sent = update.mock.calls[0]![3] as Record<string, unknown>;
    const env = sent['Environment'] as Record<string, unknown>;
    // Consequence 1: the member is an OWN key of the node the payload carries,
    // round-tripped by `JSON.stringify`, and NOT the node's prototype.
    expect(Object.hasOwn(env, '__proto__')).toBe(true);
    expect(env['__proto__']).toEqual({ polluted: 'base' });
    expect((env as { polluted?: unknown }).polluted).toBeUndefined();
    expect(JSON.stringify(sent)).toContain('"__proto__":{"polluted":"base"}');
    // Consequence 2: the node is PLAIN again, so the token preserve walk
    // descends it and the unresolvable token takes the live value instead of
    // shipping the literal (pre-fix the polluted node came back by identity).
    const vars = env['Variables'] as Record<string, unknown>;
    expect(vars['URL']).toBe(LIVE_AT_UNSUPPORTED);
    // Control that the walk really rebuilt this bag: the secret leaf beside
    // the exotic key arrives RESOLVED and the sibling drift is reverted.
    expect(vars['SECRET_PASSWORD']).toBe(SECRET_PLAINTEXT);
    expect(vars['PLAIN']).toBe('ok');
  });

  // --- #3121 -----------------------------------------------------------------
  //
  // The comparison chain's canonicalizers (`drift-normalize.ts`,
  // `drift-principal-normalize.ts`, `cc-api-strip.ts`) rebuilt every object
  // node onto a `{}` literal on BOTH comparison sides: an own `__proto__` key
  // became the prototype and was dropped symmetrically (a drift there was
  // invisible), and a `Date` readback was flattened to `{}` before the
  // comparator saw it (phantom drift against an ISO-string baseline, and
  // `--accept` persisted the `{}`). Both pinned through the command — the
  // per-function cases are in the analyzer suites.

  it('#3121: a drift at a TOP-LEVEL key literally named __proto__ is detected and reported', async () => {
    const baseline = JSON.parse(
      '{"FunctionName":"fn","__proto__":{"polluted":"base"}}'
    ) as Record<string, unknown>;
    expect(Object.getOwnPropertyNames(baseline)).toContain('__proto__');
    mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack', region: 'us-east-1' }]);
    mockGetState.mockResolvedValueOnce(
      makeState({
        Consumer: {
          physicalId: 'fn',
          resourceType: LAMBDA_TYPE,
          properties: { FunctionName: 'fn' },
          observedProperties: baseline,
        },
      })
    );
    mockRegistryGetProvider.mockReturnValue({
      readCurrentState: async () =>
        JSON.parse('{"FunctionName":"fn","__proto__":{"polluted":"live"}}') as Record<
          string,
          unknown
        >,
    });

    const { output } = await runDrift(['TestStack', '--json']);

    const payload = JSON.parse(output) as Array<{
      drifted: Array<{ changes: Array<{ path: string; stateValue: unknown; awsValue: unknown }> }>;
    }>;
    expect(payload[0]!.drifted).toHaveLength(1);
    const change = payload[0]!.drifted[0]!.changes.find((c) => c.path === '__proto__.polluted');
    expect(change).toEqual({ path: '__proto__.polluted', stateValue: 'base', awsValue: 'live' });
  });

  it('#3121: a Date readback reaches the comparator as a Date, and --accept persists its ISO form', async () => {
    const when = new Date('2026-09-14T00:00:00.000Z');
    mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack', region: 'us-east-1' }]);
    mockGetState.mockResolvedValueOnce(
      makeState({
        Consumer: {
          physicalId: 'fn',
          resourceType: LAMBDA_TYPE,
          properties: { FunctionName: 'fn' },
          observedProperties: { FunctionName: 'fn', Outer: { When: '2026-09-13T00:00:00.000Z' } },
        },
      })
    );
    mockRegistryGetProvider.mockReturnValue({
      readCurrentState: async () => ({ FunctionName: 'fn', Outer: { When: when } }),
    });

    await runDrift(['TestStack', '--accept', '--yes']);

    expect(mockSaveState).toHaveBeenCalledTimes(1);
    const saved = mockSaveState.mock.calls[0]![2];
    const observed = saved.resources['Consumer']!.observedProperties as {
      Outer: { When: unknown };
    };
    // Pre-fix the accepted value was a fresh `{}` — the flattened stand-in —
    // and the baseline persisted `{}` at this path (measured: `Received: "{}"`
    // under the revert). Now the Date itself is what was accepted, so the
    // record round-trips it as its ISO string. THIS assertion is the
    // discriminator for the canonicalizer fix; whether the NEXT run compares
    // that string equal to the readback's `Date` is the comparator's job and
    // is pinned by the run-2 case below.
    expect(JSON.stringify(observed.Outer.When)).toBe('"2026-09-14T00:00:00.000Z"');
    // A regression GUARD, not a discriminator: the #2897 post-write check
    // calls a non-plain value equal only to ITSELF, and here it saw the very
    // instance it accepted. Pre-fix it stayed silent too (both sides were the
    // same `{}`, and `deepEqualUnordered` answers plain-vs-plain by keys), so
    // this line cannot go red under this PR's mutations; it pins that the
    // fix did not START the warning on a clean accept. Scope: this resource
    // records NO secret, so the redaction value walk never runs; the
    // secret-bearing twin is the #2427 case below.
    expect(warnSpy.mock.calls.map((c) => String(c[0])).join('\n')).not.toContain(
      'was NOT recorded'
    );
  });

  it('#2427: on a resource that RECORDS a secret, --accept persists the Date readback as its ISO form', async () => {
    // The twin of the case above with a populated secrets map: the redaction
    // VALUE walk now runs over the accepted bag, and it rebuilt every object
    // it walked — a `Date` has no own entries, so the baseline got `{}`.
    const when = new Date('2026-09-14T00:00:00.000Z');
    const baseline = {
      FunctionName: 'fn',
      Environment: { Variables: { SECRET_PASSWORD: SECRET_EXPR, PLAIN: 'ok' } },
      LastModified: '2026-09-13T00:00:00.000Z',
    };
    mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack', region: 'us-east-1' }]);
    mockGetState.mockResolvedValueOnce(makeState({ Consumer: lambdaResource(baseline) }));
    mockRegistryGetProvider.mockReturnValue({
      readCurrentState: async () => ({
        FunctionName: 'fn',
        Environment: { Variables: { SECRET_PASSWORD: SECRET_PLAINTEXT, PLAIN: 'ok' } },
        LastModified: when,
      }),
    });

    await runDrift(['TestStack', '--accept', '--yes']);

    expect(mockSaveState).toHaveBeenCalledTimes(1);
    const persisted = JSON.stringify(mockSaveState.mock.calls[0]![2]);
    // The control: the secret really was in the map, so the walk ran and
    // redacted the resolved leaf back to its expression.
    expect(persisted).not.toContain(SECRET_PLAINTEXT);
    const observed = (JSON.parse(persisted) as StackState).resources['Consumer']!
      .observedProperties as Record<string, unknown>;
    expect((observed['Environment'] as { Variables: Record<string, unknown> }).Variables).toEqual({
      SECRET_PASSWORD: SECRET_EXPR,
      PLAIN: 'ok',
    });
    // Pre-fix: `{}`.
    expect(observed['LastModified']).toBe('2026-09-14T00:00:00.000Z');
    // Pre-fix the post-write check compared the rebuilt `{}` against the
    // readback's Date and warned that the accept did not land.
    expect(warnSpy.mock.calls.map((c) => String(c[0])).join('\n')).not.toContain(
      'was NOT recorded'
    );
  });

  it('#3121: run 2 after --accept compares the persisted ISO string equal to the same Date readback (0 drift)', async () => {
    // The parent review's finding: with the canonicalizers returning the
    // Date by identity, run 1 accepted it and persisted its ISO string, and
    // run 2 then compared `'2026-...'` against a `Date` -- a `typeof`
    // mismatch in `deepEqual`, reported as drift FOREVER (the pre-fix `{}`
    // at least converged with itself). `drift-calculator.ts` now folds a
    // non-plain `toJSON` value to its JSON form before comparing.
    const when = new Date('2026-09-14T00:00:00.000Z');
    const readback = async () => ({ FunctionName: 'fn', Outer: { When: when } });
    mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack', region: 'us-east-1' }]);
    mockGetState.mockResolvedValueOnce(
      makeState({
        Consumer: {
          physicalId: 'fn',
          resourceType: LAMBDA_TYPE,
          properties: { FunctionName: 'fn' },
          observedProperties: { FunctionName: 'fn', Outer: { When: '2026-09-13T00:00:00.000Z' } },
        },
      })
    );
    mockRegistryGetProvider.mockReturnValue({ readCurrentState: readback });
    await runDrift(['TestStack', '--accept', '--yes']);
    expect(mockSaveState).toHaveBeenCalledTimes(1);
    // The record as run 2 reads it back: a JSON round-trip, exactly what S3
    // hands the next command (the in-memory Date must not leak across).
    const persisted = JSON.parse(JSON.stringify(mockSaveState.mock.calls[0]![2])) as StackState;
    expect(
      (persisted.resources['Consumer']!.observedProperties as { Outer: { When: unknown } }).Outer
        .When
    ).toBe('2026-09-14T00:00:00.000Z');

    // Run 2: the same Date comes back from AWS.
    mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack', region: 'us-east-1' }]);
    mockGetState.mockResolvedValueOnce({ state: persisted, etag: '"etag-2"' });
    const { output } = await runDrift(['TestStack', '--json']);

    const payload = JSON.parse(output) as Array<{
      drifted: Array<{ logicalId: string; changes: Array<{ path: string }> }>;
      clean: Array<{ logicalId: string }>;
    }>;
    expect(payload[0]!.drifted).toEqual([]);
    expect(payload[0]!.clean.map((c) => c.logicalId)).toEqual(['Consumer']);
  });

  it('#3121: the same convergence for a Date INSIDE AN ARRAY, which only deepEqual folds (PR #3148 delta review)', async () => {
    // `diffAt` descends objects itself, so the case above exercises only its
    // own fold; an array is compared by `deepEqual` and never descended, so a
    // `Date` element reaches ONLY `deepEqual`'s fold. Deleting that fold left
    // every existing case green (delta probe) -- this one goes RED. Run 2's
    // readback is a FRESH Date instance so identity cannot be the pass route.
    const when = new Date('2026-09-14T00:00:00.000Z');
    let readbackWhen = when;
    const readback = async () => ({ FunctionName: 'fn', Items: [{ At: readbackWhen }] });
    mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack', region: 'us-east-1' }]);
    mockGetState.mockResolvedValueOnce(
      makeState({
        Consumer: {
          physicalId: 'fn',
          resourceType: LAMBDA_TYPE,
          properties: { FunctionName: 'fn' },
          observedProperties: { FunctionName: 'fn', Items: [{ At: '2026-09-13T00:00:00.000Z' }] },
        },
      })
    );
    mockRegistryGetProvider.mockReturnValue({ readCurrentState: readback });
    await runDrift(['TestStack', '--accept', '--yes']);
    expect(mockSaveState).toHaveBeenCalledTimes(1);
    const persisted = JSON.parse(JSON.stringify(mockSaveState.mock.calls[0]![2])) as StackState;
    expect(
      (persisted.resources['Consumer']!.observedProperties as { Items: Array<{ At: unknown }> })
        .Items[0]!.At
    ).toBe('2026-09-14T00:00:00.000Z');

    readbackWhen = new Date(when.getTime());
    mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack', region: 'us-east-1' }]);
    mockGetState.mockResolvedValueOnce({ state: persisted, etag: '"etag-2"' });
    const { output } = await runDrift(['TestStack', '--json']);
    const payload = JSON.parse(output) as Array<{
      drifted: Array<{ logicalId: string }>;
      clean: Array<{ logicalId: string }>;
    }>;
    expect(payload[0]!.drifted).toEqual([]);
    expect(payload[0]!.clean.map((c) => c.logicalId)).toEqual(['Consumer']);
  });

  // --- #2939 -----------------------------------------------------------------
  //
  // `--accept` re-redacts the bag it persists and passed the NON-failing
  // `STATE_SOURCED_READBACK_RULES` unconditionally, though the bag IS a drift
  // baseline (`observedProperties`), where an uncertifiable position must be
  // masked rather than left holding a stored plaintext. Since go-to-k/cdkd#6125
  // every accept writes `observedProperties` — a record with no baseline gets
  // one captured from the readback — so the fail-closed constant applies to both
  // record shapes. One case per shape.

  it('#2939: on the observedProperties arm, a stored plaintext at an UNPAIRABLE position is MASKED', async () => {
    // A pre-#2852 record: `observedProperties` holds last week's (rotated-away)
    // plaintext at a position the walk cannot pair — the source spells a
    // scalar reference where the baseline holds a CONTAINER — so the value map
    // (today's secret) cannot name it and only the fail-closed refusal can.
    // Accepting an UNRELATED key re-persists the whole bag.
    const STALE = 'cdkd-stale-rotated-away-pw-2939';
    mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack', region: 'us-east-1' }]);
    mockGetState.mockResolvedValueOnce(
      makeState({
        Consumer: lambdaResource({
          FunctionName: 'fn',
          Environment: { Variables: { SECRET_PASSWORD: { Nested: STALE }, PLAIN: 'ok' } },
        }),
      })
    );
    mockRegistryGetProvider.mockReturnValue({
      readCurrentState: async () => ({
        FunctionName: 'fn',
        Environment: { Variables: { SECRET_PASSWORD: { Nested: STALE }, PLAIN: 'edited' } },
      }),
    });

    await runDrift(['TestStack', '--accept', '--yes']);

    expect(mockSaveState).toHaveBeenCalledTimes(1);
    const saved = mockSaveState.mock.calls[0]![2];
    expect(JSON.stringify(saved)).not.toContain(STALE);
    const observed = saved.resources['Consumer']!.observedProperties as {
      Environment: { Variables: Record<string, unknown> };
    };
    expect(observed.Environment.Variables['SECRET_PASSWORD']).toEqual({ Nested: SECRET_MASK });
    // The unrelated accept still happened — the mask is not a veto.
    expect(observed.Environment.Variables['PLAIN']).toBe('edited');
    // `properties` is untouched: the destination was the observed baseline.
    expect(JSON.stringify(saved.resources['Consumer']!.properties)).not.toContain(SECRET_MASK);
  });

  it('#2939 / #6125: a record with NO observed baseline gets one, masked at an uncertifiable position', async () => {
    // A PUBLIC ssm reference in `properties` (the `cdkd import` warn path)
    // whose live value came back as a container lands at a position the walk
    // cannot pair. The accepted bag is a baseline captured from the readback, so
    // the fail-closed constant masks it — and the user is told the value was
    // not recorded. `properties` keep the reference: a mask there would block
    // `cdkd export` and the rollback replay, and the readback there would be
    // the next deploy's previous side.
    mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack', region: 'us-east-1' }]);
    const properties = {
      FunctionName: 'fn',
      Environment: { Variables: { CFG: PUBLIC_SSM_EXPR, PLAIN: 'ok' } },
    };
    mockGetState.mockResolvedValueOnce(
      makeState({
        Consumer: { physicalId: 'fn', resourceType: LAMBDA_TYPE, properties },
      })
    );
    mockRegistryGetProvider.mockReturnValue({
      readCurrentState: async () => ({
        FunctionName: 'fn',
        Environment: { Variables: { CFG: { Nested: 'live-cfg-2939' }, PLAIN: 'ok' } },
      }),
    });

    await runDrift(['TestStack', '--accept', '--yes']);

    expect(mockSaveState).toHaveBeenCalledTimes(1);
    const saved = mockSaveState.mock.calls[0]![2];
    const record = saved.resources['Consumer']!;
    expect(record.properties).toEqual(properties);
    const observed = record.observedProperties as {
      Environment: { Variables: Record<string, unknown> };
    };
    expect(observed.Environment.Variables['CFG']).toEqual({ Nested: SECRET_MASK });
    expect(observed.Environment.Variables['PLAIN']).toBe('ok');
    const warned = warnSpy.mock.calls.map((c) => String(c[0])).join('\n');
    expect(warned).toContain("'Environment.Variables.CFG' was NOT recorded");
  });

  it('#6125: a baseline captured from the readback keeps an UNDRIFTED secret as its expression', async () => {
    // The seed is the live readback, which carries the RESOLVED secret at a
    // position that did not drift. Only the redaction against `properties`
    // turns it back into the expression; skipping it for a record with no
    // baseline would persist the plaintext with nothing in the report to show.
    mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack', region: 'us-east-1' }]);
    const resource = lambdaResource();
    delete resource.observedProperties;
    mockGetState.mockResolvedValueOnce(makeState({ Consumer: resource }));
    mockRegistryGetProvider.mockReturnValue({
      readCurrentState: async () => awsEnv({ PLAIN: 'x' }),
    });

    await runDrift(['TestStack', '--accept', '--yes']);

    expect(mockSaveState).toHaveBeenCalledTimes(1);
    const saved = mockSaveState.mock.calls[0]![2];
    expect(JSON.stringify(saved)).not.toContain(SECRET_PLAINTEXT);
    const record = saved.resources['Consumer']!;
    const observed = record.observedProperties as {
      Environment: { Variables: Record<string, unknown> };
    };
    expect(observed.Environment.Variables['SECRET_PASSWORD']).toBe(SECRET_EXPR);
    expect(observed.Environment.Variables['PLAIN']).toBe('x');
    expect(record.properties).toEqual(lambdaResource().properties);
  });

  it('#2939 sibling: the --revert narrowing write masks an UNPAIRABLE echo on the observed arm', async () => {
    // The `--revert` narrowing write (#1644) is the other `drift.ts` writer
    // that passed the non-failing constant. A VALUE from its delta is persisted
    // only into `observedProperties` (the `properties` arm takes drops alone),
    // so wherever a redacted value lands it lands in a drift baseline. Here the
    // provider echoes the secret position back as a CONTAINER holding a value
    // the map cannot name (a rotated-away plaintext); the source spells a
    // scalar reference there, so the position cannot be paired — the readback
    // constant persisted the echo in the clear, the baseline constant masks it.
    const ROTATED_UNKNOWN = 'cdkd-rotated-unknown-echo-2939';
    const update = vi.fn().mockResolvedValue({
      physicalId: 'fn',
      effectiveProperties: {
        FunctionName: 'fn',
        Environment: { Variables: { SECRET_PASSWORD: { Nested: ROTATED_UNKNOWN }, PLAIN: 'ok' } },
      },
    });
    mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack', region: 'us-east-1' }]);
    mockGetState.mockResolvedValueOnce(makeState({ Consumer: lambdaResource() }));
    mockRegistryGetProvider.mockReturnValue({
      readCurrentState: async () => awsEnv({ SECRET_PASSWORD: 'tampered-in-the-console' }),
      update,
    });

    await runDrift(['TestStack', '--revert', '--yes']);

    expect(update).toHaveBeenCalledTimes(1);
    expect(mockSaveState).toHaveBeenCalledTimes(1);
    const saved = mockSaveState.mock.calls[0]![2];
    expect(JSON.stringify(saved)).not.toContain(ROTATED_UNKNOWN);
    const observed = saved.resources['Consumer']!.observedProperties as {
      Environment: { Variables: Record<string, unknown> };
    };
    // The narrowing WAS recorded (the container shape landed) — masked inside.
    expect(observed.Environment.Variables['SECRET_PASSWORD']).toEqual({ Nested: SECRET_MASK });
    expect(observed.Environment.Variables['PLAIN']).toBe('ok');
    // `properties` is untouched: a value never lands on that arm.
    expect(saved.resources['Consumer']!.properties).toEqual(lambdaResource().properties);
  });
});

/**
 * go-to-k/cdkd#4810: a reader holding a copy of a queue's physical id (its URL)
 * where the queue is NAMED from the secret, so the URL embeds the plaintext the
 * reader's own literal reference resolves to. Drift resolves with no resource
 * records, so nothing recorded that copy, and both writes rewrote it into
 * `https://sqs.../{{resolve:...}}`, which a destroy or a later update then
 * sends to AWS. Every physical id of the stack now seeds the bag's copies.
 */
describe('cdkd drift keeps a reader copy of a secret-named physical id (go-to-k/cdkd#4810)', () => {
  const URL = `https://sqs.us-east-1.amazonaws.com/123456789012/${SECRET_PLAINTEXT}`;
  const QUEUE_TYPE = 'AWS::SQS::Queue';
  const queue = (): ResourceState => ({
    physicalId: URL,
    resourceType: QUEUE_TYPE,
    properties: { QueueName: SECRET_EXPR },
    observedProperties: { QueueName: SECRET_EXPR },
  });
  const readerBag = (): Record<string, unknown> => ({
    FunctionName: 'fn',
    Environment: { Variables: { QUEUE_URL: URL, SECRET_PASSWORD: SECRET_EXPR, PLAIN: 'ok' } },
  });
  const reader = (): ResourceState => ({
    physicalId: 'fn',
    resourceType: LAMBDA_TYPE,
    properties: readerBag(),
    observedProperties: readerBag(),
    attributes: { QueueUrlCopy: URL, Version: '1' },
  });
  const readback = () => ({
    FunctionName: 'fn',
    Environment: {
      Variables: { QUEUE_URL: URL, SECRET_PASSWORD: SECRET_PLAINTEXT, PLAIN: 'edited' },
    },
  });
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
    resetAccountInfoCache();
    exitSpy = vi.spyOn(process, 'exit').mockImplementation((() => {
      throw new Error('__exit__');
    }) as never);
  });

  afterEach(() => {
    exitSpy.mockRestore();
  });

  const providers = (lambda: Record<string, unknown>) => {
    mockRegistryGetProvider.mockImplementation((type: string) =>
      type === QUEUE_TYPE
        ? { readCurrentState: async () => ({ QueueName: SECRET_PLAINTEXT }) }
        : lambda
    );
  };

  it('--accept keeps the reader copy of the queue URL, and the literal reference as the reference', async () => {
    mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack', region: 'us-east-1' }]);
    mockGetState.mockResolvedValueOnce(makeState({ Queue: queue(), Reader: reader() }));
    providers({ readCurrentState: async () => readback() });

    await runDrift(['TestStack', '--accept', '--yes']);

    expect(mockSaveState).toHaveBeenCalledTimes(1);
    const saved = mockSaveState.mock.calls[0]![2].resources['Reader']!.observedProperties as {
      Environment: { Variables: Record<string, unknown> };
    };
    // Premise: the accept wrote the edit.
    expect(saved.Environment.Variables['PLAIN']).toBe('edited');
    expect(saved.Environment.Variables['SECRET_PASSWORD']).toBe(SECRET_EXPR);
    expect(saved.Environment.Variables['QUEUE_URL']).toBe(URL);
  });

  it('the drift REPORT still prints a drifted copy in its reference form (the copies are scoped to the write)', async () => {
    // Review M3 on PR #4817: the bag also redacts the report, which must keep
    // rewriting the secret's text inside a physical id it prints.
    const drifted = (): ResourceState => ({
      ...reader(),
      properties: { ...readerBag(), Environment: { Variables: { QUEUE_URL: 'old', SECRET_PASSWORD: SECRET_EXPR, PLAIN: 'ok' } } },
      observedProperties: { ...readerBag(), Environment: { Variables: { QUEUE_URL: 'old', SECRET_PASSWORD: SECRET_EXPR, PLAIN: 'ok' } } },
    });
    mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack', region: 'us-east-1' }]);
    mockGetState.mockResolvedValueOnce(makeState({ Queue: queue(), Reader: drifted() }));
    providers({ readCurrentState: async () => readback() });

    const { output } = await runDrift(['TestStack']);

    // Premise: the copy's drift is reported.
    expect(output).toContain('Environment.Variables.QUEUE_URL');
    expect(output).not.toContain(SECRET_PLAINTEXT);
  });

  it("--revert keeps a record's OWN name in reference form in its attributes (a deploy records no self-copy)", async () => {
    // Review minor-B on PR #4817: a producer NAMED from the secret through an
    // `Fn::Sub`, whose own id embeds the plaintext. Only OTHER records' ids are
    // copies, so its ARN attribute is still written in reference form.
    const own = `${SECRET_PLAINTEXT}-fn`;
    const producerBag = (name: string, plain: string): Record<string, unknown> => ({
      FunctionName: name,
      Environment: { Variables: { PLAIN: plain } },
    });
    const arn = (name: string) => `arn:aws:lambda:us-east-1:123456789012:function:${name}`;
    mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack', region: 'us-east-1' }]);
    mockGetState.mockResolvedValueOnce(
      makeState({
        Producer: {
          physicalId: own,
          resourceType: LAMBDA_TYPE,
          properties: producerBag(`${SECRET_EXPR}-fn`, 'ok'),
          observedProperties: producerBag(`${SECRET_EXPR}-fn`, 'ok'),
          attributes: { Arn: arn(`${SECRET_EXPR}-fn`), Version: '1' },
        },
      })
    );
    const update = vi.fn().mockResolvedValue({
      physicalId: own,
      attributes: { Arn: arn(own), Version: '2' },
    });
    providers({ readCurrentState: async () => producerBag(own, 'edited'), update });

    await runDrift(['TestStack', '--revert', '--yes']);

    expect(update).toHaveBeenCalledTimes(1);
    expect(mockSaveState).toHaveBeenCalledTimes(1);
    const saved = mockSaveState.mock.calls[0]![2].resources['Producer']!;
    expect(saved.attributes?.['Version']).toBe('2');
    expect(saved.attributes?.['Arn']).toBe(arn(`${SECRET_EXPR}-fn`));
  });

  it("--revert keeps the reader copy of the queue URL in the provider's attributes", async () => {
    mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack', region: 'us-east-1' }]);
    mockGetState.mockResolvedValueOnce(makeState({ Queue: queue(), Reader: reader() }));
    const update = vi.fn().mockResolvedValue({
      physicalId: 'fn',
      // A new version, so the revert writes the record.
      attributes: { QueueUrlCopy: URL, Version: '2' },
    });
    providers({ readCurrentState: async () => readback(), update });

    await runDrift(['TestStack', '--revert', '--yes']);

    // Premise: the revert updated the reader with the resolved secret.
    expect(update).toHaveBeenCalledTimes(1);
    expect(mockSaveState).toHaveBeenCalledTimes(1);
    const saved = mockSaveState.mock.calls[0]![2].resources['Reader']!;
    expect(saved.attributes?.['Version']).toBe('2');
    expect(saved.attributes?.['QueueUrlCopy']).toBe(URL);
  });
});
