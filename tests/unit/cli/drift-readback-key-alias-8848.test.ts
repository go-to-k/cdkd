import { describe, it, expect, vi, beforeEach, afterEach } from 'vite-plus/test';
import type { ResourceState, StackState } from '../../../src/types/state.js';

/** Everything the command printed, on any channel. */
const logged = vi.hoisted(() => [] as string[]);
const log = vi.hoisted(() => (line: unknown) => void logged.push(String(line)));
const secretValue = vi.hoisted(() => ({ current: 'NEWSECRET-22222222' }));
const secretsManagerSend = vi.hoisted(() =>
  vi.fn(async () => ({ SecretString: secretValue.current }))
);

vi.mock('../../../src/utils/logger.js', () => ({
  reserveStdoutForPayload: vi.fn(),
  getLogger: () => ({
    setLevel: vi.fn(),
    debug: log,
    info: log,
    warn: log,
    error: log,
    child: () => ({ debug: log, info: log, warn: log, error: log }),
  }),
}));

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
    destroy: vi.fn(),
  })),
  setAwsClients: vi.fn(),
  runWithStackAwsClients: (_clients: unknown, fn: () => unknown) => fn(),
  getAwsClients: () => ({ secretsManager: { send: secretsManagerSend } }),
}));

const mockGetState =
  vi.fn<(stackName: string, region: string) => Promise<{ state: StackState; etag: string } | null>>();
const mockListStacks = vi.fn<() => Promise<Array<{ stackName: string; region?: string }>>>();
const mockSaveState = vi.fn<(stack: string, region: string, state: StackState) => Promise<string>>(
  async () => '"etag-2"'
);
vi.mock('../../../src/state/s3-state-backend.js', () => ({
  S3StateBackend: vi.fn(() => ({
    destroyClient: vi.fn(),
    getState: mockGetState,
    listStacks: mockListStacks,
    verifyBucketExists: vi.fn(async () => undefined),
    saveState: mockSaveState,
  })),
}));

vi.mock('../../../src/state/lock-manager.js', () => ({
  LockManager: vi.fn(() => ({
    acquireLock: vi.fn(async () => true),
    releaseLock: vi.fn(async () => undefined),
  })),
}));

const mockRegistryGetProvider = vi.fn<(resourceType: string) => unknown>();
vi.mock('../../../src/provisioning/provider-registry.js', () => ({
  ProviderRegistry: vi.fn(() => ({
    getProvider: mockRegistryGetProvider,
    getProviderFor: (input: { resourceType: string }) => ({
      provider: mockRegistryGetProvider(input.resourceType),
      provisionedBy: 'sdk',
    }),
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



/**
 * go-to-k/cdkd#8848: a Firehose stream declared with the legacy
 * `S3DestinationConfiguration` and recorded without a drift snapshot. AWS
 * reports its destination as `ExtendedS3DestinationConfiguration`, so the read
 * is compared, reported, recorded and masked under the record's own key.
 */
import { createDriftCommand } from '../../../src/cli/commands/drift.js';
import { createStateCommand } from '../../../src/cli/commands/state.js';
import { reconcileImportedProperties } from '../../../src/cli/commands/import/pending-changes.js';
import { FirehoseProvider } from '../../../src/provisioning/providers/firehose-provider.js';
import {
  renameSnapshotKeysOnLoad,
  underDeclaredKeys,
  underReportedKeys,
  withSnapshotUnderDeclaredKeys,
} from '../../../src/provisioning/readback-key-aliases.js';

type Bag = Record<string, unknown>;
const TYPE = 'AWS::KinesisFirehose::DeliveryStream';
const LEGACY = 'S3DestinationConfiguration';
const EXTENDED = 'ExtendedS3DestinationConfiguration';
const REFERENCE = '{{resolve:secretsmanager:prefix-secret:SecretString:::}}';
const OLD_SECRET = 'OLDSECRET-11111111';

const block = (prefix: unknown, over: Bag = {}): Bag => ({
  BucketARN: 'arn:aws:s3:::b',
  RoleARN: 'arn:aws:iam::111:role/r',
  Prefix: prefix,
  ...over,
});
/** The read of a legacy stream: the extended shape, with its placeholders. */
const live = (prefix: string, over: Bag = {}): Bag => ({
  DeliveryStreamType: 'DirectPut',
  [EXTENDED]: { ...block(prefix, over), ProcessingConfiguration: {}, S3BackupMode: 'Disabled' },
});
const template = (prefix: unknown, over: Bag = {}): Bag => ({
  DeliveryStreamType: 'DirectPut',
  [LEGACY]: block(prefix, over),
});

let update: ReturnType<typeof vi.fn>;

/** `readCurrentState` as both routes answer it: pinned against the real ones in
 * `tests/unit/provisioning/readback-key-aliases-8848.test.ts`. */
function describeAs(provider: FirehoseProvider, aws: Bag): void {
  provider.readCurrentState = async (_p, _l, type, properties) =>
    underDeclaredKeys(type, properties, structuredClone(aws));
}

function drift(args: string[], properties: Bag, aws: Bag, extra: Bag = {}): Promise<string> {
  return run(properties, aws, extra, async () => {
    const cmd = createDriftCommand();
    cmd.exitOverride();
    await cmd.parseAsync(['TestStack', ...args], { from: 'user' });
  });
}

async function run(
  properties: Bag,
  aws: Bag,
  extra: Bag,
  command: () => Promise<void>
): Promise<string> {
  const resources: Record<string, ResourceState> = {
    Fh: { physicalId: 's', resourceType: TYPE, properties, ...extra } as ResourceState,
  };
  renameSnapshotKeysOnLoad({ resources });
  mockListStacks.mockResolvedValue([{ stackName: 'TestStack', region: 'us-east-1' }]);
  mockGetState.mockResolvedValue({
    state: {
      version: 3,
      stackName: 'TestStack',
      region: 'us-east-1',
      resources,
      outputs: {},
      lastModified: 0,
    } as StackState,
    etag: '"etag-1"',
  });
  const provider = new FirehoseProvider();
  describeAs(provider, aws);
  provider.update = update as unknown as typeof provider.update;
  mockRegistryGetProvider.mockReturnValue(provider);
  logged.length = 0;
  const original = process.stdout.write.bind(process.stdout);
  process.stdout.write = ((chunk: string | Uint8Array) => {
    logged.push(String(chunk));
    return true;
  }) as typeof process.stdout.write;
  try {
    await command();
  } catch {
    // The command exits through the stubbed `process.exit`.
  } finally {
    process.stdout.write = original;
  }
  return logged.join('\n');
}

const savedObserved = (): Bag | undefined => {
  const state = mockSaveState.mock.calls.at(-1)?.[2];
  return state?.resources['Fh']?.observedProperties;
};

describe('a legacy S3 Firehose stream with no drift snapshot (go-to-k/cdkd#8848)', () => {
  let exitSpy: ReturnType<typeof vi.spyOn>;
  beforeEach(() => {
    update = vi.fn().mockResolvedValue({ physicalId: 's' });
    exitSpy = vi.spyOn(process, 'exit').mockImplementation((() => {
      throw new Error('__exit__');
    }) as never);
  });
  afterEach(() => {
    exitSpy.mockRestore();
  });

  const changesOf = (output: string): { path: string }[] => {
    const report = JSON.parse(output.slice(output.indexOf('['), output.lastIndexOf(']') + 1)) as {
      resources?: unknown;
    }[];
    return JSON.stringify(report).match(/"path":"[^"]+"/g)?.map((m) => ({
      path: m.slice(8, -1),
    })) ?? [];
  };

  it('is clean while unchanged, and names the changed member under the declared key', async () => {
    expect(changesOf(await drift(['--json'], template('a/'), live('a/')))).toEqual([]);
    expect(changesOf(await drift(['--json'], template('a/'), live('x/')))).toEqual([
      { path: `${LEGACY}.Prefix` },
    ]);
  });

  it('reverts the changed member', async () => {
    await drift(['--revert', '--yes'], template('a/'), live('x/'));
    expect(update).toHaveBeenCalledTimes(1);
    const [, , , desired, previous] = update.mock.calls[0]! as [string, string, string, Bag, Bag];
    expect(desired).toEqual(underLegacy(live('a/')));
    expect(previous).toEqual(underLegacy(live('x/')));
  });

  it('accepts it into a snapshot the next run compares clean against', async () => {
    await drift(['--accept', '--yes'], template('a/'), live('x/'));
    const observedProperties = savedObserved();
    expect(observedProperties).toEqual(underLegacy(live('x/')));
    const output = await drift(['--json'], template('a/'), live('x/'), { observedProperties });
    expect(changesOf(output)).toEqual([]);
  });

  it.each([['--json'], ['--accept', '--yes'], ['--revert', '--yes']])(
    'never prints or records a rotated secret (%s)',
    async (...args) => {
      const output = await drift(args, template(REFERENCE), live(OLD_SECRET));
      expect(output).not.toContain(OLD_SECRET);
      expect(JSON.stringify(mockSaveState.mock.calls)).not.toContain(OLD_SECRET);
    }
  );

  it.each([['--json'], ['--accept', '--yes'], ['--revert', '--yes']])(
    'never prints or re-saves an old value a snapshot already holds (%s)',
    async (...args) => {
      const aws = live('moved/', { FileExtension: '.oob' });
      const observedProperties = live(OLD_SECRET);
      const output = await drift(args, template(REFERENCE), aws, { observedProperties });
      expect(output).not.toContain(OLD_SECRET);
      expect(JSON.stringify(mockSaveState.mock.calls)).not.toContain(OLD_SECRET);
    }
  );

  it('refuses to revert over an unresolved intrinsic in the declared block', async () => {
    const properties = template('a/', { BucketARN: { 'Fn::GetAtt': ['B', 'Arn'] } });
    await drift(['--revert', '--yes'], properties, live('x/'));
    for (const call of update.mock.calls) expect(JSON.stringify(call[3])).not.toContain('Fn::');
  });

  it('compares a snapshot an older cdkd keyed by the read under the declared key', async () => {
    const extra = { observedProperties: live('a/') };
    expect(changesOf(await drift(['--json'], template('a/'), live('a/'), extra))).toEqual([]);
    expect(changesOf(await drift(['--json'], template('a/'), live('x/'), extra))).toEqual([
      { path: `${LEGACY}.Prefix` },
    ]);
  });

  it.each([{}, { observedProperties: live(OLD_SECRET) }])(
    'state refresh-observed records no rotated secret (%#)',
    async (extra) => {
      const output = await run(template(REFERENCE), live(OLD_SECRET), extra, async () => {
        const cmd = createStateCommand();
        cmd.exitOverride();
        cmd.commands.forEach((sub) => sub.exitOverride());
        await cmd.parseAsync(['refresh-observed', '--yes', 'TestStack'], { from: 'user' });
      });
      expect(output).not.toContain(OLD_SECRET);
      expect((savedObserved()?.[LEGACY] as Bag)['Prefix']).toBe(REFERENCE);
      expect(JSON.stringify(mockSaveState.mock.calls)).not.toContain(OLD_SECRET);
    }
  );

  const record = (over: Partial<ResourceState> = {}): ResourceState => ({
    physicalId: 's',
    resourceType: TYPE,
    properties: template('a/'),
    ...over,
  });

  it('an import records what AWS holds, and nothing while it matches', async () => {
    const reconcile = (observed: Bag) =>
      reconcileImportedProperties({
        logicalId: 'Fh',
        resource: record(),
        provider: new FirehoseProvider(),
        observed: underDeclaredKeys(TYPE, template('a/'), observed),
      });
    expect((await reconcile(live('a/'))).properties).toEqual(template('a/'));
    const outcome = await reconcile(live('x/'));
    expect(outcome.recorded).toEqual([LEGACY]);
    expect((outcome.properties[LEGACY] as Bag)['Prefix']).toBe('x/');
  });

  it('renames only a declared key the read reports under the other name', () => {
    const aws = live('a/');
    expect(underDeclaredKeys(TYPE, template('a/'), aws)).toEqual(underLegacy(aws));
    for (const declared of [aws, {}, undefined, { ...template('a/'), [EXTENDED]: {} }]) {
      expect(underDeclaredKeys(TYPE, declared, aws)).toBe(aws);
    }
    expect(underDeclaredKeys('AWS::S3::Bucket', template('a/'), aws)).toBe(aws);
    const both = { ...aws, [LEGACY]: {} };
    expect(underDeclaredKeys(TYPE, template('a/'), both)).toBe(both);
    expect(underReportedKeys(TYPE, underLegacy(aws))).toEqual(aws);
    expect(underReportedKeys(TYPE, aws)).toBe(aws);
  });

  it('re-points the masked leaves of a renamed snapshot, and tolerates any shape', () => {
    const leaves = [[EXTENDED, 'Prefix'], ['Tags', 0], 'odd'];
    const out = withSnapshotUnderDeclaredKeys(
      record({ observedProperties: live('a/'), observedMaskedLeaves: leaves as never })
    );
    expect(out.observedProperties).toEqual(underLegacy(live('a/')));
    expect(out.observedMaskedLeaves).toEqual([[LEGACY, 'Prefix'], ['Tags', 0], 'odd']);
    const bare = withSnapshotUnderDeclaredKeys(record({ observedMaskedLeaves: leaves as never }));
    expect(bare.observedMaskedLeaves).toEqual([[LEGACY, 'Prefix'], ['Tags', 0], 'odd']);
    for (const odd of [null, 'x', [], {}, record(), record({ observedProperties: null as never })]) {
      expect(withSnapshotUnderDeclaredKeys(odd)).toBe(odd);
    }
    for (const odd of [null, undefined, 'x', { resources: { A: null }, orphans: [null, 'x'] }]) {
      expect(() => renameSnapshotKeysOnLoad(odd)).not.toThrow();
    }
  });
});

/** `bag` with its extended S3 block under the legacy key. */
function underLegacy(bag: Bag): Bag {
  const { [EXTENDED]: dest, ...rest } = bag;
  return { ...rest, [LEGACY]: dest };
}
