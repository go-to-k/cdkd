import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';
import type { ResourceState, StackState } from '../../../src/types/state.js';

// go-to-k/cdkd#8439: `GetTable` returns a multi-dialect view's
// `ViewDefinition` and `GetConnection` a connection's
// `AuthenticationConfiguration`, and the SDK reads now map both. Real
// `cdkd drift`, real Glue providers, a mocked Glue client answering as AWS
// did (us-east-1, 2026-12-16, throwaway view / MYSQL connections):
// - an `UpdateTable` of a view without `ViewDefinition` but with
//   `StorageDescriptor` is refused ("Updating the storage descriptor of a Glue
//   view is not supported."), with `ViewDefinition` and no `ViewUpdateAction`
//   too; with both and `ADD_OR_REPLACE` it is taken;
// - an `UpdateConnection` of a connection holding an authentication
//   configuration without one is refused ("ConnectionInput.Authentication
//   Configuration is required."); one sending the read's type and secret ARN,
//   with or without the template's basic credentials beside it, is taken.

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
import { GlueConnectionProvider, GlueProvider } from '../../../src/provisioning/providers/glue-provider.js';

const DEFINER = 'arn:aws:iam::000000000000:role/view-definer';
const SQL = 'SELECT 1 AS c';
const COLUMNS = [{ Name: 'c', Type: 'int' }];
const GLUE_SECRET = 'arn:aws:secretsmanager:us-east-1:000000000000:secret:glue!000000000000-conn-AbCdEf';
const OWN_SECRET = 'arn:aws:secretsmanager:us-east-1:000000000000:secret:conn-creds-AbCdEf';
const PASSWORD = 'template-basic-password-8439';
const MYSQL = { HOST: 'db.example.com', PORT: '3306', DATABASE: 'app' };

type Rep = Record<string, unknown>;
const live = vi.hoisted(() => ({
  description: undefined as string | undefined,
  reps: [] as Array<Record<string, unknown>>,
  version: 0,
  conn: {} as Record<string, unknown>,
  hideValidation: false,
}));

const fail = (message: string) => new InvalidInputException({ message, $metadata: {} });

function getTable(): Record<string, unknown> {
  return {
    Table: {
      Name: 'v',
      DatabaseName: 'db',
      ...(live.description !== undefined && { Description: live.description }),
      Retention: 0,
      StorageDescriptor: {
        Columns: structuredClone(COLUMNS),
        Compressed: false,
        NumberOfBuckets: 0,
        SerdeInfo: {},
        SortColumns: [],
        StoredAsSubDirectories: false,
      },
      TableType: 'VIRTUAL_VIEW',
      IsRegisteredWithLakeFormation: true,
      CatalogId: '000000000000',
      VersionId: String(live.version),
      ViewDefinition: {
        IsProtected: true,
        IsManaged: false,
        Definer: DEFINER,
        ViewVersionId: 0,
        SubObjects: [],
        SubObjectVersionIds: [],
        // A read that never returns `ValidationConnection` (unmeasured on a stored view).
        Representations: live.reps.map((r) => {
          const { ValidationConnection: _v, ...rest } = r;
          return { ...(live.hideValidation ? rest : r), IsStale: false };
        }),
      },
      IsMultiDialectView: true,
      IsMaterializedView: false,
    },
  };
}

function updateTable(input: Record<string, unknown>): Record<string, unknown> {
  const ti = input['TableInput'] as Record<string, unknown>;
  const vd = ti['ViewDefinition'] as { Representations?: Rep[] } | undefined;
  if (vd === undefined && ti['StorageDescriptor'] !== undefined) {
    throw fail('Updating the storage descriptor of a Glue view is not supported.');
  }
  if (vd !== undefined && input['ViewUpdateAction'] === undefined) {
    throw fail('View update action must be one of: [ADD, REPLACE, ADD_OR_REPLACE, DROP]');
  }
  if (vd !== undefined && ti['StorageDescriptor'] === undefined) {
    throw fail('Storage Descriptor and columns must be provided with View Definition!');
  }
  for (const r of vd?.Representations ?? []) {
    if ('IsStale' in r) throw fail('Unknown member IsStale');
  }
  live.description = ti['Description'] as string | undefined;
  if (vd?.Representations) live.reps = structuredClone(vd.Representations);
  live.version += 1;
  return {};
}

function updateConnection(input: Record<string, unknown>): Record<string, unknown> {
  const ci = input['ConnectionInput'] as Record<string, unknown>;
  const auth = ci['AuthenticationConfiguration'] as Record<string, unknown> | undefined;
  if (auth === undefined) {
    throw fail('UpdateConnection Failed: [ConnectionInput.AuthenticationConfiguration is required.]');
  }
  const { BasicAuthenticationCredentials: basic, ...rest } = auth;
  live.conn = {
    ...live.conn,
    Description: ci['Description'],
    ConnectionProperties: ci['ConnectionProperties'],
    // Basic credentials without a secret ARN: AWS kept the type alone (measured).
    AuthenticationConfiguration: basic !== undefined && rest['SecretArn'] === undefined ? { AuthenticationType: rest['AuthenticationType'] } : rest,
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

const record = (type: string, physicalId: string, extra: Partial<ResourceState>) => ({
  state: {
    version: 3,
    stackName: 'TestStack',
    region: 'us-east-1',
    resources: { R: { physicalId, resourceType: type, ...extra } as ResourceState },
    outputs: {},
    lastModified: 0,
  } as StackState,
  etag: '"etag-1"',
});

beforeEach(() => {
  logged.lines.length = 0;
  live.description = 'view';
  live.reps = [{ Dialect: 'SPARK', DialectVersion: '1.0', ViewOriginalText: SQL, ViewExpandedText: SQL }];
  live.version = 0;
  live.hideValidation = false;
  live.conn = {
    Name: 'conn',
    ConnectionType: 'MYSQL',
    Description: 'conn',
    ConnectionProperties: { ...MYSQL },
    AuthenticationConfiguration: { AuthenticationType: 'BASIC', SecretArn: OWN_SECRET },
    ConnectionSchemaVersion: 2,
  };
  clearWriteOnlyDriftPathsCache();
  saved.mockReset().mockResolvedValue('"etag-2"');
  glueSend.mockReset().mockImplementation(
    async (cmd: { constructor: { name: string }; input: Record<string, unknown> }) => {
      switch (cmd.constructor.name) {
        case 'GetTableCommand':
          return getTable();
        case 'UpdateTableCommand':
          return updateTable(cmd.input);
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

describe('AWS::Glue::Table multi-dialect view (go-to-k/cdkd#8439)', () => {
  const tableProps = () => ({
    DatabaseName: 'db',
    TableInput: {
      Name: 'v',
      Description: 'view',
      TableType: 'VIRTUAL_VIEW',
      StorageDescriptor: { Columns: structuredClone(COLUMNS) },
      ViewDefinition: {
        Definer: DEFINER,
        Representations: [{ Dialect: 'SPARK', DialectVersion: '1.0', ViewOriginalText: SQL, ViewExpandedText: SQL }],
      },
    },
  });
  /** What the read reports for the view as deployed. */
  const observedNow = () => ({
    DatabaseName: 'db',
    Name: 'v',
    TableInput: {
      Name: 'v',
      Description: 'view',
      Retention: 0,
      TableType: 'VIRTUAL_VIEW',
      PartitionKeys: [],
      Parameters: {},
      StorageDescriptor: (getTable()['Table'] as Record<string, unknown>)['StorageDescriptor'],
      ViewDefinition: {
        IsProtected: true,
        Definer: DEFINER,
        SubObjects: [],
        Representations: [{ Dialect: 'SPARK', DialectVersion: '1.0', ViewOriginalText: SQL, ViewExpandedText: SQL }],
      },
    },
  });
  /** A baseline the read captured before it mapped `ViewDefinition`. */
  const observedLegacy = () => {
    const o = observedNow();
    delete (o.TableInput as Record<string, unknown>)['ViewDefinition'];
    return o;
  };
  const table = (extra: Partial<ResourceState>) =>
    record('AWS::Glue::Table', 'db|v', { properties: tableProps(), ...extra });

  beforeEach(() => {
    registry.provider = new GlueProvider();
  });

  for (const [label, extra] of [
    ['a template baseline', {}],
    ['an observed baseline', { observedProperties: observedNow() }],
    ['a baseline captured before the read mapped the view', { observedProperties: observedLegacy() }],
  ] as const) {
    it(`${label}: nothing changed is clean`, async () => {
      mockGetState.mockResolvedValue(table(extra));
      expect(driftedPaths(await runDrift(['--json']))).toEqual([]);
      expect(exitCode()).toBe(0);
    });

    it(`${label}: the view's SQL changed out of band is drift`, async () => {
      live.reps = [{ ...live.reps[0], ViewOriginalText: 'SELECT 2 AS c', ViewExpandedText: 'SELECT 2 AS c' }];
      mockGetState.mockResolvedValue(table(extra));
      expect(driftedPaths(await runDrift(['--json']))).toEqual([
        'TableInput.ViewDefinition.Representations',
      ]);
    });

    it(`${label}: a Description-only revert sends the view back with ADD_OR_REPLACE`, async () => {
      live.description = 'changed';
      mockGetState.mockResolvedValue(table(extra));
      await runDrift(['--revert', '--yes']);
      const [input] = sent('UpdateTableCommand');
      expect(input?.['ViewUpdateAction']).toBe('ADD_OR_REPLACE');
      const vd = (input?.['TableInput'] as Record<string, unknown>)['ViewDefinition'];
      expect(vd).toEqual(expect.objectContaining({ Definer: DEFINER }));
      expect(live.description).toBe('view');
      expect(exitCode()).toBe(0);
      expect(logged.lines.join('\n')).toContain('1 reverted');
    });

    it(`${label}: a revert of the view's SQL sends the recorded SQL back`, async () => {
      live.reps = [{ ...live.reps[0], ViewOriginalText: 'SELECT 2 AS c', ViewExpandedText: 'SELECT 2 AS c' }];
      mockGetState.mockResolvedValue(table(extra));
      await runDrift(['--revert', '--yes']);
      expect(live.reps).toEqual([{ Dialect: 'SPARK', DialectVersion: '1.0', ViewOriginalText: SQL, ViewExpandedText: SQL }]);
      expect(exitCode()).toBe(0);
    });
  }
});

describe('AWS::Glue::Table: a baseline captured before the read mapped the view, further cases', () => {
  const props = (sql: string) => ({
    DatabaseName: 'db',
    TableInput: {
      Name: 'v',
      Description: 'view',
      TableType: 'VIRTUAL_VIEW',
      StorageDescriptor: { Columns: structuredClone(COLUMNS) },
      ViewDefinition: {
        Definer: DEFINER,
        Representations: [{ Dialect: 'SPARK', DialectVersion: '1.0', ViewOriginalText: sql, ViewExpandedText: SQL }],
      },
    },
  });
  const legacyObserved = () => ({
    DatabaseName: 'db',
    Name: 'v',
    TableInput: {
      Name: 'v',
      Description: 'view',
      Retention: 0,
      TableType: 'VIRTUAL_VIEW',
      PartitionKeys: [],
      Parameters: {},
      StorageDescriptor: (getTable()['Table'] as Record<string, unknown>)['StorageDescriptor'],
    },
  });

  beforeEach(() => {
    registry.provider = new GlueProvider();
  });

  it('--accept of a changed SQL records the whole view, so the next drift is clean', async () => {
    live.reps = [{ ...live.reps[0], ViewOriginalText: 'SELECT 2 AS c', ViewExpandedText: 'SELECT 2 AS c' }];
    mockGetState.mockResolvedValue(
      record('AWS::Glue::Table', 'db|v', { properties: props(SQL), observedProperties: legacyObserved() })
    );
    await runDrift(['--accept', '--yes']);
    const after = lastSaved();
    const vd = (after.state.resources['R']!.observedProperties!['TableInput'] as Record<string, unknown>)[
      'ViewDefinition'
    ] as Record<string, unknown>;
    expect(vd).toEqual(expect.objectContaining({ Definer: DEFINER, IsProtected: true, SubObjects: [] }));
    mockGetState.mockResolvedValue(after);
    expect(driftedPaths(await runDrift(['--json']))).toEqual([]);
  });

  it('a declared member holding a dynamic reference is taken as live: no phantom drift, and no reference sent', async () => {
    const ref = '{{resolve:ssm:/view/sql}}';
    live.description = 'changed';
    mockGetState.mockResolvedValue(
      record('AWS::Glue::Table', 'db|v', { properties: props(ref), observedProperties: legacyObserved() })
    );
    expect(driftedPaths(await runDrift(['--json']))).toEqual(['TableInput.Description']);
    await runDrift(['--revert', '--yes']);
    // The reference is unresolvable here (no SSM), so the revert may stop
    // before any write; whatever it sends carries no reference.
    expect(JSON.stringify(sent('UpdateTableCommand'))).not.toContain('{{resolve:');
    expect(live.reps[0]!['ViewOriginalText']).toBe(SQL);
  });
});

describe('AWS::Glue::Table: a representation whose ValidationConnection the read lacks', () => {
  const athena = { Dialect: 'ATHENA', DialectVersion: '3', ViewOriginalText: SQL, ValidationConnection: 'val-conn' };
  const props = () => ({
    DatabaseName: 'db',
    TableInput: {
      Name: 'v',
      Description: 'view',
      TableType: 'VIRTUAL_VIEW',
      StorageDescriptor: { Columns: structuredClone(COLUMNS) },
      ViewDefinition: { Definer: DEFINER, Representations: [athena] },
    },
  });

  beforeEach(() => {
    registry.provider = new GlueProvider();
    live.reps = [{ ...athena }];
    live.hideValidation = true;
  });

  it('compares clean, and a Description-only revert sends the template\'s ValidationConnection back', async () => {
    mockGetState.mockResolvedValue(record('AWS::Glue::Table', 'db|v', { properties: props() }));
    expect(driftedPaths(await runDrift(['--json']))).toEqual([]);
    live.description = 'changed';
    await runDrift(['--revert', '--yes']);
    const [input] = sent('UpdateTableCommand');
    const vd = (input?.['TableInput'] as Record<string, unknown>)['ViewDefinition'] as { Representations: Rep[] };
    expect(vd.Representations).toEqual([athena]);
    expect(exitCode()).toBe(0);
  });
});

describe('AWS::Glue::Connection authentication configuration (go-to-k/cdkd#8439)', () => {
  const base = { Name: 'conn', ConnectionType: 'MYSQL', Description: 'conn', ConnectionProperties: { ...MYSQL } };
  const secretProps = () => ({
    ConnectionInput: { ...base, AuthenticationConfiguration: { AuthenticationType: 'BASIC', SecretArn: OWN_SECRET } },
  });
  const basicProps = () => ({
    ConnectionInput: {
      ...base,
      AuthenticationConfiguration: {
        AuthenticationType: 'BASIC',
        BasicAuthenticationCredentials: { Username: 'app', Password: PASSWORD },
      },
    },
  });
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
  const conn = (properties: Record<string, unknown>, extra: Partial<ResourceState> = {}) =>
    record('AWS::Glue::Connection', 'conn', { properties, ...extra });

  beforeEach(() => {
    registry.provider = new GlueConnectionProvider();
  });

  for (const [label, extra] of [
    ['a template baseline', {}],
    ['an observed baseline', { observedProperties: observedOf({ AuthenticationType: 'BASIC', SecretArn: OWN_SECRET }) }],
    ['a baseline captured before the read mapped the block', { observedProperties: observedOf(undefined) }],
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
      const [input] = sent('UpdateConnectionCommand');
      expect((input?.['ConnectionInput'] as Record<string, unknown>)['AuthenticationConfiguration']).toEqual({
        AuthenticationType: 'BASIC',
        SecretArn: OWN_SECRET,
      });
      expect(live.conn['Description']).toBe('conn');
      expect(exitCode()).toBe(0);
    });
  }

  describe('a template declaring basic credentials (AWS stores them in a secret it creates)', () => {
    beforeEach(() => {
      live.conn['AuthenticationConfiguration'] = { AuthenticationType: 'BASIC', SecretArn: GLUE_SECRET };
    });

    for (const [label, extra] of [
      ['a template baseline', {}],
      ['an observed baseline', { observedProperties: observedOf({ AuthenticationType: 'BASIC', SecretArn: GLUE_SECRET }) }],
      ['a baseline captured before the read mapped the block', { observedProperties: observedOf(undefined) }],
    ] as const) {
      it(`${label}: clean, and --json prints no credential`, async () => {
        mockGetState.mockResolvedValue(conn(basicProps(), extra));
        const out = await runDrift(['--json']);
        expect(driftedPaths(out)).toEqual([]);
        expect(out).not.toContain(PASSWORD);
      });

      it(`${label}: a Description-only revert sends the read's secret and the template's credentials, printing neither password`, async () => {
        live.conn['Description'] = 'changed';
        mockGetState.mockResolvedValue(conn(basicProps(), extra));
        const out = await runDrift(['--revert', '--yes']);
        const [input] = sent('UpdateConnectionCommand');
        const auth = (input?.['ConnectionInput'] as Record<string, unknown>)['AuthenticationConfiguration'];
        expect(auth).toEqual({
          AuthenticationType: 'BASIC',
          SecretArn: GLUE_SECRET,
          BasicAuthenticationCredentials: { Username: 'app', Password: PASSWORD },
        });
        expect(out + logged.lines.join('\n')).not.toContain(PASSWORD);
        expect(exitCode()).toBe(0);
      });
    }
  });
});
