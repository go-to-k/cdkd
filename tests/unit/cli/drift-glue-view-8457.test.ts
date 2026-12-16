import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';
import type { ResourceState, StackState } from '../../../src/types/state.js';

// go-to-k/cdkd#8457 / #8456: a Glue multi-dialect view's `ViewDefinition`.
// Real `cdkd drift`, real Glue table provider, a mocked Glue client answering
// as AWS did (us-east-1, 2026-12-17, throwaway views):
// - GetTable returns a SPARK representation as declared, an ATHENA one with
//   its SQL rewritten (`/* Presto View: <base64> */`), an added
//   `ViewExpandedText` and no `ValidationConnection`; representations in
//   dialect order; `SubObjects` filled; `IsProtected` true when undeclared.
// - UpdateTable refuses the read's ATHENA form ("View Expanded Text is not
//   supported."), a StorageDescriptor or SubObjects on a validated view
//   without a SPARK representation, a view with a SPARK one without a
//   StorageDescriptor, and a StorageDescriptor without the ViewDefinition.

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
import { GlueProvider } from '../../../src/provisioning/providers/glue-provider.js';
import { stampCcUnsetKeysAtCapture } from '../../../src/provisioning/cc-unset-at-capture.js';

type Bag = Record<string, unknown>;

const DEFINER = 'arn:aws:iam::000000000000:role/definer';
const BASE_ARN = 'arn:aws:glue:us-east-1:000000000000:table/db/base';
const SQL = 'select id from db.base';
const ATHENA_SQL = 'SELECT id FROM db.base';
const CONNECTION = 'athena-validation';
const SPARK = { Dialect: 'SPARK', DialectVersion: '1.0', ViewOriginalText: SQL };
const ATHENA = { Dialect: 'ATHENA', DialectVersion: '3', ViewOriginalText: ATHENA_SQL, ValidationConnection: CONNECTION };
const COLUMNS = { Columns: [{ Name: 'id', Type: 'bigint' }] };

const fail = (message: string) => new InvalidInputException({ message, $metadata: {} });
const presto = (sql: string) => `/* Presto View: ${Buffer.from(JSON.stringify({ originalSql: sql })).toString('base64')} */`;

const live = vi.hoisted(() => ({ table: {} as Record<string, unknown> }));

/** A representation as GetTable reports it (measured). */
function storedRepresentation(rep: Bag): Bag {
  if (rep['Dialect'] === 'SPARK') {
    const { ValidationConnection: _c, ...rest } = rep;
    return { ...rest, IsStale: false };
  }
  return {
    Dialect: rep['Dialect'],
    DialectVersion: rep['DialectVersion'],
    ViewOriginalText: presto(rep['ViewOriginalText'] as string),
    ViewExpandedText: '/* Presto View */',
    IsStale: false,
  };
}

/** What AWS stores for a view written with `input` (create or update). */
function storeView(input: Bag): void {
  const view = input['ViewDefinition'] as Bag | undefined;
  live.table = {
    ...live.table,
    Name: input['Name'],
    Description: input['Description'] ?? '',
    TableType: 'VIRTUAL_VIEW',
    ...(view !== undefined && {
      ViewDefinition: {
        IsProtected: view['IsProtected'] ?? true,
        IsManaged: false,
        Definer: view['Definer'] ?? DEFINER,
        ViewVersionId: 0,
        SubObjects: view['SubObjects'] ?? [BASE_ARN],
        SubObjectVersionIds: [],
        // Measured: declared [ATHENA, SPARK] reads back [SPARK, ATHENA].
        Representations: [...(view['Representations'] as Bag[])]
          .sort((a, b) => Number(b['Dialect'] === 'SPARK') - Number(a['Dialect'] === 'SPARK'))
          .map(storedRepresentation),
      },
      StorageDescriptor: {
        ...((input['StorageDescriptor'] as Bag | undefined) ?? COLUMNS),
        Compressed: false,
        NumberOfBuckets: 0,
        SerdeInfo: {},
        SortColumns: [],
        StoredAsSubDirectories: false,
      },
    }),
  };
}

function updateTable(request: Bag): Bag {
  const input = request['TableInput'] as Bag;
  const view = input['ViewDefinition'] as Bag | undefined;
  if (view === undefined) {
    if (input['StorageDescriptor'] !== undefined) {
      throw fail('Updating the storage descriptor of a Glue view is not supported.');
    }
    live.table = { ...live.table, Description: input['Description'] ?? '' };
    return {};
  }
  const reps = view['Representations'] as Bag[];
  if (reps.some((r) => String(r['ViewExpandedText'] ?? '').startsWith('/* Presto View'))) {
    throw fail('View Expanded Text is not supported.');
  }
  if (reps.some((r) => typeof r['ViewOriginalText'] !== 'string' || String(r['ViewOriginalText']).startsWith('/*'))) {
    throw fail('View Original Text is invalid.');
  }
  if (reps.some((r) => r['Dialect'] === 'ATHENA' && r['ValidationConnection'] === undefined)) {
    throw fail('An ATHENA representation needs a validation connection.');
  }
  const hasSpark = reps.some((r) => r['Dialect'] === 'SPARK');
  const validated = reps.some((r) => r['ValidationConnection'] !== undefined);
  if (hasSpark && input['StorageDescriptor'] === undefined) {
    throw fail('Storage Descriptor and columns must be provided with View Definition!');
  }
  if (!hasSpark && validated && input['StorageDescriptor'] !== undefined) {
    throw fail('Storage descriptor may not be defined when creating a validated Glue view');
  }
  if (!hasSpark && validated && view['SubObjects'] !== undefined) {
    throw fail('SubObjects may not be defined for validated Glue views.');
  }
  if (request['ViewUpdateAction'] !== 'ADD_OR_REPLACE') throw fail('View update action must be one of: [ADD, REPLACE, ADD_OR_REPLACE, DROP]');
  storeView(input);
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
    .map(([cmd]) => cmd as { constructor: { name: string }; input: Bag })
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
const lastSaved = (): { state: StackState; etag: string } => {
  const calls = saved.mock.calls;
  return { state: structuredClone(calls[calls.length - 1]![2] as StackState), etag: '"etag-2"' };
};

/** A view template: ATHENA only (no StorageDescriptor), or with SPARK too. */
function template(reps: Bag[], extra: Bag = {}): Bag {
  const hasSpark = reps.some((r) => r['Dialect'] === 'SPARK');
  return {
    DatabaseName: 'db',
    TableInput: {
      Name: 'v',
      TableType: 'VIRTUAL_VIEW',
      Description: 'view',
      ...(hasSpark && { StorageDescriptor: COLUMNS }),
      ViewDefinition: {
        Definer: DEFINER,
        ...(hasSpark && reps.length > 1 && { SubObjects: [BASE_ARN] }),
        Representations: reps,
      },
      ...extra,
    },
  };
}

/** The deploy-time observed baseline: the provider's own read of the live view, stamped. */
async function capture(properties: Bag): Promise<Partial<ResourceState>> {
  const observed = (await new GlueProvider().readCurrentState('db|v', 'V', 'AWS::Glue::Table', properties)) as Bag;
  const record = { resourceType: 'AWS::Glue::Table', properties, observedProperties: observed } as ResourceState;
  stampCcUnsetKeysAtCapture(record, new GlueProvider(), 'sdk');
  return {
    observedProperties: record.observedProperties,
    ...(record.ccUnsetKeysAtCapture && { ccUnsetKeysAtCapture: record.ccUnsetKeysAtCapture }),
    ...(record.lateReadPathsUnsetAtCapture && { lateReadPathsUnsetAtCapture: record.lateReadPathsUnsetAtCapture }),
  };
}

const view = (properties: Bag, extra: Partial<ResourceState> = {}) => ({
  state: {
    version: 3,
    stackName: 'TestStack',
    region: 'us-east-1',
    resources: {
      V: { physicalId: 'db|v', resourceType: 'AWS::Glue::Table', properties, ...extra } as ResourceState,
    },
    outputs: {},
    lastModified: 0,
  } as StackState,
  etag: '"etag-1"',
});

beforeEach(() => {
  logged.lines.length = 0;
  live.table = { DatabaseName: 'db', VersionId: '1' };
  clearWriteOnlyDriftPathsCache();
  registry.provider = new GlueProvider();
  saved.mockReset().mockResolvedValue('"etag-2"');
  glueSend.mockReset().mockImplementation(async (cmd: { constructor: { name: string }; input: Bag }) => {
    switch (cmd.constructor.name) {
      case 'GetTableCommand':
        return { Table: structuredClone(live.table) };
      case 'UpdateTableCommand':
        return updateTable(cmd.input);
      case 'GetTagsCommand':
        return { Tags: {} };
      default:
        return {};
    }
  });
  exitSpy = vi.spyOn(process, 'exit').mockImplementation((() => {
    throw new Error('__exit__');
  }) as never);
});
afterEach(() => {
  exitSpy.mockRestore();
});

const sentInput = () => sent('UpdateTableCommand').map((input) => input['TableInput'] as Bag);

const SHAPES = [
  ['a SPARK view', [SPARK]],
  ['an ATHENA view', [ATHENA]],
  ['a multi-dialect view declared ATHENA first', [ATHENA, SPARK]],
] as const;

describe('AWS::Glue::Table view definition (go-to-k/cdkd#8457)', () => {
  for (const [shape, reps] of SHAPES) {
    describe(shape, () => {
      beforeEach(() => storeView(template([...reps]).TableInput as Bag));

      for (const baseline of ['template', 'observed'] as const) {
        const record = async () =>
          view(template([...reps]), baseline === 'observed' ? await capture(template([...reps])) : {});

        it(`${baseline} baseline: nothing changed is clean`, async () => {
          mockGetState.mockResolvedValue(await record());
          expect(driftedPaths(await runDrift(['--json']))).toEqual([]);
        });

        it(`${baseline} baseline: a Description-only revert leaves the view alone`, async () => {
          const rec = await record();
          const before = structuredClone(live.table['ViewDefinition']);
          live.table['Description'] = 'changed';
          mockGetState.mockResolvedValue(rec);
          await runDrift(['--revert', '--yes']);
          expect(live.table['Description']).toBe('view');
          expect(live.table['ViewDefinition']).toEqual(before);
          expect(exitCode()).toBe(0);
          const [input] = sentInput();
          expect(input!['ViewDefinition']).toBeUndefined();
          expect(input!['StorageDescriptor']).toBeUndefined();
        });
      }
    });
  }

  it('a Glue database in the same stack is no sibling writer of the view (the revert is sent)', async () => {
    storeView(template([SPARK]).TableInput as Bag);
    const rec = view(template([SPARK]), await capture(template([SPARK])));
    rec.state.resources['Db'] = {
      physicalId: 'db',
      resourceType: 'AWS::Glue::Database',
      properties: { CatalogId: '000000000000', DatabaseInput: { Name: 'db' } },
    } as ResourceState;
    live.table['Description'] = 'changed';
    mockGetState.mockResolvedValue(rec);
    await runDrift(['--revert', '--yes']);
    expect(logged.lines.join('\n')).not.toContain('possible sibling writer');
    expect(sentInput()).toHaveLength(1);
    expect(live.table['Description']).toBe('view');
  });

  it('a Glue table optimizer in the same stack is a sibling writer of its Parameters (the revert is refused)', async () => {
    const iceberg = {
      DatabaseName: 'db',
      TableInput: {
        Name: 'v',
        Description: 'view',
        TableType: 'EXTERNAL_TABLE',
        Parameters: { table_type: 'ICEBERG', metadata_location: 's3://b/v/metadata/00001.json' },
      },
    };
    live.table = { DatabaseName: 'db', VersionId: '1', ...(iceberg.TableInput as Bag) };
    const rec = view(iceberg, await capture(iceberg));
    rec.state.resources['Optimizer'] = {
      physicalId: 'opt',
      resourceType: 'AWS::Glue::TableOptimizer',
      properties: { DatabaseName: 'db', TableName: 'v', Type: 'compaction' },
    } as ResourceState;
    // The optimizer committed a new snapshot.
    live.table['Parameters'] = { table_type: 'ICEBERG', metadata_location: 's3://b/v/metadata/00002.json' };
    mockGetState.mockResolvedValue(rec);
    await runDrift(['--revert', '--yes']);
    expect(logged.lines.join('\n')).toContain('possible sibling writer AWS::Glue::TableOptimizer');
    expect(sent('UpdateTableCommand')).toEqual([]);
  });

  it('a SPARK view whose SQL changed out of band is drift, and the revert sends the recorded SQL back', async () => {
    storeView(template([SPARK]).TableInput as Bag);
    const rec = view(template([SPARK]), await capture(template([SPARK])));
    ((live.table['ViewDefinition'] as Bag)['Representations'] as Bag[])[0]!['ViewOriginalText'] = 'select 2';
    mockGetState.mockResolvedValue(rec);
    expect(driftedPaths(await runDrift(['--json']))).toEqual(['TableInput.ViewDefinition.Representations']);
    exitSpy.mockClear();
    await runDrift(['--revert', '--yes']);
    expect(((live.table['ViewDefinition'] as Bag)['Representations'] as Bag[])[0]!['ViewOriginalText']).toBe(SQL);
    expect(exitCode()).toBe(0);
  });

  it('a template baseline: a protection flag changed out of band is drift and reverts', async () => {
    const props = template([SPARK]);
    ((props['TableInput'] as Bag)['ViewDefinition'] as Bag)['IsProtected'] = true;
    storeView(props['TableInput'] as Bag);
    (live.table['ViewDefinition'] as Bag)['IsProtected'] = false;
    mockGetState.mockResolvedValue(view(props));
    expect(driftedPaths(await runDrift(['--json']))).toEqual(['TableInput.ViewDefinition.IsProtected']);
    exitSpy.mockClear();
    await runDrift(['--revert', '--yes']);
    expect((live.table['ViewDefinition'] as Bag)['IsProtected']).toBe(true);
    expect(exitCode()).toBe(0);
  });

  it('a changed view holding an ATHENA representation is drift, and its revert is refused before any write', async () => {
    storeView(template([ATHENA, SPARK]).TableInput as Bag);
    const rec = view(template([ATHENA, SPARK]), await capture(template([ATHENA, SPARK])));
    (live.table['ViewDefinition'] as Bag)['Definer'] = 'arn:aws:iam::000000000000:role/other';
    mockGetState.mockResolvedValue(rec);
    expect(driftedPaths(await runDrift(['--json']))).toEqual(['TableInput.ViewDefinition.Definer']);
    await runDrift(['--revert', '--yes']);
    expect(sent('UpdateTableCommand')).toEqual([]);
    expect(logged.lines.join('\n')).toContain('a representation other than SPARK');
    expect(logged.lines.join('\n')).toContain("'cdkd drift --accept'");
    expect(exitCode()).not.toBe(0);
  });
});

describe('a view baseline captured before the read returned ViewDefinition (go-to-k/cdkd#8456)', () => {
  const legacy = async (props: Bag, stamped: boolean): Promise<Partial<ResourceState>> => {
    const captured = await capture(props);
    const observed = structuredClone(captured.observedProperties) as Bag;
    delete (observed['TableInput'] as Bag)['ViewDefinition'];
    return {
      observedProperties: observed,
      ...(stamped && { lateReadPathsUnsetAtCapture: captured.lateReadPathsUnsetAtCapture }),
    };
  };

  it('a capture of a view lists nothing unset; one of a plain table lists the view path', async () => {
    storeView(template([ATHENA]).TableInput as Bag);
    expect((await capture(template([ATHENA]))).lateReadPathsUnsetAtCapture).toBeUndefined();
    live.table = { DatabaseName: 'db', VersionId: '1', Name: 'v', Description: 'view', TableType: 'EXTERNAL_TABLE' };
    expect((await capture({ DatabaseName: 'db', TableInput: { Name: 'v' } })).lateReadPathsUnsetAtCapture).toEqual([
      'TableInput.ViewDefinition',
    ]);
  });

  it('unstamped: clean, and a Description-only revert keeps the live view', async () => {
    storeView(template([ATHENA]).TableInput as Bag);
    const rec = view(template([ATHENA]), await legacy(template([ATHENA]), false));
    mockGetState.mockResolvedValue(rec);
    expect(driftedPaths(await runDrift(['--json']))).toEqual([]);
    live.table['Description'] = 'changed';
    exitSpy.mockClear();
    await runDrift(['--revert', '--yes']);
    expect(live.table['Description']).toBe('view');
    expect(sentInput()[0]!['ViewDefinition']).toBeUndefined();
    expect(exitCode()).toBe(0);
  });

  it('a view added out of band after a capture that read the table unset: reported added, its revert refused', async () => {
    live.table = { DatabaseName: 'db', VersionId: '1', Name: 'v', Description: 'view', TableType: 'VIRTUAL_VIEW' };
    const plain = { DatabaseName: 'db', TableInput: { Name: 'v', Description: 'view', TableType: 'VIRTUAL_VIEW' } };
    const rec = view(plain, await capture(plain));
    storeView(template([ATHENA]).TableInput as Bag);
    mockGetState.mockResolvedValue(rec);
    expect(driftedPaths(await runDrift(['--json']))).toContain('TableInput.ViewDefinition');
    live.table['Description'] = 'changed';
    exitSpy.mockClear();
    await runDrift(['--revert', '--yes']);
    expect(sent('UpdateTableCommand')).toEqual([]);
    expect(logged.lines.join('\n')).toContain('records no ViewDefinition');
    expect(exitCode()).not.toBe(0);
  });

  it('--accept seeding a baseline from a full read lists the unset paths it read', async () => {
    live.table = { DatabaseName: 'db', VersionId: '1', Name: 'v', Description: 'changed', TableType: 'EXTERNAL_TABLE' };
    mockGetState.mockResolvedValue(view({ DatabaseName: 'db', TableInput: { Name: 'v', Description: 'view' } }));
    await runDrift(['--accept', '--yes']);
    expect(lastSaved().state.resources['V']!.lateReadPathsUnsetAtCapture).toEqual(['TableInput.ViewDefinition']);
  });

  it('--accept of other drift leaves the record unstamped, and it stays clean', async () => {
    storeView(template([ATHENA]).TableInput as Bag);
    mockGetState.mockResolvedValue(view(template([ATHENA]), await legacy(template([ATHENA]), false)));
    live.table['Description'] = 'changed';
    await runDrift(['--accept', '--yes']);
    const next = lastSaved();
    expect(next.state.resources['V']!.lateReadPathsUnsetAtCapture).toBeUndefined();
    mockGetState.mockResolvedValue(next);
    expect(driftedPaths(await runDrift(['--json']))).toEqual([]);
  });
});
