/**
 * go-to-k/cdkd#8506: `cdkd drift` and `cdkd drift --revert` on a Cloud
 * Control routed resource whose read returns a readable member masked (an
 * `AWS::EC2::VerifiedAccessTrustProvider`'s `OidcOptions.ClientSecret` reads
 * back as `REDACTED`). Detection never compares the member, against an
 * observed baseline (which captured the placeholder) or the template (which
 * holds the secret); a revert sends the template's secret there, resolved
 * when it is a reference and masked on what the update prints, and never the
 * placeholder.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vite-plus/test';

// The post-revert re-read is covered by `drift-revert-verify-7025.test.ts`.
vi.mock('../../../src/cli/commands/drift/revert-verify.js', () => ({
  verifyRevertedStack: vi.fn(async () => ({ notApplied: 0, unverified: 0 })),
}));
import type { StackState } from '../../../src/types/state.js';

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

const SECRET_EXPR = '{{resolve:secretsmanager:cdkd-test-key:SecretString:key::}}';
const SECRET_PLAINTEXT = 'cdkd-oidc-secret-8506';

const mockSecretsManagerSend = vi.hoisted(() =>
  vi.fn(async () => ({ SecretString: JSON.stringify({ key: 'cdkd-oidc-secret-8506' }) }))
);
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

// The Cloud Control provider's own hook, from the one table
// (`CloudControlProvider.getDriftUnknownPaths`; its unit test pins the pair).
const { maskedMemberPaths } = await import(
  '../../../src/provisioning/cloud-control/read-masked-members.js'
);
const provider = {
  readCurrentState: vi.fn(),
  update: vi.fn(),
  getDriftUnknownPaths: (type: string): string[] =>
    maskedMemberPaths(type).map((path) => path.join('.')),
};
vi.mock('../../../src/provisioning/provider-registry.js', () => ({
  ProviderRegistry: vi.fn(() => ({
    getProvider: () => provider,
    getProviderFor: () => ({ provider, provisionedBy: 'cc-api' }),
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
  getReadOnlyPropertyPaths: vi.fn(async () => ['VerifiedAccessTrustProviderId']),
}));
vi.mock('../../../src/provisioning/write-only-properties.js', () => ({
  tryGetTopLevelWriteOnlyProperties: vi.fn(async () => {
    throw new Error('drift --revert called the snapshot-backed write-only lookup');
  }),
  tryGetLiveTopLevelWriteOnlyProperties: vi.fn(async () => new Set(['NativeApplicationOidcOptions'])),
  getTopLevelKeysHoldingUnreadableCreateOnly: vi.fn(() => new Set()),
  getWriteOnlyKeysKeptWhenOmittedOnRevert: vi.fn(() => new Set()),
  getSettledWriteOnlyPropertyPaths: () => [['NativeApplicationOidcOptions', 'ClientSecret']],
}));

import { createDriftCommand } from '../../../src/cli/commands/drift.js';

const TYPE = 'AWS::EC2::VerifiedAccessTrustProvider';
const OIDC = {
  Issuer: 'https://issuer.example.com',
  ClientId: 'client',
  Scope: 'openid',
};

function stack(secret: string, observed: boolean): { state: StackState; etag: string } {
  const recorded = {
    TrustProviderType: 'user',
    UserTrustProviderType: 'oidc',
    PolicyReferenceName: 'p',
    Description: 'v1',
    OidcOptions: { ...OIDC, ClientSecret: secret },
  };
  return {
    state: {
      version: 3,
      stackName: 'TestStack',
      region: 'us-east-1',
      resources: {
        Tp: {
          physicalId: 'vatp-1',
          resourceType: TYPE,
          provisionedBy: 'cc-api',
          properties: recorded,
          ...(observed && {
            // The deploy's capture: the read model, placeholder included.
            observedProperties: {
              ...recorded,
              OidcOptions: { ...OIDC, ClientSecret: 'REDACTED' },
            },
          }),
        },
      },
      outputs: {},
      lastModified: 0,
    },
    etag: '"etag-1"',
  };
}

function live(description: string): Record<string, unknown> {
  return {
    TrustProviderType: 'user',
    UserTrustProviderType: 'oidc',
    PolicyReferenceName: 'p',
    Description: description,
    OidcOptions: { ...OIDC, ClientSecret: 'REDACTED' },
  };
}

let exitSpy: ReturnType<typeof vi.spyOn>;
let exitCode: number | undefined;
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

function sent(): Record<string, unknown> {
  expect(provider.update).toHaveBeenCalledTimes(1);
  return provider.update.mock.calls[0]![3] as Record<string, unknown>;
}

describe('cdkd drift over a member the read returns masked (go-to-k/cdkd#8506)', () => {
  beforeEach(() => {
    logLines.length = 0;
    exitCode = undefined;
    mockGetState.mockReset();
    mockSecretsManagerSend.mockClear();
    provider.readCurrentState.mockReset();
    provider.update.mockReset();
    provider.update.mockImplementation(async (_l: string, physicalId: string) => ({
      physicalId,
      wasReplaced: false,
    }));
    exitSpy = vi.spyOn(process, 'exit').mockImplementation(((code?: number) => {
      exitCode = code;
      throw new Error('__exit__');
    }) as never);
  });

  afterEach(() => {
    exitSpy.mockRestore();
  });

  for (const observed of [true, false]) {
    const baseline = observed ? 'the observed baseline' : 'the template baseline';
    it(`reports nothing for the masked member against ${baseline}`, async () => {
      mockGetState.mockResolvedValue(stack('plain-secret', observed));
      provider.readCurrentState.mockResolvedValue(live('v1'));
      await runDrift([]);
      expect(exitCode ?? 0).toBe(0);
      expect(stdout + logLines.join('\n')).not.toContain('ClientSecret');
    });

    it(`--revert sends the template secret, never the placeholder (${baseline})`, async () => {
      mockGetState.mockResolvedValue(stack('plain-secret', observed));
      provider.readCurrentState.mockResolvedValue(live('oob'));
      await runDrift(['--revert', '--yes']);
      const bag = sent();
      expect(bag['Description']).toBe('v1');
      expect(bag['OidcOptions']).toEqual({ ...OIDC, ClientSecret: 'plain-secret' });
    });
  }

  it('--revert sends a dynamic reference resolved, masked on the update’s own log line', async () => {
    mockGetState.mockResolvedValue(stack(SECRET_EXPR, true));
    provider.readCurrentState.mockResolvedValue(live('oob'));
    provider.update.mockImplementation(async (_l: string, physicalId: string, _t: string, props) => {
      const oidc = (props as Record<string, Record<string, string>>)['OidcOptions'];
      const { getLogger } = await import('../../../src/utils/logger.js');
      getLogger().info(`Applying secret ${oidc!['ClientSecret']}`);
      return { physicalId, wasReplaced: false };
    });
    await runDrift(['--revert', '--yes']);
    expect((sent()['OidcOptions'] as Record<string, unknown>)['ClientSecret']).toBe(SECRET_PLAINTEXT);
    expect(logLines).toContain('info Applying secret ***');
    expect(logLines.join('\n') + stdout).not.toContain(SECRET_PLAINTEXT);
  });

  it('--revert refuses, sending nothing, when the template value cannot be resolved', async () => {
    const unsupported = '{{resolve:unknownsvc:whatever}}';
    mockGetState.mockResolvedValue(stack(unsupported, true));
    provider.readCurrentState.mockResolvedValue(live('oob'));
    await runDrift(['--revert', '--yes']);
    expect(provider.update).not.toHaveBeenCalled();
    expect(
      logLines.some(
        (l) => l.startsWith('error') && l.includes('OidcOptions.ClientSecret back as a placeholder')
      )
    ).toBe(true);
  });

  // A NoEcho parameter's value is recorded as the redaction mask: no value to send.
  it('refuses a NoEcho-fed secret in the plan, and the run sends nothing', async () => {
    mockGetState.mockResolvedValue(stack('***', true));
    provider.readCurrentState.mockResolvedValue(live('oob'));
    await runDrift(['--revert', '--dry-run']);
    expect(stdout).toContain(
      'NOT reverted — AWS reads OidcOptions.ClientSecret back as a placeholder, and the record holds only a redaction mask'
    );
    expect(stdout).not.toContain("+ also sends the template's write-only fields of OidcOptions");
    await runDrift(['--revert', '--yes']);
    expect(provider.update).not.toHaveBeenCalled();
    const refusal = logLines.find((l) => l.startsWith('error') && l.includes('refused to revert'));
    expect(refusal).toContain(
      'For a NoEcho parameter, deploy the stack with its value and a change to this resource'
    );
  });

  it('names the masked member’s property in the plan, never the secret', async () => {
    mockGetState.mockResolvedValue(stack(SECRET_EXPR, true));
    provider.readCurrentState.mockResolvedValue(live('oob'));
    await runDrift(['--revert', '--dry-run']);
    expect(provider.update).not.toHaveBeenCalled();
    expect(stdout).toContain("+ also sends the template's write-only fields of OidcOptions");
    expect(stdout).not.toContain(SECRET_PLAINTEXT);
  });
});
