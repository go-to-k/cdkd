import { describe, it, expect, vi, beforeEach, afterEach } from 'vite-plus/test';

// Post-revert re-read is stubbed: this fake AWS keeps returning the drifted read after an update.
vi.mock('../../../src/cli/commands/drift/revert-verify.js', () => ({
  verifyRevertedStack: vi.fn(async () => ({ notApplied: 0, unverified: 0 })),
}));

/**
 * Fake the SDK client classes, not getAwsClients(): tests must see which region each client was
 * built for.
 */

interface FakeClientConfig {
  region?: string;
  profile?: string;
}

interface FakeSend {
  ctorRegion: string | undefined;
  region: string | undefined;
  command: string;
  input: unknown;
}

const { responses, secretSends, ssmSends, makeFakeClientClass } = vi.hoisted(() => {
  const responses = new Map<string, unknown>();

  const makeFakeClientClass = (sends: FakeSend[], serviceLabel: string): unknown =>
    class {
      readonly ctorConfig: FakeClientConfig;
      readonly config: { region: () => Promise<string> };
      private resolved?: Promise<string>;

      constructor(ctorConfig: FakeClientConfig = {}) {
        this.ctorConfig = ctorConfig;
        this.config = { region: () => this.resolveRegion() };
      }

      private resolveRegion(): Promise<string> {
        if (!this.resolved) {
          const region = this.ctorConfig.region || process.env['AWS_REGION'];
          this.resolved = region
            ? Promise.resolve(region)
            : Promise.reject(new Error('Region is missing'));
        }
        return this.resolved;
      }

      async send(command: { input?: unknown; constructor: { name: string } }): Promise<unknown> {
        let region: string | undefined;
        try {
          region = await this.resolveRegion();
        } catch {
          region = undefined;
        }
        const name = command.constructor.name;
        sends.push({
          ctorRegion: this.ctorConfig.region,
          region,
          command: name,
          input: command.input,
        });
        const response = responses.get(`${String(region)}|${name}`);
        if (response === undefined) {
          throw new Error(`no ${serviceLabel} response primed for ${String(region)}|${name}`);
        }
        return response;
      }
      destroy(): void {}
    };

  return {
    responses,
    secretSends: [] as FakeSend[],
    ssmSends: [] as FakeSend[],
    makeFakeClientClass,
  };
});

vi.mock('@aws-sdk/client-secrets-manager', async (importOriginal) => {
  const actual = (await importOriginal()) as object;
  return {
    ...actual,
    SecretsManagerClient: makeFakeClientClass(secretSends, 'secretsmanager'),
  };
});

vi.mock('@aws-sdk/client-ssm', async (importOriginal) => {
  const actual = (await importOriginal()) as object;
  return { ...actual, SSMClient: makeFakeClientClass(ssmSends, 'ssm') };
});

vi.mock('@aws-sdk/client-sts', async (importOriginal) => {
  const actual = (await importOriginal()) as object;
  return { ...actual, STSClient: makeFakeClientClass([], 'sts') };
});

vi.mock('../../../src/deployment/retry.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../src/deployment/retry.js')>();
  return { ...actual, withRetry: vi.fn((fn: () => Promise<unknown>) => fn()) };
});

const errorSpy = vi.hoisted(() => vi.fn());
const warnSpy = vi.hoisted(() => vi.fn());
const infoSpy = vi.hoisted(() => vi.fn());
const debugSpy = vi.hoisted(() => vi.fn());

vi.mock('../../../src/utils/logger.js', () => ({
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

const mockGetState =
  vi.fn<
    (
      stackName: string,
      region: string
    ) => Promise<{ state: StackState; etag: string } | null>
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

import { resetAwsClients } from '../../../src/utils/aws-clients.js';
import { resetAccountInfoCache } from '../../../src/deployment/intrinsic-function-resolver.js';
import { createDriftCommand } from '../../../src/cli/commands/drift.js';
import {
  clearRecordedSecretExpressions,
  isRecordedSecretExpression,
} from '../../../src/deployment/secret-redaction/mask-only.js';
import type { ResourceState, StackState } from '../../../src/types/state.js';

const CONSUMER_REGION = 'ap-northeast-1';
const PRODUCER_REGION = 'eu-west-1';

const SECRET_NAME = 'prod/db/cred';
const NAME_EXPR = `{{resolve:secretsmanager:${SECRET_NAME}:SecretString:password}}`;
const PRODUCER_ARN = `arn:aws:secretsmanager:${PRODUCER_REGION}:111122223333:secret:${SECRET_NAME}-AbCdEf`;
const PRODUCER_ARN_EXPR = `{{resolve:secretsmanager:${PRODUCER_ARN}:SecretString:password}}`;
const CONSUMER_ARN = `arn:aws:secretsmanager:${CONSUMER_REGION}:111122223333:secret:${SECRET_NAME}-AbCdEf`;
const CONSUMER_ARN_EXPR = `{{resolve:secretsmanager:${CONSUMER_ARN}:SecretString:password}}`;

/** Regions must hold different values, or the tests cannot tell which one answered. */
const TOKYO_PASSWORD = 'tokyo-password-2108';
const IRELAND_PASSWORD = 'ireland-password-2108';

const LAMBDA_TYPE = 'AWS::Lambda::Function';

/**
 * Literal text around the token is required: a whole-token leaf never exercises the segment
 * rebuild.
 */
const mixedUrl = (secret: string): string =>
  `postgres://appuser:${secret}@db.internal:5432/appdb?sslmode=require`;

const twiceLeaf = (secret: string): string => `primary=${secret};replica=${secret};`;

const twoTokenLeaf = (localValue: string, foreignValue: string): string =>
  `local=${localValue}|foreign=${foreignValue}|end`;

const SSM_PARAM = '/app/db/password';
const PRODUCER_SSM_ARN = `arn:aws:ssm:${PRODUCER_REGION}:111122223333:parameter${SSM_PARAM}`;
const SSM_ARN_EXPR = `{{resolve:ssm:${PRODUCER_SSM_ARN}}}`;

/** A look-alike no resolver handles: the token survives without anything being refused. */
const UNRESOLVABLE_EXPR = `{{resolve:notaservice:${SSM_PARAM}}}`;

const SSM_SECURE_EXPR = `{{resolve:ssm-secure:${SSM_PARAM}}}`;

interface StackDriftJson {
  stack: string;
  region: string;
  drifted: Array<{
    logicalId: string;
    type: string;
    changes: Array<{ path: string; stateValue: unknown; awsValue: unknown }>;
    referencesUnresolved: boolean;
  }>;
  clean: Array<{ logicalId: string; type: string; referencesUnresolved: false }>;
  notSupported: Array<{ logicalId: string; type: string }>;
  skipped: Array<{ logicalId: string; type: string }>;
  notCompared: Array<{
    logicalId: string;
    type: string;
    referencesUnresolved: boolean;
    cause: 'refused' | 'unresolvedToken' | 'readFailed';
  }>;
}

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
    await cmd.parseAsync([...args, '--region', CONSUMER_REGION], { from: 'user' });
  } catch (e) {
    error = e;
  } finally {
    cap.restore();
  }
  return { output: cap.output.join(''), error };
}

function lambdaResource(expr: string, plain = 'ok'): ResourceState {
  const bag = {
    FunctionName: 'fn',
    Environment: { Variables: { SECRET_PASSWORD: expr, PLAIN: plain } },
  };
  return {
    physicalId: 'fn',
    resourceType: LAMBDA_TYPE,
    properties: JSON.parse(JSON.stringify(bag)) as Record<string, unknown>,
    observedProperties: JSON.parse(JSON.stringify(bag)) as Record<string, unknown>,
  };
}

/** Key order matters: the surviving token must be walked before the refused leaf, which throws. */
function bothCausesResource(): ResourceState {
  const bag = {
    FunctionName: 'fn',
    Environment: {
      Variables: {
        SURVIVOR_PASSWORD: UNRESOLVABLE_EXPR,
        SECRET_PASSWORD: NAME_EXPR,
      },
    },
  };
  return {
    physicalId: 'fn',
    resourceType: LAMBDA_TYPE,
    properties: JSON.parse(JSON.stringify(bag)) as Record<string, unknown>,
    observedProperties: JSON.parse(JSON.stringify(bag)) as Record<string, unknown>,
  };
}

/** Same key set as state, since extra or missing keys count as drift. */
function bothCausesAws(): Record<string, unknown> {
  return {
    FunctionName: 'fn',
    Environment: {
      Variables: {
        SURVIVOR_PASSWORD: 'whatever-aws-holds-here',
        SECRET_PASSWORD: IRELAND_PASSWORD,
      },
    },
  };
}

function makeState(
  resources: Record<string, ResourceState>,
  producerRegions: string[],
  kind: 'imports' | 'outputReads' = 'imports'
): { state: StackState; etag: string } {
  const state: StackState = {
    version: 8,
    stackName: 'Consumer',
    region: CONSUMER_REGION,
    resources,
    outputs: {},
    lastModified: 0,
    ...(kind === 'imports'
      ? {
          imports: producerRegions.map((sourceRegion, i) => ({
            sourceStack: 'Producer',
            sourceRegion,
            exportName: `Producer:Export${i}`,
          })),
        }
      : {
          outputReads: producerRegions.map((sourceRegion, i) => ({
            sourceStack: 'Producer',
            sourceRegion,
            outputName: `Output${i}`,
          })),
        }),
  };
  return { state, etag: '"etag-1"' };
}

function awsEnv(secretValue: string, plain = 'ok'): Record<string, unknown> {
  return {
    FunctionName: 'fn',
    Environment: { Variables: { SECRET_PASSWORD: secretValue, PLAIN: plain } },
  };
}

function prime(region: string, command: string, response: unknown): void {
  responses.set(`${region}|${command}`, response);
}

let savedRegion: string | undefined;
let exitSpy: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  savedRegion = process.env['AWS_REGION'];
  delete process.env['AWS_REGION'];
  responses.clear();
  secretSends.length = 0;
  ssmSends.length = 0;
  resetAwsClients();
  resetAccountInfoCache();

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

  prime(CONSUMER_REGION, 'GetSecretValueCommand', {
    SecretString: JSON.stringify({ password: TOKYO_PASSWORD }),
  });
  prime(PRODUCER_REGION, 'GetSecretValueCommand', {
    SecretString: JSON.stringify({ password: IRELAND_PASSWORD }),
  });
  prime(CONSUMER_REGION, 'GetParameterCommand', {
    Parameter: { Value: TOKYO_PASSWORD, Type: 'SecureString' },
  });
  prime(PRODUCER_REGION, 'GetParameterCommand', {
    Parameter: { Value: IRELAND_PASSWORD, Type: 'SecureString' },
  });

  exitSpy = vi.spyOn(process, 'exit').mockImplementation((() => {
    throw new Error('__exit__');
  }) as never);
});

afterEach(() => {
  exitSpy.mockRestore();
  resetAwsClients();
  if (savedRegion === undefined) delete process.env['AWS_REGION'];
  else process.env['AWS_REGION'] = savedRegion;
});

/** Distinct regions only: --revert legitimately fetches the same reference once per pass. */
function secretCtorRegions(): string[] {
  return [...new Set(secretSends.map((s) => s.ctorRegion))] as string[];
}

function ssmCtorRegions(): string[] {
  return [...new Set(ssmSends.map((s) => s.ctorRegion))] as string[];
}

function logText(): string {
  const all = [errorSpy, warnSpy, infoSpy, debugSpy].flatMap((spy) =>
    spy.mock.calls.map((call: unknown[]) => call.map(String).join(' '))
  );
  return all.join('\n');
}

describe('cdkd drift --revert refuses a region-ambiguous secret reference (issue #2108)', () => {
  it('cross-region import on record: refuses instead of writing the CONSUMER region secret to AWS', async () => {
    const update = vi.fn().mockResolvedValue({ physicalId: 'fn' });
    mockListStacks.mockResolvedValue([{ stackName: 'Consumer', region: CONSUMER_REGION }]);
    mockGetState.mockResolvedValue(
      makeState({ Fn: lambdaResource(NAME_EXPR) }, [PRODUCER_REGION])
    );
    mockRegistryGetProvider.mockReturnValue({
      readCurrentState: async () => awsEnv(IRELAND_PASSWORD, 'tampered'),
      update,
    });

    await runDrift(['Consumer', '--revert', '--yes']);

    expect(update).not.toHaveBeenCalled();
    expect(secretSends).toHaveLength(0);

    const text = logText();
    expect(text).toContain(SECRET_NAME);
    expect(text).toContain(CONSUMER_REGION);
    expect(text).toContain(PRODUCER_REGION);
    expect(text).toContain("re-run 'cdkd drift'");
    expect(text).toContain('refused to re-resolve');
    expect(text).not.toContain('could not re-resolve');
  });

  it('cross-region Fn::GetStackOutput read on record: refused on the same evidence', async () => {
    const update = vi.fn().mockResolvedValue({ physicalId: 'fn' });
    mockListStacks.mockResolvedValue([{ stackName: 'Consumer', region: CONSUMER_REGION }]);
    mockGetState.mockResolvedValue(
      makeState({ Fn: lambdaResource(NAME_EXPR) }, [PRODUCER_REGION], 'outputReads')
    );
    mockRegistryGetProvider.mockReturnValue({
      readCurrentState: async () => awsEnv(IRELAND_PASSWORD, 'tampered'),
      update,
    });

    await runDrift(['Consumer', '--revert', '--yes']);

    expect(update).not.toHaveBeenCalled();
    expect(secretSends).toHaveLength(0);
  });

  it('same-region imports only: resolves in the consumer region and writes exactly as before', async () => {
    const update = vi.fn().mockResolvedValue({ physicalId: 'fn' });
    mockListStacks.mockResolvedValue([{ stackName: 'Consumer', region: CONSUMER_REGION }]);
    mockGetState.mockResolvedValue(
      makeState({ Fn: lambdaResource(NAME_EXPR) }, [CONSUMER_REGION])
    );
    mockRegistryGetProvider.mockReturnValue({
      readCurrentState: async () => awsEnv(TOKYO_PASSWORD, 'tampered'),
      update,
    });

    await runDrift(['Consumer', '--revert', '--yes']);

    expect(update).toHaveBeenCalledTimes(1);
    expect(secretCtorRegions()).toEqual([CONSUMER_REGION]);
    const sent = update.mock.calls[0]![3] as {
      Environment: { Variables: Record<string, unknown> };
    };
    expect(sent.Environment.Variables['SECRET_PASSWORD']).toBe(TOKYO_PASSWORD);
  });

  it("--revert threads the STATE KEY's region into UpdateContext, not the ambient one (issue #2301)", async () => {
    // Region must not be us-east-1: that is the fallback and would hide a hardcoded value.
    const update = vi.fn().mockResolvedValue({ physicalId: 'fn' });
    mockListStacks.mockResolvedValue([{ stackName: 'Consumer', region: CONSUMER_REGION }]);
    mockGetState.mockResolvedValue(
      makeState({ Fn: lambdaResource(NAME_EXPR) }, [CONSUMER_REGION])
    );
    mockRegistryGetProvider.mockReturnValue({
      readCurrentState: async () => awsEnv(TOKYO_PASSWORD, 'tampered'),
      update,
    });

    await runDrift(['Consumer', '--revert', '--yes']);

    expect(update).toHaveBeenCalledTimes(1);
    const context = update.mock.calls[0]![5] as { expectedRegion?: string };
    expect(context.expectedRegion).toBe(CONSUMER_REGION);
    expect(context.expectedRegion).not.toBe('us-east-1');
  });

  it("--revert hands the reverted record's attributes as recordedAttributes (issue #4051)", async () => {
    const update = vi.fn().mockResolvedValue({ physicalId: 'fn' });
    mockListStacks.mockResolvedValue([{ stackName: 'Consumer', region: CONSUMER_REGION }]);
    const recorded = { Arn: 'arn:recorded-4051', FunctionId: 'id-4051' };
    mockGetState.mockResolvedValue(
      makeState({ Fn: { ...lambdaResource(NAME_EXPR), attributes: recorded, acceptedCreateOnlyDrops: ['SnapshotIdentifier'] } }, [CONSUMER_REGION])
    );
    mockRegistryGetProvider.mockReturnValue({
      readCurrentState: async () => awsEnv(TOKYO_PASSWORD, 'tampered'),
      update,
    });

    await runDrift(['Consumer', '--revert', '--yes']);

    expect(update).toHaveBeenCalledTimes(1);
    const context = update.mock.calls[0]![5] as { recordedAttributes?: unknown };
    expect(context.recordedAttributes).toEqual(recorded);
    expect(update.mock.calls[0]![5]).toHaveProperty('recordedCreateOnlyDrops', ['SnapshotIdentifier']);
    expect(Object.keys(context)).not.toContain('inlinePolicyClaimed');
  });

  it('no cross-stack reads on record at all: resolves in the consumer region exactly as before', async () => {
    const update = vi.fn().mockResolvedValue({ physicalId: 'fn' });
    mockListStacks.mockResolvedValue([{ stackName: 'Consumer', region: CONSUMER_REGION }]);
    mockGetState.mockResolvedValue(makeState({ Fn: lambdaResource(NAME_EXPR) }, []));
    mockRegistryGetProvider.mockReturnValue({
      readCurrentState: async () => awsEnv(TOKYO_PASSWORD, 'tampered'),
      update,
    });

    await runDrift(['Consumer', '--revert', '--yes']);

    expect(update).toHaveBeenCalledTimes(1);
    expect(secretCtorRegions()).toEqual([CONSUMER_REGION]);
    const sent = update.mock.calls[0]![3] as {
      Environment: { Variables: Record<string, unknown> };
    };
    expect(sent.Environment.Variables['SECRET_PASSWORD']).toBe(TOKYO_PASSWORD);
  });

  it('ARN naming a FOREIGN region: resolved by a client CONSTRUCTED in the ARN region, and THAT value is written', async () => {
    const update = vi.fn().mockResolvedValue({ physicalId: 'fn' });
    mockListStacks.mockResolvedValue([{ stackName: 'Consumer', region: CONSUMER_REGION }]);
    mockGetState.mockResolvedValue(makeState({ Fn: lambdaResource(PRODUCER_ARN_EXPR) }, []));
    mockRegistryGetProvider.mockReturnValue({
      readCurrentState: async () => awsEnv(IRELAND_PASSWORD, 'tampered'),
      update,
    });

    await runDrift(['Consumer', '--revert', '--yes']);

    expect(update).toHaveBeenCalledTimes(1);
    expect(secretCtorRegions()).toEqual([PRODUCER_REGION]);
    const sent = update.mock.calls[0]![3] as {
      Environment: { Variables: Record<string, unknown> };
    };
    expect(sent.Environment.Variables['SECRET_PASSWORD']).toBe(IRELAND_PASSWORD);
  });

  it('ARN naming the stack OWN region: still the consumer resolver, even with a foreign producer on record', async () => {
    const update = vi.fn().mockResolvedValue({ physicalId: 'fn' });
    mockListStacks.mockResolvedValue([{ stackName: 'Consumer', region: CONSUMER_REGION }]);
    mockGetState.mockResolvedValue(
      makeState({ Fn: lambdaResource(CONSUMER_ARN_EXPR) }, [PRODUCER_REGION])
    );
    mockRegistryGetProvider.mockReturnValue({
      readCurrentState: async () => awsEnv(TOKYO_PASSWORD, 'tampered'),
      update,
    });

    await runDrift(['Consumer', '--revert', '--yes']);

    expect(update).toHaveBeenCalledTimes(1);
    expect(secretCtorRegions()).toEqual([CONSUMER_REGION]);
    const sent = update.mock.calls[0]![3] as {
      Environment: { Variables: Record<string, unknown> };
    };
    expect(sent.Environment.Variables['SECRET_PASSWORD']).toBe(TOKYO_PASSWORD);
  });
});

describe('cdkd drift detection baselines against the PRODUCER region (issue #2108)', () => {
  it('ARN naming a FOREIGN region: no phantom drift, because the baseline is resolved where the ARN says', async () => {
    mockListStacks.mockResolvedValue([{ stackName: 'Consumer', region: CONSUMER_REGION }]);
    mockGetState.mockResolvedValue(makeState({ Fn: lambdaResource(PRODUCER_ARN_EXPR) }, []));
    mockRegistryGetProvider.mockReturnValue({
      readCurrentState: async () => awsEnv(IRELAND_PASSWORD),
    });

    const { output } = await runDrift(['Consumer', '--json']);

    expect(secretCtorRegions()).toEqual([PRODUCER_REGION]);
    const parsed = JSON.parse(output) as StackDriftJson[];
    expect(parsed[0]!.drifted).toEqual([]);
    expect(parsed[0]!.clean.map((c) => c.logicalId)).toEqual(['Fn']);
    expect(output).not.toContain(IRELAND_PASSWORD);
    expect(output).not.toContain(TOKYO_PASSWORD);
  });

  it('region-less reference with a cross-region import on record: refuses, and does NOT compare against the wrong region', async () => {
    mockListStacks.mockResolvedValue([{ stackName: 'Consumer', region: CONSUMER_REGION }]);
    mockGetState.mockResolvedValue(
      makeState({ Fn: lambdaResource(NAME_EXPR) }, [PRODUCER_REGION])
    );
    mockRegistryGetProvider.mockReturnValue({
      readCurrentState: async () => awsEnv(IRELAND_PASSWORD),
    });

    const { output } = await runDrift(['Consumer', '--json']);

    expect(secretSends).toHaveLength(0);
    const parsed = JSON.parse(output) as StackDriftJson[];
    expect(parsed[0]!.drifted).toEqual([]);
    expect(parsed[0]!.clean).toEqual([]);
    expect(parsed[0]!.notCompared.map((c) => c.logicalId)).toEqual(['Fn']);
    const text = logText();
    expect(text).toContain('NOT compared');
    expect(text).toContain('refused to resolve');
    expect(text).not.toContain('could not resolve the dynamic reference');
    expect(text).toContain(PRODUCER_REGION);
    expect(text).not.toContain(IRELAND_PASSWORD);
    expect(text).not.toContain(TOKYO_PASSWORD);
    expect(output).not.toContain(IRELAND_PASSWORD);
  });

  it('same-region-only imports: resolves in the consumer region and detects a real drift exactly as before', async () => {
    mockListStacks.mockResolvedValue([{ stackName: 'Consumer', region: CONSUMER_REGION }]);
    mockGetState.mockResolvedValue(
      makeState({ Fn: lambdaResource(NAME_EXPR) }, [CONSUMER_REGION])
    );
    mockRegistryGetProvider.mockReturnValue({
      readCurrentState: async () => awsEnv('tampered-in-the-console'),
    });

    const { output } = await runDrift(['Consumer', '--json']);

    expect(secretCtorRegions()).toEqual([CONSUMER_REGION]);
    const parsed = JSON.parse(output) as StackDriftJson[];
    expect(parsed[0]!.drifted.map((d) => d.logicalId)).toEqual(['Fn']);
    expect(parsed[0]!.drifted[0]!.changes.map((c) => c.path)).toContain(
      'Environment.Variables.SECRET_PASSWORD'
    );
  });
});

describe('the drift redaction needle is the PRODUCER region plaintext (issue #2108)', () => {
  it('does not rewrite an unrelated public literal that coincides with the CONSUMER region secret', async () => {
    mockListStacks.mockResolvedValue([{ stackName: 'Consumer', region: CONSUMER_REGION }]);
    // PLAIN deliberately equals the consumer-region secret: a wrong redaction needle would rewrite
    // it.
    mockGetState.mockResolvedValue(
      makeState({ Fn: lambdaResource(PRODUCER_ARN_EXPR, TOKYO_PASSWORD) }, [])
    );
    mockRegistryGetProvider.mockReturnValue({
      readCurrentState: async () => awsEnv(IRELAND_PASSWORD, 'changed-in-the-console'),
    });

    const { output } = await runDrift(['Consumer', '--json']);

    expect(secretCtorRegions()).toEqual([PRODUCER_REGION]);
    const parsed = JSON.parse(output) as StackDriftJson[];
    const plain = parsed[0]!.drifted[0]!.changes.find(
      (c) => c.path === 'Environment.Variables.PLAIN'
    );
    expect(plain).toBeDefined();
    expect(plain!.stateValue).toBe(TOKYO_PASSWORD);
    expect(
      parsed[0]!.drifted[0]!.changes.find(
        (c) => c.path === 'Environment.Variables.SECRET_PASSWORD'
      )
    ).toBeUndefined();
  });
});

describe('cdkd drift --revert rebuilds a MIXED leaf around its references (issue #2108)', () => {
  it('literal text on both sides of a foreign-ARN token: writes the whole string, not the bare secret', async () => {
    const update = vi.fn().mockResolvedValue({ physicalId: 'fn' });
    mockListStacks.mockResolvedValue([{ stackName: 'Consumer', region: CONSUMER_REGION }]);
    mockGetState.mockResolvedValue(
      makeState({ Fn: lambdaResource(mixedUrl(PRODUCER_ARN_EXPR)) }, [])
    );
    mockRegistryGetProvider.mockReturnValue({
      readCurrentState: async () => awsEnv(mixedUrl('tampered-in-the-console')),
      update,
    });

    await runDrift(['Consumer', '--revert', '--yes']);

    expect(update).toHaveBeenCalledTimes(1);
    expect(secretCtorRegions()).toEqual([PRODUCER_REGION]);
    const sent = update.mock.calls[0]![3] as {
      Environment: { Variables: Record<string, unknown> };
    };
    expect(sent.Environment.Variables['SECRET_PASSWORD']).toBe(mixedUrl(IRELAND_PASSWORD));
  });

  it('the SAME token twice in one leaf: both occurrences substituted, in place', async () => {
    const update = vi.fn().mockResolvedValue({ physicalId: 'fn' });
    mockListStacks.mockResolvedValue([{ stackName: 'Consumer', region: CONSUMER_REGION }]);
    mockGetState.mockResolvedValue(
      makeState({ Fn: lambdaResource(twiceLeaf(PRODUCER_ARN_EXPR)) }, [])
    );
    mockRegistryGetProvider.mockReturnValue({
      readCurrentState: async () => awsEnv(twiceLeaf('tampered-in-the-console')),
      update,
    });

    await runDrift(['Consumer', '--revert', '--yes']);

    expect(update).toHaveBeenCalledTimes(1);
    const sent = update.mock.calls[0]![3] as {
      Environment: { Variables: Record<string, unknown> };
    };
    expect(sent.Environment.Variables['SECRET_PASSWORD']).toBe(twiceLeaf(IRELAND_PASSWORD));
  });

  it('two DIFFERENT tokens in one leaf, one local and one named-region: each resolved by ITS region', async () => {
    const update = vi.fn().mockResolvedValue({ physicalId: 'fn' });
    mockListStacks.mockResolvedValue([{ stackName: 'Consumer', region: CONSUMER_REGION }]);
    mockGetState.mockResolvedValue(
      makeState({ Fn: lambdaResource(twoTokenLeaf(NAME_EXPR, PRODUCER_ARN_EXPR)) }, [])
    );
    mockRegistryGetProvider.mockReturnValue({
      readCurrentState: async () => awsEnv(twoTokenLeaf('tampered', 'tampered')),
      update,
    });

    await runDrift(['Consumer', '--revert', '--yes']);

    expect(update).toHaveBeenCalledTimes(1);
    expect([...secretCtorRegions()].sort()).toEqual([CONSUMER_REGION, PRODUCER_REGION].sort());
    const sent = update.mock.calls[0]![3] as {
      Environment: { Variables: Record<string, unknown> };
    };
    expect(sent.Environment.Variables['SECRET_PASSWORD']).toBe(
      twoTokenLeaf(TOKYO_PASSWORD, IRELAND_PASSWORD)
    );
  });
});

describe('cdkd drift --json marks a resource whose properties were NOT compared (issue #2108)', () => {
  it('a refused resource is reported under notCompared and NEVER under clean', async () => {
    mockListStacks.mockResolvedValue([{ stackName: 'Consumer', region: CONSUMER_REGION }]);
    mockGetState.mockResolvedValue(
      makeState({ Fn: lambdaResource(NAME_EXPR) }, [PRODUCER_REGION])
    );
    mockRegistryGetProvider.mockReturnValue({
      readCurrentState: async () => awsEnv(IRELAND_PASSWORD),
    });

    const { output } = await runDrift(['Consumer', '--json']);

    const parsed = JSON.parse(output) as StackDriftJson[];
    expect(parsed[0]!.drifted).toEqual([]);
    expect(parsed[0]!.clean).toEqual([]);
    expect(parsed[0]!.notCompared).toEqual([
      { logicalId: 'Fn', type: LAMBDA_TYPE, referencesUnresolved: true, cause: 'refused' },
    ]);
  });

  it('a fully compared resource carries the flag as false and stays out of notCompared', async () => {
    mockListStacks.mockResolvedValue([{ stackName: 'Consumer', region: CONSUMER_REGION }]);
    mockGetState.mockResolvedValue(makeState({ Fn: lambdaResource(PRODUCER_ARN_EXPR) }, []));
    mockRegistryGetProvider.mockReturnValue({
      readCurrentState: async () => awsEnv(IRELAND_PASSWORD),
    });

    const { output } = await runDrift(['Consumer', '--json']);

    const parsed = JSON.parse(output) as StackDriftJson[];
    expect(parsed[0]!.clean).toEqual([
      { logicalId: 'Fn', type: LAMBDA_TYPE, referencesUnresolved: false },
    ]);
    expect(parsed[0]!.notCompared).toEqual([]);
  });

  it('the human report says so too, so stdout is not more reassuring than --json', async () => {
    mockListStacks.mockResolvedValue([{ stackName: 'Consumer', region: CONSUMER_REGION }]);
    mockGetState.mockResolvedValue(
      makeState({ Fn: lambdaResource(NAME_EXPR) }, [PRODUCER_REGION])
    );
    mockRegistryGetProvider.mockReturnValue({
      readCurrentState: async () => awsEnv(IRELAND_PASSWORD),
    });

    const { output } = await runDrift(['Consumer']);

    expect(output).toContain('no drift detected');
    expect(output).toContain('PARTIALLY compared');
    expect(output).toContain('Fn');
    expect(output).not.toContain(IRELAND_PASSWORD);
    expect(output).not.toContain(TOKYO_PASSWORD);
  });
});

describe('cdkd drift resolves each reference ONCE per stack (issue #2108)', () => {
  it('two resources sharing one foreign ARN pay one GetSecretValue, not one each', async () => {
    mockListStacks.mockResolvedValue([{ stackName: 'Consumer', region: CONSUMER_REGION }]);
    mockGetState.mockResolvedValue(
      makeState(
        { Fn: lambdaResource(PRODUCER_ARN_EXPR), Fn2: lambdaResource(PRODUCER_ARN_EXPR) },
        []
      )
    );
    mockRegistryGetProvider.mockReturnValue({
      readCurrentState: async () => awsEnv(IRELAND_PASSWORD),
    });

    await runDrift(['Consumer', '--json']);

    // Count sends, not distinct regions, to catch a resolver being rebuilt per resource.
    expect(secretSends).toHaveLength(1);
    expect(secretCtorRegions()).toEqual([PRODUCER_REGION]);
  });
});

describe('cdkd drift routes an ARN-form ssm reference by its ARN region (issue #2108)', () => {
  it('a foreign-region ssm ARN is read by an SSM client CONSTRUCTED in that region, and THAT value is written', async () => {
    const update = vi.fn().mockResolvedValue({ physicalId: 'fn' });
    mockListStacks.mockResolvedValue([{ stackName: 'Consumer', region: CONSUMER_REGION }]);
    mockGetState.mockResolvedValue(makeState({ Fn: lambdaResource(SSM_ARN_EXPR) }, []));
    mockRegistryGetProvider.mockReturnValue({
      readCurrentState: async () => awsEnv('tampered-in-the-console'),
      update,
    });

    await runDrift(['Consumer', '--revert', '--yes']);

    expect(update).toHaveBeenCalledTimes(1);
    expect(ssmSends.length).toBeGreaterThan(0);
    expect(ssmCtorRegions()).toEqual([PRODUCER_REGION]);
    expect(ssmSends[0]!.input).toMatchObject({ Name: PRODUCER_SSM_ARN });
    expect(secretSends).toHaveLength(0);
    const sent = update.mock.calls[0]![3] as {
      Environment: { Variables: Record<string, unknown> };
    };
    expect(sent.Environment.Variables['SECRET_PASSWORD']).toBe(IRELAND_PASSWORD);
  });
});

describe('cdkd drift EXIT CODE distinguishes "clean" from "not compared" (issue #2108)', () => {
  it('refused-only: exits 2, not 0 -- nothing drifted, but nothing was fully compared either', async () => {
    mockListStacks.mockResolvedValue([{ stackName: 'Consumer', region: CONSUMER_REGION }]);
    mockGetState.mockResolvedValue(
      makeState({ Fn: lambdaResource(NAME_EXPR) }, [PRODUCER_REGION])
    );
    mockRegistryGetProvider.mockReturnValue({
      readCurrentState: async () => awsEnv(IRELAND_PASSWORD),
    });

    const { output } = await runDrift(['Consumer']);

    expect(output).toContain('no drift detected');
    expect(exitSpy).toHaveBeenCalledWith(2);
    expect(output).toContain(
      '! Fn (AWS::Lambda::Function) — cdkd refused to resolve a dynamic reference its state records'
    );
  });

  it('drifted-only: exits 1, unchanged -- a fully compared resource that really differs', async () => {
    mockListStacks.mockResolvedValue([{ stackName: 'Consumer', region: CONSUMER_REGION }]);
    mockGetState.mockResolvedValue(makeState({ Fn: lambdaResource(PRODUCER_ARN_EXPR) }, []));
    mockRegistryGetProvider.mockReturnValue({
      readCurrentState: async () => awsEnv(IRELAND_PASSWORD, 'tampered'),
    });

    const { output } = await runDrift(['Consumer']);

    expect(output).toContain('drift detected');
    expect(exitSpy).toHaveBeenCalledWith(1);
  });

  it('clean with nothing refused: exits 0 -- the only case that is a clean bill of health', async () => {
    mockListStacks.mockResolvedValue([{ stackName: 'Consumer', region: CONSUMER_REGION }]);
    mockGetState.mockResolvedValue(makeState({ Fn: lambdaResource(PRODUCER_ARN_EXPR) }, []));
    mockRegistryGetProvider.mockReturnValue({
      readCurrentState: async () => awsEnv(IRELAND_PASSWORD),
    });

    const { error } = await runDrift(['Consumer']);

    expect(error).toBeUndefined();
    expect(exitSpy).not.toHaveBeenCalled();
  });

  it('both at once: exits 1 -- drift is the stronger signal and keeps its code', async () => {
    mockListStacks.mockResolvedValue([{ stackName: 'Consumer', region: CONSUMER_REGION }]);
    mockGetState.mockResolvedValue(
      makeState({ Fn: lambdaResource(NAME_EXPR) }, [PRODUCER_REGION])
    );
    mockRegistryGetProvider.mockReturnValue({
      readCurrentState: async () => awsEnv(IRELAND_PASSWORD, 'tampered'),
    });

    await runDrift(['Consumer']);

    expect(exitSpy).toHaveBeenCalledWith(1);
    expect(exitSpy).not.toHaveBeenCalledWith(2);
  });

  it('a DRIFTED entry carries referencesUnresolved: true and is rolled up under notCompared', async () => {
    mockListStacks.mockResolvedValue([{ stackName: 'Consumer', region: CONSUMER_REGION }]);
    mockGetState.mockResolvedValue(
      makeState({ Fn: lambdaResource(NAME_EXPR) }, [PRODUCER_REGION])
    );
    mockRegistryGetProvider.mockReturnValue({
      readCurrentState: async () => awsEnv(IRELAND_PASSWORD, 'tampered'),
    });

    const { output } = await runDrift(['Consumer', '--json']);

    const parsed = JSON.parse(output) as StackDriftJson[];
    expect(parsed[0]!.clean).toEqual([]);
    expect(parsed[0]!.drifted).toHaveLength(1);
    expect(parsed[0]!.drifted[0]!.logicalId).toBe('Fn');
    expect(parsed[0]!.drifted[0]!.referencesUnresolved).toBe(true);
    expect(parsed[0]!.drifted[0]!.changes.map((c) => c.path)).toEqual([
      'Environment.Variables.PLAIN',
    ]);
    expect(parsed[0]!.notCompared).toEqual([
      { logicalId: 'Fn', type: LAMBDA_TYPE, referencesUnresolved: true, cause: 'refused' },
    ]);
    expect(output).not.toContain(IRELAND_PASSWORD);
    expect(output).not.toContain(TOKYO_PASSWORD);
  });

  it('the human summary counts a refused resource as inspected but NOT as checked', async () => {
    mockListStacks.mockResolvedValue([{ stackName: 'Consumer', region: CONSUMER_REGION }]);
    mockGetState.mockResolvedValue(
      makeState({ Fn: lambdaResource(NAME_EXPR) }, [PRODUCER_REGION])
    );
    mockRegistryGetProvider.mockReturnValue({
      readCurrentState: async () => awsEnv(IRELAND_PASSWORD),
    });

    const { output } = await runDrift(['Consumer']);

    expect(output).toContain('0 of 1 resource fully checked');
    expect(output).toContain('1 only partially compared');
    expect(output).not.toContain('1 resource checked');
    expect(output).toContain('⚠ Consumer');
    expect(output).not.toContain('✓ Consumer');
  });
});

describe('the drift EXIT CODE is scoped to REFUSALS, not to everything uncompared (issue #2108)', () => {
  it('a SURVIVING look-alike token alone exits 0 — it is reported, never refused', async () => {
    mockListStacks.mockResolvedValue([{ stackName: 'Consumer', region: CONSUMER_REGION }]);
    mockGetState.mockResolvedValue(makeState({ Fn: lambdaResource(UNRESOLVABLE_EXPR) }, []));
    mockRegistryGetProvider.mockReturnValue({
      readCurrentState: async () => awsEnv('whatever-aws-holds-here'),
    });

    const { output, error } = await runDrift(['Consumer']);

    expect(secretSends).toHaveLength(0);
    expect(ssmSends).toHaveLength(0);
    expect(error).toBeUndefined();
    expect(exitSpy).not.toHaveBeenCalled();
    expect(output).toContain('PARTIALLY compared');
  });

  it('the same run still marks it notCompared in --json, so only the exit code is narrowed', async () => {
    mockListStacks.mockResolvedValue([{ stackName: 'Consumer', region: CONSUMER_REGION }]);
    mockGetState.mockResolvedValue(makeState({ Fn: lambdaResource(UNRESOLVABLE_EXPR) }, []));
    mockRegistryGetProvider.mockReturnValue({
      readCurrentState: async () => awsEnv('whatever-aws-holds-here'),
    });

    const { output } = await runDrift(['Consumer', '--json']);

    const parsed = JSON.parse(output) as StackDriftJson[];
    expect(parsed[0]!.clean).toEqual([]);
    expect(parsed[0]!.notCompared).toEqual([
      {
        logicalId: 'Fn',
        type: LAMBDA_TYPE,
        referencesUnresolved: true,
        cause: 'unresolvedToken',
      },
    ]);
    expect(exitSpy).not.toHaveBeenCalled();
  });

  it('an ssm-secure NAME with a foreign producer on record is REFUSED, never resolved locally (issue #2482)', async () => {
    mockListStacks.mockResolvedValue([{ stackName: 'Consumer', region: CONSUMER_REGION }]);
    mockGetState.mockResolvedValue(
      makeState({ Fn: lambdaResource(SSM_SECURE_EXPR) }, [PRODUCER_REGION])
    );
    mockRegistryGetProvider.mockReturnValue({
      readCurrentState: async () => awsEnv(IRELAND_PASSWORD),
    });

    const { output } = await runDrift(['Consumer', '--json']);

    expect(ssmSends).toHaveLength(0);
    expect(secretSends).toHaveLength(0);
    const parsed = JSON.parse(output) as StackDriftJson[];
    expect(parsed[0]!.notCompared).toEqual([
      { logicalId: 'Fn', type: LAMBDA_TYPE, referencesUnresolved: true, cause: 'refused' },
    ]);
    expect(exitSpy).toHaveBeenCalledWith(2);
  });

  it('an ssm-secure NAME with no foreign producer resolves LOCALLY, decrypted, and compares clean (issue #2482)', async () => {
    mockListStacks.mockResolvedValue([{ stackName: 'Consumer', region: CONSUMER_REGION }]);
    mockGetState.mockResolvedValue(makeState({ Fn: lambdaResource(SSM_SECURE_EXPR) }, []));
    mockRegistryGetProvider.mockReturnValue({
      readCurrentState: async () => awsEnv(TOKYO_PASSWORD),
    });

    const { output, error } = await runDrift(['Consumer', '--json']);

    expect(error).toBeUndefined();
    expect(exitSpy).not.toHaveBeenCalled();
    expect(ssmCtorRegions()).toEqual([CONSUMER_REGION]);
    expect(ssmSends[0]!.input).toMatchObject({ Name: SSM_PARAM, WithDecryption: true });
    expect(secretSends).toHaveLength(0);
    const parsed = JSON.parse(output) as StackDriftJson[];
    expect(parsed[0]!.clean).toEqual([
      { logicalId: 'Fn', type: LAMBDA_TYPE, referencesUnresolved: false },
    ]);
    expect(parsed[0]!.notCompared).toEqual([]);
    expect(output).not.toContain(TOKYO_PASSWORD);
  });

  it('a refusal in the SAME run does exit 2, so the two causes are told apart per resource', async () => {
    mockListStacks.mockResolvedValue([{ stackName: 'Consumer', region: CONSUMER_REGION }]);
    mockGetState.mockResolvedValue(
      makeState(
        { Survivor: lambdaResource(UNRESOLVABLE_EXPR), Refused: lambdaResource(NAME_EXPR) },
        [PRODUCER_REGION]
      )
    );
    mockRegistryGetProvider.mockReturnValue({
      readCurrentState: async () => awsEnv(IRELAND_PASSWORD),
    });

    const { output } = await runDrift(['Consumer', '--json']);

    const parsed = JSON.parse(output) as StackDriftJson[];
    expect(parsed[0]!.notCompared.map((n) => n.logicalId).sort()).toEqual(['Refused', 'Survivor']);
    expect(exitSpy).toHaveBeenCalledWith(2);
  });

  it('ONE resource with BOTH causes is `refused`, not `unresolvedToken`: exits 2', async () => {
    mockListStacks.mockResolvedValue([{ stackName: 'Consumer', region: CONSUMER_REGION }]);
    mockGetState.mockResolvedValue(makeState({ Fn: bothCausesResource() }, [PRODUCER_REGION]));
    mockRegistryGetProvider.mockReturnValue({
      readCurrentState: async () => bothCausesAws(),
    });

    const { output } = await runDrift(['Consumer']);

    const warnings = warnSpy.mock.calls.map((c) => String(c[0]));
    expect(warnings.some((w) => w.includes('refused to resolve a dynamic reference'))).toBe(true);
    expect(warnings.some((w) => w.includes(`cdkd cannot resolve ${UNRESOLVABLE_EXPR}`))).toBe(true);

    expect(output).toContain('no drift detected');
    expect(exitSpy).toHaveBeenCalledWith(2);
    expect(exitSpy).not.toHaveBeenCalledWith(1);

    expect(output).toContain('0 of 1 resource fully checked');
    expect(output).toContain('1 only partially compared');
    const block = output.slice(output.indexOf('PARTIALLY compared'));
    expect(block).toContain('! Fn (');
  });
});

describe('every rendering agrees about what was NOT compared (issue #2135)', () => {
  function mixedState(): ReturnType<typeof makeState> {
    return makeState(
      {
        Matched: lambdaResource('plain-value'),
        Refused: lambdaResource(NAME_EXPR),
        Survivor: lambdaResource(UNRESOLVABLE_EXPR),
      },
      [PRODUCER_REGION]
    );
  }

  function mixedProvider(): { readCurrentState: (p: string, l: string) => Promise<unknown> } {
    return {
      readCurrentState: async (_physicalId: string, logicalId: string) =>
        logicalId === 'Matched' ? awsEnv('plain-value') : awsEnv(IRELAND_PASSWORD),
    };
  }

  it('the human counter, its PARTIALLY block and the exit code tell the same story', async () => {
    mockListStacks.mockResolvedValue([{ stackName: 'Consumer', region: CONSUMER_REGION }]);
    mockGetState.mockResolvedValue(mixedState());
    mockRegistryGetProvider.mockReturnValue(mixedProvider());

    const { output } = await runDrift(['Consumer']);

    expect(output).toContain('1 of 3 resources fully checked');
    expect(output).toContain('2 only partially compared');
    const block = output.slice(output.indexOf('PARTIALLY compared'));
    expect(block).toContain('! Refused (');
    expect(block).toContain('! Survivor (');
    expect(block).not.toContain('! Matched (');
    expect(exitSpy).toHaveBeenCalledWith(2);
    expect(exitSpy).not.toHaveBeenCalledWith(1);
  });

  it('--json rolls up exactly the resources the human report withheld from `checked`', async () => {
    mockListStacks.mockResolvedValue([{ stackName: 'Consumer', region: CONSUMER_REGION }]);
    mockGetState.mockResolvedValue(mixedState());
    mockRegistryGetProvider.mockReturnValue(mixedProvider());

    const { output } = await runDrift(['Consumer', '--json']);

    const parsed = JSON.parse(output) as StackDriftJson[];
    expect(parsed[0]!.clean).toEqual([
      { logicalId: 'Matched', type: LAMBDA_TYPE, referencesUnresolved: false },
    ]);
    expect(parsed[0]!.notCompared).toEqual([
      { logicalId: 'Refused', type: LAMBDA_TYPE, referencesUnresolved: true, cause: 'refused' },
      {
        logicalId: 'Survivor',
        type: LAMBDA_TYPE,
        referencesUnresolved: true,
        cause: 'unresolvedToken',
      },
    ]);
    expect(parsed[0]!.drifted).toEqual([]);
  });

  it('an UNSUPPORTED resource is outside the `N of M` denominator too (issue #2141)', async () => {
    mockListStacks.mockResolvedValue([{ stackName: 'Consumer', region: CONSUMER_REGION }]);
    mockGetState.mockResolvedValue(
      makeState(
        {
          Matched: lambdaResource('plain-value'),
          Refused: lambdaResource(NAME_EXPR),
          Survivor: lambdaResource(UNRESOLVABLE_EXPR),
          Unread: {
            physicalId: 'q',
            resourceType: 'AWS::SQS::Queue',
            properties: { QueueName: 'q' },
          },
        },
        [PRODUCER_REGION]
      )
    );
    mockRegistryGetProvider.mockImplementation((resourceType: string) =>
      resourceType === LAMBDA_TYPE ? mixedProvider() : {}
    );

    const { output } = await runDrift(['Consumer']);

    expect(output).toContain('1 of 3 resources fully checked');
    // Assert the whole line: the fragments cannot catch a regrouping of the counts.
    expect(output).toContain(
      'no drift detected, but 1 of 3 resources fully checked ' +
        '(2 only partially compared), 1 unsupported'
    );
    expect(output).toContain('1 unsupported');
    expect(output).toContain('? Unread (AWS::SQS::Queue)');
    const block = output.slice(output.indexOf('PARTIALLY compared'));
    expect(block).not.toContain('! Unread (');
    expect(output).toContain('2 only partially compared');
  });

  it('a DRIFTED resource whose comparison was incomplete is in the human block too', async () => {
    mockListStacks.mockResolvedValue([{ stackName: 'Consumer', region: CONSUMER_REGION }]);
    mockGetState.mockResolvedValue(
      makeState({ Fn: lambdaResource(NAME_EXPR) }, [PRODUCER_REGION])
    );
    mockRegistryGetProvider.mockReturnValue({
      readCurrentState: async () => awsEnv(IRELAND_PASSWORD, 'tampered'),
    });

    const { output } = await runDrift(['Consumer']);

    expect(output).toContain('drift detected on 1 resource');
    const block = output.slice(output.indexOf('PARTIALLY compared'));
    expect(block).toContain('! Fn (');
    expect(exitSpy).toHaveBeenCalledWith(1);
  });
});

describe('the per-resource failure warning is masked (#2151 / #1945)', () => {
  it('masks a resolved plaintext echoed by a provider error, and still names the resource', async () => {
    mockListStacks.mockResolvedValue([{ stackName: 'Consumer', region: CONSUMER_REGION }]);
    // A consumer-region ARN so it resolves and fills `secrets`; with no needle, masking is a
    // no-op.
    mockGetState.mockResolvedValue(makeState({ Fn: lambdaResource(CONSUMER_ARN_EXPR) }, []));
    mockRegistryGetProvider.mockReturnValue({
      readCurrentState: async () => awsEnv(TOKYO_PASSWORD),
      canonicalizeDriftProperties: () => {
        throw new Error(`normalizer failed on value ${TOKYO_PASSWORD} at Environment.Variables`);
      },
    });

    await runDrift(['Consumer']);

    const text = logText();
    expect(secretCtorRegions()).toEqual([CONSUMER_REGION]);
    expect(text).toContain('Fn (AWS::Lambda::Function)');
    expect(text).toContain('could not be compared');
    expect(text).not.toContain(TOKYO_PASSWORD);
    expect(text).toContain('***');
    expect(text).toContain('normalizer failed on value');
  });

  it('an UNRESOLVED reference leaves nothing to mask, and the warning still fires', async () => {
    mockListStacks.mockResolvedValue([{ stackName: 'Consumer', region: CONSUMER_REGION }]);
    mockGetState.mockResolvedValue(
      makeState({ Fn: lambdaResource(NAME_EXPR) }, [PRODUCER_REGION])
    );
    mockRegistryGetProvider.mockReturnValue({
      readCurrentState: async () => awsEnv(IRELAND_PASSWORD),
      canonicalizeDriftProperties: () => {
        throw new Error('normalizer failed with no secret in the text');
      },
    });

    await runDrift(['Consumer']);

    const text = logText();
    expect(text).toContain('Fn (AWS::Lambda::Function)');
    expect(text).toContain('could not be compared');
    expect(text).toContain('normalizer failed with no secret in the text');
    expect(secretSends).toHaveLength(0);
  });
});

describe('cdkd drift --accept over a REFUSED comparison reports it as incomplete (#2208)', () => {
  it('names the refusal as the cause, keeps exit 0, and writes no state', async () => {
    mockListStacks.mockResolvedValue([{ stackName: 'Consumer', region: CONSUMER_REGION }]);
    mockGetState.mockResolvedValue(
      makeState({ Fn: lambdaResource(NAME_EXPR) }, [PRODUCER_REGION])
    );
    mockRegistryGetProvider.mockReturnValue({
      readCurrentState: async () => awsEnv(IRELAND_PASSWORD),
    });

    const { error } = await runDrift(['Consumer', '--accept', '--yes']);

    const text = logText();
    expect(text).toContain(
      'Comparison INCOMPLETE — nothing to accept, and that is NOT a clean bill of health: ' +
        '1 of 1 resource(s) could not be compared.'
    );
    expect(text).toContain(
      'cdkd does not know whether these drifted — ' +
        '1 only PARTIALLY compared: cdkd refused to resolve a dynamic reference their ' +
        'state records.'
    );
    expect(text).not.toContain('No drift detected');
    expect(exitSpy).not.toHaveBeenCalled();
    expect(error).toBeUndefined();
    expect(mockSaveState).not.toHaveBeenCalled();
    expect(secretSends).toHaveLength(0);
  });
});

describe('cdkd drift --accept reports a refusal and a read failure together (#2208)', () => {
  it('joins both reasons, in order, with the stack total', async () => {
    mockListStacks.mockResolvedValue([{ stackName: 'Consumer', region: CONSUMER_REGION }]);
    mockGetState.mockResolvedValue(
      makeState(
        {
          Fn: lambdaResource(NAME_EXPR),
          Queue: {
            physicalId: 'q',
            resourceType: 'AWS::SQS::Queue',
            properties: { QueueName: 'ok' },
          },
        },
        [PRODUCER_REGION]
      )
    );
    mockRegistryGetProvider.mockImplementation((type: string) =>
      type === LAMBDA_TYPE
        ? { readCurrentState: async () => awsEnv(IRELAND_PASSWORD) }
        : {
            readCurrentState: async () => {
              const err = new Error('Rate exceeded');
              err.name = 'ThrottlingException';
              throw err;
            },
          }
    );

    const { error } = await runDrift(['Consumer', '--accept', '--yes']);

    expect(logText()).toContain(
      'Comparison INCOMPLETE — nothing to accept, and that is NOT a clean bill of health: ' +
        '2 of 2 resource(s) could not be compared.'
    );
    expect(logText()).toContain(
      'cdkd does not know whether these drifted — ' +
        '1 not compared AT ALL: the read or comparison failed; ' +
        '1 only PARTIALLY compared: cdkd refused to resolve a dynamic reference their ' +
        'state records.'
    );
    expect(exitSpy).not.toHaveBeenCalled();
    expect(error).toBeUndefined();
    expect(mockSaveState).not.toHaveBeenCalled();
  });
});

describe("cdkd drift on a NESTED child classifies with its ancestors' producer regions (go-to-k/cdkd#4213)", () => {
  const CHILD = 'Consumer~Child';

  function states(map: Record<string, StackState | 'throw'>): void {
    mockGetState.mockImplementation(async (name: string, region: string) => {
      const entry = map[`${name}|${region}`];
      if (entry === 'throw') throw new Error('AccessDenied reading the parent');
      return entry === undefined ? null : { state: entry, etag: '"e"' };
    });
  }

  function child(name = CHILD, parentStack: string | null = 'Consumer'): StackState {
    return {
      ...makeState({ Fn: lambdaResource(NAME_EXPR) }, []).state,
      stackName: name,
      ...(parentStack !== null && { parentStack, parentRegion: CONSUMER_REGION }),
    };
  }

  function parent(regions: string[], name = 'Consumer', parentStack?: string): StackState {
    return {
      ...makeState({}, regions, 'outputReads').state,
      stackName: name,
      ...(parentStack !== undefined && { parentStack, parentRegion: CONSUMER_REGION }),
    };
  }

  function provider(update: ReturnType<typeof vi.fn>, live = IRELAND_PASSWORD): void {
    mockListStacks.mockResolvedValue([{ stackName: CHILD, region: CONSUMER_REGION }]);
    mockRegistryGetProvider.mockReturnValue({
      readCurrentState: async () => awsEnv(live, 'tampered'),
      update,
    });
  }

  it("--revert REFUSES a parent-supplied region-less reference when the PARENT reads across a region, though the child's own reads do not", async () => {
    const update = vi.fn().mockResolvedValue({ physicalId: 'fn' });
    provider(update);
    states({
      [`${CHILD}|${CONSUMER_REGION}`]: child(),
      [`Consumer|${CONSUMER_REGION}`]: parent([PRODUCER_REGION]),
    });

    await runDrift([CHILD, '--revert', '--yes']);

    expect(update).not.toHaveBeenCalled();
    expect(secretSends).toHaveLength(0);
    const text = logText();
    expect(text).toContain(`producer region(s) on record: ${PRODUCER_REGION}`);
    expect(text).toContain('refused to re-resolve');
  });

  it("walks the WHOLE chain: a grandparent's foreign read reaches a grandchild through a same-region middle", async () => {
    const GRAND = `${CHILD}~Grand`;
    const update = vi.fn().mockResolvedValue({ physicalId: 'fn' });
    provider(update);
    mockListStacks.mockResolvedValue([{ stackName: GRAND, region: CONSUMER_REGION }]);
    states({
      [`${GRAND}|${CONSUMER_REGION}`]: child(GRAND, CHILD),
      [`${CHILD}|${CONSUMER_REGION}`]: parent([], CHILD, 'Consumer'),
      [`Consumer|${CONSUMER_REGION}`]: parent([PRODUCER_REGION]),
    });

    await runDrift(['Consumer~Child~Grand', '--revert', '--yes']);

    expect(update).not.toHaveBeenCalled();
    expect(secretSends).toHaveLength(0);
    expect(logText()).toContain(`producer region(s) on record: ${PRODUCER_REGION}`);
  });

  it("a parent record that cannot be read makes the evidence INCOMPLETE: refused, naming why", async () => {
    const update = vi.fn().mockResolvedValue({ physicalId: 'fn' });
    provider(update);
    states({ [`${CHILD}|${CONSUMER_REGION}`]: child() });

    await runDrift([CHILD, '--revert', '--yes']);

    expect(update).not.toHaveBeenCalled();
    expect(secretSends).toHaveLength(0);
    expect(logText()).toContain("parent stacks' cross-region reads could not be established");
  });

  it('a `~` key whose record lost its parentStack still walks to the parent by its key', async () => {
    const update = vi.fn().mockResolvedValue({ physicalId: 'fn' });
    provider(update);
    states({
      [`${CHILD}|${CONSUMER_REGION}`]: child(CHILD, null),
      [`Consumer|${CONSUMER_REGION}`]: parent([PRODUCER_REGION]),
    });

    await runDrift([CHILD, '--revert', '--yes']);

    expect(update).not.toHaveBeenCalled();
    expect(logText()).toContain(`producer region(s) on record: ${PRODUCER_REGION}`);
  });

  it('CONTROL: a parent with no foreign read resolves in the stack region and writes, as before', async () => {
    const update = vi.fn().mockResolvedValue({ physicalId: 'fn' });
    provider(update, TOKYO_PASSWORD);
    states({
      [`${CHILD}|${CONSUMER_REGION}`]: child(),
      [`Consumer|${CONSUMER_REGION}`]: parent([CONSUMER_REGION]),
    });

    await runDrift([CHILD, '--revert', '--yes']);

    expect(update).toHaveBeenCalledTimes(1);
    expect(secretCtorRegions()).toEqual([CONSUMER_REGION]);
  });

  it('an unreadable parent refuses PER RESOURCE: the secret-bearing one is notCompared, the secret-free one is still compared and its drift exits 1', async () => {
    mockListStacks.mockResolvedValue([{ stackName: CHILD, region: CONSUMER_REGION }]);
    mockRegistryGetProvider.mockReturnValue({
      readCurrentState: async () => awsEnv(IRELAND_PASSWORD),
    });
    const plainFn = lambdaResource('literal-no-reference');
    states({
      [`${CHILD}|${CONSUMER_REGION}`]: {
        ...child(),
        resources: { Fn: lambdaResource(NAME_EXPR), Plain: plainFn },
      },
    });

    const { output } = await runDrift([CHILD, '--json']);

    expect(secretSends).toHaveLength(0);
    const parsed = JSON.parse(output) as Array<StackDriftJson & { error?: unknown }>;
    expect(parsed).toHaveLength(1);
    expect(parsed[0]!.error).toBeUndefined();
    expect(parsed[0]!.notCompared.map((c) => c.logicalId)).toEqual(['Fn']);
    expect(parsed[0]!.notCompared[0]!.cause).toBe('refused');
    expect(parsed[0]!.drifted.map((d) => d.logicalId)).toEqual(['Plain']);
    expect(exitSpy).toHaveBeenCalledWith(1);
  });

  it("a middle stack with no parentRegion reads ITS parent in its own region, not the grandchild's", async () => {
    const GRAND_KEY = 'Consumer~Child~Grand';
    const update = vi.fn().mockResolvedValue({ physicalId: 'fn' });
    provider(update);
    mockListStacks.mockResolvedValue([{ stackName: GRAND_KEY, region: CONSUMER_REGION }]);
    states({
      [`${GRAND_KEY}|${CONSUMER_REGION}`]: { ...child(GRAND_KEY, CHILD), parentRegion: PRODUCER_REGION },
      [`${CHILD}|${PRODUCER_REGION}`]: (() => {
        const { parentRegion: _dropped, ...rest } = parent([], CHILD, 'Consumer');
        return rest as StackState;
      })(),
      [`Consumer|${PRODUCER_REGION}`]: parent([PRODUCER_REGION]),
    });

    await runDrift(['Consumer~Child~Grand', '--revert', '--yes']);

    expect(update).not.toHaveBeenCalled();
    expect(logText()).toContain(`producer region(s) on record: ${PRODUCER_REGION}`);
  });

  it('detection reports the child NOT compared rather than baselining against the wrong region', async () => {
    mockListStacks.mockResolvedValue([{ stackName: CHILD, region: CONSUMER_REGION }]);
    mockRegistryGetProvider.mockReturnValue({
      readCurrentState: async () => awsEnv(IRELAND_PASSWORD),
    });
    states({
      [`${CHILD}|${CONSUMER_REGION}`]: child(),
      [`Consumer|${CONSUMER_REGION}`]: parent([PRODUCER_REGION]),
    });

    const { output } = await runDrift([CHILD, '--json']);

    expect(secretSends).toHaveLength(0);
    const parsed = JSON.parse(output) as StackDriftJson[];
    expect(parsed[0]!.notCompared.map((c) => c.logicalId)).toEqual(['Fn']);
    expect(output).not.toContain('producerRegions');
  });
});

describe('cdkd drift resolves a recorded region in that region (go-to-k/cdkd#4847)', () => {
  function recordedLambda(region: unknown): ResourceState {
    return { ...lambdaResource(NAME_EXPR), referenceProvenance: { [NAME_EXPR]: { region } } as never };
  }

  it('--revert: the region the record names answers, where the evidence alone refuses', async () => {
    const update = vi.fn().mockResolvedValue({ physicalId: 'fn' });
    mockListStacks.mockResolvedValue([{ stackName: 'Consumer', region: CONSUMER_REGION }]);
    mockGetState.mockResolvedValue(
      makeState({ Fn: recordedLambda(PRODUCER_REGION) }, [PRODUCER_REGION])
    );
    mockRegistryGetProvider.mockReturnValue({
      readCurrentState: async () => awsEnv(IRELAND_PASSWORD, 'tampered'),
      update,
    });

    await runDrift(['Consumer', '--revert', '--yes']);

    expect(update).toHaveBeenCalledTimes(1);
    expect(new Set(secretCtorRegions())).toEqual(new Set([PRODUCER_REGION]));
    const sent = update.mock.calls[0]![3] as {
      Environment: { Variables: Record<string, unknown> };
    };
    expect(sent.Environment.Variables['SECRET_PASSWORD']).toBe(IRELAND_PASSWORD);
  });

  it('detection: the baseline AND the record properties resolve in the recorded region, clean', async () => {
    clearRecordedSecretExpressions();
    mockListStacks.mockResolvedValue([{ stackName: 'Consumer', region: CONSUMER_REGION }]);
    mockGetState.mockResolvedValue(
      makeState({ Fn: recordedLambda(PRODUCER_REGION) }, [PRODUCER_REGION])
    );
    mockRegistryGetProvider.mockReturnValue({
      readCurrentState: async () => awsEnv(IRELAND_PASSWORD),
    });

    const { output } = await runDrift(['Consumer', '--json']);

    expect(new Set(secretCtorRegions())).toEqual(new Set([PRODUCER_REGION]));
    const parsed = JSON.parse(output) as StackDriftJson[];
    expect(parsed[0]!.drifted).toEqual([]);
    expect(parsed[0]!.clean.map((c) => c.logicalId)).toEqual(['Fn']);
    expect(output).not.toContain(IRELAND_PASSWORD);
    expect(isRecordedSecretExpression(NAME_EXPR)).toBe(false);
  });

  it('--revert of an SSM parameter through the REAL provider update: every PutParameter scalar is a string', async () => {
    const { SSMParameterProvider } = await import(
      '../../../src/provisioning/providers/ssm-parameter-provider.js'
    );
    const bag = {
      Name: '/echo',
      Type: 'String',
      Value: NAME_EXPR,
      Description: 'v1',
      AllowedPattern: '',
      Policies: [] as unknown[],
    };
    const record = {
      physicalId: '/echo',
      resourceType: 'AWS::SSM::Parameter',
      properties: { Name: '/echo', Type: 'String', Value: NAME_EXPR, Description: 'v1' },
      observedProperties: JSON.parse(JSON.stringify(bag)) as Record<string, unknown>,
      referenceProvenance: { [NAME_EXPR]: { region: PRODUCER_REGION } },
    } as unknown as ResourceState;
    prime(CONSUMER_REGION, 'PutParameterCommand', { Version: 2 });
    prime(CONSUMER_REGION, 'GetCallerIdentityCommand', { Account: '111122223333' });
    const real = new SSMParameterProvider();
    mockListStacks.mockResolvedValue([{ stackName: 'Consumer', region: CONSUMER_REGION }]);
    mockGetState.mockResolvedValue(makeState({ Echo: record }, [PRODUCER_REGION]));
    mockRegistryGetProvider.mockReturnValue({
      readCurrentState: async () => ({ ...bag, Value: 'tampered', Description: 'tampered' }),
      update: (...args: Parameters<typeof real.update>) => real.update(...args),
    });

    await runDrift(['Consumer', '--revert', '--yes']);

    const put = ssmSends.find((s) => s.command === 'PutParameterCommand');
    expect(put).toBeDefined();
    const input = put!.input as Record<string, unknown>;
    for (const key of ['Value', 'Description', 'AllowedPattern', 'Policies']) {
      expect(input[key] === undefined || typeof input[key] === 'string', key).toBe(true);
    }
    expect(input['Value']).toBe(IRELAND_PASSWORD);
    expect(input['Policies']).toBeUndefined();
  });

  it('--revert of a PLAIN SSM parameter (no reference, no provenance) sends no Policies list either', async () => {
    const { SSMParameterProvider } = await import(
      '../../../src/provisioning/providers/ssm-parameter-provider.js'
    );
    const bag = {
      Name: '/plain',
      Type: 'String',
      Value: 'v1-value',
      Description: 'v1',
      AllowedPattern: '',
      Policies: [] as unknown[],
    };
    prime(CONSUMER_REGION, 'PutParameterCommand', { Version: 2 });
    const real = new SSMParameterProvider();
    mockListStacks.mockResolvedValue([{ stackName: 'Consumer', region: CONSUMER_REGION }]);
    mockGetState.mockResolvedValue(
      makeState(
        {
          Plain: {
            physicalId: '/plain',
            resourceType: 'AWS::SSM::Parameter',
            properties: { Name: '/plain', Type: 'String', Value: 'v1-value', Description: 'v1' },
            observedProperties: JSON.parse(JSON.stringify(bag)) as Record<string, unknown>,
          } as unknown as ResourceState,
        },
        []
      )
    );
    mockRegistryGetProvider.mockReturnValue({
      readCurrentState: async () => ({ ...bag, Value: 'tampered' }),
      update: (...args: Parameters<typeof real.update>) => real.update(...args),
    });

    await runDrift(['Consumer', '--revert', '--yes']);

    const put = ssmSends.find((s) => s.command === 'PutParameterCommand');
    expect((put!.input as Record<string, unknown>)['Policies']).toBeUndefined();
    expect((put!.input as Record<string, unknown>)['Value']).toBe('v1-value');
  });

  it.each([
    ['declares Policies', { Policies: '[]' }, '[{}]'],
    ['does not declare Policies', {}, null],
  ])('--revert of an out-of-band SSM parameter policy when the template %s (go-to-k/cdkd#4884)', async (_label, declared, expected) => {
    const { SSMParameterProvider } = await import(
      '../../../src/provisioning/providers/ssm-parameter-provider.js'
    );
    const bag = {
      Name: '/plain',
      Type: 'String',
      Value: 'v1-value',
      Description: 'v1',
      AllowedPattern: '',
      Tier: 'Advanced',
      Policies: [] as unknown[],
    };
    const outOfBand = {
      Type: 'Expiration',
      Version: '1.0',
      Attributes: { Timestamp: '2030-01-01T00:00:00.000Z' },
    };
    prime(CONSUMER_REGION, 'PutParameterCommand', { Version: 2 });
    const real = new SSMParameterProvider();
    mockListStacks.mockResolvedValue([{ stackName: 'Consumer', region: CONSUMER_REGION }]);
    mockGetState.mockResolvedValue(
      makeState(
        {
          Plain: {
            physicalId: '/plain',
            resourceType: 'AWS::SSM::Parameter',
            properties: {
              Name: '/plain',
              Type: 'String',
              Value: 'v1-value',
              Tier: 'Advanced',
              ...declared,
            },
            observedProperties: JSON.parse(JSON.stringify(bag)) as Record<string, unknown>,
          } as unknown as ResourceState,
        },
        []
      )
    );
    mockRegistryGetProvider.mockReturnValue({
      readCurrentState: async () => ({ ...bag, Policies: [outOfBand] }),
      update: (...args: Parameters<typeof real.update>) => real.update(...args),
    });

    await runDrift(['Consumer', '--revert', '--yes']);

    const put = ssmSends.find((s) => s.command === 'PutParameterCommand');
    if (expected === null) {
      expect(put).toBeUndefined();
      return;
    }
    expect((put!.input as Record<string, unknown>)['Policies']).toBe(expected);
    expect((put!.input as Record<string, unknown>)['Value']).toBe('v1-value');
  });

  it("an invalid recorded region is ignored: today's refusal", async () => {
    const update = vi.fn().mockResolvedValue({ physicalId: 'fn' });
    mockListStacks.mockResolvedValue([{ stackName: 'Consumer', region: CONSUMER_REGION }]);
    mockGetState.mockResolvedValue(makeState({ Fn: recordedLambda('Eu-West-1') }, [PRODUCER_REGION]));
    mockRegistryGetProvider.mockReturnValue({
      readCurrentState: async () => awsEnv(IRELAND_PASSWORD, 'tampered'),
      update,
    });

    await runDrift(['Consumer', '--revert', '--yes']);

    expect(update).not.toHaveBeenCalled();
    expect(secretSends).toHaveLength(0);
  });
});
