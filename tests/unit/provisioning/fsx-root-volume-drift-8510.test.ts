import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';
import {
  DescribeFileSystemsCommand,
  DescribeVolumesCommand,
  VolumeNotFound,
} from '@aws-sdk/client-fsx';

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

vi.mock('../../../src/utils/logger.js', () => {
  const childLogger = {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    child: vi.fn(function (this: unknown) {
      return this;
    }),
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

import { FSxFileSystemProvider } from '../../../src/provisioning/providers/fsx-filesystem-provider.js';
import { computeDriftChanges } from '../../../src/cli/commands/drift/compare-changes.js';
import { ResourceUpdateNotSupportedError } from '../../../src/utils/error-handler.js';
import type { ResourceState } from '../../../src/types/state.js';

/**
 * go-to-k/cdkd#8510: an OpenZFS file system's
 * `OpenZFSConfiguration.RootVolumeConfiguration` was declared drift-unknown
 * although `DescribeVolumes` on the file system's `RootVolumeId` returns it.
 * It is now read where the template declares it (its declared members only),
 * compared by `cdkd drift`, completed on a baseline captured before the read,
 * and a revert of a drifted member is refused before any call.
 *
 * The `DescribeVolumes` shapes below are the ones measured on a SINGLE_AZ_1
 * file system for this issue: clients and quotas come back in an order of
 * AWS's own (the clients' order moved between two reads), beside a zero quota
 * for user and group 0 that was never sent.
 */

const TYPE = 'AWS::FSx::FileSystem';
const FS_ID = 'fs-0123456789abcdef0';
const ROOT_ID = 'fsvol-0123456789abcdef0';

const DECLARED_ROOT = {
  RecordSizeKiB: 64,
  DataCompressionType: 'LZ4',
  CopyTagsToSnapshots: true,
  ReadOnly: false,
  NfsExports: [
    {
      ClientConfigurations: [
        { Clients: '10.0.0.0/8', Options: ['sync', 'rw', 'crossmnt'] },
        { Clients: '*', Options: ['ro'] },
      ],
    },
  ],
  UserAndGroupQuotas: [
    { Type: 'USER', Id: 1002, StorageCapacityQuotaGiB: 5 },
    { Type: 'GROUP', Id: 1001, StorageCapacityQuotaGiB: 7 },
    { Type: 'USER', Id: 1001, StorageCapacityQuotaGiB: 3 },
  ],
};

/** The root volume's `OpenZFSConfiguration` as DescribeVolumes answered for DECLARED_ROOT. */
const MEASURED_VOLUME = {
  VolumePath: '/fsx',
  StorageCapacityReservationGiB: 0,
  StorageCapacityQuotaGiB: 64,
  RecordSizeKiB: 64,
  DataCompressionType: 'LZ4',
  CopyTagsToSnapshots: true,
  ReadOnly: false,
  NfsExports: [
    {
      ClientConfigurations: [
        { Clients: '*', Options: ['ro'] },
        { Clients: '10.0.0.0/8', Options: ['sync', 'rw', 'crossmnt'] },
      ],
    },
  ],
  UserAndGroupQuotas: [
    { Type: 'GROUP', Id: 0, StorageCapacityQuotaGiB: 0 },
    { Type: 'USER', Id: 0, StorageCapacityQuotaGiB: 0 },
    { Type: 'USER', Id: 1001, StorageCapacityQuotaGiB: 3 },
    { Type: 'GROUP', Id: 1001, StorageCapacityQuotaGiB: 7 },
    { Type: 'USER', Id: 1002, StorageCapacityQuotaGiB: 5 },
  ],
};

const TEMPLATE = {
  FileSystemType: 'OPENZFS',
  StorageCapacity: 64,
  SubnetIds: ['subnet-111'],
  OpenZFSConfiguration: {
    DeploymentType: 'SINGLE_AZ_1',
    ThroughputCapacity: 64,
    RootVolumeConfiguration: DECLARED_ROOT,
  },
};

const fileSystem = (fsType = 'OPENZFS'): Record<string, unknown> => ({
  FileSystemId: FS_ID,
  Lifecycle: 'AVAILABLE',
  FileSystemType: fsType,
  StorageCapacity: 64,
  StorageType: 'SSD',
  NetworkType: 'IPV4',
  SubnetIds: ['subnet-111'],
  Tags: [],
  ...(fsType === 'OPENZFS' && {
    OpenZFSConfiguration: {
      DeploymentType: 'SINGLE_AZ_1',
      ThroughputCapacity: 64,
      RootVolumeId: ROOT_ID,
    },
  }),
  ...(fsType === 'LUSTRE' && {
    LustreConfiguration: { DeploymentType: 'SCRATCH_2' },
  }),
});

/** DescribeFileSystems answers `fs`; DescribeVolumes runs `volumes`. */
function route(
  fs: Record<string, unknown>,
  volumes: () => Promise<unknown> = () =>
    Promise.resolve({
      Volumes: [{ VolumeId: ROOT_ID, OpenZFSConfiguration: MEASURED_VOLUME }],
    })
): void {
  mockSend.mockImplementation((command: unknown) => {
    if (command instanceof DescribeFileSystemsCommand) {
      return Promise.resolve({ FileSystems: [fs] });
    }
    if (command instanceof DescribeVolumesCommand) return volumes();
    return Promise.reject(new Error(`unexpected ${(command as object).constructor.name}`));
  });
}

const rootOf = (state: unknown): unknown =>
  (
    (state as Record<string, unknown>)['OpenZFSConfiguration'] as
      Record<string, unknown> | undefined
  )?.['RootVolumeConfiguration'];

const volumeCalls = (): unknown[] =>
  mockSend.mock.calls.map((c) => c[0]).filter((c) => c instanceof DescribeVolumesCommand);

describe('FSx OpenZFS RootVolumeConfiguration drift (go-to-k/cdkd#8510)', () => {
  let provider: FSxFileSystemProvider;

  beforeEach(() => {
    mockSend.mockReset();
    provider = new FSxFileSystemProvider();
  });

  describe('readCurrentState', () => {
    it('reads the declared root volume settings by DescribeVolumes on the RootVolumeId', async () => {
      route(fileSystem());

      const state = await provider.readCurrentState(FS_ID, 'Fs', TYPE, TEMPLATE);

      const calls = volumeCalls() as DescribeVolumesCommand[];
      expect(calls).toHaveLength(1);
      expect(calls[0]!.input).toEqual({ VolumeIds: [ROOT_ID] });
      // CFn shape: the volume's path, capacity and reservation are not members.
      expect(rootOf(state)).toEqual({
        CopyTagsToSnapshots: true,
        DataCompressionType: 'LZ4',
        NfsExports: MEASURED_VOLUME.NfsExports,
        ReadOnly: false,
        RecordSizeKiB: 64,
        UserAndGroupQuotas: [
          { Id: 1001, StorageCapacityQuotaGiB: 3, Type: 'USER' },
          { Id: 1001, StorageCapacityQuotaGiB: 7, Type: 'GROUP' },
          { Id: 1002, StorageCapacityQuotaGiB: 5, Type: 'USER' },
        ],
      });
    });

    it('reads only the members the template declares (AWS fills the rest with its defaults)', async () => {
      route(fileSystem());

      const state = await provider.readCurrentState(FS_ID, 'Fs', TYPE, {
        ...TEMPLATE,
        OpenZFSConfiguration: {
          DeploymentType: 'SINGLE_AZ_1',
          RootVolumeConfiguration: {
            DataCompressionType: 'LZ4',
            RecordSizeKiB: 64,
          },
        },
      });

      expect(rootOf(state)).toEqual({
        DataCompressionType: 'LZ4',
        RecordSizeKiB: 64,
      });
    });

    it('sends no DescribeVolumes when the template declares no root volume settings', async () => {
      for (const properties of [
        undefined,
        {},
        { OpenZFSConfiguration: { DeploymentType: 'SINGLE_AZ_1' } },
      ]) {
        mockSend.mockReset();
        route(fileSystem());

        const state = await provider.readCurrentState(FS_ID, 'Fs', TYPE, properties);

        expect(volumeCalls()).toHaveLength(0);
        expect(mockSend).toHaveBeenCalledTimes(1);
        expect(rootOf(state)).toBeUndefined();
      }
    });

    // CDK's `rootVolumeConfiguration: {}` synthesizes an empty block: it reads
    // back as the same `{}`, with no call, so a template baseline holding it
    // is not reported.
    it('reads a block declared with no member as {} without calling AWS', async () => {
      for (const root of [{}, { RecordSizeKiB: null }]) {
        mockSend.mockReset();
        route(fileSystem());

        const state = await provider.readCurrentState(FS_ID, 'Fs', TYPE, {
          OpenZFSConfiguration: { RootVolumeConfiguration: root },
        });

        expect(volumeCalls()).toHaveLength(0);
        expect(rootOf(state)).toEqual({});
      }
    });

    it('sends no DescribeVolumes for another file system type', async () => {
      route(fileSystem('LUSTRE'));

      await provider.readCurrentState(FS_ID, 'Fs', TYPE, TEMPLATE);

      expect(volumeCalls()).toHaveLength(0);
    });

    it('keeps a quota for user or group 0 the template declares', async () => {
      route(fileSystem());

      const state = await provider.readCurrentState(FS_ID, 'Fs', TYPE, {
        OpenZFSConfiguration: {
          RootVolumeConfiguration: {
            UserAndGroupQuotas: [{ Type: 'USER', Id: 0, StorageCapacityQuotaGiB: 0 }],
          },
        },
      });

      expect((rootOf(state) as Record<string, unknown>)['UserAndGroupQuotas']).toEqual([
        { Id: 0, StorageCapacityQuotaGiB: 0, Type: 'USER' },
        { Id: 1001, StorageCapacityQuotaGiB: 3, Type: 'USER' },
        { Id: 1001, StorageCapacityQuotaGiB: 7, Type: 'GROUP' },
        { Id: 1002, StorageCapacityQuotaGiB: 5, Type: 'USER' },
      ]);
    });

    it('reads a declared list AWS no longer holds as empty', async () => {
      route(fileSystem(), () =>
        Promise.resolve({
          Volumes: [{ VolumeId: ROOT_ID, OpenZFSConfiguration: { RecordSizeKiB: 64 } }],
        })
      );

      const state = await provider.readCurrentState(FS_ID, 'Fs', TYPE, TEMPLATE);

      expect(rootOf(state)).toEqual({
        NfsExports: [],
        RecordSizeKiB: 64,
        UserAndGroupQuotas: [],
      });
    });

    it('omits the block when the root volume is gone', async () => {
      for (const volumes of [
        () => Promise.reject(new VolumeNotFound({ message: 'gone', $metadata: {} })),
        () => Promise.resolve({ Volumes: [] }),
      ]) {
        mockSend.mockReset();
        route(fileSystem(), volumes);

        const state = await provider.readCurrentState(FS_ID, 'Fs', TYPE, TEMPLATE);

        expect(state).toHaveProperty('OpenZFSConfiguration.DeploymentType', 'SINGLE_AZ_1');
        expect(rootOf(state)).toBeUndefined();
      }
    });

    it('rejects the read when DescribeVolumes fails for another reason', async () => {
      route(fileSystem(), () => Promise.reject(new Error('AccessDenied')));

      await expect(provider.readCurrentState(FS_ID, 'Fs', TYPE, TEMPLATE)).rejects.toThrow(
        'AccessDenied'
      );
    });

    it('no longer declares the root volume settings drift-unknown', () => {
      expect(provider.getDriftUnknownPaths(TYPE)).not.toContain(
        'OpenZFSConfiguration.RootVolumeConfiguration'
      );
    });
  });

  describe('cdkd drift comparison', () => {
    const record = (
      properties: Record<string, unknown>,
      observedProperties: Record<string, unknown>
    ): ResourceState =>
      ({
        resourceType: TYPE,
        physicalId: FS_ID,
        provisionedBy: 'sdk',
        properties,
        observedProperties,
        attributes: {},
        dependencies: [],
      }) as unknown as ResourceState;

    const changes = async (
      properties: Record<string, unknown>,
      observed: Record<string, unknown>,
      aws: Record<string, unknown>
    ): Promise<string[]> =>
      (
        await computeDriftChanges({
          resource: record(properties, observed),
          logicalId: 'Fs',
          provider,
          comparisonBaseline: observed,
          aws,
          resolvePrincipalUniqueId: async () => undefined,
        })
      ).map((c) => c.path);

    /** A full readback through the provider, the root volume answering `volume`. */
    const read = async (
      volume: Record<string, unknown>,
      properties: Record<string, unknown> = TEMPLATE
    ): Promise<Record<string, unknown>> => {
      mockSend.mockReset();
      route(fileSystem(), () =>
        Promise.resolve({
          Volumes: [{ VolumeId: ROOT_ID, OpenZFSConfiguration: volume }],
        })
      );
      return (await provider.readCurrentState(FS_ID, 'Fs', TYPE, properties)) as Record<
        string,
        unknown
      >;
    };

    it('compares the measured readback clean against the template it was created from', async () => {
      const aws = await read(MEASURED_VOLUME);
      // A record without observedProperties: the template is the baseline.
      expect(
        (
          await computeDriftChanges({
            resource: {
              ...record(TEMPLATE, {}),
              observedProperties: undefined,
            } as ResourceState,
            logicalId: 'Fs',
            provider,
            comparisonBaseline: TEMPLATE,
            aws,
            resolvePrincipalUniqueId: async () => undefined,
          })
        ).map((c) => c.path)
      ).toEqual([]);
    });

    it('compares a re-read clean against the observed capture', async () => {
      const observed = await read(MEASURED_VOLUME);
      const aws = await read(MEASURED_VOLUME);
      expect(await changes(TEMPLATE, observed, aws)).toEqual([]);
    });

    it('reports each member changed out of band', async () => {
      const observed = await read(MEASURED_VOLUME);
      const cases: Array<[Record<string, unknown>, string]> = [
        [{ DataCompressionType: 'ZSTD' }, 'DataCompressionType'],
        [{ RecordSizeKiB: 128 }, 'RecordSizeKiB'],
        [{ ReadOnly: true }, 'ReadOnly'],
        [{ CopyTagsToSnapshots: false }, 'CopyTagsToSnapshots'],
        [
          {
            NfsExports: [
              {
                ClientConfigurations: [{ Clients: '*', Options: ['rw', 'crossmnt'] }],
              },
            ],
          },
          'NfsExports',
        ],
        [
          {
            UserAndGroupQuotas: [
              ...MEASURED_VOLUME.UserAndGroupQuotas.slice(0, 4),
              { Type: 'USER', Id: 1002, StorageCapacityQuotaGiB: 9 },
            ],
          },
          'UserAndGroupQuotas',
        ],
      ];
      for (const [patch, member] of cases) {
        const aws = await read({ ...MEASURED_VOLUME, ...patch });
        const paths = await changes(TEMPLATE, observed, aws);
        expect(paths, member).toHaveLength(1);
        expect(paths[0]).toMatch(
          new RegExp(`^OpenZFSConfiguration\\.RootVolumeConfiguration\\.${member}(\\.|$)`)
        );
      }
    });

    it('does not report clients or quotas AWS returned in another order', async () => {
      const observed = await read(MEASURED_VOLUME);
      const aws = await read({
        ...MEASURED_VOLUME,
        NfsExports: [
          {
            ClientConfigurations: [
              ...MEASURED_VOLUME.NfsExports[0]!.ClientConfigurations,
            ].reverse(),
          },
        ],
        UserAndGroupQuotas: [...MEASURED_VOLUME.UserAndGroupQuotas].reverse(),
      });
      expect(await changes(TEMPLATE, observed, aws)).toEqual([]);
    });

    it("reports a client's options in another order", async () => {
      const observed = await read(MEASURED_VOLUME);
      const aws = await read({
        ...MEASURED_VOLUME,
        NfsExports: [
          {
            ClientConfigurations: [
              { Clients: '*', Options: ['ro'] },
              { Clients: '10.0.0.0/8', Options: ['rw', 'sync', 'crossmnt'] },
            ],
          },
        ],
      });
      expect(await changes(TEMPLATE, observed, aws)).toHaveLength(1);
    });

    describe('a baseline captured before the root volume read', () => {
      // What an earlier binary captured: the OpenZFS block without the key.
      const legacy = async (): Promise<Record<string, unknown>> => {
        const observed = await read(MEASURED_VOLUME, {});
        expect(rootOf(observed)).toBeUndefined();
        return observed;
      };

      it('is clean when the live settings are the declared ones', async () => {
        const observed = await legacy();
        expect(await changes(TEMPLATE, observed, await read(MEASURED_VOLUME))).toEqual([]);
      });

      it('still reports a live member differing from the declared one', async () => {
        const observed = await legacy();
        const aws = await read({
          ...MEASURED_VOLUME,
          DataCompressionType: 'ZSTD',
        });
        expect(await changes(TEMPLATE, observed, aws)).toEqual([
          'OpenZFSConfiguration.RootVolumeConfiguration.DataCompressionType',
        ]);
      });

      it('is clean when the template declares none (nothing read, nothing compared)', async () => {
        const undeclared = {
          ...TEMPLATE,
          OpenZFSConfiguration: {
            DeploymentType: 'SINGLE_AZ_1',
            ThroughputCapacity: 64,
          },
        };
        const observed = await legacy();
        expect(
          await changes(undeclared, observed, await read(MEASURED_VOLUME, undeclared))
        ).toEqual([]);
      });

      it('is clean for a block declared with no member', async () => {
        const empty = {
          ...TEMPLATE,
          OpenZFSConfiguration: { DeploymentType: 'SINGLE_AZ_1', RootVolumeConfiguration: {} },
        };
        const observed = await legacy();
        const aws = await read(MEASURED_VOLUME, empty);
        expect(await changes(empty, observed, aws)).toEqual([]);
        // The template itself as the baseline (no observed capture).
        expect(
          (
            await computeDriftChanges({
              resource: { ...record(empty, {}), observedProperties: undefined } as ResourceState,
              logicalId: 'Fs',
              provider,
              comparisonBaseline: empty,
              aws,
              resolvePrincipalUniqueId: async () => undefined,
            })
          ).map((c) => c.path)
        ).toEqual([]);
      });

      // `drift --accept` writes only the accepted leaf into the baseline, so
      // the block is then held but partial; the rest is still completed.
      it('compares clean after drift --accept wrote one accepted member into it', async () => {
        const observed = await legacy();
        const aws = await read({ ...MEASURED_VOLUME, DataCompressionType: 'ZSTD' });
        const accepted = structuredClone(observed);
        (accepted['OpenZFSConfiguration'] as Record<string, unknown>)['RootVolumeConfiguration'] = {
          DataCompressionType: 'ZSTD',
        };
        expect(await changes(TEMPLATE, accepted, aws)).toEqual([]);
        // ...and a member changed afterwards is still reported.
        const later = await read({
          ...MEASURED_VOLUME,
          DataCompressionType: 'ZSTD',
          ReadOnly: true,
        });
        expect(await changes(TEMPLATE, accepted, later)).toEqual([
          'OpenZFSConfiguration.RootVolumeConfiguration.ReadOnly',
        ]);
      });
    });
  });

  describe('canonicalizeDriftPair', () => {
    it('fills only the declared members a held block lacks and the readback holds', async () => {
      const baseline = {
        OpenZFSConfiguration: { RootVolumeConfiguration: { DataCompressionType: 'ZSTD' } },
      };
      const out = await provider.canonicalizeDriftPair(
        TYPE,
        baseline,
        {
          OpenZFSConfiguration: {
            RootVolumeConfiguration: { DataCompressionType: 'ZSTD', RecordSizeKiB: 64 },
          },
        },
        {
          OpenZFSConfiguration: {
            RootVolumeConfiguration: {
              DataCompressionType: 'LZ4',
              RecordSizeKiB: 64,
              ReadOnly: true,
            },
          },
        }
      );
      expect(out.baseline).toEqual({
        OpenZFSConfiguration: {
          RootVolumeConfiguration: { DataCompressionType: 'ZSTD', RecordSizeKiB: 64 },
        },
      });
      expect(baseline.OpenZFSConfiguration.RootVolumeConfiguration).toEqual({
        DataCompressionType: 'ZSTD',
      });
    });

    it('leaves a baseline holding the block, the readback, and other types by identity', async () => {
      const baseline = {
        OpenZFSConfiguration: {
          RootVolumeConfiguration: { RecordSizeKiB: 64 },
        },
      };
      const aws = {
        OpenZFSConfiguration: {
          RootVolumeConfiguration: { RecordSizeKiB: 128 },
        },
      };
      const out = await provider.canonicalizeDriftPair(TYPE, baseline, aws, TEMPLATE);
      expect(out.baseline).toBe(baseline);
      expect(out.aws).toBe(aws);
      const other = { OpenZFSConfiguration: {} };
      expect(
        (await provider.canonicalizeDriftPair('AWS::FSx::Volume', other, aws, TEMPLATE)).baseline
      ).toBe(other);
    });

    it('completes a legacy baseline with the declared members, without mutating it', async () => {
      const baseline = {
        Tags: [],
        OpenZFSConfiguration: { DeploymentType: 'SINGLE_AZ_1' },
      };
      const out = await provider.canonicalizeDriftPair(
        TYPE,
        baseline,
        {
          OpenZFSConfiguration: {
            RootVolumeConfiguration: { RecordSizeKiB: 128 },
          },
        },
        {
          OpenZFSConfiguration: {
            RootVolumeConfiguration: { RecordSizeKiB: 64, ReadOnly: null },
          },
        }
      );
      expect(out.baseline).toEqual({
        Tags: [],
        OpenZFSConfiguration: {
          DeploymentType: 'SINGLE_AZ_1',
          RootVolumeConfiguration: { RecordSizeKiB: 64 },
        },
      });
      expect(baseline).toEqual({
        Tags: [],
        OpenZFSConfiguration: { DeploymentType: 'SINGLE_AZ_1' },
      });
    });

    it('leaves the baseline where the template declares nothing, or AWS returned no block', async () => {
      const baseline = { OpenZFSConfiguration: {} };
      const live = {
        OpenZFSConfiguration: {
          RootVolumeConfiguration: { RecordSizeKiB: 64 },
        },
      };
      for (const properties of [
        undefined,
        {},
        { OpenZFSConfiguration: { RootVolumeConfiguration: 'x' } },
      ]) {
        expect(
          (await provider.canonicalizeDriftPair(TYPE, baseline, live, properties)).baseline
        ).toBe(baseline);
      }
      expect(
        (
          await provider.canonicalizeDriftPair(
            TYPE,
            baseline,
            { OpenZFSConfiguration: {} },
            TEMPLATE
          )
        ).baseline
      ).toBe(baseline);
    });
  });

  describe('drift --revert', () => {
    const live = {
      FileSystemType: 'OPENZFS',
      StorageCapacity: 64,
      StorageType: 'SSD',
      FileSystemTypeVersion: '',
      NetworkType: 'IPV4',
      SubnetIds: ['subnet-111'],
      Tags: [],
    };
    const withRoot = (root: Record<string, unknown>): Record<string, unknown> => ({
      ...live,
      OpenZFSConfiguration: {
        DeploymentType: 'SINGLE_AZ_1',
        RootVolumeConfiguration: root,
      },
    });

    it('refuses a revert that would change a root volume member, before any AWS call', async () => {
      const update = provider.update(
        'Fs',
        FS_ID,
        TYPE,
        withRoot({ DataCompressionType: 'LZ4' }),
        withRoot({ DataCompressionType: 'ZSTD' }),
        { desiredFromAwsReadback: true }
      );

      await expect(update).rejects.toBeInstanceOf(ResourceUpdateNotSupportedError);
      await expect(update).rejects.toThrow(
        /OpenZFSConfiguration\.RootVolumeConfiguration is immutable/
      );
      expect(mockSend).not.toHaveBeenCalled();
    });

    it('sends nothing for a revert whose root volume settings are unchanged', async () => {
      await expect(
        provider.update(
          'Fs',
          FS_ID,
          TYPE,
          withRoot({ DataCompressionType: 'LZ4' }),
          withRoot({ DataCompressionType: 'LZ4' }),
          { desiredFromAwsReadback: true }
        )
      ).resolves.toMatchObject({ physicalId: FS_ID, wasReplaced: false });
      expect(mockSend).not.toHaveBeenCalled();
    });

    // The revert sends the recorded OpenZFS block whole against the live one,
    // whose clients and quotas AWS returns in an order of its own.
    const recorded = {
      DataCompressionType: 'LZ4',
      NfsExports: MEASURED_VOLUME.NfsExports,
      UserAndGroupQuotas: DECLARED_ROOT.UserAndGroupQuotas,
    };
    const reordered = {
      DataCompressionType: 'LZ4',
      NfsExports: [
        {
          ClientConfigurations: [...MEASURED_VOLUME.NfsExports[0]!.ClientConfigurations].reverse(),
        },
      ],
      UserAndGroupQuotas: [...DECLARED_ROOT.UserAndGroupQuotas].reverse().map((q) => ({
        Id: q.Id,
        Type: q.Type,
        StorageCapacityQuotaGiB: q.StorageCapacityQuotaGiB,
      })),
    };

    it("reverts another OpenZFS member when the root volume's lists differ only in order", () => {
      const { diff, hasMutableDiff } = provider.computeVariantConfigDiff(
        TYPE,
        'Fs',
        'OpenZFSConfiguration',
        { ThroughputCapacity: 64, RootVolumeConfiguration: recorded },
        { ThroughputCapacity: 128, RootVolumeConfiguration: reordered }
      );
      expect(diff).toEqual({ ThroughputCapacity: 64 });
      expect(hasMutableDiff).toBe(true);
    });

    // A template spelling scalars as strings (CFn accepts "64" / "true") is the
    // same setting as the numbers and booleans the readback holds.
    it('reverts another OpenZFS member when the recorded block spells its scalars as strings', () => {
      const { diff } = provider.computeVariantConfigDiff(
        TYPE,
        'Fs',
        'OpenZFSConfiguration',
        {
          ThroughputCapacity: 64,
          RootVolumeConfiguration: {
            RecordSizeKiB: '64',
            ReadOnly: 'false',
            UserAndGroupQuotas: [{ Type: 'USER', Id: '1001', StorageCapacityQuotaGiB: '3' }],
          },
        },
        {
          ThroughputCapacity: 128,
          RootVolumeConfiguration: {
            RecordSizeKiB: 64,
            ReadOnly: false,
            UserAndGroupQuotas: [{ Id: 1001, StorageCapacityQuotaGiB: 3, Type: 'USER' }],
          },
        }
      );
      expect(diff).toEqual({ ThroughputCapacity: 64 });
    });

    it('still refuses a client whose options changed order, or a quota that changed', () => {
      for (const changed of [
        {
          ...reordered,
          NfsExports: [
            {
              ClientConfigurations: [
                { Clients: '*', Options: ['ro'] },
                { Clients: '10.0.0.0/8', Options: ['rw', 'sync', 'crossmnt'] },
              ],
            },
          ],
        },
        {
          ...reordered,
          UserAndGroupQuotas: [{ Type: 'USER', Id: 1002, StorageCapacityQuotaGiB: 9 }],
        },
      ]) {
        expect(() =>
          provider.computeVariantConfigDiff(
            TYPE,
            'Fs',
            'OpenZFSConfiguration',
            { RootVolumeConfiguration: recorded },
            { RootVolumeConfiguration: changed }
          )
        ).toThrow(ResourceUpdateNotSupportedError);
      }
    });
  });
});
