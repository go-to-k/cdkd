import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';

const mockSend = vi.fn();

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

import { NotFoundException } from '@aws-sdk/client-s3tables';
import { S3TablesProvider } from '../../../src/provisioning/providers/s3-tables-provider.js';

function primeUnsetConfigs(count: number): void {
  for (let i = 0; i < count; i++) {
    mockSend.mockRejectedValueOnce(new NotFoundException({ message: 'nf', $metadata: {} }));
  }
}

const BUCKET_CONFIG_DEFAULTS = {
  EncryptionConfiguration: { SSEAlgorithm: 'AES256' },
  StorageClassConfiguration: { StorageClass: 'STANDARD' },
  MetricsConfiguration: { Status: 'Disabled' },
  UnreferencedFileRemoval: { Status: 'Enabled' },
};

const TABLE_MAINTENANCE_DEFAULTS = {
  Compaction: { Status: 'enabled' },
  SnapshotManagement: { Status: 'enabled' },
};
const TABLE_STORAGE_CLASS = { StorageClassConfiguration: { StorageClass: 'STANDARD' } };
function primeTableStorageClass(): void {
  mockSend.mockResolvedValueOnce({ storageClassConfiguration: { storageClass: 'STANDARD' } });
}

const BUCKET_ARN = 'arn:aws:s3tables:us-east-1:123:bucket/my-bucket';
const NAMESPACE_PHYSICAL_ID = `${BUCKET_ARN}|my-namespace`;
const TABLE_PHYSICAL_ID = `${BUCKET_ARN}|my-namespace|my-table`;
// AWS table ARNs end in an opaque table id, not the table name.
const TABLE_ARN = 'arn:aws:s3tables:us-east-1:123:bucket/my-bucket/table/OPAQUE-AWS-ID';

describe('S3TablesProvider read-update round-trip', () => {
  let provider: S3TablesProvider;

  beforeEach(() => {
    vi.clearAllMocks();
    provider = new S3TablesProvider();
  });

  it('AWS::S3Tables::TableBucket — no-op update fires zero SDK calls on round-trip (same Tags)', async () => {
    mockSend.mockResolvedValueOnce({
      name: 'my-bucket',
      arn: BUCKET_ARN,
    });
    mockSend.mockResolvedValueOnce({ tags: {} });
    primeUnsetConfigs(6);

    const observed = (await provider.readCurrentState(
      BUCKET_ARN,
      'L',
      'AWS::S3Tables::TableBucket'
    )) as Record<string, unknown> | undefined;
    expect(observed).toEqual({
      TableBucketName: 'my-bucket',
      Tags: [],
      ...BUCKET_CONFIG_DEFAULTS,
    });
    // Every primed response must be consumed in this test, or the leftover shifts every later test
    // in this file.
    expect(mockSend).toHaveBeenCalledTimes(8);

    vi.clearAllMocks();

    const result = await provider.update(
      'L',
      BUCKET_ARN,
      'AWS::S3Tables::TableBucket',
      observed!,
      observed!
    );

    expect(result).toEqual({ physicalId: BUCKET_ARN, wasReplaced: false });
    expect(mockSend).not.toHaveBeenCalled();
  });

  it('AWS::S3Tables::Namespace — no-op update fires zero SDK calls on round-trip', async () => {
    mockSend.mockResolvedValueOnce({ namespace: ['my-namespace'] });
    const observed = (await provider.readCurrentState(
      NAMESPACE_PHYSICAL_ID,
      'L',
      'AWS::S3Tables::Namespace'
    )) as Record<string, unknown> | undefined;
    expect(observed).toEqual({
      TableBucketARN: BUCKET_ARN,
      Namespace: 'my-namespace',
    });

    vi.clearAllMocks();

    const result = await provider.update(
      'L',
      NAMESPACE_PHYSICAL_ID,
      'AWS::S3Tables::Namespace',
      observed!,
      observed!
    );

    expect(result).toEqual({ physicalId: NAMESPACE_PHYSICAL_ID, wasReplaced: false });
    expect(mockSend).not.toHaveBeenCalled();
  });

  it('AWS::S3Tables::Table — no-op update fires zero SDK calls on round-trip (same Tags)', async () => {
    // Keep `tableARN`: the tags read is gated on it, and without it the queued tags response is
    // consumed by the next test.
    mockSend.mockResolvedValueOnce({
      name: 'my-table',
      format: 'ICEBERG',
      namespace: ['my-namespace'],
      tableARN: TABLE_ARN,
    });
    mockSend.mockResolvedValueOnce({ tags: {} });
    primeUnsetConfigs(1);
    primeTableStorageClass();

    const observed = (await provider.readCurrentState(
      TABLE_PHYSICAL_ID,
      'L',
      'AWS::S3Tables::Table'
    )) as Record<string, unknown> | undefined;
    expect(observed).toEqual({
      TableBucketARN: BUCKET_ARN,
      Namespace: 'my-namespace',
      Name: 'my-table',
      TableName: 'my-table',
      OpenTableFormat: 'ICEBERG',
      Format: 'ICEBERG',
      Tags: [],
      ...TABLE_MAINTENANCE_DEFAULTS,
      ...TABLE_STORAGE_CLASS,
    });
    expect(mockSend).toHaveBeenCalledTimes(4);

    vi.clearAllMocks();

    const result = await provider.update(
      'L',
      TABLE_PHYSICAL_ID,
      'AWS::S3Tables::Table',
      observed!,
      observed!
    );

    expect(result).toEqual({ physicalId: TABLE_PHYSICAL_ID, wasReplaced: false });
    expect(mockSend).not.toHaveBeenCalled();
  });

  it('AWS::S3Tables::Table — Format-less Table response: no Format key leaks to round-trip', async () => {
    mockSend.mockResolvedValueOnce({
      name: 'my-table',
      namespace: ['my-namespace'],
      tableARN: TABLE_ARN,
    });
    mockSend.mockResolvedValueOnce({ tags: {} });
    primeUnsetConfigs(1);
    primeTableStorageClass();

    const observed = (await provider.readCurrentState(
      TABLE_PHYSICAL_ID,
      'L',
      'AWS::S3Tables::Table'
    )) as Record<string, unknown> | undefined;

    expect(observed).toEqual({
      TableBucketARN: BUCKET_ARN,
      Namespace: 'my-namespace',
      Name: 'my-table',
      TableName: 'my-table',
      Tags: [],
      ...TABLE_MAINTENANCE_DEFAULTS,
      ...TABLE_STORAGE_CLASS,
    });
    expect(observed).not.toHaveProperty('Format');
    expect(mockSend).toHaveBeenCalledTimes(4);

    vi.clearAllMocks();

    await provider.update(
      'L',
      TABLE_PHYSICAL_ID,
      'AWS::S3Tables::Table',
      observed!,
      observed!
    );
    expect(mockSend).not.toHaveBeenCalled();
  });
});
