import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';
import type { ResourceState, StackState } from '../../../src/types/state.js';

// go-to-k/cdkd#8490: cdkd reads a Glue connection with `HidePassword: true`.
// Real `cdkd drift`, real Glue connection provider, a mocked Glue client
// answering as AWS did (throwaway connections, 2026-12-17): a read without
// `HidePassword` by a caller with no decrypt permission on the catalog's
// password key is refused (`GlueEncryptionException`), one by a caller with it
// returns the plaintext password; a `HidePassword` read leaves out every
// password key. `UpdateConnection` replaces `ConnectionProperties` whole: a
// JDBC update without `PASSWORD` is refused, a KAFKA one without its
// passwords clears them.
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

const flags = vi.hoisted(() => ({ endpointOverride: false }));
vi.mock('../../../src/utils/aws-client-defaults.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../src/utils/aws-client-defaults.js')>()),
  awsEndpointOverrideActive: () => flags.endpointOverride,
}));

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

import { GlueEncryptionException, InvalidInputException } from '@aws-sdk/client-glue';
import { createDriftCommand } from '../../../src/cli/commands/drift.js';
import { clearWriteOnlyDriftPathsCache } from '../../../src/cli/commands/drift/baseline-keys.js';
import { GlueConnectionProvider } from '../../../src/provisioning/providers/glue-provider.js';

const PASSWORD = 'template-jdbc-password-8490';
const KAFKA_PASSWORD = 'template-kafka-password-8490';
const ROTATED = 'rotated-out-of-band-8490';
const STALE = 'captured-by-an-older-read-8490';
const JDBC = { JDBC_CONNECTION_URL: 'jdbc:mysql://db.example.com:3306/app', USERNAME: 'app' };
const KAFKA = {
  KAFKA_BOOTSTRAP_SERVERS: 'b-1.example.com:9096',
  KAFKA_SASL_MECHANISM: 'PLAIN',
  KAFKA_SASL_PLAIN_USERNAME: 'app',
};
const PASSWORD_KEYS = /PASSWORD$/;

const live = vi.hoisted(() => ({ conn: {} as Record<string, unknown>, canDecrypt: true }));

function withoutPasswords(props: Record<string, string>): Record<string, string> {
  return Object.fromEntries(Object.entries(props).filter(([key]) => !PASSWORD_KEYS.test(key)));
}

function getConnection(input: Record<string, unknown>): Record<string, unknown> {
  if (input['HidePassword'] !== true) {
    if (!live.canDecrypt) {
      throw new GlueEncryptionException({
        message: 'User is not authorized to perform: kms:Decrypt on resource: <key>',
        $metadata: {},
      });
    }
    return { Connection: structuredClone(live.conn) };
  }
  const conn = structuredClone(live.conn);
  conn['ConnectionProperties'] = withoutPasswords(conn['ConnectionProperties'] as Record<string, string>);
  return { Connection: conn };
}

function updateConnection(input: Record<string, unknown>): Record<string, unknown> {
  const ci = input['ConnectionInput'] as Record<string, unknown>;
  const props = ci['ConnectionProperties'] as Record<string, string>;
  if (ci['ConnectionType'] === 'JDBC' && props['USERNAME'] !== undefined && props['PASSWORD'] === undefined) {
    throw new InvalidInputException({ message: 'Validation for connection properties failed', $metadata: {} });
  }
  // Measured on KAFKA: the update replaces the properties whole, passwords included.
  live.conn = { ...live.conn, Description: ci['Description'], ConnectionProperties: { ...props } };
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

type Props = Record<string, unknown>;
const jdbcProps = (password: unknown = PASSWORD): Props => ({
  ConnectionInput: {
    Name: 'conn',
    ConnectionType: 'JDBC',
    Description: 'conn',
    ConnectionProperties: { ...JDBC, PASSWORD: password },
  },
});
const kafkaProps = (password: unknown = KAFKA_PASSWORD): Props => ({
  ConnectionInput: {
    Name: 'conn',
    ConnectionType: 'KAFKA',
    Description: 'conn',
    ConnectionProperties: { ...KAFKA, KAFKA_SASL_PLAIN_PASSWORD: password },
  },
});
/** A baseline an older cdkd captured from a read without `HidePassword`. */
const observedOf = (props: Props, password: Record<string, string>): Props => {
  const ci = props['ConnectionInput'] as Props;
  return {
    ConnectionInput: {
      ...ci,
      ConnectionProperties: { ...withoutPasswords(ci['ConnectionProperties'] as Record<string, string>), ...password },
      MatchCriteria: [],
      SparkProperties: {},
      AthenaProperties: {},
      PythonProperties: {},
      PhysicalConnectionRequirements: {},
    },
    Tags: [],
  };
};
const conn = (properties: Props, extra: Partial<ResourceState> = {}) => ({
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

const liveOf = (type: string, props: Record<string, string>) => ({
  Name: 'conn',
  ConnectionType: type,
  Description: 'conn',
  ConnectionProperties: props,
  ConnectionSchemaVersion: 1,
});

beforeEach(() => {
  logged.lines.length = 0;
  live.canDecrypt = true;
  flags.endpointOverride = false;
  live.conn = liveOf('JDBC', { ...JDBC, PASSWORD });
  clearWriteOnlyDriftPathsCache();
  registry.provider = new GlueConnectionProvider();
  saved.mockReset().mockResolvedValue('"etag-2"');
  glueSend.mockReset().mockImplementation(
    async (cmd: { constructor: { name: string }; input: Record<string, unknown> }) => {
      switch (cmd.constructor.name) {
        case 'GetConnectionCommand':
          return getConnection(cmd.input);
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

const sentProps = () =>
  sent('UpdateConnectionCommand').map(
    (input) => (input['ConnectionInput'] as Props)['ConnectionProperties']
  );
const everything = (out: string) => out + logged.lines.join('\n');

describe('AWS::Glue::Connection passwords are never read (go-to-k/cdkd#8490)', () => {
  it('every GetConnection drift sends carries HidePassword', async () => {
    mockGetState.mockResolvedValue(conn(jdbcProps()));
    await runDrift(['--json']);
    const reads = sent('GetConnectionCommand');
    expect(reads.length).toBeGreaterThan(0);
    expect(reads.every((input) => input['HidePassword'] === true)).toBe(true);
  });

  it('a caller without decrypt permission on the password key: drift works', async () => {
    live.canDecrypt = false;
    mockGetState.mockResolvedValue(conn(jdbcProps()));
    const out = await runDrift(['--json']);
    expect(driftedPaths(out)).toEqual([]);
    expect(everything(out)).not.toContain('kms:Decrypt');
    expect(exitCode()).toBe(0);
  });

  for (const [label, extra] of [
    ['a template baseline', {}],
    ['an observed baseline an older cdkd captured with another password', { observedProperties: observedOf(jdbcProps(), { PASSWORD: STALE }) }],
    ['an observed baseline an older cdkd captured as the redaction mask', { observedProperties: observedOf(jdbcProps(), { PASSWORD: '***' }) }],
    ['an observed baseline captured without the password', { observedProperties: observedOf(jdbcProps(), {}) }],
  ] as const) {
    it(`${label}: a declared password is no drift, and none is printed`, async () => {
      mockGetState.mockResolvedValue(conn(jdbcProps(), extra));
      const out = await runDrift(['--json']);
      expect(driftedPaths(out)).toEqual([]);
      expect(everything(out)).not.toContain(PASSWORD);
      expect(everything(out)).not.toContain(STALE);
    });

    it(`${label}: a password rotated out of band is never read, so never printed`, async () => {
      live.conn = liveOf('JDBC', { ...JDBC, PASSWORD: ROTATED });
      mockGetState.mockResolvedValue(conn(jdbcProps(), extra));
      const out = await runDrift(['--json']);
      expect(driftedPaths(out)).toEqual([]);
      expect(everything(out)).not.toContain(ROTATED);
    });

    it(`${label}: a Description-only revert sends the template's password back`, async () => {
      live.conn['Description'] = 'changed';
      mockGetState.mockResolvedValue(conn(jdbcProps(), extra));
      const out = await runDrift(['--revert', '--yes']);
      expect(sentProps()).toEqual([{ ...JDBC, PASSWORD }]);
      expect(live.conn['Description']).toBe('conn');
      expect(everything(out)).not.toContain(PASSWORD);
      expect(everything(out)).not.toContain(STALE);
      expect(exitCode()).toBe(0);
    });
  }

  for (const [label, extra] of [
    ['a template baseline', {}],
    ['an observed baseline captured without the password', { observedProperties: observedOf(kafkaProps(), {}) }],
    ['an observed baseline an older cdkd captured with another password', { observedProperties: observedOf(kafkaProps(), { KAFKA_SASL_PLAIN_PASSWORD: STALE }) }],
    ['an observed baseline an older cdkd captured as the redaction mask', { observedProperties: observedOf(kafkaProps(), { KAFKA_SASL_PLAIN_PASSWORD: '***' }) }],
  ] as const) {
  it(`KAFKA, ${label}: a Description-only revert keeps the declared password (an update without it clears it)`, async () => {
    live.conn = liveOf('KAFKA', { ...KAFKA, KAFKA_SASL_PLAIN_PASSWORD: KAFKA_PASSWORD });
    live.conn['Description'] = 'changed';
    mockGetState.mockResolvedValue(conn(kafkaProps(), extra));
    await runDrift(['--revert', '--yes']);
    expect(live.conn['ConnectionProperties']).toEqual({ ...KAFKA, KAFKA_SASL_PLAIN_PASSWORD: KAFKA_PASSWORD });
    expect(live.conn['Description']).toBe('conn');
    expect(exitCode()).toBe(0);
  });
  }

  it('a template declaring no password (a secret id instead): the revert sends none', async () => {
    const props = { ConnectionInput: { ...(jdbcProps()['ConnectionInput'] as Props) } };
    const secretId = { JDBC_CONNECTION_URL: JDBC.JDBC_CONNECTION_URL, SECRET_ID: 'conn-creds' };
    (props.ConnectionInput as Props)['ConnectionProperties'] = secretId;
    live.conn = liveOf('JDBC', secretId);
    live.conn['Description'] = 'changed';
    mockGetState.mockResolvedValue(conn(props));
    await runDrift(['--revert', '--yes']);
    expect(sentProps()).toEqual([secretId]);
    expect(exitCode()).toBe(0);
  });
  it('KAFKA, a redacted template password: the revert is refused before any write, the password kept', async () => {
    live.conn = liveOf('KAFKA', { ...KAFKA, KAFKA_SASL_PLAIN_PASSWORD: KAFKA_PASSWORD });
    live.conn['Description'] = 'changed';
    mockGetState.mockResolvedValue(conn(kafkaProps('***')));
    await runDrift(['--revert', '--yes']);
    expect(sent('UpdateConnectionCommand')).toEqual([]);
    expect(live.conn['ConnectionProperties']).toEqual({ ...KAFKA, KAFKA_SASL_PLAIN_PASSWORD: KAFKA_PASSWORD });
    expect(exitCode()).not.toBe(0);
  });
  it('KAFKA, an unresolved template password: the revert is refused before any write, the password kept', async () => {
    live.conn = liveOf('KAFKA', { ...KAFKA, KAFKA_SASL_PLAIN_PASSWORD: KAFKA_PASSWORD });
    live.conn['Description'] = 'changed';
    mockGetState.mockResolvedValue(conn(kafkaProps({ 'Fn::GetAtt': ['Creds', 'Password'] })));
    await runDrift(['--revert', '--yes']);
    expect(sent('UpdateConnectionCommand')).toEqual([]);
    expect(live.conn['ConnectionProperties']).toEqual({ ...KAFKA, KAFKA_SASL_PLAIN_PASSWORD: KAFKA_PASSWORD });
    expect(exitCode()).not.toBe(0);
  });

  it('a revert that fills no password (an AWS emulator endpoint) is refused by the provider before any write', async () => {
    flags.endpointOverride = true;
    live.conn = liveOf('KAFKA', { ...KAFKA, KAFKA_SASL_PLAIN_PASSWORD: KAFKA_PASSWORD });
    live.conn['Description'] = 'changed';
    mockGetState.mockResolvedValue(conn(kafkaProps(), { observedProperties: observedOf(kafkaProps(), {}) }));
    await runDrift(['--revert', '--yes']);
    expect(sent('UpdateConnectionCommand')).toEqual([]);
    expect(live.conn['ConnectionProperties']).toEqual({ ...KAFKA, KAFKA_SASL_PLAIN_PASSWORD: KAFKA_PASSWORD });
    const log = logged.lines.join('\n');
    expect(log).toContain('declares KAFKA_SASL_PLAIN_PASSWORD in ConnectionProperties');
    expect(log).toContain("'cdkd deploy'");
    expect(log).not.toContain(KAFKA_PASSWORD);
    expect(exitCode()).not.toBe(0);
  });
  it('import probes the connection with HidePassword', async () => {
    live.canDecrypt = false;
    const provider = registry.provider as GlueConnectionProvider;
    const result = await provider.import({
      logicalId: 'R',
      resourceType: 'AWS::Glue::Connection',
      stackName: 'TestStack',
      region: 'us-east-1',
      properties: jdbcProps(),
    });
    expect(result).toEqual({ physicalId: 'conn', attributes: {} });
    expect(sent('GetConnectionCommand')).toEqual([{ Name: 'conn', HidePassword: true }]);
  });
});
