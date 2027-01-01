import { describe, it, expect, vi, beforeEach, beforeAll, afterAll, afterEach } from 'vite-plus/test';
import type { FileSystem } from '@aws-sdk/client-fsx';
import { canonicalizeUnorderedArraysAtPaths } from '../../../../src/analyzer/drift-normalize.js';

const mockSend = vi.hoisted(() => vi.fn());

vi.mock('@aws-sdk/client-fsx', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@aws-sdk/client-fsx')>();
  return {
    ...actual,
    FSxClient: vi.fn(() => ({
      send: mockSend,
      config: { region: () => Promise.resolve('us-east-1') },
    })),
  };
});

vi.mock('../../../../src/utils/logger.js', () => {
  const childLogger = {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    child: vi.fn(function (this: unknown) { return this; }),
  };
  return {
    getLogger: () => ({
      child: () => childLogger,
      debug: vi.fn(),
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
    }),
  };
});

import {
  FSxFileSystemProvider,
  VARIANT_MUTABLE_SUBPROPS,
} from '../../../../src/provisioning/providers/fsx-filesystem-provider.js';
import {
  CreateFileSystemCommand,
  CreateFileSystemFromBackupCommand,
  UpdateFileSystemCommand,
  DeleteFileSystemCommand,
  DescribeFileSystemsCommand,
  TagResourceCommand,
  UntagResourceCommand,
  FileSystemNotFound,
} from '@aws-sdk/client-fsx';
import {
  ProvisioningError,
  ResourceUpdateNotSupportedError,
} from '../../../../src/utils/error-handler.js';
import { getLogger } from '../../../../src/utils/logger.js';
import { calculateResourceDrift } from '../../../../src/analyzer/drift-calculator.js';
import { RESOURCE_NOT_FOUND, type ResourceNotFound } from '../../../../src/types/resource.js';
import { prepareRemovalForUpdate } from '../../../../src/provisioning/update-removal.js';
import {
  isMarkedNonRetryable,
  isNameCollisionErrorFrom,
} from '../../../../src/deployment/retryable-errors.js';
import { withStackScope } from '../../../../src/provisioning/resource-name.js';
import { recordServerClockForTests } from '../../../../src/provisioning/providers/server-clock.js';
import {
  CreateTokenLedger,
  withCreateTokenLedger,
} from '../../../../src/provisioning/providers/create-token-ledger.js';
import type { CreateTokenLedgerDoc } from '../../../../src/state/create-token-ledger.js';
import {
  clearResolvedResourceTimeouts,
  setResolvedResourceTimeouts,
} from '../../../../src/provisioning/resource-timeout-registry.js';
import { allowUnscopedCreateTokensForTests } from '../../../../src/provisioning/providers/idempotency-token.js';

// These cases drive create() directly, outside a withStackScope scope, so the
// stack-scoped create token (go-to-k/cdkd#4428) is opted out of its guard.
beforeAll(() => {
  allowUnscopedCreateTokensForTests(true);
});
afterAll(() => {
  allowUnscopedCreateTokensForTests(false);
});

/**
 * The mocked child logger the provider writes to. `child: () => childLogger`
 * closes over ONE instance, so this is the same object the provider holds.
 */
const childLogger = getLogger().child('FSxFileSystemProvider') as unknown as {
  debug: ReturnType<typeof vi.fn>;
  warn: ReturnType<typeof vi.fn>;
};

const RESOURCE_TYPE = 'AWS::FSx::FileSystem';
const FS_ID = 'fs-0123456789abcdef0';
const FS_ARN = `arn:aws:fsx:us-east-1:123456789012:file-system/${FS_ID}`;
const DNS_NAME = `${FS_ID}.fsx.us-east-1.amazonaws.com`;
const MOUNT_NAME = 'abcdef';

/**
 * FSx's type discriminator -> the single `<Variant>Configuration` block that
 * is legal for it. Mirrors the provider's own VARIANT_CONFIG_KEY; drives the
 * per-type §3b placeholder assertions.
 */
const VARIANT_FILE_SYSTEM_TYPE_TO_KEY: Record<string, string> = {
  LUSTRE: 'LustreConfiguration',
  WINDOWS: 'WindowsConfiguration',
  ONTAP: 'OntapConfiguration',
  OPENZFS: 'OpenZFSConfiguration',
};

const LUSTRE_PROPS = {
  FileSystemType: 'LUSTRE',
  StorageCapacity: 1200,
  SubnetIds: ['subnet-111'],
  SecurityGroupIds: ['sg-222'],
  LustreConfiguration: {
    DeploymentType: 'SCRATCH_2',
  },
  Tags: [{ Key: 'env', Value: 'test' }],
};

const WINDOWS_PROPS = {
  FileSystemType: 'WINDOWS',
  StorageCapacity: 32,
  SubnetIds: ['subnet-111'],
  SecurityGroupIds: ['sg-222'],
  WindowsConfiguration: {
    ActiveDirectoryId: 'd-1234567890',
    DeploymentType: 'MULTI_AZ_1',
    PreferredSubnetId: 'subnet-111',
    ThroughputCapacity: 32,
    WeeklyMaintenanceStartTime: '1:05:00',
  },
  Tags: [{ Key: 'env', Value: 'test' }],
};

const ONTAP_PROPS = {
  FileSystemType: 'ONTAP',
  StorageCapacity: 1024,
  SubnetIds: ['subnet-111', 'subnet-222'],
  SecurityGroupIds: ['sg-222'],
  OntapConfiguration: {
    DeploymentType: 'MULTI_AZ_1',
    ThroughputCapacity: 128,
    PreferredSubnetId: 'subnet-111',
    RouteTableIds: ['rtb-aaa', 'rtb-bbb'],
    DiskIopsConfiguration: { Mode: 'AUTOMATIC' },
  },
  Tags: [{ Key: 'env', Value: 'test' }],
};

const OPENZFS_PROPS = {
  FileSystemType: 'OPENZFS',
  StorageCapacity: 64,
  SubnetIds: ['subnet-111'],
  SecurityGroupIds: ['sg-222'],
  OpenZFSConfiguration: {
    DeploymentType: 'SINGLE_AZ_1',
    ThroughputCapacity: 64,
    RootVolumeConfiguration: {
      RecordSizeKiB: 128,
      DataCompressionType: 'LZ4',
      NfsExports: [
        { ClientConfigurations: [{ Clients: '*', Options: ['rw', 'crossmnt'] }] },
      ],
      UserAndGroupQuotas: [{ Type: 'USER', Id: 0, StorageCapacityQuotaGiB: 10 }],
    },
  },
  Tags: [{ Key: 'env', Value: 'test' }],
};

const availableFs = (overrides: Record<string, unknown> = {}) => ({
  FileSystemId: FS_ID,
  Lifecycle: 'AVAILABLE',
  ResourceARN: FS_ARN,
  DNSName: DNS_NAME,
  LustreConfiguration: { MountName: MOUNT_NAME, DeploymentType: 'SCRATCH_2' },
  ...overrides,
});

function bagOf(r: Record<string, unknown> | ResourceNotFound | undefined): Record<string, unknown> {
  if (r === undefined || r === RESOURCE_NOT_FOUND) throw new Error('expected a property bag');
  return r;
}

function notFound(): FileSystemNotFound {
  return new FileSystemNotFound({ message: 'File system does not exist.', $metadata: {} });
}

function callsOf(commandClass: abstract new (...args: never[]) => object): Array<{
  input: Record<string, unknown>;
}> {
  return mockSend.mock.calls
    .map((c) => c[0] as object)
    .filter((c) => c instanceof commandClass) as Array<{ input: Record<string, unknown> }>;
}

/**
 * Route mockSend by command class name. `DescribeFileSystemsCommand`
 * responses can be a QUEUE (array) — each poll consumes the next entry,
 * the last entry repeats.
 */
function routeSend(routes: Record<string, unknown>): void {
  const queues = new Map<string, unknown[]>();
  mockSend.mockImplementation((command: object) => {
    const name = command.constructor.name;
    if (!(name in routes)) {
      return Promise.reject(new Error(`Unexpected command: ${name}`));
    }
    let value = routes[name];
    if (Array.isArray(value)) {
      if (!queues.has(name)) queues.set(name, [...(value as unknown[])]);
      const queue = queues.get(name)!;
      value = queue.length > 1 ? queue.shift() : queue[0];
    }
    if (value instanceof Error) return Promise.reject(value);
    return Promise.resolve(value);
  });
}

function newProvider(overrides: { maxWaitMs?: number } = {}): FSxFileSystemProvider {
  return new FSxFileSystemProvider({ pollIntervalMs: 0, maxWaitMs: overrides.maxWaitMs ?? 5000 });
}

describe('FSxFileSystemProvider create', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('sends CreateFileSystem, polls through CREATING to AVAILABLE, and returns attributes', async () => {
    routeSend({
      CreateFileSystemCommand: {
        FileSystem: { FileSystemId: FS_ID, Lifecycle: 'CREATING', CreationTime: new Date() },
      },
      DescribeFileSystemsCommand: [
        { FileSystems: [{ FileSystemId: FS_ID, Lifecycle: 'CREATING' }] },
        { FileSystems: [availableFs()] },
      ],
    });

    const result = await newProvider().create('MyFs', RESOURCE_TYPE, { ...LUSTRE_PROPS });

    expect(result.physicalId).toBe(FS_ID);
    expect(result.attributes).toEqual({
      ResourceARN: FS_ARN,
      DNSName: DNS_NAME,
      LustreMountName: MOUNT_NAME,
      FileSystemId: FS_ID,
    });

    const [create] = callsOf(CreateFileSystemCommand);
    expect(create.input['FileSystemType']).toBe('LUSTRE');
    expect(create.input['StorageCapacity']).toBe(1200);
    expect(create.input['SubnetIds']).toEqual(['subnet-111']);
    expect(create.input['SecurityGroupIds']).toEqual(['sg-222']);
    expect(create.input['LustreConfiguration']).toMatchObject({ DeploymentType: 'SCRATCH_2' });
    expect(create.input['Tags']).toEqual([{ Key: 'env', Value: 'test' }]);
    expect(create.input['ClientRequestToken']).toMatch(/^cdkd-MyFs-[0-9a-f]{12}$/);
    // Should have polled at least twice.
    expect(callsOf(DescribeFileSystemsCommand).length).toBeGreaterThanOrEqual(2);
  });

  it('coerces string-typed numeric properties to numbers', async () => {
    routeSend({
      CreateFileSystemCommand: { FileSystem: { FileSystemId: FS_ID, CreationTime: new Date() } },
      DescribeFileSystemsCommand: { FileSystems: [availableFs()] },
    });

    await newProvider().create('MyFs', RESOURCE_TYPE, {
      ...LUSTRE_PROPS,
      StorageCapacity: '2400',
      LustreConfiguration: {
        DeploymentType: 'PERSISTENT_2',
        PerUnitStorageThroughput: '125',
        AutomaticBackupRetentionDays: '0',
        CopyTagsToBackups: 'false',
      },
    });

    const [create] = callsOf(CreateFileSystemCommand);
    expect(create.input['StorageCapacity']).toBe(2400);
    expect(create.input['LustreConfiguration']).toMatchObject({
      PerUnitStorageThroughput: 125,
      AutomaticBackupRetentionDays: 0,
      CopyTagsToBackups: false,
    });
  });

  it('derives a STABLE ClientRequestToken across retries but a DIFFERENT one when an immutable input changes', async () => {
    routeSend({
      CreateFileSystemCommand: { FileSystem: { FileSystemId: FS_ID, CreationTime: new Date() } },
      DescribeFileSystemsCommand: { FileSystems: [availableFs()] },
    });

    const provider = newProvider();
    await provider.create('MyFs', RESOURCE_TYPE, { ...LUSTRE_PROPS });
    await provider.create('MyFs', RESOURCE_TYPE, { ...LUSTRE_PROPS });
    await provider.create('MyFs', RESOURCE_TYPE, {
      ...LUSTRE_PROPS,
      SubnetIds: ['subnet-999'],
    });

    const creates = callsOf(CreateFileSystemCommand);
    expect(creates[0].input['ClientRequestToken']).toBe(creates[1].input['ClientRequestToken']);
    expect(creates[0].input['ClientRequestToken']).not.toBe(
      creates[2].input['ClientRequestToken']
    );
  });

  it('scopes the ClientRequestToken to the stack, so a second stack copy is not handed the first one\'s file system (go-to-k/cdkd#4428)', async () => {
    routeSend({
      CreateFileSystemCommand: { FileSystem: { FileSystemId: FS_ID, CreationTime: new Date() } },
      DescribeFileSystemsCommand: { FileSystems: [availableFs()] },
    });

    const provider = newProvider();
    await withStackScope({ stackName: 'DevStack', stackInstanceId: undefined, nameGenerations: new Map() }, () => provider.create('MyFs', RESOURCE_TYPE, { ...LUSTRE_PROPS }));
    await withStackScope({ stackName: 'StagingStack', stackInstanceId: undefined, nameGenerations: new Map() }, () =>
      provider.create('MyFs', RESOURCE_TYPE, { ...LUSTRE_PROPS })
    );
    await withStackScope({ stackName: 'DevStack', stackInstanceId: undefined, nameGenerations: new Map() }, () => provider.create('MyFs', RESOURCE_TYPE, { ...LUSTRE_PROPS }));

    const tokens = callsOf(CreateFileSystemCommand).map((c) => c.input['ClientRequestToken']);
    expect(tokens[0]).not.toBe(tokens[1]);
    expect(tokens[0]).toBe(tokens[2]);
  });

  it('keeps a long logical id\'s ClientRequestToken within FSx\'s 63-character limit', async () => {
    routeSend({
      CreateFileSystemCommand: { FileSystem: { FileSystemId: FS_ID, CreationTime: new Date() } },
      DescribeFileSystemsCommand: { FileSystems: [availableFs()] },
    });

    await newProvider().create(`Fs${'X'.repeat(120)}`, RESOURCE_TYPE, { ...LUSTRE_PROPS });

    const [create] = callsOf(CreateFileSystemCommand);
    expect(String(create.input['ClientRequestToken']).length).toBe(63);
  });

  describe('a handed-back file system that predates this create (go-to-k/cdkd#4428)', () => {
    // FSx answers this stack's deterministic token with a file system an
    // earlier destroy kept (RETAIN / RetainExceptOnCreate) or a `state rm`
    // forgot. Recording it as CREATED would let this deploy's rollback delete
    // it, and deleting it in the cleanup would take its data with it.
    const T0 = new Date('2026-10-02T00:00:00Z').getTime();
    beforeEach(() => {
      vi.useFakeTimers({ toFake: ['Date'] });
      vi.setSystemTime(T0);
    });
    afterEach(() => {
      vi.useRealTimers();
    });

    /**
     * Answer the create with a file system created at `creationTime`; when
     * `serverDateMs` is given, the response also carries AWS's `Date` (what
     * `withServerClock` records off the wire), else it carries none.
     */
    const createAnswering = async (
      creationTime: Date | undefined,
      serverDateMs?: number
    ): Promise<unknown> => {
      routeSend({
        CreateFileSystemCommand: {
          FileSystem: { FileSystemId: FS_ID, ...(creationTime ? { CreationTime: creationTime } : {}) },
        },
        DescribeFileSystemsCommand: { FileSystems: [availableFs()] },
      });
      const routed = mockSend.getMockImplementation()!;
      mockSend.mockImplementation(async (cmd: object) => {
        if (serverDateMs !== undefined && cmd instanceof CreateFileSystemCommand) {
          recordServerClockForTests(cmd, {
            sentAtMs: Date.now(),
            receivedAtMs: Date.now(),
            serverDateMs,
          });
        }
        return routed(cmd);
      });
      return newProvider()
        .create('MyFs', RESOURCE_TYPE, { ...LUSTRE_PROPS })
        .then(
          (r) => r,
          (e: unknown) => e
        );
    };

    it('is refused, non-retryably and not as a name collision, and neither recorded nor deleted', async () => {
      const result = await createAnswering(new Date(T0 - 3_600_000), T0);
      expect(result).toBeInstanceOf(ProvisioningError);
      const message = (result as Error).message;
      expect(message).toContain(FS_ID);
      expect(message).toContain('predates this create');
      expect(message).toContain('--file-system-ids');
      expect(isMarkedNonRetryable(result)).toBe(true);
      expect(isNameCollisionErrorFrom(result, 'MyFs')).toBe(false);
      expect(callsOf(DeleteFileSystemCommand)).toHaveLength(0);
      // Refused before the wait: nothing about it is read or recorded.
      expect(callsOf(DescribeFileSystemsCommand)).toHaveLength(0);
    });

    it('is refused when it carries no CreationTime', async () => {
      const result = await createAnswering(undefined, T0);
      expect((result as Error).message).toContain('carries no creation time');
      expect(callsOf(DeleteFileSystemCommand)).toHaveLength(0);
    });

    it('is taken when created 4s before the send on AWS\'s clock (inside the margin)', async () => {
      const result = await createAnswering(new Date(T0 - 4_000), T0);
      expect((result as { physicalId: string }).physicalId).toBe(FS_ID);
    });

    it('is refused when created 6s before the send on AWS\'s clock (outside the margin)', async () => {
      const result = await createAnswering(new Date(T0 - 6_000), T0);
      expect((result as Error).message).toContain('predates this create');
    });

    it('does NOT refuse an ordinary create when the local clock runs 30s ahead of AWS', async () => {
      // This host reads T0+30s; AWS stamped the file system at T0 and answered
      // with `Date: T0+1s`. A local-clock comparison would refuse it.
      vi.setSystemTime(T0 + 30_000);
      const result = await createAnswering(new Date(T0), T0 + 1_000);
      expect((result as { physicalId: string }).physicalId).toBe(FS_ID);
    });

    it('still refuses a file system kept hours ago when the local clock runs ahead', async () => {
      vi.setSystemTime(T0 + 30_000);
      const result = await createAnswering(new Date(T0 - 3 * 3_600_000), T0 + 1_000);
      expect((result as Error).message).toContain('predates this create');
    });

    describe('with no Date header (falls back to the 5-minute SigV4 bound on the local clock)', () => {
      it('takes a file system created a minute before the send', async () => {
        const result = await createAnswering(new Date(T0 - 60_000));
        expect((result as { physicalId: string }).physicalId).toBe(FS_ID);
      });

      it('refuses one created six minutes before the send', async () => {
        const result = await createAnswering(new Date(T0 - 6 * 60_000));
        expect((result as Error).message).toContain('predates this create');
      });
    });
  });

  it('still rolls back a file system an EARLIER attempt of this create made, when a retry is handed it back', async () => {
    // Only `Date` is faked: the retry runs a minute after the first attempt,
    // past the clock-skew margin, so only the FIRST send's time admits the
    // file system that attempt made.
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      const provider = newProvider();
      const firstAttemptAt = new Date('2026-10-02T00:00:00Z');
      vi.setSystemTime(firstAttemptAt);
      let call = 0;
      mockSend.mockImplementation(async (cmd: { constructor: { name: string } }) => {
        const name = cmd.constructor.name;
        if (name === 'CreateFileSystemCommand') {
          call += 1;
          if (call === 1) {
            // FSx made the file system; the response was lost.
            throw Object.assign(new Error('internal'), { $metadata: { httpStatusCode: 500 } });
          }
          // AWS's clock agrees with ours: only the memoised FIRST send, not
          // this retry's own, admits a file system made a second after it.
          recordServerClockForTests(cmd, {
            sentAtMs: Date.now(),
            receivedAtMs: Date.now(),
            serverDateMs: Date.now(),
          });
          return {
            FileSystem: {
              FileSystemId: FS_ID,
              CreationTime: new Date(firstAttemptAt.getTime() + 1_000),
            },
          };
        }
        if (name === 'DescribeFileSystemsCommand') {
          return {
            FileSystems: [
              { FileSystemId: FS_ID, Lifecycle: 'FAILED', FailureDetails: { Message: 'boom' } },
            ],
          };
        }
        return {};
      });

      await expect(provider.create('MyFs', RESOURCE_TYPE, { ...LUSTRE_PROPS })).rejects.toThrow();
      vi.setSystemTime(new Date(firstAttemptAt.getTime() + 60_000));
      await expect(provider.create('MyFs', RESOURCE_TYPE, { ...LUSTRE_PROPS })).rejects.toThrow();

      expect(callsOf(DeleteFileSystemCommand)).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });

  describe('with the stack\'s create-token ledger bound (go-to-k/cdkd#4438)', () => {
    const ledgerOver = (doc: CreateTokenLedgerDoc | null) => {
      let body = doc === null ? undefined : JSON.stringify(doc);
      return {
        ledger: () =>
          new CreateTokenLedger({
            load: async () => (body === undefined ? null : JSON.parse(body)),
            save: async (d) => {
              body = JSON.stringify(d);
            },
          }),
        current: () => (body === undefined ? undefined : (JSON.parse(body) as CreateTokenLedgerDoc)),
        set: (d: CreateTokenLedgerDoc) => {
          body = JSON.stringify(d);
        },
      };
    };
    const deploy = <T,>(ledger: CreateTokenLedger, fn: () => Promise<T>) =>
      withStackScope({ stackName: 'DevStack', stackInstanceId: undefined, nameGenerations: new Map() }, () => withCreateTokenLedger(ledger, fn));

    /** Run 1 sends the create an hour ago and dies before recording it. */
    const interruptedRunOne = async () => {
      const store = ledgerOver(null);
      mockSend.mockImplementation(async (cmd: object) => {
        if (cmd instanceof CreateFileSystemCommand) {
          throw Object.assign(new Error('internal'), { $metadata: { httpStatusCode: 500 } });
        }
        return {};
      });
      await deploy(store.ledger(), () =>
        newProvider().create('MyFs', RESOURCE_TYPE, { ...LUSTRE_PROPS }).catch(() => undefined)
      );
      const doc = store.current()!;
      doc.sent['MyFs']!.firstSentAt -= 3_600_000;
      store.set(doc);
      return store;
    };

    /** FSx hands back a file system made an hour ago, `Date` agreeing with this host. */
    const handBackFromAnHourAgo = () => {
      mockSend.mockReset();
      routeSend({
        CreateFileSystemCommand: {
          FileSystem: { FileSystemId: FS_ID, CreationTime: new Date(Date.now() - 3_600_000 + 10_000) },
        },
        DescribeFileSystemsCommand: { FileSystems: [availableFs()] },
      });
      const routed = mockSend.getMockImplementation()!;
      mockSend.mockImplementation(async (cmd: object) => {
        if (cmd instanceof CreateFileSystemCommand) {
          recordServerClockForTests(cmd, {
            sentAtMs: Date.now(),
            receivedAtMs: Date.now(),
            serverDateMs: Date.now(),
          });
        }
        return routed(cmd);
      });
    };

    it('records the file system an INTERRUPTED earlier run of this create made', async () => {
      const store = await interruptedRunOne();
      const runOneToken = store.current()!.sent['MyFs']!.token;
      handBackFromAnHourAgo();

      const result = await deploy(store.ledger(), () =>
        newProvider().create('MyFs', RESOURCE_TYPE, { ...LUSTRE_PROPS })
      );

      expect(result.physicalId).toBe(FS_ID);
      expect(callsOf(CreateFileSystemCommand)[0]?.input['ClientRequestToken']).toBe(runOneToken);
      expect(store.current()!.sent['MyFs']?.token).toBe(runOneToken);
    });

    it('refuses the same hand-back when the ledger holds no earlier attempt', async () => {
      handBackFromAnHourAgo();
      await expect(
        deploy(ledgerOver(null).ledger(), () =>
          newProvider().create('MyFs', RESOURCE_TYPE, { ...LUSTRE_PROPS })
        )
      ).rejects.toThrow(/predates this create/);
    });
  });

  it('routes BackupId creates through CreateFileSystemFromBackup without FileSystemType', async () => {
    routeSend({
      CreateFileSystemFromBackupCommand: { FileSystem: { FileSystemId: FS_ID, CreationTime: new Date() } },
      DescribeFileSystemsCommand: { FileSystems: [availableFs()] },
    });

    await newProvider().create('MyFs', RESOURCE_TYPE, {
      BackupId: 'backup-0abc',
      SubnetIds: ['subnet-111'],
    });

    const [create] = callsOf(CreateFileSystemFromBackupCommand);
    expect(create.input['BackupId']).toBe('backup-0abc');
    expect(create.input['FileSystemType']).toBeUndefined();
    expect(callsOf(CreateFileSystemCommand)).toHaveLength(0);
  });

  it('rejects an unknown FileSystemType with a clear error before any SDK call', async () => {
    await expect(
      newProvider().create('MyFs', RESOURCE_TYPE, { ...LUSTRE_PROPS, FileSystemType: 'BOGUS' })
    ).rejects.toThrow(/is not supported by cdkd — expected one of LUSTRE \/ WINDOWS \/ ONTAP \/ OPENZFS/);
    expect(mockSend).not.toHaveBeenCalled();
  });

  // #3515, site: create()'s supported-FileSystemType guard. `type in
  // VARIANT_CONFIG_KEY` answers TRUE for a name INHERITED from Object.prototype,
  // so 'constructor' / 'toString' passed the "cdkd implements this variant"
  // check and went on to send CreateFileSystem. The routes are primed with a
  // success so a guard that lets the name through fails at the assertions
  // below, not at an unrouted command.
  it.each(['constructor', 'toString'])(
    'rejects FileSystemType %s (an Object.prototype member name) before any SDK call (#3515)',
    async (fileSystemType) => {
      routeSend({
        CreateFileSystemCommand: { FileSystem: { FileSystemId: FS_ID, CreationTime: new Date() } },
        DescribeFileSystemsCommand: { FileSystems: [availableFs()] },
      });

      const err = await newProvider()
        .create('MyFs', RESOURCE_TYPE, { ...LUSTRE_PROPS, FileSystemType: fileSystemType })
        .catch((e: unknown) => e);

      expect(err).toBeInstanceOf(ProvisioningError);
      expect((err as Error).message).toContain(
        `FileSystemType '${fileSystemType}' is not supported by cdkd`
      );
      expect(callsOf(CreateFileSystemCommand)).toHaveLength(0);
      expect(mockSend).not.toHaveBeenCalled();
    }
  );

  // #3515, site: the same guard — control. A SUPPORTED type (an own key of
  // VARIANT_CONFIG_KEY) must still pass it and reach CreateFileSystem, so a fix
  // that over-refuses (e.g. treats every name as absent) is caught. No
  // Object.prototype member name is an own key of VARIANT_CONFIG_KEY, so this
  // is the only "present" branch the guard has.
  it('still lets a supported FileSystemType (LUSTRE) through the guard to CreateFileSystem (#3515 control)', async () => {
    routeSend({
      CreateFileSystemCommand: { FileSystem: { FileSystemId: FS_ID, CreationTime: new Date() } },
      DescribeFileSystemsCommand: { FileSystems: [availableFs()] },
    });

    const result = await newProvider().create('MyFs', RESOURCE_TYPE, { ...LUSTRE_PROPS });

    expect(result.physicalId).toBe(FS_ID);
    const creates = callsOf(CreateFileSystemCommand);
    expect(creates).toHaveLength(1);
    expect(creates[0]!.input['FileSystemType']).toBe('LUSTRE');
  });

  it('throws and best-effort deletes the file system when creation goes FAILED', async () => {
    routeSend({
      CreateFileSystemCommand: { FileSystem: { FileSystemId: FS_ID, CreationTime: new Date() } },
      DescribeFileSystemsCommand: {
        FileSystems: [
          { FileSystemId: FS_ID, Lifecycle: 'FAILED', FailureDetails: { Message: 'boom' } },
        ],
      },
      DeleteFileSystemCommand: {},
    });

    await expect(newProvider().create('MyFs', RESOURCE_TYPE, { ...LUSTRE_PROPS })).rejects.toThrow(
      /FAILED: Re-run with --verbose for AWS's own message\./
    );
    expect(callsOf(DeleteFileSystemCommand)).toHaveLength(1);
  });

  it('throws ProvisioningError when the AVAILABLE wait times out (and rolls back)', async () => {
    routeSend({
      CreateFileSystemCommand: { FileSystem: { FileSystemId: FS_ID, CreationTime: new Date() } },
      DescribeFileSystemsCommand: {
        FileSystems: [{ FileSystemId: FS_ID, Lifecycle: 'CREATING' }],
      },
      DeleteFileSystemCommand: {},
    });

    await expect(
      newProvider({ maxWaitMs: 25 }).create('MyFs', RESOURCE_TYPE, { ...LUSTRE_PROPS })
    ).rejects.toThrow(/Timed out waiting/);
    expect(callsOf(DeleteFileSystemCommand)).toHaveLength(1);
  });
});

describe('FSxFileSystemProvider create transient poll tolerance', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('absorbs a transient throttle mid-poll instead of failing the create', async () => {
    const throttle = Object.assign(new Error('Rate exceeded'), { name: 'ThrottlingException' });
    routeSend({
      CreateFileSystemCommand: { FileSystem: { FileSystemId: FS_ID, CreationTime: new Date() } },
      DescribeFileSystemsCommand: [
        { FileSystems: [{ FileSystemId: FS_ID, Lifecycle: 'CREATING' }] },
        throttle,
        { FileSystems: [availableFs()] },
      ],
    });

    const result = await newProvider().create('MyFs', RESOURCE_TYPE, { ...LUSTRE_PROPS });
    expect(result.physicalId).toBe(FS_ID);
    // No rollback delete was issued.
    expect(callsOf(DeleteFileSystemCommand)).toHaveLength(0);
  });

  it('propagates a non-transient poll error (after rollback)', async () => {
    const denied = Object.assign(new Error('not authorized'), { name: 'AccessDeniedException' });
    routeSend({
      CreateFileSystemCommand: { FileSystem: { FileSystemId: FS_ID, CreationTime: new Date() } },
      DescribeFileSystemsCommand: denied,
      DeleteFileSystemCommand: {},
    });

    await expect(newProvider().create('MyFs', RESOURCE_TYPE, { ...LUSTRE_PROPS })).rejects.toThrow(
      /not authorized/
    );
    expect(callsOf(DeleteFileSystemCommand)).toHaveLength(1);
  });
});

describe('FSxFileSystemProvider update', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('sends UpdateFileSystem with only the mutable Lustre diff and waits for AVAILABLE', async () => {
    routeSend({
      UpdateFileSystemCommand: {},
      DescribeFileSystemsCommand: { FileSystems: [availableFs()] },
    });

    const result = await newProvider().update(
      'MyFs',
      FS_ID,
      RESOURCE_TYPE,
      {
        ...LUSTRE_PROPS,
        LustreConfiguration: {
          DeploymentType: 'SCRATCH_2',
          WeeklyMaintenanceStartTime: '1:05:00',
        },
      },
      { ...LUSTRE_PROPS }
    );

    expect(result).toMatchObject({ physicalId: FS_ID, wasReplaced: false });
    // The update result re-derives the attribute set so the engine's state
    // write keeps GetAtt-served attributes fresh across updates.
    expect(result.attributes).toEqual({
      ResourceARN: FS_ARN,
      DNSName: DNS_NAME,
      LustreMountName: MOUNT_NAME,
      FileSystemId: FS_ID,
    });
    const [update] = callsOf(UpdateFileSystemCommand);
    expect(update.input).toEqual({
      FileSystemId: FS_ID,
      LustreConfiguration: { WeeklyMaintenanceStartTime: '1:05:00' },
    });
  });

  it('waits for the FILE_SYSTEM_UPDATE administrative action to complete before returning', async () => {
    routeSend({
      UpdateFileSystemCommand: {},
      DescribeFileSystemsCommand: [
        {
          FileSystems: [
            availableFs({
              AdministrativeActions: [
                { AdministrativeActionType: 'FILE_SYSTEM_UPDATE', Status: 'IN_PROGRESS' },
                // Ignored: storage optimization runs for hours post-grow.
                { AdministrativeActionType: 'STORAGE_OPTIMIZATION', Status: 'IN_PROGRESS' },
              ],
            }),
          ],
        },
        {
          FileSystems: [
            availableFs({
              AdministrativeActions: [
                { AdministrativeActionType: 'FILE_SYSTEM_UPDATE', Status: 'COMPLETED' },
                { AdministrativeActionType: 'STORAGE_OPTIMIZATION', Status: 'IN_PROGRESS' },
              ],
            }),
          ],
        },
      ],
    });

    await newProvider().update(
      'MyFs',
      FS_ID,
      RESOURCE_TYPE,
      {
        ...LUSTRE_PROPS,
        LustreConfiguration: { DeploymentType: 'SCRATCH_2', DataCompressionType: 'LZ4' },
      },
      { ...LUSTRE_PROPS, LustreConfiguration: { DeploymentType: 'SCRATCH_2' } }
    );

    // First Describe saw IN_PROGRESS -> must poll again before returning.
    expect(callsOf(DescribeFileSystemsCommand).length).toBeGreaterThanOrEqual(2);
  });

  it('ignores HISTORICAL failed update actions — only actions from this update are tracked', async () => {
    const now = new Date();
    const oldFailure = {
      AdministrativeActionType: 'FILE_SYSTEM_UPDATE',
      Status: 'FAILED',
      RequestTime: new Date('2020-01-01T00:00:00Z'),
      FailureDetails: { Message: 'a PREVIOUS update failed' },
    };
    routeSend({
      // The UpdateFileSystem response carries the newly-created action —
      // its RequestTime seeds the tracking threshold.
      UpdateFileSystemCommand: {
        FileSystem: {
          FileSystemId: FS_ID,
          AdministrativeActions: [
            oldFailure,
            { AdministrativeActionType: 'FILE_SYSTEM_UPDATE', Status: 'PENDING', RequestTime: now },
          ],
        },
      },
      DescribeFileSystemsCommand: {
        FileSystems: [
          availableFs({
            AdministrativeActions: [
              oldFailure,
              {
                AdministrativeActionType: 'FILE_SYSTEM_UPDATE',
                Status: 'COMPLETED',
                RequestTime: now,
              },
            ],
          }),
        ],
      },
    });

    // Must NOT throw on the stale 2020 FAILED action — the retry succeeds.
    await expect(
      newProvider().update(
        'MyFs',
        FS_ID,
        RESOURCE_TYPE,
        {
          ...LUSTRE_PROPS,
          LustreConfiguration: { DeploymentType: 'SCRATCH_2', DataCompressionType: 'LZ4' },
        },
        { ...LUSTRE_PROPS, LustreConfiguration: { DeploymentType: 'SCRATCH_2' } }
      )
    ).resolves.toMatchObject({ physicalId: FS_ID, wasReplaced: false });
  });

  it('does not return before the confirmed new action becomes visible in Describe (lagging replica)', async () => {
    const now = new Date();
    routeSend({
      // The response CONFIRMS a new action was created...
      UpdateFileSystemCommand: {
        FileSystem: {
          FileSystemId: FS_ID,
          AdministrativeActions: [
            { AdministrativeActionType: 'FILE_SYSTEM_UPDATE', Status: 'PENDING', RequestTime: now },
          ],
        },
      },
      DescribeFileSystemsCommand: [
        // ...but a lagging Describe replica shows NO actions while already
        // AVAILABLE — the wait must NOT return here...
        { FileSystems: [availableFs({ AdministrativeActions: [] })] },
        // ...and only returns once the action is observed terminal.
        {
          FileSystems: [
            availableFs({
              AdministrativeActions: [
                {
                  AdministrativeActionType: 'FILE_SYSTEM_UPDATE',
                  Status: 'COMPLETED',
                  RequestTime: now,
                },
              ],
            }),
          ],
        },
      ],
    });

    await newProvider().update(
      'MyFs',
      FS_ID,
      RESOURCE_TYPE,
      {
        ...LUSTRE_PROPS,
        LustreConfiguration: { DeploymentType: 'SCRATCH_2', DataCompressionType: 'LZ4' },
      },
      { ...LUSTRE_PROPS, LustreConfiguration: { DeploymentType: 'SCRATCH_2' } }
    );

    // The lagging empty round must have forced a second Describe.
    expect(callsOf(DescribeFileSystemsCommand).length).toBeGreaterThanOrEqual(2);
  });

  it('hard-fails when the FILE_SYSTEM_UPDATE administrative action reports FAILED', async () => {
    routeSend({
      UpdateFileSystemCommand: {},
      DescribeFileSystemsCommand: {
        FileSystems: [
          availableFs({
            AdministrativeActions: [
              {
                AdministrativeActionType: 'FILE_SYSTEM_UPDATE',
                Status: 'FAILED',
                FailureDetails: { Message: 'update rejected' },
              },
            ],
          }),
        ],
      },
    });

    await expect(
      newProvider().update(
        'MyFs',
        FS_ID,
        RESOURCE_TYPE,
        {
          ...LUSTRE_PROPS,
          LustreConfiguration: { DeploymentType: 'SCRATCH_2', DataCompressionType: 'LZ4' },
        },
        { ...LUSTRE_PROPS, LustreConfiguration: { DeploymentType: 'SCRATCH_2' } }
      )
    ).rejects.toThrow(/FILE_SYSTEM_UPDATE administrative action\): Re-run with --verbose for AWS's own message\./);
  });

  it('applies StorageType / FileSystemTypeVersion / NetworkType / MetadataConfiguration changes in one UpdateFileSystem', async () => {
    routeSend({
      UpdateFileSystemCommand: {},
      DescribeFileSystemsCommand: { FileSystems: [availableFs()] },
    });

    await newProvider().update(
      'MyFs',
      FS_ID,
      RESOURCE_TYPE,
      {
        ...LUSTRE_PROPS,
        StorageType: 'INTELLIGENT_TIERING',
        FileSystemTypeVersion: '2.15',
        NetworkType: 'DUAL',
        LustreConfiguration: {
          DeploymentType: 'SCRATCH_2',
          MetadataConfiguration: { Mode: 'USER_PROVISIONED', Iops: '6000' },
        },
      },
      { ...LUSTRE_PROPS }
    );

    const [update] = callsOf(UpdateFileSystemCommand);
    expect(update.input).toEqual({
      FileSystemId: FS_ID,
      StorageType: 'INTELLIGENT_TIERING',
      FileSystemTypeVersion: '2.15',
      NetworkType: 'DUAL',
      LustreConfiguration: {
        MetadataConfiguration: { Mode: 'USER_PROVISIONED', Iops: 6000 },
      },
    });
  });

  it('sends StorageCapacity growth as a number', async () => {
    routeSend({
      UpdateFileSystemCommand: {},
      DescribeFileSystemsCommand: { FileSystems: [availableFs()] },
    });

    const result = await newProvider().update(
      'MyFs',
      FS_ID,
      RESOURCE_TYPE,
      { ...LUSTRE_PROPS, StorageCapacity: '2400' },
      { ...LUSTRE_PROPS }
    );

    expect(result).toMatchObject({ physicalId: FS_ID, wasReplaced: false });
    const [update] = callsOf(UpdateFileSystemCommand);
    expect(update.input).toEqual({ FileSystemId: FS_ID, StorageCapacity: 2400 });
  });

  it('rejects a changed createOnly top-level property (SubnetIds) without calling AWS', async () => {
    await expect(
      newProvider().update(
        'MyFs',
        FS_ID,
        RESOURCE_TYPE,
        { ...LUSTRE_PROPS, SubnetIds: ['subnet-999'] },
        { ...LUSTRE_PROPS }
      )
    ).rejects.toThrow(ResourceUpdateNotSupportedError);
    expect(mockSend).not.toHaveBeenCalled();
  });

  it('rejects an ADDED createOnly property (undefined -> defined KmsKeyId) without calling AWS', async () => {
    await expect(
      newProvider().update(
        'MyFs',
        FS_ID,
        RESOURCE_TYPE,
        { ...LUSTRE_PROPS, KmsKeyId: 'arn:aws:kms:us-east-1:123456789012:key/abc' },
        { ...LUSTRE_PROPS }
      )
    ).rejects.toThrow(ResourceUpdateNotSupportedError);
    expect(mockSend).not.toHaveBeenCalled();
  });

  it('rejects a changed immutable Lustre sub-property (DeploymentType) without calling AWS', async () => {
    await expect(
      newProvider().update(
        'MyFs',
        FS_ID,
        RESOURCE_TYPE,
        { ...LUSTRE_PROPS, LustreConfiguration: { DeploymentType: 'PERSISTENT_2' } },
        { ...LUSTRE_PROPS }
      )
    ).rejects.toThrow(/LustreConfiguration\.DeploymentType is immutable/);
    expect(mockSend).not.toHaveBeenCalled();
  });

  it('applies a Tags-only diff via TagResource/UntagResource without UpdateFileSystem', async () => {
    routeSend({
      DescribeFileSystemsCommand: { FileSystems: [availableFs()] },
      TagResourceCommand: {},
      UntagResourceCommand: {},
    });

    await newProvider().update(
      'MyFs',
      FS_ID,
      RESOURCE_TYPE,
      { ...LUSTRE_PROPS, Tags: [{ Key: 'team', Value: 'infra' }] },
      { ...LUSTRE_PROPS }
    );

    expect(callsOf(UpdateFileSystemCommand)).toHaveLength(0);
    const [tag] = callsOf(TagResourceCommand);
    expect(tag.input).toEqual({
      ResourceARN: FS_ARN,
      Tags: [{ Key: 'team', Value: 'infra' }],
    });
    const [untag] = callsOf(UntagResourceCommand);
    expect(untag.input).toEqual({ ResourceARN: FS_ARN, TagKeys: ['env'] });
  });

  // ─── §3b Class 2 wire-layer sanitize for the StorageCapacity placeholder ──
  //
  // readCurrentState emits `StorageCapacity ?? 0`, and the 0 is reachable on a
  // real AWS shape: Lustre Intelligent-Tiering (DataReadCacheConfiguration)
  // provisions no capacity, so DescribeFileSystems returns none. Per §3b the
  // placeholder stays on the read side and is sanitized at the WIRE layer.

  it('suppresses the non-positive StorageCapacity placeholder while still shipping the real diff (Class 2)', async () => {
    routeSend({
      UpdateFileSystemCommand: {},
      DescribeFileSystemsCommand: { FileSystems: [availableFs()] },
    });

    const previous = {
      FileSystemType: 'LUSTRE',
      StorageCapacity: 1200,
      LustreConfiguration: { DataCompressionType: 'NONE' },
    };
    const next = {
      FileSystemType: 'LUSTRE',
      StorageCapacity: 0, // the readCurrentState placeholder, never a desired value
      LustreConfiguration: { DataCompressionType: 'LZ4' },
    };

    await newProvider().update('MyFs', FS_ID, RESOURCE_TYPE, next, previous);

    const [update] = callsOf(UpdateFileSystemCommand);
    expect(update).toBeDefined();
    // The genuine diff still ships in full...
    expect(update.input).toEqual({
      FileSystemId: FS_ID,
      LustreConfiguration: { DataCompressionType: 'LZ4' },
    });
    // ...and `StorageCapacity: 0` does NOT — AWS would reject it outright.
    expect(update.input).not.toHaveProperty('StorageCapacity');
  });

  it('is a no-op when the non-positive StorageCapacity placeholder is the ONLY diff', async () => {
    routeSend({
      UpdateFileSystemCommand: {},
      DescribeFileSystemsCommand: { FileSystems: [availableFs()] },
    });

    const result = await newProvider().update(
      'MyFs',
      FS_ID,
      RESOURCE_TYPE,
      { FileSystemType: 'LUSTRE', StorageCapacity: 0 },
      { FileSystemType: 'LUSTRE', StorageCapacity: 1200 }
    );

    // The sanitize is folded into the `changed()` flag, so the no-op
    // early-return sees it too — no empty UpdateFileSystem call is issued.
    expect(result).toEqual({ physicalId: FS_ID, wasReplaced: false });
    expect(callsOf(UpdateFileSystemCommand)).toHaveLength(0);
  });

  it('still ships a genuine StorageCapacity change (positive control for the sanitize)', async () => {
    routeSend({
      UpdateFileSystemCommand: {},
      DescribeFileSystemsCommand: { FileSystems: [availableFs()] },
    });

    await newProvider().update(
      'MyFs',
      FS_ID,
      RESOURCE_TYPE,
      { FileSystemType: 'LUSTRE', StorageCapacity: 2400 },
      { FileSystemType: 'LUSTRE', StorageCapacity: 1200 }
    );

    const [update] = callsOf(UpdateFileSystemCommand);
    expect(update.input).toEqual({ FileSystemId: FS_ID, StorageCapacity: 2400 });
  });

  it('is a silent no-op when there is no mutable diff', async () => {
    const result = await newProvider().update(
      'MyFs',
      FS_ID,
      RESOURCE_TYPE,
      { ...LUSTRE_PROPS },
      { ...LUSTRE_PROPS }
    );
    expect(result).toEqual({ physicalId: FS_ID, wasReplaced: false });
    expect(mockSend).not.toHaveBeenCalled();
  });
});

describe('FSxFileSystemProvider delete', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('sends DeleteFileSystem and polls until the file system is gone', async () => {
    routeSend({
      DeleteFileSystemCommand: { FileSystemId: FS_ID, Lifecycle: 'DELETING' },
      DescribeFileSystemsCommand: [
        { FileSystems: [{ FileSystemId: FS_ID, Lifecycle: 'DELETING' }] },
        notFound(),
      ],
    });

    await newProvider().delete('MyFs', FS_ID, RESOURCE_TYPE);

    expect(callsOf(DeleteFileSystemCommand)).toHaveLength(1);
    expect(callsOf(DescribeFileSystemsCommand).length).toBeGreaterThanOrEqual(2);
  });

  it('treats an empty Describe response as deleted', async () => {
    routeSend({
      DeleteFileSystemCommand: {},
      DescribeFileSystemsCommand: { FileSystems: [] },
    });

    await expect(newProvider().delete('MyFs', FS_ID, RESOURCE_TYPE)).resolves.toBeUndefined();
  });

  it('is idempotent when the file system is already gone (region matches)', async () => {
    routeSend({ DeleteFileSystemCommand: notFound() });

    await expect(
      newProvider().delete('MyFs', FS_ID, RESOURCE_TYPE, undefined, {
        expectedRegion: 'us-east-1',
      })
    ).resolves.toBeUndefined();
  });

  it('refuses NotFound-as-success when the client region does not match the state region', async () => {
    routeSend({ DeleteFileSystemCommand: notFound() });

    await expect(
      newProvider().delete('MyFs', FS_ID, RESOURCE_TYPE, undefined, {
        expectedRegion: 'us-west-2',
      })
    ).rejects.toThrow(ProvisioningError);
  });

  it('hard-fails when the deletion wait times out', async () => {
    routeSend({
      DeleteFileSystemCommand: {},
      DescribeFileSystemsCommand: {
        FileSystems: [{ FileSystemId: FS_ID, Lifecycle: 'DELETING' }],
      },
    });

    await expect(
      newProvider({ maxWaitMs: 25 }).delete('MyFs', FS_ID, RESOURCE_TYPE)
    ).rejects.toThrow(/Timed out waiting for FSx FileSystem .* deletion/);
  });

  it('hard-fails when deletion transitions to FAILED', async () => {
    routeSend({
      DeleteFileSystemCommand: {},
      DescribeFileSystemsCommand: {
        FileSystems: [
          { FileSystemId: FS_ID, Lifecycle: 'FAILED', FailureDetails: { Message: 'stuck' } },
        ],
      },
    });

    await expect(newProvider().delete('MyFs', FS_ID, RESOURCE_TYPE)).rejects.toThrow(
      /FAILED during deletion: Re-run with --verbose for AWS's own message\./
    );
  });
});

describe('FSxFileSystemProvider getAttribute', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('returns the physicalId for Id/FileSystemId without an SDK call', async () => {
    const provider = newProvider();
    await expect(provider.getAttribute(FS_ID, RESOURCE_TYPE, 'Id')).resolves.toBe(FS_ID);
    await expect(provider.getAttribute(FS_ID, RESOURCE_TYPE, 'FileSystemId')).resolves.toBe(FS_ID);
    expect(mockSend).not.toHaveBeenCalled();
  });

  it('resolves DNSName / LustreMountName / ResourceARN via DescribeFileSystems', async () => {
    routeSend({ DescribeFileSystemsCommand: { FileSystems: [availableFs()] } });

    const provider = newProvider();
    await expect(provider.getAttribute(FS_ID, RESOURCE_TYPE, 'DNSName')).resolves.toBe(DNS_NAME);
    await expect(provider.getAttribute(FS_ID, RESOURCE_TYPE, 'LustreMountName')).resolves.toBe(
      MOUNT_NAME
    );
    await expect(provider.getAttribute(FS_ID, RESOURCE_TYPE, 'ResourceARN')).resolves.toBe(FS_ARN);
  });

  it('resolves OntapInterclusterIpAddresses from the intercluster endpoint, and records it', async () => {
    const ontapFs = availableFs({
      FileSystemType: 'ONTAP',
      OntapConfiguration: {
        Endpoints: {
          Intercluster: { DNSName: 'intercluster.example', IpAddresses: ['10.0.0.1', '10.0.1.1'] },
          Management: { DNSName: 'management.example', IpAddresses: ['10.0.0.9'] },
        },
      },
    });
    routeSend({ DescribeFileSystemsCommand: { FileSystems: [ontapFs] } });

    const provider = newProvider();
    await expect(
      provider.getAttribute(FS_ID, RESOURCE_TYPE, 'OntapInterclusterIpAddresses')
    ).resolves.toEqual(['10.0.0.1', '10.0.1.1']);
    expect(provider.buildAttributes(ontapFs as FileSystem)['OntapInterclusterIpAddresses']).toEqual([
      '10.0.0.1',
      '10.0.1.1',
    ]);
    expect(provider.buildAttributes(availableFs() as FileSystem)).not.toHaveProperty(
      'OntapInterclusterIpAddresses'
    );
  });

  it('returns undefined for unknown attributes', async () => {
    routeSend({ DescribeFileSystemsCommand: { FileSystems: [availableFs()] } });
    await expect(
      newProvider().getAttribute(FS_ID, RESOURCE_TYPE, 'NoSuchAttr')
    ).resolves.toBeUndefined();
  });
});

describe('FSxFileSystemProvider readCurrentState', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('maps the Describe response back to CFn shape incl. DataRepositoryConfiguration flattening', async () => {
    routeSend({
      DescribeFileSystemsCommand: {
        FileSystems: [
          availableFs({
            FileSystemType: 'LUSTRE',
            StorageCapacity: 1200,
            SubnetIds: ['subnet-111'],
            Tags: [
              { Key: 'env', Value: 'test' },
              { Key: 'aws:cdk:path', Value: 'Stack/Fs/Resource' },
            ],
            LustreConfiguration: {
              MountName: MOUNT_NAME,
              DeploymentType: 'SCRATCH_2',
              DataCompressionType: 'NONE',
              DataRepositoryConfiguration: {
                ImportPath: 's3://bucket/prefix',
                AutoImportPolicy: 'NEW',
                ImportedFileChunkSize: 1024,
              },
            },
          }),
        ],
      },
    });

    const state = bagOf(await newProvider().readCurrentState(FS_ID, 'MyFs', RESOURCE_TYPE));

    expect(state).toMatchObject({
      FileSystemType: 'LUSTRE',
      StorageCapacity: 1200,
      SubnetIds: ['subnet-111'],
      LustreConfiguration: {
        DeploymentType: 'SCRATCH_2',
        DataCompressionType: 'NONE',
        ImportPath: 's3://bucket/prefix',
        AutoImportPolicy: 'NEW',
        ImportedFileChunkSize: 1024,
      },
      Tags: [{ Key: 'env', Value: 'test' }],
    });
    // MountName is a read-only attribute, not a CFn input property.
    expect((state?.['LustreConfiguration'] as Record<string, unknown>)['MountName']).toBeUndefined();
  });

  it('returns RESOURCE_NOT_FOUND when the file system is gone', async () => {
    routeSend({ DescribeFileSystemsCommand: notFound() });
    await expect(newProvider().readCurrentState(FS_ID, 'MyFs', RESOURCE_TYPE)).resolves.toBe(
      RESOURCE_NOT_FOUND
    );
  });

  it('returns RESOURCE_NOT_FOUND on an empty FileSystems list for the id', async () => {
    routeSend({ DescribeFileSystemsCommand: { FileSystems: [] } });
    await expect(newProvider().readCurrentState(FS_ID, 'MyFs', RESOURCE_TYPE)).resolves.toBe(
      RESOURCE_NOT_FOUND
    );
  });

  it('keeps undefined when DescribeFileSystems answers with an empty body', async () => {
    routeSend({ DescribeFileSystemsCommand: {} });
    await expect(
      newProvider().readCurrentState(FS_ID, 'MyFs', RESOURCE_TYPE)
    ).resolves.toBeUndefined();
  });

  it('rethrows a message-only "not found" under a different name (no sentinel)', async () => {
    routeSend({
      DescribeFileSystemsCommand: Object.assign(new Error('File system does not exist.'), {
        name: 'BadRequest',
      }),
    });
    await expect(newProvider().readCurrentState(FS_ID, 'MyFs', RESOURCE_TYPE)).rejects.toThrow(
      'does not exist'
    );
  });

  it('rethrows AccessDenied (no sentinel)', async () => {
    routeSend({
      DescribeFileSystemsCommand: Object.assign(new Error('denied'), {
        name: 'AccessDeniedException',
      }),
    });
    await expect(newProvider().readCurrentState(FS_ID, 'MyFs', RESOURCE_TYPE)).rejects.toThrow(
      'denied'
    );
  });

  // ─── docs/provider-rules.md#readcurrentstate-for-drift-detection mandatory placeholder block ────
  //
  // The expected key set is DISCRIMINATOR-DEPENDENT, so §3b's single
  // "complete key list" assertion is written once per FileSystemType. The
  // shared (type-independent) part is the always-emit set; the per-type part
  // is exactly one `<Variant>Configuration` key.
  //
  // Deliberately ABSENT from every list, per §3b's "When the guard is
  // justified":
  //  - SubnetIds / KmsKeyId  — registry-createOnly; update() rejects any
  //    change, so a placeholder cannot buy drift coverage and an
  //    undefined -> [] / '' transition could trip the immutability guard.
  //  - SecurityGroupIds / BackupId — createOnly AND never returned by
  //    DescribeFileSystems; declared in getDriftUnknownPaths() instead.
  const ALWAYS_EMITTED_KEYS = [
    'FileSystemType',
    'FileSystemTypeVersion',
    'NetworkType',
    'StorageCapacity',
    'StorageType',
    'Tags',
  ];

  for (const [fileSystemType, variantKey] of Object.entries(VARIANT_FILE_SYSTEM_TYPE_TO_KEY)) {
    it(`emits placeholders for every user-controllable top-level key on AWS minimum response (${fileSystemType})`, async () => {
      // AWS minimum: the required identity fields only, every optional undefined.
      routeSend({
        DescribeFileSystemsCommand: {
          FileSystems: [{ FileSystemId: FS_ID, Lifecycle: 'AVAILABLE', FileSystemType: fileSystemType }],
        },
      });

      const state = bagOf(await newProvider().readCurrentState(FS_ID, 'MyFs', RESOURCE_TYPE));

      // Step 3: the COMPLETE key list, not a subset.
      expect(Object.keys(state ?? {}).sort()).toEqual([...ALWAYS_EMITTED_KEYS, variantKey].sort());

      // Step 4: spot-check the fragile placeholder values.
      expect(state?.['FileSystemTypeVersion']).toBe('');
      expect(state?.['NetworkType']).toBe('IPV4');
      expect(state?.['StorageCapacity']).toBe(0);
      expect(state?.['StorageType']).toBe('SSD');
      expect(state?.['Tags']).toEqual([]);
      expect(state?.[variantKey]).toEqual({});

      // Class 1 carve-out: the three FOREIGN variant blocks must be absent —
      // emitting them as {} would make `drift --revert` push a shape AWS
      // rejects for this FileSystemType.
      for (const foreign of Object.values(VARIANT_FILE_SYSTEM_TYPE_TO_KEY)) {
        if (foreign === variantKey) continue;
        expect(state).not.toHaveProperty(foreign);
      }
    });
  }

  it('emits placeholders for every user-controllable top-level key on AWS minimum response (FileSystemType absent)', async () => {
    // The discriminator itself is registry-createOnly, so it keeps its
    // putIfDefined guard — an AWS response without it yields a 5-key list
    // (no FileSystemType, and no variant block to select).
    routeSend({
      DescribeFileSystemsCommand: {
        FileSystems: [{ FileSystemId: FS_ID, Lifecycle: 'AVAILABLE' }],
      },
    });

    const state = bagOf(await newProvider().readCurrentState(FS_ID, 'MyFs', RESOURCE_TYPE));

    expect(Object.keys(state ?? {}).sort()).toEqual(
      ALWAYS_EMITTED_KEYS.filter((k) => k !== 'FileSystemType').sort()
    );
    expect(state?.['FileSystemTypeVersion']).toBe('');
    expect(state?.['NetworkType']).toBe('IPV4');
    expect(state?.['StorageCapacity']).toBe(0);
    expect(state?.['StorageType']).toBe('SSD');
    expect(state?.['Tags']).toEqual([]);
    expect(childLogger.warn).toHaveBeenCalledTimes(1);
  });

  it('round-trip: a discriminator-false snapshot never ships a foreign variant block to AWS', async () => {
    // The mechanical defense that makes the Class 1 carve-out safe. If
    // readCurrentState regressed to emitting all four blocks as {},
    // detectVariantConfigKey() walks VARIANT_CONFIG_KEY in declaration order
    // and would pick LustreConfiguration for this WINDOWS file system —
    // shipping a Lustre block AWS rejects. Absence of the foreign keys in the
    // snapshot is what stops it.
    routeSend({
      DescribeFileSystemsCommand: {
        FileSystems: [{ FileSystemId: FS_ID, Lifecycle: 'AVAILABLE', FileSystemType: 'WINDOWS' }],
      },
    });

    const observed = bagOf(await newProvider().readCurrentState(FS_ID, 'MyFs', RESOURCE_TYPE));

    // The property actually being protected, asserted directly rather than
    // inferred from a downstream symptom: the snapshot offers update() EXACTLY
    // ONE variant key, so detectVariantConfigKey() can only resolve to
    // WindowsConfiguration. Were all four emitted as {}, it would resolve to
    // LustreConfiguration instead — it walks VARIANT_CONFIG_KEY in declaration
    // order — and ship a Lustre block for a WINDOWS file system.
    const variantKeysInSnapshot = Object.keys(observed ?? {}).filter((k) =>
      Object.values(VARIANT_FILE_SYSTEM_TYPE_TO_KEY).includes(k)
    );
    expect(variantKeysInSnapshot).toEqual(['WindowsConfiguration']);
    expect(observed?.['WindowsConfiguration']).toEqual({});

    vi.clearAllMocks();
    routeSend({
      UpdateFileSystemCommand: {},
      DescribeFileSystemsCommand: { FileSystems: [availableFs()] },
    });

    // Revert a console-side ThroughputCapacity change: a mutable Windows
    // sub-property, so this is a REAL UpdateFileSystem, not a no-op.
    await newProvider().update(
      'MyFs',
      FS_ID,
      RESOURCE_TYPE,
      { ...observed, WindowsConfiguration: { ThroughputCapacity: 32 } },
      { ...observed }
    );

    const update = callsOf(UpdateFileSystemCommand)[0];
    expect(update).toBeDefined();
    expect(update.input).toEqual({
      FileSystemId: FS_ID,
      WindowsConfiguration: { ThroughputCapacity: 32 },
    });
    // No foreign variant block, and no top-level always-emit placeholder
    // leaked into the wire input (they are unchanged, so `changed()` is false).
    for (const key of [
      'LustreConfiguration',
      'OntapConfiguration',
      'OpenZFSConfiguration',
      'StorageCapacity',
      'StorageType',
      'FileSystemTypeVersion',
      'NetworkType',
    ]) {
      expect(update.input).not.toHaveProperty(key);
    }
  });

  it('declares only the individually-unreadable leaves as drift-unknown (not whole variant blocks)', () => {
    expect(newProvider().getDriftUnknownPaths(RESOURCE_TYPE)).toEqual([
      'SecurityGroupIds',
      'BackupId',
      'WindowsConfiguration.SelfManagedActiveDirectoryConfiguration.Password',
      'OntapConfiguration.FsxAdminPassword',
      'OpenZFSConfiguration.Options',
    ]);
    expect(newProvider().getDriftUnknownPaths('AWS::S3::Bucket')).toEqual([]);
  });

  it('declares the plain-string unordered-set paths the id/ARN heuristic cannot cover', () => {
    // RouteTableIds are deliberately absent: their `rtb-` elements already
    // match canonicalizeIdArraysDeep's heuristic. DnsIps is deliberately
    // absent too — AWS documents no set semantics for it and DNS resolver
    // lists are conventionally preference-ordered, so sorting it would HIDE
    // a real reorder rather than remove a false positive (issue #1096).
    expect(newProvider().getDriftUnorderedPaths(RESOURCE_TYPE)).toEqual([
      'WindowsConfiguration.Aliases',
      'OpenZFSConfiguration.RootVolumeConfiguration.NfsExports.ClientConfigurations[]',
      'OpenZFSConfiguration.RootVolumeConfiguration.UserAndGroupQuotas',
    ]);
    expect(newProvider().getDriftUnorderedPaths('AWS::S3::Bucket')).toEqual([]);
  });

  it('declared unordered paths actually match the shape readCurrentState emits', async () => {
    // Guards against the assertion above going tautological: a misspelled
    // path ('Alias') would still satisfy a literal-array comparison but would
    // silently no-op here, because this drives the REAL readCurrentState
    // output through the REAL canonicalizer with the provider's own paths.
    routeSend({
      DescribeFileSystemsCommand: {
        FileSystems: [
          {
            FileSystemId: FS_ID,
            Lifecycle: 'AVAILABLE',
            FileSystemType: 'WINDOWS',
            StorageCapacity: 32,
            SubnetIds: ['subnet-111'],
            WindowsConfiguration: {
              ThroughputCapacity: 32,
              // AWS-side order is NOT alphabetical, so a working
              // canonicalizer must visibly reorder this.
              Aliases: [
                { Name: 'share.example.com', Lifecycle: 'AVAILABLE' },
                { Name: 'files.example.com', Lifecycle: 'AVAILABLE' },
              ],
              SelfManagedActiveDirectoryConfiguration: {
                DomainName: 'corp.example.com',
                DnsIps: ['10.0.0.2', '10.0.0.1'],
              },
            },
          },
        ],
      },
    });

    const provider = newProvider();
    const state = bagOf(await provider.readCurrentState(FS_ID, 'MyFs', RESOURCE_TYPE));
    const canonical = canonicalizeUnorderedArraysAtPaths(
      state,
      provider.getDriftUnorderedPaths(RESOURCE_TYPE)
    ) as Record<string, unknown>;
    const windows = canonical['WindowsConfiguration'] as Record<string, unknown>;

    // Declared path => sorted.
    expect(windows['Aliases']).toEqual(['files.example.com', 'share.example.com']);
    // Undeclared path => left in AWS order (the C3 decision, asserted so a
    // future re-add of DnsIps has to update this test deliberately).
    expect(
      (windows['SelfManagedActiveDirectoryConfiguration'] as Record<string, unknown>)['DnsIps']
    ).toEqual(['10.0.0.2', '10.0.0.1']);
  });
});

describe('FSxFileSystemProvider readCurrentState variant blocks', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('reverse-maps WindowsConfiguration, flattening Aliases to a name list', async () => {
    routeSend({
      DescribeFileSystemsCommand: {
        FileSystems: [
          {
            FileSystemId: FS_ID,
            Lifecycle: 'AVAILABLE',
            FileSystemType: 'WINDOWS',
            StorageCapacity: 32,
            SubnetIds: ['subnet-111'],
            WindowsConfiguration: {
              ActiveDirectoryId: 'd-1234567890',
              DeploymentType: 'MULTI_AZ_1',
              PreferredSubnetId: 'subnet-111',
              ThroughputCapacity: 32,
              WeeklyMaintenanceStartTime: '1:05:00',
              CopyTagsToBackups: true,
              Aliases: [
                { Name: 'files.example.com', Lifecycle: 'AVAILABLE' },
                { Name: 'share.example.com', Lifecycle: 'CREATING' },
              ],
              AuditLogConfiguration: {
                FileAccessAuditLogLevel: 'SUCCESS_ONLY',
                FileShareAccessAuditLogLevel: 'FAILURE_ONLY',
                AuditLogDestination: 'arn:aws:logs:us-east-1:123456789012:log-group:/aws/fsx/x',
              },
              DiskIopsConfiguration: { Mode: 'USER_PROVISIONED', Iops: 3000 },
              FsrmConfiguration: { FsrmServiceEnabled: true },
              SelfManagedActiveDirectoryConfiguration: {
                DomainName: 'corp.example.com',
                UserName: 'Admin',
                DnsIps: ['10.0.0.1'],
              },
              // Read-only fields that are not CFn inputs.
              RemoteAdministrationEndpoint: 'amznfsx.corp.example.com',
              PreferredFileServerIp: '10.0.0.9',
              MaintenanceOperationsInProgress: ['PATCHING'],
            },
          },
        ],
      },
    });

    const state = bagOf(await newProvider().readCurrentState(FS_ID, 'MyFs', RESOURCE_TYPE));
    const windows = state?.['WindowsConfiguration'] as Record<string, unknown>;

    expect(windows).toMatchObject({
      ActiveDirectoryId: 'd-1234567890',
      DeploymentType: 'MULTI_AZ_1',
      ThroughputCapacity: 32,
      CopyTagsToBackups: true,
      Aliases: ['files.example.com', 'share.example.com'],
      AuditLogConfiguration: {
        FileAccessAuditLogLevel: 'SUCCESS_ONLY',
        FileShareAccessAuditLogLevel: 'FAILURE_ONLY',
      },
      DiskIopsConfiguration: { Mode: 'USER_PROVISIONED', Iops: 3000 },
      FsrmConfiguration: { FsrmServiceEnabled: true },
      SelfManagedActiveDirectoryConfiguration: { DomainName: 'corp.example.com', UserName: 'Admin' },
    });
    // Read-only API fields must not leak in as phantom CFn properties.
    expect(windows['RemoteAdministrationEndpoint']).toBeUndefined();
    expect(windows['PreferredFileServerIp']).toBeUndefined();
    expect(windows['MaintenanceOperationsInProgress']).toBeUndefined();
    // Write-only credential is never returned by AWS.
    expect(
      (windows['SelfManagedActiveDirectoryConfiguration'] as Record<string, unknown>)['Password']
    ).toBeUndefined();
    // Sibling variant blocks stay absent.
    expect(state?.['OntapConfiguration']).toBeUndefined();
    expect(state?.['OpenZFSConfiguration']).toBeUndefined();
  });

  // go-to-k/cdkd#6854: a failed or departing alias is not one of the names.
  it('reads neither a CREATE_FAILED nor a DELETING alias as held', async () => {
    routeSend({
      DescribeFileSystemsCommand: {
        FileSystems: [
          {
            FileSystemId: FS_ID,
            Lifecycle: 'AVAILABLE',
            FileSystemType: 'WINDOWS',
            StorageCapacity: 32,
            SubnetIds: ['subnet-111'],
            WindowsConfiguration: {
              Aliases: [
                { Name: 'available.example.com', Lifecycle: 'AVAILABLE' },
                { Name: 'creating.example.com', Lifecycle: 'CREATING' },
                { Name: 'failed.example.com', Lifecycle: 'CREATE_FAILED' },
                { Name: 'leaving.example.com', Lifecycle: 'DELETING' },
                { Name: 'stuck.example.com', Lifecycle: 'DELETE_FAILED' },
              ],
            },
          },
        ],
      },
    });

    const state = bagOf(await newProvider().readCurrentState(FS_ID, 'MyFs', RESOURCE_TYPE));
    const windows = state?.['WindowsConfiguration'] as Record<string, unknown>;

    expect(windows['Aliases']).toEqual([
      'available.example.com',
      'creating.example.com',
      'stuck.example.com',
    ]);
  });

  it('reverse-maps OntapConfiguration without the read-only Endpoints block', async () => {
    routeSend({
      DescribeFileSystemsCommand: {
        FileSystems: [
          {
            FileSystemId: FS_ID,
            Lifecycle: 'AVAILABLE',
            FileSystemType: 'ONTAP',
            StorageCapacity: 1024,
            SubnetIds: ['subnet-111', 'subnet-222'],
            OntapConfiguration: {
              DeploymentType: 'MULTI_AZ_1',
              ThroughputCapacity: 128,
              ThroughputCapacityPerHAPair: 128,
              HAPairs: 1,
              PreferredSubnetId: 'subnet-111',
              RouteTableIds: ['rtb-aaa', 'rtb-bbb'],
              EndpointIpAddressRange: '198.19.0.0/24',
              // Modeled AND returned by DescribeFileSystems — must be
              // reverse-mapped, not declared drift-unknown.
              EndpointIpv6AddressRange: 'fd00:ec2::/64',
              DiskIopsConfiguration: { Mode: 'AUTOMATIC', Iops: 3072 },
              Endpoints: { Management: { DNSName: 'management.example.com' } },
            },
          },
        ],
      },
    });

    const state = bagOf(await newProvider().readCurrentState(FS_ID, 'MyFs', RESOURCE_TYPE));
    const ontap = state?.['OntapConfiguration'] as Record<string, unknown>;

    expect(ontap).toEqual({
      DeploymentType: 'MULTI_AZ_1',
      ThroughputCapacity: 128,
      ThroughputCapacityPerHAPair: 128,
      HAPairs: 1,
      PreferredSubnetId: 'subnet-111',
      RouteTableIds: ['rtb-aaa', 'rtb-bbb'],
      EndpointIpAddressRange: '198.19.0.0/24',
      EndpointIpv6AddressRange: 'fd00:ec2::/64',
      DiskIopsConfiguration: { Mode: 'AUTOMATIC', Iops: 3072 },
    });
  });

  it('reverse-maps OpenZFSConfiguration without RootVolumeId / EndpointIpAddress', async () => {
    routeSend({
      DescribeFileSystemsCommand: {
        FileSystems: [
          {
            FileSystemId: FS_ID,
            Lifecycle: 'AVAILABLE',
            FileSystemType: 'OPENZFS',
            StorageCapacity: 64,
            SubnetIds: ['subnet-111'],
            OpenZFSConfiguration: {
              DeploymentType: 'SINGLE_AZ_1',
              ThroughputCapacity: 64,
              CopyTagsToBackups: false,
              CopyTagsToVolumes: true,
              DiskIopsConfiguration: { Mode: 'AUTOMATIC' },
              ReadCacheConfiguration: { SizingMode: 'USER_PROVISIONED', SizeGiB: 128 },
              EndpointIpv6AddressRange: 'fd00:ec2::/64',
              RootVolumeId: 'fsvol-0123456789abcdef0',
              EndpointIpAddress: '10.0.0.5',
            },
          },
        ],
      },
    });

    const state = bagOf(await newProvider().readCurrentState(FS_ID, 'MyFs', RESOURCE_TYPE));
    const openzfs = state?.['OpenZFSConfiguration'] as Record<string, unknown>;

    expect(openzfs).toEqual({
      DeploymentType: 'SINGLE_AZ_1',
      ThroughputCapacity: 64,
      CopyTagsToBackups: false,
      CopyTagsToVolumes: true,
      DiskIopsConfiguration: { Mode: 'AUTOMATIC' },
      ReadCacheConfiguration: { SizingMode: 'USER_PROVISIONED', SizeGiB: 128 },
      EndpointIpv6AddressRange: 'fd00:ec2::/64',
    });
    // RootVolumeConfiguration lives on the volume — never synthesized here.
    expect(openzfs['RootVolumeConfiguration']).toBeUndefined();
  });

  // Mandatory round-trip guard (docs/provider-rules.md#readcurrentstate-for-drift-detection): `cdkd drift
  // --revert` feeds a readCurrentState snapshot back through update(). Only the
  // variant block matching FileSystemType is ever emitted, so the Class 1
  // type-discriminator hazard cannot fire; this pins that contract.
  it('round-trip: an unchanged variant snapshot replays through update() with no AWS call', async () => {
    const observedFs = {
      FileSystemId: FS_ID,
      Lifecycle: 'AVAILABLE',
      FileSystemType: 'OPENZFS',
      StorageCapacity: 64,
      SubnetIds: ['subnet-111'],
      OpenZFSConfiguration: {
        DeploymentType: 'SINGLE_AZ_1',
        ThroughputCapacity: 64,
        DiskIopsConfiguration: { Mode: 'AUTOMATIC' },
        RootVolumeId: 'fsvol-0123456789abcdef0',
      },
    };
    routeSend({ DescribeFileSystemsCommand: { FileSystems: [observedFs] } });

    const observed = bagOf(await newProvider().readCurrentState(FS_ID, 'MyFs', RESOURCE_TYPE));
    expect(observed).toBeDefined();

    vi.clearAllMocks();
    routeSend({
      UpdateFileSystemCommand: {},
      DescribeFileSystemsCommand: { FileSystems: [availableFs()] },
    });

    // Replaying the snapshot against itself is a no-op: no immutable-property
    // rejection, and no empty UpdateFileSystem call.
    const result = await newProvider().update(
      'MyFs',
      FS_ID,
      RESOURCE_TYPE,
      { ...observed },
      { ...observed }
    );
    expect(result).toEqual({ physicalId: FS_ID, wasReplaced: false });
    expect(callsOf(UpdateFileSystemCommand)).toHaveLength(0);
  });

  it('round-trip: a mutable-only variant drift replays as a real UpdateFileSystem', async () => {
    const state = {
      FileSystemType: 'OPENZFS',
      StorageCapacity: 64,
      SubnetIds: ['subnet-111'],
      OpenZFSConfiguration: { DeploymentType: 'SINGLE_AZ_1', ThroughputCapacity: 64 },
    };
    routeSend({
      DescribeFileSystemsCommand: {
        FileSystems: [
          {
            FileSystemId: FS_ID,
            Lifecycle: 'AVAILABLE',
            FileSystemType: 'OPENZFS',
            StorageCapacity: 64,
            SubnetIds: ['subnet-111'],
            // Console-side change to a MUTABLE sub-property.
            OpenZFSConfiguration: { DeploymentType: 'SINGLE_AZ_1', ThroughputCapacity: 128 },
          },
        ],
      },
    });

    const observed = bagOf(await newProvider().readCurrentState(FS_ID, 'MyFs', RESOURCE_TYPE));

    vi.clearAllMocks();
    routeSend({
      UpdateFileSystemCommand: {},
      DescribeFileSystemsCommand: { FileSystems: [availableFs()] },
    });

    // Reverting pushes the state value back over the observed one.
    await newProvider().update('MyFs', FS_ID, RESOURCE_TYPE, state, { ...observed });

    const [update] = callsOf(UpdateFileSystemCommand);
    expect(update.input).toEqual({
      FileSystemId: FS_ID,
      OpenZFSConfiguration: { ThroughputCapacity: 64 },
    });
  });

  // Windows exercises a different arm than OpenZFS: its snapshot carries
  // nested AD / Audit / Fsrm blocks and immutable scalars (ActiveDirectoryId,
  // DeploymentType, PreferredSubnetId) that update() immutability-checks.
  it('round-trip: an unchanged WINDOWS snapshot replays through update() with no AWS call', async () => {
    routeSend({
      DescribeFileSystemsCommand: {
        FileSystems: [
          {
            FileSystemId: FS_ID,
            Lifecycle: 'AVAILABLE',
            FileSystemType: 'WINDOWS',
            StorageCapacity: 32,
            SubnetIds: ['subnet-111'],
            WindowsConfiguration: {
              ActiveDirectoryId: 'd-1234567890',
              DeploymentType: 'MULTI_AZ_1',
              PreferredSubnetId: 'subnet-111',
              ThroughputCapacity: 32,
              WeeklyMaintenanceStartTime: '1:05:00',
              Aliases: [{ Name: 'files.example.com', Lifecycle: 'AVAILABLE' }],
              AuditLogConfiguration: {
                FileAccessAuditLogLevel: 'SUCCESS_ONLY',
                FileShareAccessAuditLogLevel: 'FAILURE_ONLY',
              },
              DiskIopsConfiguration: { Mode: 'AUTOMATIC' },
              FsrmConfiguration: { FsrmServiceEnabled: true },
            },
          },
        ],
      },
    });

    const observed = bagOf(await newProvider().readCurrentState(FS_ID, 'MyFs', RESOURCE_TYPE));
    expect(observed?.['WindowsConfiguration']).toBeDefined();

    vi.clearAllMocks();
    routeSend({
      UpdateFileSystemCommand: {},
      DescribeFileSystemsCommand: { FileSystems: [availableFs()] },
    });

    const result = await newProvider().update(
      'MyFs',
      FS_ID,
      RESOURCE_TYPE,
      { ...observed },
      { ...observed }
    );
    expect(result).toEqual({ physicalId: FS_ID, wasReplaced: false });
    expect(callsOf(UpdateFileSystemCommand)).toHaveLength(0);
  });

  // docs/provider-rules.md#readcurrentstate-for-drift-detection Class 2: a nested sub-block AWS returns
  // only partially populated (AUTOMATIC mode omits Iops) must still be a legal
  // UpdateFileSystem input when --revert pushes the state values back.
  it('round-trip: a partially-populated nested DiskIopsConfiguration reverts without an invalid input', async () => {
    routeSend({
      DescribeFileSystemsCommand: {
        FileSystems: [
          {
            FileSystemId: FS_ID,
            Lifecycle: 'AVAILABLE',
            FileSystemType: 'OPENZFS',
            SubnetIds: ['subnet-111'],
            OpenZFSConfiguration: {
              DeploymentType: 'SINGLE_AZ_1',
              ThroughputCapacity: 64,
              // AWS switched the volume to AUTOMATIC and omits Iops entirely.
              DiskIopsConfiguration: { Mode: 'AUTOMATIC' },
            },
          },
        ],
      },
    });

    const observed = bagOf(await newProvider().readCurrentState(FS_ID, 'MyFs', RESOURCE_TYPE));
    expect(observed?.['OpenZFSConfiguration']).toMatchObject({
      DiskIopsConfiguration: { Mode: 'AUTOMATIC' },
    });
    // The partial block must not carry an explicit Iops: undefined key.
    expect(
      Object.keys(
        (observed?.['OpenZFSConfiguration'] as Record<string, Record<string, unknown>>)[
          'DiskIopsConfiguration'
        ]
      )
    ).toEqual(['Mode']);

    vi.clearAllMocks();
    routeSend({
      UpdateFileSystemCommand: {},
      DescribeFileSystemsCommand: { FileSystems: [availableFs()] },
    });

    // Revert: push the state's USER_PROVISIONED/4000 back over AWS's AUTOMATIC.
    const state = {
      FileSystemType: 'OPENZFS',
      SubnetIds: ['subnet-111'],
      OpenZFSConfiguration: {
        DeploymentType: 'SINGLE_AZ_1',
        ThroughputCapacity: 64,
        DiskIopsConfiguration: { Mode: 'USER_PROVISIONED', Iops: 4000 },
      },
    };
    await newProvider().update('MyFs', FS_ID, RESOURCE_TYPE, state, { ...observed });

    const [update] = callsOf(UpdateFileSystemCommand);
    expect(update.input).toEqual({
      FileSystemId: FS_ID,
      OpenZFSConfiguration: {
        DiskIopsConfiguration: { Mode: 'USER_PROVISIONED', Iops: 4000 },
      },
    });
  });

  it('emits the discriminator-selected variant block as {} when AWS returns it empty', async () => {
    // Pre-#1096 this asserted the block was OMITTED. Per docs/provider-rules.md#readcurrentstate-for-drift-detection
    //  the discriminator-selected block is an always-emit key: omitting it
    // means a file system deployed with an empty OntapConfiguration never
    // carries the key in observedProperties, and the comparator's
    // state-keys-only walk would skip a console-side ADD of any ONTAP
    // sub-property forever.
    routeSend({
      DescribeFileSystemsCommand: {
        FileSystems: [
          {
            FileSystemId: FS_ID,
            Lifecycle: 'AVAILABLE',
            FileSystemType: 'ONTAP',
            OntapConfiguration: {},
          },
        ],
      },
    });

    const state = bagOf(await newProvider().readCurrentState(FS_ID, 'MyFs', RESOURCE_TYPE));
    expect(state?.['OntapConfiguration']).toEqual({});
    // The other three variant blocks stay ABSENT (Class 1 carve-out).
    expect(state).not.toHaveProperty('LustreConfiguration');
    expect(state).not.toHaveProperty('WindowsConfiguration');
    expect(state).not.toHaveProperty('OpenZFSConfiguration');
  });

  it('warns (not silently) and emits no variant block for a FileSystemType cdkd does not support', async () => {
    // Pre-carve-out, an unrecognized variant still produced a partial
    // snapshot (whatever block AWS returned was emitted regardless of type).
    // Now it produces none, which reads downstream as "no drift" on a
    // resource cdkd never looked at — so the omission must be LOUD.
    routeSend({
      DescribeFileSystemsCommand: {
        FileSystems: [
          { FileSystemId: FS_ID, Lifecycle: 'AVAILABLE', FileSystemType: 'SOMETHING_NEW' },
        ],
      },
    });

    const state = bagOf(await newProvider().readCurrentState(FS_ID, 'MyFs', RESOURCE_TYPE));
    for (const key of Object.values(VARIANT_FILE_SYSTEM_TYPE_TO_KEY)) {
      expect(state).not.toHaveProperty(key);
    }

    expect(childLogger.warn).toHaveBeenCalledTimes(1);
    const warning = childLogger.warn.mock.calls[0][0] as string;
    expect(warning).toContain('SOMETHING_NEW');
    expect(warning).toContain(FS_ID);
    // States the consequence, not just the fact.
    expect(warning).toContain('NOT included in the drift snapshot');
  });

  it('does not warn for a FileSystemType cdkd does support', async () => {
    // Guards the assertion above against going tautological if the warn were
    // ever hoisted out of the default branch.
    routeSend({
      DescribeFileSystemsCommand: {
        FileSystems: [{ FileSystemId: FS_ID, Lifecycle: 'AVAILABLE', FileSystemType: 'LUSTRE' }],
      },
    });

    await newProvider().readCurrentState(FS_ID, 'MyFs', RESOURCE_TYPE);
    expect(childLogger.warn).not.toHaveBeenCalled();
  });
});

/**
 * A plausible changed value per mutable sub-property, used to drive every
 * declared-mutable key through its variant's `apply*UpdateField` switch.
 */
const SUBPROP_SAMPLE_VALUE: Record<string, unknown> = {
  WeeklyMaintenanceStartTime: '1:05:00',
  DailyAutomaticBackupStartTime: '02:00',
  AutomaticBackupRetentionDays: 7,
  AutoImportPolicy: 'NEW',
  DataCompressionType: 'LZ4',
  PerUnitStorageThroughput: 125,
  MetadataConfiguration: { Mode: 'USER_PROVISIONED', Iops: 6000 },
  DataReadCacheConfiguration: { SizingMode: 'USER_PROVISIONED', SizeGiB: 128 },
  LogConfiguration: { Level: 'WARN_ERROR' },
  ThroughputCapacity: 256,
  ThroughputCapacityPerHAPair: 256,
  HAPairs: 2,
  SelfManagedActiveDirectoryConfiguration: { UserName: 'Admin', Password: 'S3cret!' },
  AuditLogConfiguration: { FileAccessAuditLogLevel: 'SUCCESS_ONLY' },
  DiskIopsConfiguration: { Mode: 'USER_PROVISIONED', Iops: 4000 },
  FsrmConfiguration: { FsrmServiceEnabled: true },
  FsxAdminPassword: 'S3cret!',
  RouteTableIds: ['rtb-zzz'],
  EndpointIpv6AddressRange: 'fd00::/64',
  CopyTagsToBackups: true,
  CopyTagsToVolumes: true,
  ReadCacheConfiguration: { SizingMode: 'USER_PROVISIONED', SizeGiB: 128 },
};

const VARIANT_FILE_SYSTEM_TYPE: Record<string, string> = {
  LustreConfiguration: 'LUSTRE',
  WindowsConfiguration: 'WINDOWS',
  OntapConfiguration: 'ONTAP',
  OpenZFSConfiguration: 'OPENZFS',
};

describe('FSxFileSystemProvider apply*UpdateField default guard', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  // Guards the silent-no-op bug class: a sub-property added to a
  // *_MUTABLE_SUBPROPS set without a matching switch case would pass the
  // mutability check, map to nothing, and issue an empty UpdateFileSystem.
  for (const [configKey, subprops] of Object.entries(VARIANT_MUTABLE_SUBPROPS)) {
    for (const key of subprops) {
      it(`maps ${configKey}.${key} to an UpdateFileSystem field`, async () => {
        routeSend({
          UpdateFileSystemCommand: {},
          DescribeFileSystemsCommand: { FileSystems: [availableFs()] },
        });

        expect(SUBPROP_SAMPLE_VALUE).toHaveProperty(key);
        const base = { FileSystemType: VARIANT_FILE_SYSTEM_TYPE[configKey], [configKey]: {} };

        await newProvider().update(
          'MyFs',
          FS_ID,
          RESOURCE_TYPE,
          { ...base, [configKey]: { [key]: SUBPROP_SAMPLE_VALUE[key] } },
          base
        );

        const [update] = callsOf(UpdateFileSystemCommand);
        expect(update).toBeDefined();
        // The mapped diff must be non-empty — an empty variant block is the
        // exact silent no-op the default guard exists to prevent.
        expect(Object.keys(update.input[configKey] as Record<string, unknown>)).not.toHaveLength(0);
      });
    }
  }

  it('throws a reportable error when a mutable sub-property has no mapping', async () => {
    const fakeKey = 'NotMappedSubprop';
    const windows = VARIANT_MUTABLE_SUBPROPS['WindowsConfiguration'] as Set<string>;
    windows.add(fakeKey);
    try {
      routeSend({
        UpdateFileSystemCommand: {},
        DescribeFileSystemsCommand: { FileSystems: [availableFs()] },
      });

      const base = { FileSystemType: 'WINDOWS', WindowsConfiguration: {} };
      await expect(
        newProvider().update(
          'MyFs',
          FS_ID,
          RESOURCE_TYPE,
          { ...base, WindowsConfiguration: { [fakeKey]: 'x' } },
          base
        )
      ).rejects.toThrow(
        /WindowsConfiguration\.NotMappedSubprop is declared mutable but has no UpdateFileSystem mapping/
      );
      expect(callsOf(UpdateFileSystemCommand)).toHaveLength(0);
    } finally {
      windows.delete(fakeKey);
    }
  });
});

describe('FSxFileSystemProvider nested sub-block update arms', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('reconciles a Windows AuditLogConfiguration change into the create-shaped block', async () => {
    routeSend({
      UpdateFileSystemCommand: {},
      DescribeFileSystemsCommand: { FileSystems: [availableFs()] },
    });

    const prev = {
      ...WINDOWS_PROPS,
      WindowsConfiguration: {
        ...WINDOWS_PROPS.WindowsConfiguration,
        AuditLogConfiguration: {
          FileAccessAuditLogLevel: 'DISABLED',
          FileShareAccessAuditLogLevel: 'DISABLED',
        },
      },
    };

    await newProvider().update('MyFs', FS_ID, RESOURCE_TYPE, {
      ...prev,
      WindowsConfiguration: {
        ...prev.WindowsConfiguration,
        AuditLogConfiguration: {
          FileAccessAuditLogLevel: 'SUCCESS_ONLY',
          FileShareAccessAuditLogLevel: 'FAILURE_ONLY',
          AuditLogDestination: 'arn:aws:logs:us-east-1:123456789012:log-group:/aws/fsx/audit',
        },
      },
    }, prev);

    const [update] = callsOf(UpdateFileSystemCommand);
    expect(update.input).toEqual({
      FileSystemId: FS_ID,
      WindowsConfiguration: {
        AuditLogConfiguration: {
          FileAccessAuditLogLevel: 'SUCCESS_ONLY',
          FileShareAccessAuditLogLevel: 'FAILURE_ONLY',
          AuditLogDestination: 'arn:aws:logs:us-east-1:123456789012:log-group:/aws/fsx/audit',
        },
      },
    });
  });

  it('coerces a stringified Iops in a Windows DiskIopsConfiguration change', async () => {
    routeSend({
      UpdateFileSystemCommand: {},
      DescribeFileSystemsCommand: { FileSystems: [availableFs()] },
    });

    const prev = {
      ...WINDOWS_PROPS,
      WindowsConfiguration: {
        ...WINDOWS_PROPS.WindowsConfiguration,
        DiskIopsConfiguration: { Mode: 'AUTOMATIC' },
      },
    };

    await newProvider().update('MyFs', FS_ID, RESOURCE_TYPE, {
      ...prev,
      WindowsConfiguration: {
        ...prev.WindowsConfiguration,
        DiskIopsConfiguration: { Mode: 'USER_PROVISIONED', Iops: '4000' },
      },
    }, prev);

    const [update] = callsOf(UpdateFileSystemCommand);
    expect(update.input).toEqual({
      FileSystemId: FS_ID,
      WindowsConfiguration: {
        DiskIopsConfiguration: { Mode: 'USER_PROVISIONED', Iops: 4000 },
      },
    });
  });

  it('reconciles an ONTAP DiskIopsConfiguration change independently of RouteTableIds', async () => {
    routeSend({
      UpdateFileSystemCommand: {},
      DescribeFileSystemsCommand: { FileSystems: [availableFs()] },
    });

    await newProvider().update('MyFs', FS_ID, RESOURCE_TYPE, {
      ...ONTAP_PROPS,
      OntapConfiguration: {
        ...ONTAP_PROPS.OntapConfiguration,
        DiskIopsConfiguration: { Mode: 'USER_PROVISIONED', Iops: 5000 },
      },
    }, { ...ONTAP_PROPS });

    const [update] = callsOf(UpdateFileSystemCommand);
    expect(update.input).toEqual({
      FileSystemId: FS_ID,
      OntapConfiguration: {
        DiskIopsConfiguration: { Mode: 'USER_PROVISIONED', Iops: 5000 },
      },
    });
    // RouteTableIds unchanged — no Add/Remove keys emitted.
    expect(update.input['OntapConfiguration']).not.toHaveProperty('AddRouteTableIds');
    expect(update.input['OntapConfiguration']).not.toHaveProperty('RemoveRouteTableIds');
  });

});

// Issue #1160: UpdateFileSystem keeps a field it is not sent, and cdkd sends
// no reset for any of these removals, so each one must WARN rather than be
// silently dropped — and must never issue an UpdateFileSystem carrying no
// update field. The warning says CloudFormation keeps the value too only when
// every named property is one the CFn A/B measured (CFN_KEEPS_ON_REMOVAL).
describe('FSxFileSystemProvider update removal (#1160)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  const warnings = (): string[] => childLogger.warn.mock.calls.map((c) => String(c[0]));

  it('warns and sends nothing when a nested sub-block is removed from a kept variant block', async () => {
    routeSend({
      UpdateFileSystemCommand: {},
      DescribeFileSystemsCommand: { FileSystems: [availableFs()] },
    });

    const prev = {
      ...WINDOWS_PROPS,
      WindowsConfiguration: {
        ...WINDOWS_PROPS.WindowsConfiguration,
        FsrmConfiguration: { FsrmServiceEnabled: true },
      },
    };

    const result = await newProvider().update(
      'MyFs',
      FS_ID,
      RESOURCE_TYPE,
      { ...prev, WindowsConfiguration: { ...WINDOWS_PROPS.WindowsConfiguration } },
      prev
    );

    expect(result).toEqual({ physicalId: FS_ID, wasReplaced: false });
    expect(callsOf(UpdateFileSystemCommand)).toHaveLength(0);
    expect(warnings()).toEqual([
      'MyFs (AWS::FSx::FileSystem): property WindowsConfiguration.FsrmConfiguration is no longer declared; UpdateFileSystem keeps a setting it is not sent and cdkd sends no reset, so the current AWS value stays in place. Declare the intended value explicitly to change it.',
    ]);
  });

  const fsrmPrev = {
    ...WINDOWS_PROPS,
    WindowsConfiguration: {
      ...WINDOWS_PROPS.WindowsConfiguration,
      FsrmConfiguration: { FsrmServiceEnabled: true },
    },
  };
  const fsrmDesired = { ...fsrmPrev, WindowsConfiguration: { ...WINDOWS_PROPS.WindowsConfiguration } };

  it('words the warning for a rollback revert (replayingState)', async () => {
    routeSend({ DescribeFileSystemsCommand: { FileSystems: [availableFs()] } });

    await newProvider().update('MyFs', FS_ID, RESOURCE_TYPE, fsrmDesired, fsrmPrev, {
      replayingState: true,
    });

    expect(warnings()).toEqual([
      'MyFs (AWS::FSx::FileSystem): property WindowsConfiguration.FsrmConfiguration is absent from the state being restored; UpdateFileSystem keeps a setting it is not sent, so the rollback leaves the value the failed deploy applied in place.',
    ]);
  });

  it('does not warn on drift --revert (desiredFromAwsReadback): nothing was removed from a template', async () => {
    routeSend({ DescribeFileSystemsCommand: { FileSystems: [availableFs()] } });

    await newProvider().update('MyFs', FS_ID, RESOURCE_TYPE, fsrmDesired, fsrmPrev, {
      desiredFromAwsReadback: true,
    });

    expect(callsOf(UpdateFileSystemCommand)).toHaveLength(0);
    expect(childLogger.warn).not.toHaveBeenCalled();
  });

  it('does not warn when the update itself fails (the warning follows success only)', async () => {
    routeSend({
      UpdateFileSystemCommand: new Error('ServiceUnavailable'),
      DescribeFileSystemsCommand: { FileSystems: [availableFs()] },
    });

    await expect(
      newProvider().update(
        'MyFs',
        FS_ID,
        RESOURCE_TYPE,
        {
          ...fsrmDesired,
          WindowsConfiguration: { ...fsrmDesired.WindowsConfiguration, ThroughputCapacity: 64 },
        },
        fsrmPrev
      )
    ).rejects.toThrow(ProvisioningError);
    expect(childLogger.warn).not.toHaveBeenCalled();
  });

  it('ships the kept change and warns only about the removed sub-properties (mixed)', async () => {
    routeSend({
      UpdateFileSystemCommand: {},
      DescribeFileSystemsCommand: { FileSystems: [availableFs()] },
    });

    const prev = {
      ...LUSTRE_PROPS,
      LustreConfiguration: {
        DeploymentType: 'PERSISTENT_2',
        DataCompressionType: 'LZ4',
        AutoImportPolicy: 'NEW_CHANGED',
        AutomaticBackupRetentionDays: 7,
      },
    };

    await newProvider().update(
      'MyFs',
      FS_ID,
      RESOURCE_TYPE,
      {
        ...prev,
        LustreConfiguration: { DeploymentType: 'PERSISTENT_2', AutomaticBackupRetentionDays: 3 },
      },
      prev
    );

    const [update] = callsOf(UpdateFileSystemCommand);
    expect(update.input).toEqual({
      FileSystemId: FS_ID,
      LustreConfiguration: { AutomaticBackupRetentionDays: 3 },
    });
    expect(warnings()).toHaveLength(1);
    expect(warnings()[0]).toContain(
      'properties LustreConfiguration.DataCompressionType, LustreConfiguration.AutoImportPolicy are no longer declared and keep their current AWS value, as CloudFormation leaves them;'
    );
  });

  it('does not warn for a sub-property that was never declared', async () => {
    routeSend({
      UpdateFileSystemCommand: {},
      DescribeFileSystemsCommand: { FileSystems: [availableFs()] },
    });

    await newProvider().update(
      'MyFs',
      FS_ID,
      RESOURCE_TYPE,
      { ...LUSTRE_PROPS, LustreConfiguration: { DeploymentType: 'SCRATCH_2', DataCompressionType: 'LZ4' } },
      { ...LUSTRE_PROPS }
    );

    const [update] = callsOf(UpdateFileSystemCommand);
    expect(update.input).toEqual({
      FileSystemId: FS_ID,
      LustreConfiguration: { DataCompressionType: 'LZ4' },
    });
    expect(childLogger.warn).not.toHaveBeenCalled();
  });

  it('warns per sub-property when a mutable-only variant block is removed whole', async () => {
    routeSend({
      UpdateFileSystemCommand: {},
      DescribeFileSystemsCommand: { FileSystems: [availableFs()] },
    });

    const { LustreConfiguration: _dropped, ...withoutBlock } = LUSTRE_PROPS;
    await newProvider().update('MyFs', FS_ID, RESOURCE_TYPE, withoutBlock, {
      ...withoutBlock,
      LustreConfiguration: { DataCompressionType: 'LZ4', WeeklyMaintenanceStartTime: '1:05:00' },
    });

    expect(callsOf(UpdateFileSystemCommand)).toHaveLength(0);
    expect(warnings()).toHaveLength(1);
    expect(warnings()[0]).toContain(
      'LustreConfiguration.DataCompressionType, LustreConfiguration.WeeklyMaintenanceStartTime are no longer declared and keep their current AWS value, as CloudFormation leaves them;'
    );
  });

  it('says CloudFormation keeps every measured OpenZFS sub-property removal', async () => {
    routeSend({ DescribeFileSystemsCommand: { FileSystems: [availableFs()] } });

    const prev = {
      ...OPENZFS_PROPS,
      OpenZFSConfiguration: {
        ...OPENZFS_PROPS.OpenZFSConfiguration,
        AutomaticBackupRetentionDays: 3,
        CopyTagsToBackups: true,
        CopyTagsToVolumes: true,
        DailyAutomaticBackupStartTime: '05:00',
        WeeklyMaintenanceStartTime: '1:06:00',
        DiskIopsConfiguration: { Mode: 'USER_PROVISIONED', Iops: 500 },
      },
    };
    await newProvider().update('MyFs', FS_ID, RESOURCE_TYPE, { ...OPENZFS_PROPS }, prev);

    expect(callsOf(UpdateFileSystemCommand)).toHaveLength(0);
    expect(warnings()).toEqual([
      'MyFs (AWS::FSx::FileSystem): properties OpenZFSConfiguration.AutomaticBackupRetentionDays, OpenZFSConfiguration.CopyTagsToBackups, OpenZFSConfiguration.CopyTagsToVolumes, OpenZFSConfiguration.DailyAutomaticBackupStartTime, OpenZFSConfiguration.WeeklyMaintenanceStartTime, OpenZFSConfiguration.DiskIopsConfiguration are no longer declared and keep their current AWS value, as CloudFormation leaves them; UpdateFileSystem keeps a setting it is not sent. Declare the intended value explicitly to change it.',
    ]);
  });

  it('claims nothing about CloudFormation for a measured Lustre sub-property on an unmeasured storage class', async () => {
    routeSend({ DescribeFileSystemsCommand: { FileSystems: [availableFs()] } });

    // AutomaticBackupRetentionDays was measured on PERSISTENT_2 SSD only.
    const prev = {
      ...LUSTRE_PROPS,
      StorageType: 'INTELLIGENT_TIERING',
      LustreConfiguration: {
        DeploymentType: 'PERSISTENT_2',
        AutomaticBackupRetentionDays: 7,
      },
    };
    await newProvider().update(
      'MyFs',
      FS_ID,
      RESOURCE_TYPE,
      { ...prev, LustreConfiguration: { DeploymentType: 'PERSISTENT_2' } },
      prev
    );

    expect(warnings()).toEqual([
      'MyFs (AWS::FSx::FileSystem): property LustreConfiguration.AutomaticBackupRetentionDays is no longer declared; UpdateFileSystem keeps a setting it is not sent and cdkd sends no reset, so the current AWS value stays in place. Declare the intended value explicitly to change it.',
    ]);
  });

  // The OpenZFS removals the CFn A/B on issue #1160 (2026-10-24) measured on
  // ONE shape each: ThroughputCapacity on MULTI_AZ_1 SSD and INTELLIGENT_TIERING,
  // ReadCacheConfiguration on MULTI_AZ_1 INTELLIGENT_TIERING, and
  // EndpointIpv6AddressRange on MULTI_AZ_1 SSD in the same update as a
  // NetworkType removal. Every other shape keeps the line claiming nothing.
  const keepsLine = (names: string): string =>
    names.includes(', ')
      ? `MyFs (AWS::FSx::FileSystem): properties ${names} are no longer declared and keep their current AWS value, as CloudFormation leaves them; UpdateFileSystem keeps a setting it is not sent. Declare the intended value explicitly to change it.`
      : `MyFs (AWS::FSx::FileSystem): property ${names} is no longer declared and keeps its current AWS value, as CloudFormation leaves it; UpdateFileSystem keeps a setting it is not sent. Declare the intended value explicitly to change it.`;
  const neutralLine = (names: string): string =>
    names.includes(', ')
      ? `MyFs (AWS::FSx::FileSystem): properties ${names} are no longer declared; UpdateFileSystem keeps a setting it is not sent and cdkd sends no reset, so the current AWS value stays in place. Declare the intended value explicitly to change it.`
      : `MyFs (AWS::FSx::FileSystem): property ${names} is no longer declared; UpdateFileSystem keeps a setting it is not sent and cdkd sends no reset, so the current AWS value stays in place. Declare the intended value explicitly to change it.`;
  const openZfs = (
    deploymentType: string,
    top: Record<string, unknown>,
    sub: Record<string, unknown>
  ): Record<string, unknown> => ({
    ...OPENZFS_PROPS,
    ...top,
    OpenZFSConfiguration: { DeploymentType: deploymentType, ThroughputCapacity: 160, ...sub },
  });
  const IPV6_RANGE = 'fd00:ec2::/118';
  const READ_CACHE = { SizingMode: 'USER_PROVISIONED', SizeGiB: 128 };

  for (const [title, prev, desired, expected] of [
    [
      'ThroughputCapacity on MULTI_AZ_1 SSD',
      openZfs('MULTI_AZ_1', { StorageType: 'SSD' }, {}),
      openZfs('MULTI_AZ_1', { StorageType: 'SSD' }, { ThroughputCapacity: undefined }),
      keepsLine('OpenZFSConfiguration.ThroughputCapacity'),
    ],
    [
      'ThroughputCapacity on MULTI_AZ_1 INTELLIGENT_TIERING',
      openZfs('MULTI_AZ_1', { StorageType: 'INTELLIGENT_TIERING' }, {}),
      openZfs('MULTI_AZ_1', { StorageType: 'INTELLIGENT_TIERING' }, { ThroughputCapacity: undefined }),
      keepsLine('OpenZFSConfiguration.ThroughputCapacity'),
    ],
    [
      'ThroughputCapacity on MULTI_AZ_1 with StorageType undeclared',
      openZfs('MULTI_AZ_1', {}, {}),
      openZfs('MULTI_AZ_1', {}, { ThroughputCapacity: undefined }),
      keepsLine('OpenZFSConfiguration.ThroughputCapacity'),
    ],
    [
      'ThroughputCapacity on SINGLE_AZ_1 (unmeasured)',
      openZfs('SINGLE_AZ_1', { StorageType: 'SSD' }, {}),
      openZfs('SINGLE_AZ_1', { StorageType: 'SSD' }, { ThroughputCapacity: undefined }),
      neutralLine('OpenZFSConfiguration.ThroughputCapacity'),
    ],
    [
      'ThroughputCapacity on SINGLE_AZ_HA_2 (unmeasured)',
      openZfs('SINGLE_AZ_HA_2', {}, {}),
      openZfs('SINGLE_AZ_HA_2', {}, { ThroughputCapacity: undefined }),
      neutralLine('OpenZFSConfiguration.ThroughputCapacity'),
    ],
    [
      'ThroughputCapacity on MULTI_AZ_1 while StorageType changes in the same deploy (unmeasured)',
      openZfs('MULTI_AZ_1', { StorageType: 'SSD' }, {}),
      openZfs('MULTI_AZ_1', { StorageType: 'INTELLIGENT_TIERING' }, { ThroughputCapacity: undefined }),
      neutralLine('OpenZFSConfiguration.ThroughputCapacity'),
    ],
    [
      'ReadCacheConfiguration on MULTI_AZ_1 INTELLIGENT_TIERING',
      openZfs('MULTI_AZ_1', { StorageType: 'INTELLIGENT_TIERING' }, { ReadCacheConfiguration: READ_CACHE }),
      openZfs('MULTI_AZ_1', { StorageType: 'INTELLIGENT_TIERING' }, {}),
      keepsLine('OpenZFSConfiguration.ReadCacheConfiguration'),
    ],
    [
      'ReadCacheConfiguration on SINGLE_AZ_2 INTELLIGENT_TIERING (unmeasured)',
      openZfs('SINGLE_AZ_2', { StorageType: 'INTELLIGENT_TIERING' }, { ReadCacheConfiguration: READ_CACHE }),
      openZfs('SINGLE_AZ_2', { StorageType: 'INTELLIGENT_TIERING' }, {}),
      neutralLine('OpenZFSConfiguration.ReadCacheConfiguration'),
    ],
    [
      'ReadCacheConfiguration on MULTI_AZ_1 with StorageType undeclared (unmeasured)',
      openZfs('MULTI_AZ_1', {}, { ReadCacheConfiguration: READ_CACHE }),
      openZfs('MULTI_AZ_1', {}, {}),
      neutralLine('OpenZFSConfiguration.ReadCacheConfiguration'),
    ],
    [
      'ReadCacheConfiguration on MULTI_AZ_1 while StorageType leaves INTELLIGENT_TIERING (unmeasured)',
      openZfs('MULTI_AZ_1', { StorageType: 'INTELLIGENT_TIERING' }, { ReadCacheConfiguration: READ_CACHE }),
      openZfs('MULTI_AZ_1', { StorageType: 'SSD' }, {}),
      neutralLine('OpenZFSConfiguration.ReadCacheConfiguration'),
    ],
    [
      'ThroughputCapacity and ReadCacheConfiguration together on MULTI_AZ_1 INTELLIGENT_TIERING (unmeasured: each was removed alone)',
      openZfs('MULTI_AZ_1', { StorageType: 'INTELLIGENT_TIERING' }, { ReadCacheConfiguration: READ_CACHE }),
      openZfs('MULTI_AZ_1', { StorageType: 'INTELLIGENT_TIERING' }, { ThroughputCapacity: undefined }),
      neutralLine('OpenZFSConfiguration.ThroughputCapacity, OpenZFSConfiguration.ReadCacheConfiguration'),
    ],
    [
      'ThroughputCapacity beside a measured WeeklyMaintenanceStartTime removal on MULTI_AZ_1 SSD (unmeasured: removed alone)',
      openZfs('MULTI_AZ_1', { StorageType: 'SSD' }, { WeeklyMaintenanceStartTime: '1:05:00' }),
      openZfs('MULTI_AZ_1', { StorageType: 'SSD' }, { ThroughputCapacity: undefined }),
      neutralLine(
        'OpenZFSConfiguration.ThroughputCapacity, OpenZFSConfiguration.WeeklyMaintenanceStartTime'
      ),
    ],
    [
      'ThroughputCapacity on MULTI_AZ_1 SSD while NetworkType stays DUAL (unmeasured: CloudFormation refused every such update)',
      openZfs('MULTI_AZ_1', { StorageType: 'SSD', NetworkType: 'DUAL' }, {}),
      openZfs('MULTI_AZ_1', { StorageType: 'SSD', NetworkType: 'DUAL' }, { ThroughputCapacity: undefined }),
      neutralLine('OpenZFSConfiguration.ThroughputCapacity'),
    ],
    [
      'ReadCacheConfiguration on MULTI_AZ_1 INTELLIGENT_TIERING while NetworkType stays DUAL (unmeasured)',
      openZfs(
        'MULTI_AZ_1',
        { StorageType: 'INTELLIGENT_TIERING', NetworkType: 'DUAL' },
        { ReadCacheConfiguration: READ_CACHE }
      ),
      openZfs('MULTI_AZ_1', { StorageType: 'INTELLIGENT_TIERING', NetworkType: 'DUAL' }, {}),
      neutralLine('OpenZFSConfiguration.ReadCacheConfiguration'),
    ],
    [
      'NetworkType alone on MULTI_AZ_1 SSD with EndpointIpv6AddressRange kept (CloudFormation refused it)',
      openZfs('MULTI_AZ_1', { StorageType: 'SSD', NetworkType: 'DUAL' }, { EndpointIpv6AddressRange: IPV6_RANGE }),
      openZfs('MULTI_AZ_1', { StorageType: 'SSD' }, { EndpointIpv6AddressRange: IPV6_RANGE }),
      neutralLine('NetworkType'),
    ],
    [
      'NetworkType alone on MULTI_AZ_1 SSD with no EndpointIpv6AddressRange',
      openZfs('MULTI_AZ_1', { StorageType: 'SSD', NetworkType: 'DUAL' }, {}),
      openZfs('MULTI_AZ_1', { StorageType: 'SSD' }, {}),
      keepsLine('NetworkType'),
    ],
    [
      'EndpointIpv6AddressRange with NetworkType on MULTI_AZ_1 SSD',
      openZfs('MULTI_AZ_1', { StorageType: 'SSD', NetworkType: 'DUAL' }, { EndpointIpv6AddressRange: IPV6_RANGE }),
      openZfs('MULTI_AZ_1', { StorageType: 'SSD' }, {}),
      keepsLine('NetworkType, OpenZFSConfiguration.EndpointIpv6AddressRange'),
    ],
    [
      'EndpointIpv6AddressRange with NetworkType and StorageType on MULTI_AZ_1 SSD (unmeasured)',
      openZfs('MULTI_AZ_1', { StorageType: 'SSD', NetworkType: 'DUAL' }, { EndpointIpv6AddressRange: IPV6_RANGE }),
      openZfs('MULTI_AZ_1', {}, {}),
      neutralLine('StorageType, NetworkType, OpenZFSConfiguration.EndpointIpv6AddressRange'),
    ],
    [
      'EndpointIpv6AddressRange alone, NetworkType still declared (unmeasured: CloudFormation refused that update)',
      openZfs('MULTI_AZ_1', { StorageType: 'SSD', NetworkType: 'DUAL' }, { EndpointIpv6AddressRange: IPV6_RANGE }),
      openZfs('MULTI_AZ_1', { StorageType: 'SSD', NetworkType: 'DUAL' }, {}),
      neutralLine('OpenZFSConfiguration.EndpointIpv6AddressRange'),
    ],
    [
      'EndpointIpv6AddressRange with NetworkType on MULTI_AZ_1 INTELLIGENT_TIERING (unmeasured)',
      openZfs(
        'MULTI_AZ_1',
        { StorageType: 'INTELLIGENT_TIERING', NetworkType: 'DUAL' },
        { EndpointIpv6AddressRange: IPV6_RANGE }
      ),
      openZfs('MULTI_AZ_1', { StorageType: 'INTELLIGENT_TIERING' }, {}),
      neutralLine('NetworkType, OpenZFSConfiguration.EndpointIpv6AddressRange'),
    ],
    [
      'a shape-measured removal beside one unmeasured on INTELLIGENT_TIERING',
      openZfs(
        'MULTI_AZ_1',
        { StorageType: 'INTELLIGENT_TIERING' },
        { WeeklyMaintenanceStartTime: '1:05:00' }
      ),
      openZfs('MULTI_AZ_1', { StorageType: 'INTELLIGENT_TIERING' }, { ThroughputCapacity: undefined }),
      neutralLine(
        'OpenZFSConfiguration.ThroughputCapacity, OpenZFSConfiguration.WeeklyMaintenanceStartTime'
      ),
    ],
  ] as const) {
    it(`sends nothing for the removal and words it by its measured shape: ${title}`, async () => {
      routeSend({
        UpdateFileSystemCommand: {},
        DescribeFileSystemsCommand: { FileSystems: [availableFs()] },
      });
      // A key spelled `undefined` in a fixture is a removal: drop it.
      const desiredClean = JSON.parse(JSON.stringify(desired)) as Record<string, unknown>;
      // A removed StorageType is left in place, so only a declared new value is sent.
      const migratesStorageType =
        desiredClean['StorageType'] !== undefined &&
        prev['StorageType'] !== desiredClean['StorageType'];

      const result = await newProvider().update('MyFs', FS_ID, RESOURCE_TYPE, desiredClean, prev);

      expect(result.wasReplaced).toBe(false);
      // Only a StorageType migration has anything to send, and never a
      // variant block: the removed sub-property is not sent.
      expect(callsOf(UpdateFileSystemCommand).map((call) => call.input)).toEqual(
        migratesStorageType
          ? [{ FileSystemId: FS_ID, StorageType: desiredClean['StorageType'] }]
          : []
      );
      expect(warnings()).toEqual([expected]);
    });
  }

  // The Lustre removals the CFn A/B on issue #1160 (2026-10-25) measured:
  // DailyAutomaticBackupStartTime, AutomaticBackupRetentionDays,
  // PerUnitStorageThroughput and MetadataConfiguration on PERSISTENT_2 SSD,
  // each alone and all four together, and the first three on PERSISTENT_1 HDD
  // (the claim covers SSD / HDD, never INTELLIGENT_TIERING);
  // DataReadCacheConfiguration and ThroughputCapacity on PERSISTENT_2
  // INTELLIGENT_TIERING, each the update's only removal, that shape only.
  const lustre = (
    deploymentType: string | undefined,
    top: Record<string, unknown>,
    sub: Record<string, unknown>
  ): Record<string, unknown> => ({
    ...LUSTRE_PROPS,
    ...top,
    LustreConfiguration: {
      ...(deploymentType !== undefined && { DeploymentType: deploymentType }),
      ...sub,
    },
  });
  const LUSTRE_SSD_SET = {
    DailyAutomaticBackupStartTime: '05:00',
    AutomaticBackupRetentionDays: 3,
    PerUnitStorageThroughput: 125,
    MetadataConfiguration: { Mode: 'USER_PROVISIONED', Iops: 3000 },
  };
  const LUSTRE_IT_SET = {
    ThroughputCapacity: 4000,
    DataReadCacheConfiguration: { SizingMode: 'USER_PROVISIONED', SizeGiB: 32 },
    MetadataConfiguration: { Mode: 'USER_PROVISIONED', Iops: 6000 },
  };
  const SSD = { StorageType: 'SSD' };
  const IT = { StorageType: 'INTELLIGENT_TIERING' };

  for (const [title, prev, desired, expected] of [
    ...(Object.keys(LUSTRE_SSD_SET) as (keyof typeof LUSTRE_SSD_SET)[]).map(
      (key) =>
        [
          `${key} on PERSISTENT_2 SSD`,
          lustre('PERSISTENT_2', SSD, LUSTRE_SSD_SET),
          lustre('PERSISTENT_2', SSD, { ...LUSTRE_SSD_SET, [key]: undefined }),
          keepsLine(`LustreConfiguration.${key}`),
        ] as const
    ),
    [
      'all four PERSISTENT_2 SSD removals in one deploy',
      lustre('PERSISTENT_2', SSD, LUSTRE_SSD_SET),
      lustre('PERSISTENT_2', SSD, {}),
      keepsLine(
        'LustreConfiguration.DailyAutomaticBackupStartTime, LustreConfiguration.AutomaticBackupRetentionDays, LustreConfiguration.PerUnitStorageThroughput, LustreConfiguration.MetadataConfiguration'
      ),
    ],
    [
      'PerUnitStorageThroughput on PERSISTENT_1 HDD',
      lustre('PERSISTENT_1', { StorageType: 'HDD' }, { PerUnitStorageThroughput: 12 }),
      lustre('PERSISTENT_1', { StorageType: 'HDD' }, {}),
      keepsLine('LustreConfiguration.PerUnitStorageThroughput'),
    ],
    [
      'DataReadCacheConfiguration on PERSISTENT_2 INTELLIGENT_TIERING',
      lustre('PERSISTENT_2', IT, LUSTRE_IT_SET),
      lustre('PERSISTENT_2', IT, { ...LUSTRE_IT_SET, DataReadCacheConfiguration: undefined }),
      keepsLine('LustreConfiguration.DataReadCacheConfiguration'),
    ],
    [
      'ThroughputCapacity on PERSISTENT_2 INTELLIGENT_TIERING',
      lustre('PERSISTENT_2', IT, LUSTRE_IT_SET),
      lustre('PERSISTENT_2', IT, { ...LUSTRE_IT_SET, ThroughputCapacity: undefined }),
      keepsLine('LustreConfiguration.ThroughputCapacity'),
    ],
    [
      'DataReadCacheConfiguration and ThroughputCapacity together (unmeasured: each was removed alone)',
      lustre('PERSISTENT_2', IT, LUSTRE_IT_SET),
      lustre('PERSISTENT_2', IT, { MetadataConfiguration: LUSTRE_IT_SET.MetadataConfiguration }),
      neutralLine(
        'LustreConfiguration.ThroughputCapacity, LustreConfiguration.DataReadCacheConfiguration'
      ),
    ],
    [
      'ThroughputCapacity on PERSISTENT_2 SSD (unmeasured)',
      lustre('PERSISTENT_2', SSD, { ThroughputCapacity: 4000 }),
      lustre('PERSISTENT_2', SSD, {}),
      neutralLine('LustreConfiguration.ThroughputCapacity'),
    ],
    [
      'DataReadCacheConfiguration while StorageType leaves INTELLIGENT_TIERING (unmeasured)',
      lustre('PERSISTENT_2', IT, LUSTRE_IT_SET),
      lustre('PERSISTENT_2', SSD, { ...LUSTRE_IT_SET, DataReadCacheConfiguration: undefined }),
      neutralLine('LustreConfiguration.DataReadCacheConfiguration'),
    ],
    [
      'ThroughputCapacity on INTELLIGENT_TIERING with no PERSISTENT_2 declared (unmeasured)',
      lustre(undefined, IT, { ThroughputCapacity: 4000 }),
      lustre(undefined, IT, {}),
      neutralLine('LustreConfiguration.ThroughputCapacity'),
    ],
    [
      'MetadataConfiguration on PERSISTENT_2 INTELLIGENT_TIERING (unmeasured)',
      lustre('PERSISTENT_2', IT, LUSTRE_IT_SET),
      lustre('PERSISTENT_2', IT, { ...LUSTRE_IT_SET, MetadataConfiguration: undefined }),
      neutralLine('LustreConfiguration.MetadataConfiguration'),
    ],
  ] as const) {
    it(`sends nothing for the Lustre removal and words it by its measured shape: ${title}`, async () => {
      routeSend({
        UpdateFileSystemCommand: {},
        DescribeFileSystemsCommand: { FileSystems: [availableFs()] },
      });
      // A key spelled `undefined` in a fixture is a removal: drop it.
      const desiredClean = JSON.parse(JSON.stringify(desired)) as Record<string, unknown>;
      const migratesStorageType = prev['StorageType'] !== desiredClean['StorageType'];

      const result = await newProvider().update('MyFs', FS_ID, RESOURCE_TYPE, desiredClean, prev);

      expect(result.wasReplaced).toBe(false);
      expect(callsOf(UpdateFileSystemCommand).map((call) => call.input)).toEqual(
        migratesStorageType
          ? [{ FileSystemId: FS_ID, StorageType: desiredClean['StorageType'] }]
          : []
      );
      expect(warnings()).toEqual([expected]);
    });
  }

  it('still claims nothing about CloudFormation for a rollback revert of a shape-measured removal', async () => {
    routeSend({ DescribeFileSystemsCommand: { FileSystems: [availableFs()] } });
    const prev = openZfs('MULTI_AZ_1', { StorageType: 'SSD' }, {});
    const { ThroughputCapacity: _tc, ...rest } = prev['OpenZFSConfiguration'] as Record<
      string,
      unknown
    >;

    await newProvider().update(
      'MyFs',
      FS_ID,
      RESOURCE_TYPE,
      { ...prev, OpenZFSConfiguration: rest },
      prev,
      { replayingState: true }
    );

    expect(warnings()).toEqual([
      'MyFs (AWS::FSx::FileSystem): property OpenZFSConfiguration.ThroughputCapacity is absent from the state being restored; UpdateFileSystem keeps a setting it is not sent, so the rollback leaves the value the failed deploy applied in place.',
    ]);
  });

  it('expresses an explicit empty RouteTableIds as a RemoveRouteTableIds delta (no warning)', async () => {
    routeSend({
      UpdateFileSystemCommand: {},
      DescribeFileSystemsCommand: { FileSystems: [availableFs()] },
    });

    await newProvider().update(
      'MyFs',
      FS_ID,
      RESOURCE_TYPE,
      { ...ONTAP_PROPS, OntapConfiguration: { ...ONTAP_PROPS.OntapConfiguration, RouteTableIds: [] } },
      { ...ONTAP_PROPS }
    );

    const [update] = callsOf(UpdateFileSystemCommand);
    expect(update.input).toEqual({
      FileSystemId: FS_ID,
      OntapConfiguration: { RemoveRouteTableIds: ['rtb-aaa', 'rtb-bbb'] },
    });
    expect(childLogger.warn).not.toHaveBeenCalled();
  });

  for (const [type, key] of [['ONTAP', 'OntapConfiguration'], ['OPENZFS', 'OpenZFSConfiguration']] as const) {
    const properties = (ids?: string[]) => ({
      FileSystemType: type,
      [key]: { DeploymentType: 'MULTI_AZ_1', ...(ids && { RouteTableIds: ids }) },
    });
    it.each(['rtb-a', [null], ['']].map(value => ({ value })))(
      `never interprets malformed ${type} routes as a removal: $value`, async ({ value }) => {
        const next = { ...properties(), [key]: { DeploymentType: 'MULTI_AZ_1', RouteTableIds: value } };
        await expect(newProvider().update('MyFs', FS_ID, RESOURCE_TYPE, next, properties(['rtb-a']))).rejects.toThrow(/RouteTableIds/);
        expect(mockSend).not.toHaveBeenCalled();
      });
    it(`keeps ${type} routes on omission without any SDK call`, async () => {
      await newProvider().update('MyFs', FS_ID, RESOURCE_TYPE, properties(), properties(['rtb-a']));
      expect(mockSend).not.toHaveBeenCalled();
      expect(warnings()).toEqual([expect.stringContaining(`${key}.RouteTableIds`)]);
      expect(warnings()[0]).toContain('as CloudFormation leaves it');
    });

    it.each([
      { next: ['rtb-a'], delta: undefined },
      { next: [], delta: { RemoveRouteTableIds: ['rtb-a'] } },
      { next: ['rtb-b'], delta: { AddRouteTableIds: ['rtb-b'], RemoveRouteTableIds: ['rtb-a'] } },
    ])(`reconciles ${type} routes declared again after omission: $next`, async ({ next, delta }) => {
      routeSend({ UpdateFileSystemCommand: {}, DescribeFileSystemsCommand: { FileSystems: [availableFs()] } });
      await newProvider().update('MyFs', FS_ID, RESOURCE_TYPE, properties(next), properties(), {
        currentRecordObservedProperties: properties(['rtb-a']),
      });
      expect(callsOf(UpdateFileSystemCommand).map(c => c.input[key])).toEqual(delta ? [delta] : []);
      expect(childLogger.warn).not.toHaveBeenCalled();
    });

    it(`undoes omission of an empty ${type} list without a read, write or warning`, async () => {
      for (const currentRecordObservedProperties of [undefined, properties(['rtb-b'])]) {
        await newProvider().update('MyFs', FS_ID, RESOURCE_TYPE, properties([]), properties(), {
          replayingState: true, currentRecordObservedProperties,
        });
      }
      expect(mockSend).not.toHaveBeenCalled();
      expect(childLogger.warn).not.toHaveBeenCalled();
    });

    it(`restores the recorded ${type} routes when rolling back a re-declaration`, async () => {
      routeSend({ UpdateFileSystemCommand: {}, DescribeFileSystemsCommand: { FileSystems: [availableFs()] } });
      await newProvider().update('MyFs', FS_ID, RESOURCE_TYPE, properties(), properties(['rtb-b']), {
        replayingState: true, restoredObservedProperties: properties(['rtb-a']),
      });
      expect(callsOf(UpdateFileSystemCommand)[0].input[key]).toEqual({
        AddRouteTableIds: ['rtb-a'], RemoveRouteTableIds: ['rtb-b'],
      });
    });

    it.each([['***'], ['rtb-a', '{{resolve:ssm:name}}'], [null], 'rtb-a'].map(value => ({ value })))(
      `does not remove ${type} routes inferred from unusable evidence %j`, async ({value}) => {
        routeSend({ UpdateFileSystemCommand: {}, DescribeFileSystemsCommand: { FileSystems: [availableFs()] } });
        await newProvider().update('MyFs', FS_ID, RESOURCE_TYPE, properties(['rtb-b']), properties(), {
          currentRecordObservedProperties: { [key]: { RouteTableIds: value } },
        });
        expect(callsOf(UpdateFileSystemCommand)[0].input[key]).toEqual({ AddRouteTableIds: ['rtb-b'] });
        expect(warnings()).toEqual([expect.stringContaining('previous RouteTableIds are unknown')]);
      });
    it('uses only trustworthy ' + type + ' IDs from a recorded route list',async()=>{
      for (const reading of [undefined,properties(['rtb-a'])]) {
        mockSend.mockClear();
        routeSend({ UpdateFileSystemCommand: {}, DescribeFileSystemsCommand: { FileSystems: [availableFs()] } });
        await newProvider().update('MyFs', FS_ID, RESOURCE_TYPE, properties([]),properties(['{{resolve:ssm:name}}']),{currentRecordObservedProperties:reading});
        expect(callsOf(UpdateFileSystemCommand).map(cmd=>cmd.input[key])).toEqual(reading ? [{RemoveRouteTableIds:['rtb-a']}] : []);
      }
      expect(warnings()).toEqual([expect.stringContaining('previous RouteTableIds are unknown')]);
    });
  }

  // [base, key, value, CloudFormation measured to keep it for this
  // FileSystemType] — the CFn A/B on issue #1160 measured Lustre and OpenZFS
  // only, and NetworkType on OpenZFS only.
  for (const [base, key, value, measured] of [
    [LUSTRE_PROPS, 'StorageCapacity', 2400, true],
    [LUSTRE_PROPS, 'StorageType', 'HDD', true],
    [LUSTRE_PROPS, 'FileSystemTypeVersion', '2.15', true],
    [LUSTRE_PROPS, 'NetworkType', 'DUAL', false],
    [OPENZFS_PROPS, 'StorageCapacity', 128, true],
    [OPENZFS_PROPS, 'StorageType', 'SSD', true],
    [OPENZFS_PROPS, 'NetworkType', 'DUAL', true],
    [WINDOWS_PROPS, 'StorageCapacity', 64, false],
    [WINDOWS_PROPS, 'StorageType', 'HDD', false],
    [ONTAP_PROPS, 'NetworkType', 'DUAL', false],
  ] as const) {
    it(`issues no UpdateFileSystem when top-level ${key} is the only removal (${base.FileSystemType})`, async () => {
      routeSend({
        UpdateFileSystemCommand: {},
        DescribeFileSystemsCommand: { FileSystems: [availableFs()] },
      });

      const prev = { ...base, [key]: value } as Record<string, unknown>;
      const { [key]: _removed, ...desired } = prev;
      const result = await newProvider().update('MyFs', FS_ID, RESOURCE_TYPE, desired, prev);

      expect(result).toEqual({ physicalId: FS_ID, wasReplaced: false });
      expect(callsOf(UpdateFileSystemCommand)).toHaveLength(0);
      // Named by the provider's own line, which claims no CloudFormation reset;
      // it says CloudFormation keeps the value only where that is measured.
      expect(warnings()).toEqual([
        measured
          ? `MyFs (AWS::FSx::FileSystem): property ${key} is no longer declared and keeps its current AWS value, as CloudFormation leaves it; UpdateFileSystem keeps a setting it is not sent. Declare the intended value explicitly to change it.`
          : `MyFs (AWS::FSx::FileSystem): property ${key} is no longer declared; UpdateFileSystem keeps a setting it is not sent and cdkd sends no reset, so the current AWS value stays in place. Declare the intended value explicitly to change it.`,
      ]);
    });
  }

  // INTELLIGENT_TIERING is a storage class no CFn A/B measured, so neither a
  // removed StorageType of that value nor a removal on such a file system gets
  // the "as CloudFormation leaves it" claim.
  for (const [base, removedKey, extra] of [
    [OPENZFS_PROPS, 'StorageType', {}],
    [LUSTRE_PROPS, 'StorageCapacity', { StorageType: 'INTELLIGENT_TIERING' }],
  ] as const) {
    it(`claims nothing about CloudFormation for an INTELLIGENT_TIERING ${base.FileSystemType} file system (${removedKey} removed)`, async () => {
      routeSend({ DescribeFileSystemsCommand: { FileSystems: [availableFs()] } });
      const prev = {
        ...base,
        ...extra,
        ...(removedKey === 'StorageType' && { StorageType: 'INTELLIGENT_TIERING' }),
      } as Record<string, unknown>;
      const { [removedKey]: _removed, ...desired } = prev;

      await newProvider().update('MyFs', FS_ID, RESOURCE_TYPE, desired, prev);

      expect(callsOf(UpdateFileSystemCommand)).toHaveLength(0);
      expect(warnings()).toEqual([
        `MyFs (AWS::FSx::FileSystem): property ${removedKey} is no longer declared; UpdateFileSystem keeps a setting it is not sent and cdkd sends no reset, so the current AWS value stays in place. Declare the intended value explicitly to change it.`,
      ]);
    });
  }

  it('claims nothing about CloudFormation when the same deploy migrates StorageType to INTELLIGENT_TIERING', async () => {
    routeSend({
      UpdateFileSystemCommand: {},
      DescribeFileSystemsCommand: { FileSystems: [availableFs()] },
    });
    const prev = { ...OPENZFS_PROPS, StorageType: 'SSD', NetworkType: 'DUAL' };
    const { NetworkType: _nt, ...rest } = prev;
    const desired = { ...rest, StorageType: 'INTELLIGENT_TIERING' };

    await newProvider().update('MyFs', FS_ID, RESOURCE_TYPE, desired, prev);

    expect(warnings()).toEqual([
      'MyFs (AWS::FSx::FileSystem): property NetworkType is no longer declared; UpdateFileSystem keeps a setting it is not sent and cdkd sends no reset, so the current AWS value stays in place. Declare the intended value explicitly to change it.',
    ]);
  });

  it('claims nothing about CloudFormation for a FileSystemType naming an Object prototype key', async () => {
    routeSend({ DescribeFileSystemsCommand: { FileSystems: [availableFs()] } });
    const prev = { ...LUSTRE_PROPS, FileSystemType: 'constructor', StorageType: 'HDD' };
    const { StorageType: _st, ...desired } = prev;

    await newProvider().update('MyFs', FS_ID, RESOURCE_TYPE, desired, prev);

    expect(warnings()).toEqual([
      'MyFs (AWS::FSx::FileSystem): property StorageType is no longer declared; UpdateFileSystem keeps a setting it is not sent and cdkd sends no reset, so the current AWS value stays in place. Declare the intended value explicitly to change it.',
    ]);
  });

  it('names top-level and sub-property removals in ONE warning', async () => {
    routeSend({ DescribeFileSystemsCommand: { FileSystems: [availableFs()] } });

    const prev = {
      ...LUSTRE_PROPS,
      StorageType: 'HDD',
      LustreConfiguration: { DeploymentType: 'SCRATCH_2', DataCompressionType: 'LZ4' },
    };
    const { StorageType: _st, ...desired } = {
      ...prev,
      LustreConfiguration: { DeploymentType: 'SCRATCH_2' },
    };
    await newProvider().update('MyFs', FS_ID, RESOURCE_TYPE, desired, prev);

    expect(callsOf(UpdateFileSystemCommand)).toHaveLength(0);
    expect(warnings()).toHaveLength(1);
    expect(warnings()[0]).toContain(
      'properties StorageType, LustreConfiguration.DataCompressionType are no longer declared and keep their current AWS value, as CloudFormation leaves them; UpdateFileSystem keeps a setting it is not sent. Declare the intended value explicitly to change it.'
    );
  });

  it('claims nothing about CloudFormation when a measured top-level removal shares the line with an unmeasured one', async () => {
    routeSend({ DescribeFileSystemsCommand: { FileSystems: [availableFs()] } });

    // OpenZFS ThroughputCapacity is unmeasured on SINGLE_AZ_1.
    const { ThroughputCapacity: _tc, ...zfsWithoutThroughput } = OPENZFS_PROPS.OpenZFSConfiguration;
    const prev = { ...OPENZFS_PROPS, StorageType: 'SSD' };
    const { StorageType: _st, ...desired } = {
      ...prev,
      OpenZFSConfiguration: zfsWithoutThroughput,
    };
    await newProvider().update('MyFs', FS_ID, RESOURCE_TYPE, desired, prev);

    expect(callsOf(UpdateFileSystemCommand)).toHaveLength(0);
    expect(warnings()).toEqual([
      'MyFs (AWS::FSx::FileSystem): properties StorageType, OpenZFSConfiguration.ThroughputCapacity are no longer declared; UpdateFileSystem keeps a setting it is not sent and cdkd sends no reset, so the current AWS value stays in place. Declare the intended value explicitly to change it.',
    ]);
  });

  it('words a top-level removal for a rollback revert, and is silent on drift --revert', async () => {
    routeSend({ DescribeFileSystemsCommand: { FileSystems: [availableFs()] } });
    const prev = { ...LUSTRE_PROPS, StorageType: 'HDD' };
    const { StorageType: _st, ...desired } = prev;

    await newProvider().update('MyFs', FS_ID, RESOURCE_TYPE, desired, prev, {
      replayingState: true,
    });
    expect(warnings()).toEqual([
      'MyFs (AWS::FSx::FileSystem): property StorageType is absent from the state being restored; UpdateFileSystem keeps a setting it is not sent, so the rollback leaves the value the failed deploy applied in place.',
    ]);

    childLogger.warn.mockClear();
    await newProvider().update('MyFs', FS_ID, RESOURCE_TYPE, desired, prev, {
      desiredFromAwsReadback: true,
    });
    expect(childLogger.warn).not.toHaveBeenCalled();
  });

  it('still refuses removing an IMMUTABLE sub-property from a kept block (no call, no warning)', async () => {
    routeSend({
      UpdateFileSystemCommand: {},
      DescribeFileSystemsCommand: { FileSystems: [availableFs()] },
    });

    const prev = {
      ...LUSTRE_PROPS,
      LustreConfiguration: { DeploymentType: 'SCRATCH_2', DataCompressionType: 'LZ4' },
    };
    await expect(
      newProvider().update(
        'MyFs',
        FS_ID,
        RESOURCE_TYPE,
        { ...prev, LustreConfiguration: { DataCompressionType: 'LZ4' } },
        prev
      )
    ).rejects.toThrow(/LustreConfiguration\.DeploymentType is immutable/);
    expect(callsOf(UpdateFileSystemCommand)).toHaveLength(0);
    expect(childLogger.warn).not.toHaveBeenCalled();
  });

  it('ships a real change alongside a removed top-level property, omitting the removed one', async () => {
    routeSend({
      UpdateFileSystemCommand: {},
      DescribeFileSystemsCommand: { FileSystems: [availableFs()] },
    });

    await newProvider().update(
      'MyFs',
      FS_ID,
      RESOURCE_TYPE,
      { ...LUSTRE_PROPS, StorageCapacity: 2400 },
      { ...LUSTRE_PROPS, NetworkType: 'DUAL' }
    );

    const [update] = callsOf(UpdateFileSystemCommand);
    expect(update.input).toEqual({ FileSystemId: FS_ID, StorageCapacity: 2400 });
  });

  it('untags every key when Tags is removed whole (a handled removal)', async () => {
    routeSend({
      DescribeFileSystemsCommand: { FileSystems: [availableFs()] },
      UntagResourceCommand: {},
    });

    const { Tags: _tags, ...withoutTags } = LUSTRE_PROPS;
    await newProvider().update('MyFs', FS_ID, RESOURCE_TYPE, withoutTags, { ...LUSTRE_PROPS });

    expect(callsOf(UpdateFileSystemCommand)).toHaveLength(0);
    const [untag] = callsOf(UntagResourceCommand);
    expect(untag.input).toEqual({ ResourceARN: FS_ARN, TagKeys: ['env'] });
  });

  it('declares every handled property removal-handled, so the shared caller warns about none', () => {
    const provider = newProvider();
    const previous = {
      ...LUSTRE_PROPS,
      StorageType: 'SSD',
      FileSystemTypeVersion: '2.15',
      NetworkType: 'DUAL',
    };
    const desired = { FileSystemType: 'LUSTRE', SubnetIds: ['subnet-111'] };

    const prep = prepareRemovalForUpdate(provider, RESOURCE_TYPE, desired, previous);

    expect(prep.injected).toEqual([]);
    // Covers the four left-in-place props too: update() names them itself,
    // so the shared line (which claims a CloudFormation reset) never fires.
    expect(prep.unhandled).toEqual([]);
    expect([...provider.removalHandledInUpdate.get(RESOURCE_TYPE)!].sort()).toEqual(
      [...provider.handledProperties.get(RESOURCE_TYPE)!].sort()
    );
  });
});

describe('FSxFileSystemProvider import', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('verifies a knownPhysicalId via DescribeFileSystems', async () => {
    routeSend({ DescribeFileSystemsCommand: { FileSystems: [availableFs()] } });

    const result = await newProvider().import({
      logicalId: 'MyFs',
      resourceType: RESOURCE_TYPE,
      stackName: 'Stack',
      region: 'us-east-1',
      properties: {},
      knownPhysicalId: FS_ID,
    });

    expect(result?.physicalId).toBe(FS_ID);
    expect(result?.attributes).toMatchObject({ ResourceARN: FS_ARN });
  });

  it('returns null for a knownPhysicalId that does not exist', async () => {
    routeSend({ DescribeFileSystemsCommand: notFound() });

    await expect(
      newProvider().import({
        logicalId: 'MyFs',
        resourceType: RESOURCE_TYPE,
        stackName: 'Stack',
        region: 'us-east-1',
        properties: {},
        knownPhysicalId: FS_ID,
      })
    ).resolves.toBeNull();
  });

  // The `aws:cdk:path` tag walk was removed in issue #1134: AWS rejects
  // `aws:`-prefixed tag writes, so that tag never exists on a real resource
  // and the walk could not match. Without an explicit override, import must
  // report not-found without any AWS call.
  it('returns null without an override and issues no AWS call', async () => {
    await expect(
      newProvider().import({
        logicalId: 'MyFs',
        resourceType: RESOURCE_TYPE,
        stackName: 'Stack',
        region: 'us-east-1',
        properties: {},
      })
    ).resolves.toBeNull();
    expect(callsOf(DescribeFileSystemsCommand)).toHaveLength(0);
  });
});

describe('FSxFileSystemProvider timeout self-report', () => {
  it('reports the polling ceiling via getMinResourceTimeoutMs (default 1h)', () => {
    expect(new FSxFileSystemProvider().getMinResourceTimeoutMs()).toBe(60 * 60 * 1000);
    expect(newProvider({ maxWaitMs: 123 }).getMinResourceTimeoutMs()).toBe(123);
  });
});

// go-to-k/cdkd#8731: the AVAILABLE wait takes an explicit `--resource-timeout`
// larger than the provider's own cap.
describe('FSxFileSystemProvider wait cap (#8731)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });
  afterEach(() => {
    clearResolvedResourceTimeouts();
    vi.restoreAllMocks();
  });

  const routeSlowCreate = (creatingReads = Number.POSITIVE_INFINITY): void => {
    routeSend({
      CreateFileSystemCommand: {
        FileSystem: { FileSystemId: FS_ID, Lifecycle: 'CREATING', CreationTime: new Date() },
      },
      DeleteFileSystemCommand: {},
    });
    const base = mockSend.getMockImplementation()!;
    // Each read costs 10 ms of a stubbed clock, so the cap, not the runner's
    // speed, decides how many reads fit.
    let describes = 0;
    let now = Date.now();
    vi.spyOn(Date, 'now').mockImplementation(() => now);
    mockSend.mockImplementation((command: object) =>
      command instanceof DescribeFileSystemsCommand && (now += 10) > 0
        ? Promise.resolve({
            FileSystems: [
              describes++ < creatingReads
                ? { FileSystemId: FS_ID, Lifecycle: 'CREATING' }
                : availableFs(),
            ],
          })
        : base(command)
    );
  };

  it('times out at the provider cap with no flag', async () => {
    routeSlowCreate();
    await expect(
      newProvider({ maxWaitMs: 25 }).create('MyFs', RESOURCE_TYPE, { ...LUSTRE_PROPS })
    ).rejects.toThrow(/Timed out waiting/);
  });

  it('keeps waiting up to an explicit larger per-type value', async () => {
    try {
      setResolvedResourceTimeouts({ perTypeMs: { [RESOURCE_TYPE]: 60_000 } });
      routeSlowCreate(3);
      const result = await newProvider({ maxWaitMs: 25 }).create('MyFs', RESOURCE_TYPE, {
        ...LUSTRE_PROPS,
      });
      expect(result.physicalId).toBe(FS_ID);
    } finally {
      clearResolvedResourceTimeouts();
    }
  });
});

// ─── Windows / ONTAP / OpenZFS variants (issue #1068) ─────────────────

describe('FSxFileSystemProvider WINDOWS variant', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('sends CreateFileSystem with FileSystemType WINDOWS and the mapped WindowsConfiguration', async () => {
    routeSend({
      CreateFileSystemCommand: { FileSystem: { FileSystemId: FS_ID, CreationTime: new Date() } },
      DescribeFileSystemsCommand: { FileSystems: [availableFs()] },
    });

    await newProvider().create('MyFs', RESOURCE_TYPE, {
      ...WINDOWS_PROPS,
      WindowsConfiguration: {
        ...WINDOWS_PROPS.WindowsConfiguration,
        ThroughputCapacity: '32',
        AutomaticBackupRetentionDays: '7',
        CopyTagsToBackups: 'true',
        SelfManagedActiveDirectoryConfiguration: {
          DomainName: 'corp.example.com',
          DnsIps: ['10.0.0.1', '10.0.0.2'],
          UserName: 'Admin',
          Password: 'secret',
        },
        AuditLogConfiguration: {
          FileAccessAuditLogLevel: 'SUCCESS_AND_FAILURE',
          FileShareAccessAuditLogLevel: 'FAILURE_ONLY',
        },
      },
    });

    const [create] = callsOf(CreateFileSystemCommand);
    expect(create.input['FileSystemType']).toBe('WINDOWS');
    expect(create.input['WindowsConfiguration']).toMatchObject({
      ActiveDirectoryId: 'd-1234567890',
      DeploymentType: 'MULTI_AZ_1',
      ThroughputCapacity: 32,
      AutomaticBackupRetentionDays: 7,
      CopyTagsToBackups: true,
      SelfManagedActiveDirectoryConfiguration: {
        DomainName: 'corp.example.com',
        DnsIps: ['10.0.0.1', '10.0.0.2'],
      },
      AuditLogConfiguration: {
        FileAccessAuditLogLevel: 'SUCCESS_AND_FAILURE',
        FileShareAccessAuditLogLevel: 'FAILURE_ONLY',
      },
    });
    // No sibling variant blocks leak onto the create call.
    expect(create.input['OntapConfiguration']).toBeUndefined();
    expect(create.input['OpenZFSConfiguration']).toBeUndefined();
  });

  it('turns off both Windows audit levels and clears the destination on removal', async () => {
    routeSend({ UpdateFileSystemCommand: {}, DescribeFileSystemsCommand: { FileSystems: [availableFs()] } });
    const audit = { FileAccessAuditLogLevel: 'FAILURE_ONLY', FileShareAccessAuditLogLevel: 'SUCCESS_AND_FAILURE', AuditLogDestination: 'arn:log' };
    const prev = { ...WINDOWS_PROPS, WindowsConfiguration: { ...WINDOWS_PROPS.WindowsConfiguration, AuditLogConfiguration: audit } };
    await newProvider().update('MyFs', FS_ID, RESOURCE_TYPE, WINDOWS_PROPS, prev);
    expect(callsOf(UpdateFileSystemCommand)[0].input.WindowsConfiguration).toEqual({
      AuditLogConfiguration: { FileAccessAuditLogLevel: 'DISABLED', FileShareAccessAuditLogLevel: 'DISABLED' },
    });
    expect(childLogger.warn).not.toHaveBeenCalled();
  });

  it.each([
    { removed: { DnsIps: ['10.0.0.1'] }, kept: { UserName: 'svc', Password: 'secret' } },
    { removed: { DomainJoinServiceAccountSecret: 'arn:secret' }, kept: { DnsIps: ['10.0.0.1'] } },
  ])('only forwards mutable Windows directory settings after removing $removed', async ({ removed, kept }) => {
    routeSend({ UpdateFileSystemCommand: {}, DescribeFileSystemsCommand: { FileSystems: [availableFs()] } });
    const directory = (fields: Record<string, unknown>) => ({
      FileSystemType: 'WINDOWS',
      WindowsConfiguration: { SelfManagedActiveDirectoryConfiguration: {
        DomainName: 'corp.example.com', FileSystemAdministratorsGroup: 'admins',
        OrganizationalUnitDistinguishedName: 'OU=fsx,DC=corp,DC=example,DC=com', ...fields,
      } },
    });
    await newProvider().update('MyFs', FS_ID, RESOURCE_TYPE, directory(kept), directory({ ...removed, ...kept }));
    expect(callsOf(UpdateFileSystemCommand)[0].input.WindowsConfiguration).toEqual({
      SelfManagedActiveDirectoryConfiguration: kept,
    });
  });

  it('maps FsrmConfiguration on create (incl. FsrmServiceEnabled boolean coercion)', async () => {
    routeSend({
      CreateFileSystemCommand: { FileSystem: { FileSystemId: FS_ID, CreationTime: new Date() } },
      DescribeFileSystemsCommand: { FileSystems: [availableFs()] },
    });

    await newProvider().create('MyFs', RESOURCE_TYPE, {
      ...WINDOWS_PROPS,
      WindowsConfiguration: {
        ...WINDOWS_PROPS.WindowsConfiguration,
        FsrmConfiguration: {
          FsrmServiceEnabled: 'true',
          EventLogDestination: 'application',
        },
      },
    });

    const [create] = callsOf(CreateFileSystemCommand);
    expect(create.input['WindowsConfiguration']).toMatchObject({
      FsrmConfiguration: { FsrmServiceEnabled: true, EventLogDestination: 'application' },
    });
  });

  it('applies an FsrmConfiguration change via UpdateFileSystem (mutable Windows sub-property)', async () => {
    routeSend({
      UpdateFileSystemCommand: {},
      DescribeFileSystemsCommand: { FileSystems: [availableFs()] },
    });

    await newProvider().update(
      'MyFs',
      FS_ID,
      RESOURCE_TYPE,
      {
        ...WINDOWS_PROPS,
        WindowsConfiguration: {
          ...WINDOWS_PROPS.WindowsConfiguration,
          FsrmConfiguration: { FsrmServiceEnabled: true },
        },
      },
      { ...WINDOWS_PROPS }
    );

    const [update] = callsOf(UpdateFileSystemCommand);
    expect(update.input).toEqual({
      FileSystemId: FS_ID,
      WindowsConfiguration: {
        FsrmConfiguration: { FsrmServiceEnabled: true, EventLogDestination: undefined },
      },
    });
  });

  it('applies a mutable ThroughputCapacity change plus a SelfManagedAD update via UpdateFileSystem', async () => {
    routeSend({
      UpdateFileSystemCommand: {},
      DescribeFileSystemsCommand: { FileSystems: [availableFs()] },
    });

    await newProvider().update(
      'MyFs',
      FS_ID,
      RESOURCE_TYPE,
      {
        ...WINDOWS_PROPS,
        WindowsConfiguration: {
          ...WINDOWS_PROPS.WindowsConfiguration,
          ThroughputCapacity: 64,
          SelfManagedActiveDirectoryConfiguration: { UserName: 'NewAdmin', Password: 'p2' },
        },
      },
      { ...WINDOWS_PROPS }
    );

    const [update] = callsOf(UpdateFileSystemCommand);
    expect(update.input).toEqual({
      FileSystemId: FS_ID,
      WindowsConfiguration: {
        ThroughputCapacity: 64,
        SelfManagedActiveDirectoryConfiguration: { UserName: 'NewAdmin', Password: 'p2' },
      },
    });
  });

  it('rejects a changed immutable Windows sub-property (DeploymentType) with a --replace pointer', async () => {
    await expect(
      newProvider().update(
        'MyFs',
        FS_ID,
        RESOURCE_TYPE,
        {
          ...WINDOWS_PROPS,
          WindowsConfiguration: { ...WINDOWS_PROPS.WindowsConfiguration, DeploymentType: 'SINGLE_AZ_1' },
        },
        { ...WINDOWS_PROPS }
      )
    ).rejects.toThrow(/WindowsConfiguration\.DeploymentType is immutable/);
    expect(mockSend).not.toHaveBeenCalled();
  });
});

describe('FSxFileSystemProvider ONTAP variant', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('sends CreateFileSystem with FileSystemType ONTAP and the mapped OntapConfiguration', async () => {
    routeSend({
      CreateFileSystemCommand: { FileSystem: { FileSystemId: FS_ID, CreationTime: new Date() } },
      DescribeFileSystemsCommand: { FileSystems: [availableFs()] },
    });

    await newProvider().create('MyFs', RESOURCE_TYPE, {
      ...ONTAP_PROPS,
      OntapConfiguration: {
        ...ONTAP_PROPS.OntapConfiguration,
        ThroughputCapacity: '128',
        HAPairs: '1',
        DiskIopsConfiguration: { Mode: 'USER_PROVISIONED', Iops: '3000' },
      },
    });

    const [create] = callsOf(CreateFileSystemCommand);
    expect(create.input['FileSystemType']).toBe('ONTAP');
    expect(create.input['OntapConfiguration']).toMatchObject({
      DeploymentType: 'MULTI_AZ_1',
      ThroughputCapacity: 128,
      HAPairs: 1,
      RouteTableIds: ['rtb-aaa', 'rtb-bbb'],
      DiskIopsConfiguration: { Mode: 'USER_PROVISIONED', Iops: 3000 },
    });
    // No sibling variant blocks leak onto the create call.
    expect(create.input['WindowsConfiguration']).toBeUndefined();
    expect(create.input['OpenZFSConfiguration']).toBeUndefined();
  });

  it('translates a RouteTableIds change into Add/Remove deltas on UpdateFileSystem', async () => {
    routeSend({
      UpdateFileSystemCommand: {},
      DescribeFileSystemsCommand: { FileSystems: [availableFs()] },
    });

    await newProvider().update(
      'MyFs',
      FS_ID,
      RESOURCE_TYPE,
      {
        ...ONTAP_PROPS,
        OntapConfiguration: { ...ONTAP_PROPS.OntapConfiguration, RouteTableIds: ['rtb-aaa', 'rtb-ccc'] },
      },
      { ...ONTAP_PROPS }
    );

    const [update] = callsOf(UpdateFileSystemCommand);
    expect(update.input).toEqual({
      FileSystemId: FS_ID,
      OntapConfiguration: {
        AddRouteTableIds: ['rtb-ccc'],
        RemoveRouteTableIds: ['rtb-bbb'],
      },
    });
  });

  it('is a no-op when RouteTableIds are only reordered (no Add/Remove delta)', async () => {
    routeSend({
      DescribeFileSystemsCommand: { FileSystems: [availableFs()] },
    });

    const result = await newProvider().update(
      'MyFs',
      FS_ID,
      RESOURCE_TYPE,
      {
        ...ONTAP_PROPS,
        OntapConfiguration: { ...ONTAP_PROPS.OntapConfiguration, RouteTableIds: ['rtb-bbb', 'rtb-aaa'] },
      },
      { ...ONTAP_PROPS }
    );

    expect(result).toEqual({ physicalId: FS_ID, wasReplaced: false });
    expect(callsOf(UpdateFileSystemCommand)).toHaveLength(0);
  });

  it('rejects a changed immutable ONTAP sub-property (DeploymentType) with a --replace pointer', async () => {
    await expect(
      newProvider().update(
        'MyFs',
        FS_ID,
        RESOURCE_TYPE,
        {
          ...ONTAP_PROPS,
          OntapConfiguration: { ...ONTAP_PROPS.OntapConfiguration, DeploymentType: 'SINGLE_AZ_1' },
        },
        { ...ONTAP_PROPS }
      )
    ).rejects.toThrow(/OntapConfiguration\.DeploymentType is immutable/);
    expect(mockSend).not.toHaveBeenCalled();
  });
});

describe('FSxFileSystemProvider OPENZFS variant', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('sends CreateFileSystem with FileSystemType OPENZFS and the mapped OpenZFSConfiguration (incl. root volume)', async () => {
    routeSend({
      CreateFileSystemCommand: { FileSystem: { FileSystemId: FS_ID, CreationTime: new Date() } },
      DescribeFileSystemsCommand: {
        FileSystems: [availableFs({ OpenZFSConfiguration: { RootVolumeId: 'fsvol-abc' } })],
      },
    });

    const result = await newProvider().create('MyFs', RESOURCE_TYPE, {
      ...OPENZFS_PROPS,
      OpenZFSConfiguration: {
        ...OPENZFS_PROPS.OpenZFSConfiguration,
        ThroughputCapacity: '64',
        CopyTagsToVolumes: 'true',
        RootVolumeConfiguration: {
          ...OPENZFS_PROPS.OpenZFSConfiguration.RootVolumeConfiguration,
          RecordSizeKiB: '128',
          ReadOnly: 'false',
        },
      },
    });

    // OpenZFS exposes the RootVolumeId GetAtt-served attribute.
    expect(result.attributes).toMatchObject({ RootVolumeId: 'fsvol-abc' });

    const [create] = callsOf(CreateFileSystemCommand);
    expect(create.input['FileSystemType']).toBe('OPENZFS');
    expect(create.input['OpenZFSConfiguration']).toMatchObject({
      DeploymentType: 'SINGLE_AZ_1',
      ThroughputCapacity: 64,
      CopyTagsToVolumes: true,
      RootVolumeConfiguration: {
        RecordSizeKiB: 128,
        DataCompressionType: 'LZ4',
        ReadOnly: false,
        NfsExports: [{ ClientConfigurations: [{ Clients: '*', Options: ['rw', 'crossmnt'] }] }],
        UserAndGroupQuotas: [{ Type: 'USER', Id: 0, StorageCapacityQuotaGiB: 10 }],
      },
    });
    // No sibling variant blocks leak onto the create call.
    expect(create.input['WindowsConfiguration']).toBeUndefined();
    expect(create.input['OntapConfiguration']).toBeUndefined();
  });

  it('applies a mutable ThroughputCapacity + ReadCacheConfiguration change via UpdateFileSystem', async () => {
    routeSend({
      UpdateFileSystemCommand: {},
      DescribeFileSystemsCommand: { FileSystems: [availableFs()] },
    });

    await newProvider().update(
      'MyFs',
      FS_ID,
      RESOURCE_TYPE,
      {
        ...OPENZFS_PROPS,
        OpenZFSConfiguration: {
          ...OPENZFS_PROPS.OpenZFSConfiguration,
          ThroughputCapacity: 128,
          ReadCacheConfiguration: { SizingMode: 'USER_PROVISIONED', SizeGiB: 50 },
        },
      },
      { ...OPENZFS_PROPS }
    );

    const [update] = callsOf(UpdateFileSystemCommand);
    expect(update.input).toEqual({
      FileSystemId: FS_ID,
      OpenZFSConfiguration: {
        ThroughputCapacity: 128,
        ReadCacheConfiguration: { SizingMode: 'USER_PROVISIONED', SizeGiB: 50 },
      },
    });
  });

  it('translates an OpenZFS RouteTableIds change into Add/Remove deltas on UpdateFileSystem', async () => {
    routeSend({
      UpdateFileSystemCommand: {},
      DescribeFileSystemsCommand: { FileSystems: [availableFs()] },
    });

    await newProvider().update(
      'MyFs',
      FS_ID,
      RESOURCE_TYPE,
      {
        ...OPENZFS_PROPS,
        OpenZFSConfiguration: {
          ...OPENZFS_PROPS.OpenZFSConfiguration,
          RouteTableIds: ['rtb-aaa', 'rtb-ccc'],
        },
      },
      {
        ...OPENZFS_PROPS,
        OpenZFSConfiguration: {
          ...OPENZFS_PROPS.OpenZFSConfiguration,
          RouteTableIds: ['rtb-aaa', 'rtb-bbb'],
        },
      }
    );

    const [update] = callsOf(UpdateFileSystemCommand);
    expect(update.input).toEqual({
      FileSystemId: FS_ID,
      OpenZFSConfiguration: {
        AddRouteTableIds: ['rtb-ccc'],
        RemoveRouteTableIds: ['rtb-bbb'],
      },
    });
  });

  it('is a no-op when OpenZFS RouteTableIds are only reordered (no Add/Remove delta)', async () => {
    routeSend({
      DescribeFileSystemsCommand: { FileSystems: [availableFs()] },
    });

    const result = await newProvider().update(
      'MyFs',
      FS_ID,
      RESOURCE_TYPE,
      {
        ...OPENZFS_PROPS,
        OpenZFSConfiguration: {
          ...OPENZFS_PROPS.OpenZFSConfiguration,
          RouteTableIds: ['rtb-bbb', 'rtb-aaa'],
        },
      },
      {
        ...OPENZFS_PROPS,
        OpenZFSConfiguration: {
          ...OPENZFS_PROPS.OpenZFSConfiguration,
          RouteTableIds: ['rtb-aaa', 'rtb-bbb'],
        },
      }
    );

    expect(result).toEqual({ physicalId: FS_ID, wasReplaced: false });
    expect(callsOf(UpdateFileSystemCommand)).toHaveLength(0);
  });

  it('rejects a changed RootVolumeConfiguration (immutable via UpdateFileSystem) with a --replace pointer', async () => {
    await expect(
      newProvider().update(
        'MyFs',
        FS_ID,
        RESOURCE_TYPE,
        {
          ...OPENZFS_PROPS,
          OpenZFSConfiguration: {
            ...OPENZFS_PROPS.OpenZFSConfiguration,
            RootVolumeConfiguration: {
              ...OPENZFS_PROPS.OpenZFSConfiguration.RootVolumeConfiguration,
              RecordSizeKiB: 256,
            },
          },
        },
        { ...OPENZFS_PROPS }
      )
    ).rejects.toThrow(/OpenZFSConfiguration\.RootVolumeConfiguration is immutable/);
    expect(mockSend).not.toHaveBeenCalled();
  });

  it('resolves the RootVolumeId attribute via getAttribute (OpenZFS-only)', async () => {
    routeSend({
      DescribeFileSystemsCommand: {
        FileSystems: [availableFs({ OpenZFSConfiguration: { RootVolumeId: 'fsvol-xyz' } })],
      },
    });

    const value = await newProvider().getAttribute(FS_ID, RESOURCE_TYPE, 'RootVolumeId');
    expect(value).toBe('fsvol-xyz');
  });
});

// go-to-k/cdkd#5430: LustreConfiguration.LogConfiguration (Level, Destination)
// is sent on create, updated in place (CFn "Update requires: No interruption"),
// and read back for drift.
describe('FSxFileSystemProvider Lustre LogConfiguration (#5430)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  const LOG_GROUP_ARN = 'arn:aws:logs:us-east-1:123456789012:log-group:/aws/fsx/cdkd-5430';
  const withLog = (log: Record<string, unknown> | undefined): Record<string, unknown> => ({
    ...LUSTRE_PROPS,
    LustreConfiguration: {
      ...LUSTRE_PROPS.LustreConfiguration,
      ...(log !== undefined && { LogConfiguration: log }),
    },
  });
  const warnings = (): string[] => childLogger.warn.mock.calls.map((c) => String(c[0]));

  it('sends Level and Destination on CreateFileSystem', async () => {
    routeSend({
      CreateFileSystemCommand: { FileSystem: { FileSystemId: FS_ID, CreationTime: new Date() } },
      DescribeFileSystemsCommand: { FileSystems: [availableFs()] },
    });

    await newProvider().create(
      'MyFs',
      RESOURCE_TYPE,
      withLog({ Level: 'WARN_ERROR', Destination: LOG_GROUP_ARN })
    );

    const [create] = callsOf(CreateFileSystemCommand);
    expect((create.input['LustreConfiguration'] as Record<string, unknown>)['LogConfiguration']).toEqual(
      { Level: 'WARN_ERROR', Destination: LOG_GROUP_ARN }
    );
  });

  it('sends no LogConfiguration on CreateFileSystem when none is declared', async () => {
    routeSend({
      CreateFileSystemCommand: { FileSystem: { FileSystemId: FS_ID, CreationTime: new Date() } },
      DescribeFileSystemsCommand: { FileSystems: [availableFs()] },
    });

    await newProvider().create('MyFs', RESOURCE_TYPE, withLog(undefined));

    const [create] = callsOf(CreateFileSystemCommand);
    expect(
      (create.input['LustreConfiguration'] as Record<string, unknown>)['LogConfiguration']
    ).toBeUndefined();
  });

  it('sends a changed LogConfiguration on UpdateFileSystem, in place', async () => {
    routeSend({
      UpdateFileSystemCommand: {},
      DescribeFileSystemsCommand: { FileSystems: [availableFs()] },
    });

    const result = await newProvider().update(
      'MyFs',
      FS_ID,
      RESOURCE_TYPE,
      withLog({ Level: 'ERROR_ONLY', Destination: LOG_GROUP_ARN }),
      withLog({ Level: 'WARN_ERROR', Destination: LOG_GROUP_ARN })
    );

    expect(result).toMatchObject({ physicalId: FS_ID, wasReplaced: false });
    const [update] = callsOf(UpdateFileSystemCommand);
    expect(update.input).toEqual({
      FileSystemId: FS_ID,
      LustreConfiguration: {
        LogConfiguration: { Level: 'ERROR_ONLY', Destination: LOG_GROUP_ARN },
      },
    });
  });

  it('sends a newly added LogConfiguration on UpdateFileSystem', async () => {
    routeSend({
      UpdateFileSystemCommand: {},
      DescribeFileSystemsCommand: { FileSystems: [availableFs()] },
    });

    await newProvider().update(
      'MyFs',
      FS_ID,
      RESOURCE_TYPE,
      withLog({ Level: 'WARN_ONLY' }),
      withLog(undefined)
    );

    const [update] = callsOf(UpdateFileSystemCommand);
    expect(update.input).toEqual({
      FileSystemId: FS_ID,
      LustreConfiguration: { LogConfiguration: { Level: 'WARN_ONLY' } },
    });
  });

  it('sends no UpdateFileSystem when LogConfiguration is unchanged', async () => {
    routeSend({ DescribeFileSystemsCommand: { FileSystems: [availableFs()] } });

    const props = withLog({ Level: 'WARN_ERROR', Destination: LOG_GROUP_ARN });
    await newProvider().update('MyFs', FS_ID, RESOURCE_TYPE, props, props);

    expect(callsOf(UpdateFileSystemCommand)).toHaveLength(0);
  });

  it('leaves a removed LogConfiguration in place with the line that claims nothing about CloudFormation', async () => {
    routeSend({
      UpdateFileSystemCommand: {},
      DescribeFileSystemsCommand: { FileSystems: [availableFs()] },
    });

    await newProvider().update(
      'MyFs',
      FS_ID,
      RESOURCE_TYPE,
      withLog(undefined),
      withLog({ Level: 'WARN_ERROR', Destination: LOG_GROUP_ARN })
    );

    expect(callsOf(UpdateFileSystemCommand)).toHaveLength(0);
    expect(warnings()).toEqual([
      'MyFs (AWS::FSx::FileSystem): property LustreConfiguration.LogConfiguration is no longer declared; UpdateFileSystem keeps a setting it is not sent and cdkd sends no reset, so the current AWS value stays in place. Declare the intended value explicitly to change it.',
    ]);
  });

  it('reads LogConfiguration back for drift', async () => {
    routeSend({
      DescribeFileSystemsCommand: {
        FileSystems: [
          availableFs({
            FileSystemType: 'LUSTRE',
            LustreConfiguration: {
              MountName: MOUNT_NAME,
              DeploymentType: 'SCRATCH_2',
              LogConfiguration: { Level: 'WARN_ERROR', Destination: LOG_GROUP_ARN },
            },
          }),
        ],
      },
    });

    const state = bagOf(await newProvider().readCurrentState(FS_ID, 'MyFs', RESOURCE_TYPE));

    expect((state['LustreConfiguration'] as Record<string, unknown>)['LogConfiguration']).toEqual({
      Level: 'WARN_ERROR',
      Destination: LOG_GROUP_ARN,
    });
  });

  it('reads back a DISABLED LogConfiguration without inventing a Destination', async () => {
    routeSend({
      DescribeFileSystemsCommand: {
        FileSystems: [
          availableFs({
            FileSystemType: 'LUSTRE',
            LustreConfiguration: {
              MountName: MOUNT_NAME,
              DeploymentType: 'SCRATCH_2',
              LogConfiguration: { Level: 'DISABLED' },
            },
          }),
        ],
      },
    });

    const state = bagOf(await newProvider().readCurrentState(FS_ID, 'MyFs', RESOURCE_TYPE));

    expect((state['LustreConfiguration'] as Record<string, unknown>)['LogConfiguration']).toEqual({
      Level: 'DISABLED',
    });
  });

  // A baseline captured before #5430 lacks LogConfiguration while the readback
  // of a never-logging file system carries { Level: 'DISABLED' }.
  it('drops a logging-off LogConfiguration from a drift comparison side', () => {
    const bag = {
      FileSystemType: 'LUSTRE',
      LustreConfiguration: { DeploymentType: 'SCRATCH_2', LogConfiguration: { Level: 'DISABLED' } },
    };
    expect(newProvider().canonicalizeDriftProperties(RESOURCE_TYPE, bag)).toEqual({
      FileSystemType: 'LUSTRE',
      LustreConfiguration: { DeploymentType: 'SCRATCH_2' },
    });
    // The input is not mutated (the raw bag still feeds drift --revert).
    expect(bag.LustreConfiguration).toHaveProperty('LogConfiguration');
  });

  it('keeps an enabled LogConfiguration, or one with a Destination, on a drift comparison side', () => {
    const provider = newProvider();
    for (const log of [
      { Level: 'WARN_ERROR' },
      { Level: 'DISABLED', Destination: LOG_GROUP_ARN },
      { Level: 'ERROR_ONLY', Destination: LOG_GROUP_ARN },
    ]) {
      const bag = { LustreConfiguration: { LogConfiguration: log } };
      expect(provider.canonicalizeDriftProperties(RESOURCE_TYPE, bag)).toBe(bag);
    }
    const other = { LustreConfiguration: { LogConfiguration: { Level: 'DISABLED' } } };
    expect(provider.canonicalizeDriftProperties('AWS::EFS::FileSystem', other)).toBe(other);
  });

  // End to end through the comparison `cdkd drift` runs: each side through
  // the provider's canonicalizer, then the calculator on an observed baseline.
  const driftPaths = (
    baseline: Record<string, unknown>,
    aws: Record<string, unknown>
  ): string[] => {
    const provider = newProvider();
    return calculateResourceDrift(
      provider.canonicalizeDriftProperties(RESOURCE_TYPE, baseline),
      provider.canonicalizeDriftProperties(RESOURCE_TYPE, aws),
      { unionWalkObjects: true, ignorePaths: provider.getDriftUnknownPaths(RESOURCE_TYPE) }
    ).map((d) => d.path);
  };
  const lustreBag = (log: Record<string, unknown> | undefined): Record<string, unknown> => ({
    FileSystemType: 'LUSTRE',
    LustreConfiguration: {
      DeploymentType: 'SCRATCH_2',
      ...(log !== undefined && { LogConfiguration: log }),
    },
  });

  it('reports logging turned OFF on AWS as drift (baseline WARN_ERROR, AWS DISABLED)', () => {
    expect(
      driftPaths(
        lustreBag({ Level: 'WARN_ERROR', Destination: LOG_GROUP_ARN }),
        lustreBag({ Level: 'DISABLED' })
      )
    ).toEqual(['LustreConfiguration.LogConfiguration']);
  });

  it('reports logging turned ON on AWS as drift (pre-#5430 baseline without the key)', () => {
    expect(
      driftPaths(lustreBag(undefined), lustreBag({ Level: 'WARN_ERROR', Destination: LOG_GROUP_ARN }))
    ).toEqual(['LustreConfiguration.LogConfiguration']);
  });

  it('reports no drift for a never-logging file system against a pre-#5430 baseline', () => {
    expect(driftPaths(lustreBag(undefined), lustreBag({ Level: 'DISABLED' }))).toEqual([]);
  });

  // Measured on go-to-k/cdkd#5430's integ: FSx reads the destination back as
  // the LOG-STREAM ARN it writes to, not the declared log-group ARN.
  const readLogBack = async (destination: string): Promise<Record<string, unknown>> => {
    routeSend({
      DescribeFileSystemsCommand: {
        FileSystems: [
          availableFs({
            FileSystemType: 'LUSTRE',
            LustreConfiguration: {
              MountName: MOUNT_NAME,
              DeploymentType: 'SCRATCH_2',
              LogConfiguration: { Level: 'WARN_ERROR', Destination: destination },
            },
          }),
        ],
      },
    });
    return bagOf(await newProvider().readCurrentState(FS_ID, 'MyFs', RESOURCE_TYPE));
  };

  it('reads a log-stream Destination back as its log-group ARN', async () => {
    const state = await readLogBack(`${LOG_GROUP_ARN}:log-stream:datarepo_${FS_ID}`);
    expect((state['LustreConfiguration'] as Record<string, unknown>)['LogConfiguration']).toEqual({
      Level: 'WARN_ERROR',
      Destination: LOG_GROUP_ARN,
    });
  });

  it('reads a Destination with the log group Arn suffix back without it', async () => {
    const state = await readLogBack(`${LOG_GROUP_ARN}:*`);
    expect(
      ((state['LustreConfiguration'] as Record<string, unknown>)['LogConfiguration'] as Record<
        string,
        unknown
      >)['Destination']
    ).toBe(LOG_GROUP_ARN);
  });

  it('reports no drift between a declared log-group ARN and the log-stream ARN AWS reads back', async () => {
    const aws = await readLogBack(`${LOG_GROUP_ARN}:log-stream:datarepo_${FS_ID}`);
    const declared = {
      LustreConfiguration: {
        DeploymentType: 'SCRATCH_2',
        LogConfiguration: { Level: 'WARN_ERROR', Destination: LOG_GROUP_ARN },
      },
    };
    const provider = newProvider();
    expect(
      calculateResourceDrift(
        provider.canonicalizeDriftProperties(RESOURCE_TYPE, declared),
        provider.canonicalizeDriftProperties(RESOURCE_TYPE, aws),
        { ignorePaths: provider.getDriftUnknownPaths(RESOURCE_TYPE) }
      )
    ).toEqual([]);
  });

  it('emits no LogConfiguration when AWS returns none', async () => {
    routeSend({
      DescribeFileSystemsCommand: {
        FileSystems: [availableFs({ FileSystemType: 'LUSTRE' })],
      },
    });

    const state = bagOf(await newProvider().readCurrentState(FS_ID, 'MyFs', RESOURCE_TYPE));

    expect(state['LustreConfiguration']).not.toHaveProperty('LogConfiguration');
  });
});

// go-to-k/cdkd#5431: OpenZFSConfiguration.Options is the one delete-time
// property in the CFn schema (DELETE_CHILD_VOLUMES_AND_SNAPSHOTS lets
// DeleteFileSystem remove a file system with child volumes). It is sent on
// DeleteFileSystem from the recorded properties, and a change to it on update
// has nothing to send to AWS.
describe('FSxFileSystemProvider OpenZFS delete Options (#5431)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  const DELETE_CHILDREN = 'DELETE_CHILD_VOLUMES_AND_SNAPSHOTS';
  const withOptions = (options: unknown): Record<string, unknown> => ({
    ...OPENZFS_PROPS,
    OpenZFSConfiguration: {
      ...OPENZFS_PROPS.OpenZFSConfiguration,
      ...(options !== undefined && { Options: options }),
    },
  });
  const deleteWith = async (properties: Record<string, unknown> | undefined) => {
    routeSend({
      DeleteFileSystemCommand: { FileSystemId: FS_ID, Lifecycle: 'DELETING' },
      DescribeFileSystemsCommand: notFound(),
    });
    await newProvider().delete('MyFs', FS_ID, RESOURCE_TYPE, properties);
    const [del] = callsOf(DeleteFileSystemCommand);
    return del.input;
  };

  it('sends the recorded Options on DeleteFileSystem', async () => {
    expect(await deleteWith(withOptions([DELETE_CHILDREN]))).toEqual({
      FileSystemId: FS_ID,
      OpenZFSConfiguration: { Options: [DELETE_CHILDREN] },
    });
  });

  it('sends no OpenZFSConfiguration when no Options is recorded', async () => {
    expect(await deleteWith(withOptions(undefined))).toEqual({ FileSystemId: FS_ID });
    vi.clearAllMocks();
    expect(await deleteWith(withOptions([]))).toEqual({ FileSystemId: FS_ID });
    vi.clearAllMocks();
    expect(await deleteWith(undefined)).toEqual({ FileSystemId: FS_ID });
  });

  it('sends no OpenZFSConfiguration for a file system that is not OpenZFS', async () => {
    expect(
      await deleteWith({
        ...LUSTRE_PROPS,
        OpenZFSConfiguration: { Options: [DELETE_CHILDREN] },
      })
    ).toEqual({ FileSystemId: FS_ID });
  });

  it('accepts an added Options on update without calling UpdateFileSystem or warning', async () => {
    routeSend({ DescribeFileSystemsCommand: { FileSystems: [availableFs()] } });

    const result = await newProvider().update(
      'MyFs',
      FS_ID,
      RESOURCE_TYPE,
      withOptions([DELETE_CHILDREN]),
      withOptions(undefined)
    );

    expect(result).toMatchObject({ physicalId: FS_ID, wasReplaced: false });
    expect(callsOf(UpdateFileSystemCommand)).toHaveLength(0);
    expect(childLogger.warn).not.toHaveBeenCalled();
  });

  it('accepts a removed Options on update without calling UpdateFileSystem or warning', async () => {
    routeSend({ DescribeFileSystemsCommand: { FileSystems: [availableFs()] } });

    await newProvider().update(
      'MyFs',
      FS_ID,
      RESOURCE_TYPE,
      withOptions(undefined),
      withOptions([DELETE_CHILDREN])
    );

    expect(callsOf(UpdateFileSystemCommand)).toHaveLength(0);
    expect(childLogger.warn).not.toHaveBeenCalled();
  });

  it('still sends the other changes of an update that also changes Options', async () => {
    routeSend({
      UpdateFileSystemCommand: {},
      DescribeFileSystemsCommand: { FileSystems: [availableFs()] },
    });

    await newProvider().update(
      'MyFs',
      FS_ID,
      RESOURCE_TYPE,
      {
        ...withOptions([DELETE_CHILDREN]),
        OpenZFSConfiguration: {
          ...OPENZFS_PROPS.OpenZFSConfiguration,
          Options: [DELETE_CHILDREN],
          ThroughputCapacity: 128,
        },
      },
      withOptions(undefined)
    );

    const [update] = callsOf(UpdateFileSystemCommand);
    expect(update.input).toEqual({
      FileSystemId: FS_ID,
      OpenZFSConfiguration: { ThroughputCapacity: 128 },
    });
  });

  it('declares Options drift-unknown: AWS never stores it on the file system', () => {
    expect(newProvider().getDriftUnknownPaths(RESOURCE_TYPE)).toContain(
      'OpenZFSConfiguration.Options'
    );
  });
});
