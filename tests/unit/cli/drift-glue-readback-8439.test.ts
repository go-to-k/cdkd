import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';
import type { ResourceState, StackState } from '../../../src/types/state.js';

// go-to-k/cdkd#8439: `GetConnection` returns a connection's
// `AuthenticationConfiguration`, and the SDK read now maps it. Real
// `cdkd drift`, real Glue connection provider, a mocked Glue client answering
// as AWS did (us-east-1, 2026-12-16, throwaway MYSQL connections): an
// `UpdateConnection` of a connection holding an authentication configuration
// without one is refused ("ConnectionInput.AuthenticationConfiguration is
// required."); one sending the read's type and secret ARN is taken. The
// credentials no read returns are never compared and never sent back.

const logged = vi.hoisted(() => ({ lines: [] as string[] }));
vi.mock('../../../src/utils/logger.js', () => {
  const log = (...args: unknown[]) => {
    logged.lines.push(args.map(String).join(' '));
  };
  const logger = {
    setLevel: vi.fn(),
    getLevel: () => 'info',
    debug: log,
    info: log,
    warn: log,
    error: log,
  };
  return { reserveStdoutForPayload: vi.fn(), getLogger: () => ({ ...logger, child: () => logger }) };
});
vi.mock('../../../src/cli/config-loader.js', () => ({
  resolveStateBucketWithDefault: vi.fn(async () => 'test-bucket'),
}));
vi.mock('../../../src/utils/aws-clients.js', () => ({
  AwsClients: vi.fn(() => ({
    get s3() {
      return {};
    },
    get iam() {
      return { send: vi.fn() };
    },
    clientsForRegion: () => ({}),
    destroy: vi.fn(),
  })),
  setAwsClients: vi.fn(),
  runWithStackAwsClients: (_clients: unknown, fn: () => unknown) => fn(),
  getAwsClients: () => ({ clientsForRegion: () => ({}) }),
}));

const mockGetState = vi.fn<() => Promise<{ state: StackState; etag: string } | null>>();
const saved = vi.hoisted(() => vi.fn());
vi.mock('../../../src/state/s3-state-backend.js', () => ({
  S3StateBackend: vi.fn(() => ({
    destroyClient: vi.fn(),
    getState: mockGetState,
    listStacks: vi.fn(async () => [{ stackName: 'TestStack', region: 'us-east-1' }]),
    verifyBucketExists: vi.fn(async () => undefined),
    saveState: (...args: unknown[]) => saved(...args),
  })),
}));
vi.mock('../../../src/state/lock-manager.js', () => ({
  LockManager: vi.fn(() => ({
    acquireLock: vi.fn(async () => true),
    getLockInfo: vi.fn(async () => undefined),
    releaseLock: vi.fn(async () => undefined),
  })),
}));

const registry = vi.hoisted(() => ({ provider: undefined as unknown }));
vi.mock('../../../src/provisioning/provider-registry.js', () => ({
  ProviderRegistry: vi.fn(() => ({
    getProvider: () => registry.provider,
    getProviderFor: () => ({ provider: registry.provider, provisionedBy: 'sdk' }),
    shouldSkipResource: () => false,
    setCustomResourceResponseBucket: vi.fn(),
  })),
}));
vi.mock('../../../src/provisioning/register-providers.js', () => ({
  loadProviderClasses: vi.fn(async () => ({})),
  registerAllProviders: vi.fn(),
}));
vi.mock('../../../src/provisioning/cloud-control-provider.js', () => ({
  CloudControlProvider: vi.fn(() => ({ readCurrentState: vi.fn(async () => undefined) })),
}));
vi.mock('../../../src/provisioning/write-only-properties.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../src/provisioning/write-only-properties.js')>();
  return {
    ...actual,
    tryGetTopLevelWriteOnlyProperties: vi.fn(async (type: string) =>
      actual.getSnapshotTopLevelWriteOnlyProperties(type)
    ),
  };
});

const glueSend = vi.hoisted(() => vi.fn());
vi.mock('@aws-sdk/client-glue', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@aws-sdk/client-glue')>()),
  GlueClient: function GlueClient() {
    return { send: glueSend, config: { region: async () => 'us-east-1' } };
  },
}));
vi.mock('@aws-sdk/client-sts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@aws-sdk/client-sts')>()),
  STSClient: function STSClient() {
    return { send: async () => ({ Account: '000000000000' }), config: {} };
  },
}));


import { InvalidInputException } from '@aws-sdk/client-glue';
import { createDriftCommand } from '../../../src/cli/commands/drift.js';
import { clearWriteOnlyDriftPathsCache } from '../../../src/cli/commands/drift/baseline-keys.js';
import { GlueConnectionProvider } from '../../../src/provisioning/providers/glue-provider.js';

const GLUE_SECRET = 'arn:aws:secretsmanager:us-east-1:000000000000:secret:glue!000000000000-conn-AbCdEf';
const OWN_SECRET = 'arn:aws:secretsmanager:us-east-1:000000000000:secret:conn-creds-AbCdEf';
const PASSWORD = 'template-basic-password-8439';
const MYSQL = { HOST: 'db.example.com', PORT: '3306', DATABASE: 'app' };

const live = vi.hoisted(() => ({ conn: {} as Record<string, unknown> }));

const fail = (message: string) => new InvalidInputException({ message, $metadata: {} });

function updateConnection(input: Record<string, unknown>): Record<string, unknown> {
  const ci = input['ConnectionInput'] as Record<string, unknown>;
  const auth = ci['AuthenticationConfiguration'] as Record<string, unknown> | undefined;
  if (auth === undefined) {
    throw fail('UpdateConnection Failed: [ConnectionInput.AuthenticationConfiguration is required.]');
  }
  // Measured (us-east-1, 2026-12-17) on a v2 (MYSQL) connection holding no
  // physical requirements: an update carrying even an empty block is refused.
  if (ci['PhysicalConnectionRequirements'] !== undefined && live.conn['PhysicalConnectionRequirements'] === undefined) {
    throw fail(
      'UpdateConnection Failed: Attempting to update non-updatable connection parameters - Physical Connection Requirements'
    );
  }
  const { BasicAuthenticationCredentials: basic, ...rest } = auth;
  live.conn = {
    ...live.conn,
    Description: ci['Description'],
    ConnectionProperties: ci['ConnectionProperties'],
    // Basic credentials without a secret ARN: AWS kept the type alone (measured).
    AuthenticationConfiguration:
      basic !== undefined && rest['SecretArn'] === undefined
        ? { AuthenticationType: rest['AuthenticationType'] }
        : rest,
  };
  return {};
}

async function runDrift(args: string[]): Promise<string> {
  const original = process.stdout.write.bind(process.stdout);
  let out = '';
  process.stdout.write = ((chunk: string | Uint8Array) => {
    out += String(chunk);
    return true;
  }) as typeof process.stdout.write;
  try {
    const cmd = createDriftCommand();
    cmd.exitOverride();
    await cmd.parseAsync(['TestStack', '--state-bucket', 'b', '--region', 'us-east-1', ...args], {
      from: 'user',
    });
  } catch {
    // drift exits through the stubbed process.exit
  } finally {
    process.stdout.write = original;
  }
  return out;
}

const sent = (name: string) =>
  glueSend.mock.calls
    .map(([cmd]) => cmd as { constructor: { name: string }; input: Record<string, unknown> })
    .filter((cmd) => cmd.constructor.name === name)
    .map((cmd) => cmd.input);

let exitSpy: ReturnType<typeof vi.spyOn>;
const exitCode = (): number | undefined => {
  const calls = exitSpy.mock.calls;
  return calls.length === 0 ? 0 : (calls[calls.length - 1]![0] as number | undefined);
};
const driftedPaths = (out: string): string[] => {
  const [report] = JSON.parse(out) as Array<{ drifted: Array<{ changes: Array<{ path: string }> }> }>;
  return report!.drifted.flatMap((d) => d.changes.map((c) => c.path));
};

/** The state the last `--accept` / `--revert` saved, as the next run loads it. */
const lastSaved = (): { state: StackState; etag: string } => {
  const calls = saved.mock.calls;
  return { state: structuredClone(calls[calls.length - 1]![2] as StackState), etag: '"etag-2"' };
};


const base = { Name: 'conn', ConnectionType: 'MYSQL', Description: 'conn', ConnectionProperties: { ...MYSQL } };
const withAuth = (auth: Record<string, unknown>) => ({ ConnectionInput: { ...base, AuthenticationConfiguration: auth } });
const secretProps = () => withAuth({ AuthenticationType: 'BASIC', SecretArn: OWN_SECRET });
const basicProps = () =>
  withAuth({ AuthenticationType: 'BASIC', BasicAuthenticationCredentials: { Username: 'app', Password: PASSWORD } });
const observedOf = (auth: Record<string, unknown> | undefined) => ({
  ConnectionInput: {
    ...base,
    MatchCriteria: [],
    SparkProperties: {},
    AthenaProperties: {},
    PythonProperties: {},
    PhysicalConnectionRequirements: {},
    ...(auth !== undefined && { AuthenticationConfiguration: auth }),
  },
  Tags: [],
});
const conn = (properties: Record<string, unknown>, extra: Partial<ResourceState> = {}) => ({
  state: {
    version: 3,
    stackName: 'TestStack',
    region: 'us-east-1',
    resources: {
      R: { physicalId: 'conn', resourceType: 'AWS::Glue::Connection', properties, ...extra } as ResourceState,
    },
    outputs: {},
    lastModified: 0,
  } as StackState,
  etag: '"etag-1"',
});


beforeEach(() => {
  logged.lines.length = 0;
  live.conn = {
    Name: 'conn',
    ConnectionType: 'MYSQL',
    Description: 'conn',
    ConnectionProperties: { ...MYSQL },
    AuthenticationConfiguration: { AuthenticationType: 'BASIC', SecretArn: OWN_SECRET },
    ConnectionSchemaVersion: 2,
  };
  clearWriteOnlyDriftPathsCache();
  registry.provider = new GlueConnectionProvider();
  saved.mockReset().mockResolvedValue('"etag-2"');
  glueSend.mockReset().mockImplementation(
    async (cmd: { constructor: { name: string }; input: Record<string, unknown> }) => {
      switch (cmd.constructor.name) {
        case 'GetConnectionCommand':
          return { Connection: structuredClone(live.conn) };
        case 'UpdateConnectionCommand':
          return updateConnection(cmd.input);
        case 'GetTagsCommand':
          return { Tags: {} };
        default:
          return {};
      }
    }
  );
  exitSpy = vi.spyOn(process, 'exit').mockImplementation((() => {
    throw new Error('__exit__');
  }) as never);
});
afterEach(() => {
  exitSpy.mockRestore();
});

const sentAuth = () =>
  sent('UpdateConnectionCommand').map(
    (input) => (input['ConnectionInput'] as Record<string, unknown>)['AuthenticationConfiguration']
  );

describe('AWS::Glue::Connection authentication configuration (go-to-k/cdkd#8439)', () => {
  for (const [label, extra] of [
    ['a template baseline', {}],
    ['an observed baseline', { observedProperties: observedOf({ AuthenticationType: 'BASIC', SecretArn: OWN_SECRET }) }],
  ] as const) {
    it(`${label}: nothing changed is clean`, async () => {
      mockGetState.mockResolvedValue(conn(secretProps(), extra));
      expect(driftedPaths(await runDrift(['--json']))).toEqual([]);
    });

    it(`${label}: a secret swapped out of band is drift`, async () => {
      (live.conn['AuthenticationConfiguration'] as Record<string, unknown>)['SecretArn'] = GLUE_SECRET;
      mockGetState.mockResolvedValue(conn(secretProps(), extra));
      expect(driftedPaths(await runDrift(['--json']))).toEqual([
        'ConnectionInput.AuthenticationConfiguration.SecretArn',
      ]);
    });

    it(`${label}: a revert of a swapped secret sends the recorded one back`, async () => {
      (live.conn['AuthenticationConfiguration'] as Record<string, unknown>)['SecretArn'] = GLUE_SECRET;
      mockGetState.mockResolvedValue(conn(secretProps(), extra));
      await runDrift(['--revert', '--yes']);
      expect(live.conn['AuthenticationConfiguration']).toEqual({ AuthenticationType: 'BASIC', SecretArn: OWN_SECRET });
      expect(exitCode()).toBe(0);
    });

    it(`${label}: a Description-only revert keeps the authentication configuration`, async () => {
      live.conn['Description'] = 'changed';
      mockGetState.mockResolvedValue(conn(secretProps(), extra));
      await runDrift(['--revert', '--yes']);
      expect(sentAuth()).toEqual([{ AuthenticationType: 'BASIC', SecretArn: OWN_SECRET }]);
      expect(live.conn['Description']).toBe('conn');
      expect(exitCode()).toBe(0);
    });
  }

  it('a Description-only revert sends exactly the payload Glue accepted (measured), no empty physical requirements', async () => {
    live.conn['Description'] = 'changed';
    mockGetState.mockResolvedValue(
      conn({ ConnectionInput: { ...secretProps().ConnectionInput, ValidateCredentials: false } })
    );
    await runDrift(['--revert', '--yes']);
    const [input] = sent('UpdateConnectionCommand');
    expect(input?.['ConnectionInput']).toEqual({
      Name: 'conn',
      ConnectionType: 'MYSQL',
      ConnectionProperties: { ...MYSQL },
      Description: 'conn',
      MatchCriteria: [],
      SparkProperties: {},
      AthenaProperties: {},
      PythonProperties: {},
      AuthenticationConfiguration: { AuthenticationType: 'BASIC', SecretArn: OWN_SECRET },
      ValidateCredentials: false,
    });
    expect(exitCode()).toBe(0);
  });

  describe('a template declaring basic credentials (Glue stores them in a secret it creates)', () => {
    beforeEach(() => {
      live.conn['AuthenticationConfiguration'] = { AuthenticationType: 'BASIC', SecretArn: GLUE_SECRET };
    });

    for (const [label, extra] of [
      ['a template baseline', {}],
      ['an observed baseline', { observedProperties: observedOf({ AuthenticationType: 'BASIC', SecretArn: GLUE_SECRET }) }],
    ] as const) {
      it(`${label}: clean, and --json prints no credential`, async () => {
        mockGetState.mockResolvedValue(conn(basicProps(), extra));
        const out = await runDrift(['--json']);
        expect(driftedPaths(out)).toEqual([]);
        expect(out).not.toContain(PASSWORD);
      });

      it(`${label}: a Description-only revert sends the read's secret and never the template's credential`, async () => {
        live.conn['Description'] = 'changed';
        mockGetState.mockResolvedValue(conn(basicProps(), extra));
        const out = await runDrift(['--revert', '--yes']);
        expect(sentAuth()).toEqual([{ AuthenticationType: 'BASIC', SecretArn: GLUE_SECRET }]);
        expect(JSON.stringify(sent('UpdateConnectionCommand')) + out + logged.lines.join('\n')).not.toContain(PASSWORD);
        expect(live.conn['Description']).toBe('conn');
        expect(exitCode()).toBe(0);
      });
    }

    it('after --accept of a swapped secret, a revert still sends no template credential', async () => {
      live.conn['AuthenticationConfiguration'] = { AuthenticationType: 'BASIC', SecretArn: OWN_SECRET };
      mockGetState.mockResolvedValue(
        conn(basicProps(), { observedProperties: observedOf({ AuthenticationType: 'BASIC', SecretArn: GLUE_SECRET }) })
      );
      await runDrift(['--accept', '--yes']);
      live.conn['Description'] = 'changed';
      mockGetState.mockResolvedValue(lastSaved());
      await runDrift(['--revert', '--yes']);
      expect(sentAuth()).toEqual([{ AuthenticationType: 'BASIC', SecretArn: OWN_SECRET }]);
      expect(JSON.stringify(sent('UpdateConnectionCommand'))).not.toContain(PASSWORD);
    });
  });

  it('a BASIC template over a live connection switched to OAuth2: the revert is refused before any write', async () => {
    live.conn['AuthenticationConfiguration'] = {
      AuthenticationType: 'OAUTH2',
      SecretArn: GLUE_SECRET,
      OAuth2Properties: { OAuth2GrantType: 'CLIENT_CREDENTIALS', TokenUrl: 'https://idp.example.com/token' },
    };
    mockGetState.mockResolvedValue(conn(basicProps()));
    await runDrift(['--revert', '--yes']);
    expect(sent('UpdateConnectionCommand')).toEqual([]);
    expect(logged.lines.join('\n')).toContain('the live one is OAUTH2');
    expect(exitCode()).not.toBe(0);
  });

  it('an OAuth2 connection: a revert is refused before any write, naming cdkd deploy', async () => {
    const oauth = {
      AuthenticationType: 'OAUTH2',
      SecretArn: GLUE_SECRET,
      OAuth2Properties: {
        OAuth2GrantType: 'AUTHORIZATION_CODE',
        TokenUrl: 'https://idp.example.com/token',
        OAuth2ClientApplication: { UserManagedClientApplicationClientId: 'client' },
      },
    };
    live.conn['AuthenticationConfiguration'] = structuredClone(oauth);
    live.conn['Description'] = 'changed';
    const props = withAuth({
      ...oauth,
      OAuth2Properties: {
        ...oauth.OAuth2Properties,
        AuthorizationCodeProperties: { AuthorizationCode: 'single-use-code', RedirectUri: 'https://app/cb' },
      },
    });
    delete (props.ConnectionInput.AuthenticationConfiguration as Record<string, unknown>)['SecretArn'];
    mockGetState.mockResolvedValue(conn(props));
    expect(driftedPaths(await runDrift(['--json']))).toEqual(['ConnectionInput.Description']);
    await runDrift(['--revert', '--yes']);
    expect(sent('UpdateConnectionCommand')).toEqual([]);
    expect(logged.lines.join('\n')).toContain("only for BASIC authentication");
    expect(logged.lines.join('\n')).toContain("'cdkd deploy'");
    expect(exitCode()).not.toBe(0);
  });

  // go-to-k/cdkd#8456: a capture stamps the late-read paths its read returned.
  const STAMP = { lateReadPathsUnsetAtCapture: ['ConnectionInput.AuthenticationConfiguration'] };

  it('a baseline captured before the read mapped the block: clean, and a Description-only revert keeps it', async () => {
    mockGetState.mockResolvedValue(conn(secretProps(), { observedProperties: observedOf(undefined) }));
    expect(driftedPaths(await runDrift(['--json']))).toEqual([]);
    live.conn['Description'] = 'changed';
    await runDrift(['--revert', '--yes']);
    expect(sentAuth()).toEqual([{ AuthenticationType: 'BASIC', SecretArn: OWN_SECRET }]);
    expect(live.conn['Description']).toBe('conn');
    expect(exitCode()).toBe(0);
  });

  it('a block added after a capture that read none: reported added; a revert is refused before any write, --accept clears it', async () => {
    // Not the template's block: AWS holding that one is the deploy's own value (go-to-k/cdkd#9108).
    (live.conn['AuthenticationConfiguration'] as Record<string, unknown>)['SecretArn'] = GLUE_SECRET;
    mockGetState.mockResolvedValue(conn(secretProps(), { observedProperties: observedOf(undefined), ...STAMP }));
    expect(driftedPaths(await runDrift(['--json']))).toEqual(['ConnectionInput.AuthenticationConfiguration']);
    await runDrift(['--revert', '--yes']);
    expect(sent('UpdateConnectionCommand')).toEqual([]);
    expect(logged.lines.join('\n')).toContain('which AWS refuses to update without');
    expect(exitCode()).not.toBe(0);
    await runDrift(['--accept', '--yes']);
    mockGetState.mockResolvedValue(lastSaved());
    expect(driftedPaths(await runDrift(['--json']))).toEqual([]);
  });
});
