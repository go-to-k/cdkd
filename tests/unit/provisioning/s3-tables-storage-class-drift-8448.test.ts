import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';
import {
  GetTableStorageClassCommand,
  NotFoundException,
} from '@aws-sdk/client-s3tables';

const mockSend = vi.hoisted(() => vi.fn());

vi.mock('@aws-sdk/client-s3tables', async () => {
  const actual = await vi.importActual<typeof import('@aws-sdk/client-s3tables')>(
    '@aws-sdk/client-s3tables'
  );
  class MockS3TablesClient {
    config = { region: () => Promise.resolve('us-east-1') };
    send = mockSend;
  }
  return { ...actual, S3TablesClient: MockS3TablesClient };
});

vi.mock('../../../src/utils/logger.js', () => {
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

import { S3TablesProvider } from '../../../src/provisioning/providers/s3-tables-provider.js';
import { computeDriftChanges } from '../../../src/cli/commands/drift/compare-changes.js';
import { ResourceUpdateNotSupportedError } from '../../../src/utils/error-handler.js';
import type { ResourceState } from '../../../src/types/state.js';

/**
 * go-to-k/cdkd#8448: a Table's `StorageClassConfiguration` was declared
 * drift-unknown although `GetTableStorageClass` returns it. It is now read
 * back, compared by `cdkd drift`, completed on a baseline captured before the
 * read, and a revert of a drifted one is refused (create-only, no API changes
 * it in place).
 */

const TABLE = 'AWS::S3Tables::Table';
const BUCKET_ARN = 'arn:aws:s3tables:us-east-1:123456789012:bucket/tb';
const TABLE_ARN = `${BUCKET_ARN}/table/OPAQUE`;
const TABLE_ID = `${BUCKET_ARN}|ns|tbl`;
const STANDARD = { StorageClass: 'STANDARD' };
const TIERING = { StorageClass: 'INTELLIGENT_TIERING' };

const notFound = (): NotFoundException => new NotFoundException({ message: 'nf', $metadata: {} });

/** GetTable, ListTagsForResource, GetTableMaintenanceConfiguration (unset), then the storage class. */
function primeTableRead(storageClass: () => Promise<unknown>): void {
  mockSend.mockResolvedValueOnce({ name: 'tbl', namespace: ['ns'], format: 'ICEBERG', tableARN: TABLE_ARN });
  mockSend.mockResolvedValueOnce({ tags: {} });
  mockSend.mockRejectedValueOnce(notFound());
  mockSend.mockImplementationOnce(storageClass);
}

describe('S3Tables Table StorageClassConfiguration drift (go-to-k/cdkd#8448)', () => {
  let provider: S3TablesProvider;

  beforeEach(() => {
    mockSend.mockReset();
    provider = new S3TablesProvider();
  });

  describe('readCurrentState', () => {
    it('reads the storage class back by GetTableStorageClass in CFn shape', async () => {
      primeTableRead(() =>
        Promise.resolve({ storageClassConfiguration: { storageClass: 'INTELLIGENT_TIERING' } })
      );

      const result = await provider.readCurrentState(TABLE_ID, 'T', TABLE);

      expect(result).toMatchObject({ StorageClassConfiguration: TIERING });
      const call = mockSend.mock.calls[3]?.[0];
      expect(call).toBeInstanceOf(GetTableStorageClassCommand);
      expect(call.input).toEqual({ tableBucketARN: BUCKET_ARN, namespace: 'ns', name: 'tbl' });
    });

    it('sends GetTableStorageClass beside the maintenance read, not after it', async () => {
      let releaseMaintenance: (v: unknown) => void = () => undefined;
      mockSend.mockResolvedValueOnce({ name: 'tbl', namespace: ['ns'], format: 'ICEBERG', tableARN: TABLE_ARN });
      mockSend.mockResolvedValueOnce({ tags: {} });
      mockSend.mockImplementationOnce(() => new Promise((resolve) => { releaseMaintenance = resolve; }));
      mockSend.mockResolvedValueOnce({ storageClassConfiguration: { storageClass: 'STANDARD' } });

      const read = provider.readCurrentState(TABLE_ID, 'T', TABLE);
      await vi.waitFor(() => expect(mockSend).toHaveBeenCalledTimes(4));
      expect(mockSend.mock.calls[3]?.[0]).toBeInstanceOf(GetTableStorageClassCommand);
      releaseMaintenance({});

      expect(await read).toMatchObject({ StorageClassConfiguration: STANDARD });
    });

    it('fills no default when the read answers NotFoundException', async () => {
      primeTableRead(() => Promise.reject(notFound()));

      const result = await provider.readCurrentState(TABLE_ID, 'T', TABLE);

      expect(result).toBeDefined();
      expect(result).not.toHaveProperty('StorageClassConfiguration');
    });

    it('rejects the read when GetTableStorageClass fails for another reason', async () => {
      primeTableRead(() => Promise.reject(new Error('AccessDenied')));

      await expect(provider.readCurrentState(TABLE_ID, 'T', TABLE)).rejects.toThrow('AccessDenied');
    });

    it('no longer declares the storage class drift-unknown', () => {
      expect(provider.getDriftUnknownPaths(TABLE)).not.toContain('StorageClassConfiguration');
    });
  });

  describe('cdkd drift comparison', () => {
    const record = (
      properties: Record<string, unknown>,
      observedProperties: Record<string, unknown>
    ): ResourceState =>
      ({
        resourceType: TABLE,
        physicalId: TABLE_ID,
        provisionedBy: 'sdk',
        properties,
        observedProperties,
        attributes: {},
        dependencies: [],
      }) as unknown as ResourceState;

    const base = { TableBucketARN: BUCKET_ARN, Namespace: 'ns', TableName: 'tbl', OpenTableFormat: 'ICEBERG' };

    const changes = async (
      properties: Record<string, unknown>,
      observed: Record<string, unknown>,
      aws: Record<string, unknown>
    ): Promise<string[]> =>
      (
        await computeDriftChanges({
          resource: record(properties, observed),
          logicalId: 'T',
          provider,
          comparisonBaseline: observed,
          aws,
          resolvePrincipalUniqueId: async () => undefined,
        })
      ).map((c) => c.path);

    it('reports a storage class that differs from the captured one', async () => {
      expect(
        await changes(
          base,
          { ...base, StorageClassConfiguration: STANDARD },
          { ...base, StorageClassConfiguration: TIERING }
        )
      ).toEqual(['StorageClassConfiguration.StorageClass']);
    });

    it('reports one that differs from an undeclared class captured at its AWS default', async () => {
      expect(
        await changes(
          base,
          { ...base, StorageClassConfiguration: TIERING },
          { ...base, StorageClassConfiguration: STANDARD }
        )
      ).toEqual(['StorageClassConfiguration.StorageClass']);
    });

    it('compares a matching storage class clean', async () => {
      expect(
        await changes(
          { ...base, StorageClassConfiguration: TIERING },
          { ...base, StorageClassConfiguration: TIERING },
          { ...base, StorageClassConfiguration: TIERING }
        )
      ).toEqual([]);
    });

    describe('a baseline captured before the read returned it', () => {
      it('is clean when the live class is the declared one', async () => {
        expect(
          await changes(
            { ...base, StorageClassConfiguration: TIERING },
            base,
            { ...base, StorageClassConfiguration: TIERING }
          )
        ).toEqual([]);
      });

      it('is clean when the template declares none (the bucket class AWS filled, not compared)', async () => {
        expect(
          await changes(base, base, { ...base, StorageClassConfiguration: TIERING })
        ).toEqual([]);
      });

      it('still reports a live class differing from the declared one', async () => {
        expect(
          await changes(
            { ...base, StorageClassConfiguration: STANDARD },
            base,
            { ...base, StorageClassConfiguration: TIERING }
          )
        ).toEqual(['StorageClassConfiguration.StorageClass']);
      });
    });
  });

  describe('canonicalizeDriftPair', () => {
    it('leaves a baseline holding the key, the readback, and other types by identity', async () => {
      const baseline = { StorageClassConfiguration: STANDARD };
      const aws = { StorageClassConfiguration: TIERING };
      const out = await provider.canonicalizeDriftPair(TABLE, baseline, aws, {});
      expect(out.baseline).toBe(baseline);
      expect(out.aws).toBe(aws);
      const bucket = {};
      expect(
        (await provider.canonicalizeDriftPair('AWS::S3Tables::TableBucket', bucket, aws, {})).baseline
      ).toBe(bucket);
    });

    it('completes a legacy baseline without mutating it', async () => {
      const baseline = { Tags: [] };
      const out = await provider.canonicalizeDriftPair(
        TABLE,
        baseline,
        { StorageClassConfiguration: TIERING },
        { StorageClassConfiguration: STANDARD }
      );
      expect(out.baseline).toEqual({ Tags: [], StorageClassConfiguration: STANDARD });
      expect(baseline).toEqual({ Tags: [] });
    });

    it('leaves the baseline where the template declares no usable class, or AWS returned none', async () => {
      const baseline = {};
      const tiering = { StorageClassConfiguration: TIERING };
      for (const declared of [undefined, 'STANDARD', { StorageClass: 1 }]) {
        const out = await provider.canonicalizeDriftPair(TABLE, baseline, tiering, {
          StorageClassConfiguration: declared,
        });
        expect(out.baseline).toBe(baseline);
      }
      const noLive = await provider.canonicalizeDriftPair(TABLE, baseline, {}, {
        StorageClassConfiguration: STANDARD,
      });
      expect(noLive.baseline).toBe(baseline);
    });
  });

  describe('drift --revert', () => {
    const live = { TableBucketARN: BUCKET_ARN, Namespace: 'ns', TableName: 'tbl', Tags: [] };

    it('refuses a revert that would change the storage class, before any AWS call', async () => {
      const update = provider.update(
        'T',
        TABLE_ID,
        TABLE,
        { ...live, StorageClassConfiguration: STANDARD },
        { ...live, StorageClassConfiguration: TIERING },
        { desiredFromAwsReadback: true }
      );

      await expect(update).rejects.toBeInstanceOf(ResourceUpdateNotSupportedError);
      await expect(update).rejects.toThrow(/StorageClassConfiguration drifted/);
      expect(mockSend).not.toHaveBeenCalled();
    });

    it('does not refuse a revert whose storage class is unchanged', async () => {
      mockSend.mockResolvedValue({});

      await expect(
        provider.update(
          'T',
          TABLE_ID,
          TABLE,
          { ...live, StorageClassConfiguration: STANDARD },
          { ...live, StorageClassConfiguration: STANDARD },
          { desiredFromAwsReadback: true }
        )
      ).resolves.toEqual({ physicalId: TABLE_ID, wasReplaced: false });
    });

    it('does not refuse a revert where one side names no storage class', async () => {
      mockSend.mockResolvedValue({});

      await expect(
        provider.update(
          'T',
          TABLE_ID,
          TABLE,
          live,
          { ...live, StorageClassConfiguration: TIERING },
          { desiredFromAwsReadback: true }
        )
      ).resolves.toEqual({ physicalId: TABLE_ID, wasReplaced: false });
    });

    it('leaves a deploy update alone (the engine replaces on a create-only change)', async () => {
      mockSend.mockResolvedValue({});

      await expect(
        provider.update(
          'T',
          TABLE_ID,
          TABLE,
          { ...live, StorageClassConfiguration: STANDARD },
          { ...live, StorageClassConfiguration: TIERING }
        )
      ).resolves.toEqual({ physicalId: TABLE_ID, wasReplaced: false });
    });
  });
});
