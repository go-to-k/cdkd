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

/** An unset configuration: each S3 Tables configuration Get answers NotFound. */
function primeUnsetConfigs(count: number): void {
  for (let i = 0; i < count; i++) {
    mockSend.mockRejectedValueOnce(new NotFoundException({ message: 'nf', $metadata: {} }));
  }
}

/** The TableBucket configuration keys a NotFound-only readback emits (go-to-k/cdkd#2762). */
const BUCKET_CONFIG_DEFAULTS = {
  EncryptionConfiguration: { SSEAlgorithm: 'AES256' },
  StorageClassConfiguration: { StorageClass: 'STANDARD' },
  MetricsConfiguration: { Status: 'Disabled' },
  UnreferencedFileRemoval: { Status: 'Enabled' },
};

/** The Table maintenance keys a NotFound readback emits (go-to-k/cdkd#2762). */
const TABLE_MAINTENANCE_DEFAULTS = {
  Compaction: { Status: 'enabled' },
  SnapshotManagement: { Status: 'enabled' },
};
/** GetTableStorageClass's answer (go-to-k/cdkd#8448), read after the maintenance. */
const TABLE_STORAGE_CLASS = { StorageClassConfiguration: { StorageClass: 'STANDARD' } };
function primeTableStorageClass(): void {
  mockSend.mockResolvedValueOnce({ storageClassConfiguration: { storageClass: 'STANDARD' } });
}

const BUCKET_ARN = 'arn:aws:s3tables:us-east-1:123:bucket/my-bucket';
const NAMESPACE_PHYSICAL_ID = `${BUCKET_ARN}|my-namespace`;
const TABLE_PHYSICAL_ID = `${BUCKET_ARN}|my-namespace|my-table`;
// The table ARN `GetTable` returns (a REQUIRED member of GetTableResponse),
// distinct from the compound physicalId above and what ListTagsForResource is
// called with. AWS ends it in an opaque table id, not the table name.
const TABLE_ARN = 'arn:aws:s3tables:us-east-1:123:bucket/my-bucket/table/OPAQUE-AWS-ID';

describe('S3TablesProvider read-update round-trip', () => {
  let provider: S3TablesProvider;

  beforeEach(() => {
    vi.clearAllMocks();
    provider = new S3TablesProvider();
  });

  // Mechanical guard for the 3 latent bug classes documented in
  // docs/provider-rules.md#readcurrentstate-for-drift-detection.
  //
  // S3 Tables resources are immutable: update() is a documented no-op
  // that returns { physicalId, wasReplaced: false } without touching
  // AWS. The round-trip therefore must:
  //   - Class 1 (discriminator-dependent): N/A — no FIFO-style flags.
  //   - Class 2 (structurally-incomplete-when-empty): N/A — no nested
  //     placeholder objects (RedrivePolicy / VpcConfig style).
  //   - Truthy gate: N/A — update() does not gate on properties.
  // The structural assertion is "round-trip never sends ANY SDK call":
  // update() writes a configuration property only when it CHANGED
  // (go-to-k/cdkd#2762), so the readback's default placeholders round-trip
  // to nothing.

  it('AWS::S3Tables::TableBucket — no-op update fires zero SDK calls on round-trip (same Tags)', async () => {
    // readCurrentState mock: GetTableBucket + ListTagsForResource (post-#609
    // Tags wiring for TableBucket — same pattern as Table case).
    mockSend.mockResolvedValueOnce({
      name: 'my-bucket',
      arn: BUCKET_ARN,
    });
    mockSend.mockResolvedValueOnce({ tags: {} });
    // The six configuration Gets (go-to-k/cdkd#2762, #6167), all unset.
    primeUnsetConfigs(6);

    const observed = (await provider.readCurrentState(
      BUCKET_ARN,
      'L',
      'AWS::S3Tables::TableBucket'
    )) as Record<string, unknown> | undefined;
    expect(observed).toEqual({
      TableBucketName: 'my-bucket',
      // #609 backfill: empty Tags array (no tags on the live resource).
      Tags: [],
      // Each at its AWS default; an unset replication or logging emits no key.
      ...BUCKET_CONFIG_DEFAULTS,
    });
    // GetTableBucket + ListTagsForResource + the six configuration Gets.
    // Every primed response must be consumed HERE, or the leftover shifts
    // every later test in this file (issue #1655).
    expect(mockSend).toHaveBeenCalledTimes(8);

    vi.clearAllMocks();

    // Round-trip: pass observed as both new and previous → no tag delta
    // → tag-diff is a no-op (no TagResource / UntagResource calls fire).
    const result = await provider.update(
      'L',
      BUCKET_ARN,
      'AWS::S3Tables::TableBucket',
      observed!,
      observed!
    );

    expect(result).toEqual({ physicalId: BUCKET_ARN, wasReplaced: false });
    // No tag delta → no SDK calls.
    expect(mockSend).not.toHaveBeenCalled();
  });

  it('AWS::S3Tables::Namespace — no-op update fires zero SDK calls on round-trip', async () => {
    // readCurrentState for Namespace calls GetNamespace for existence only
    // (the physical id is the source of truth for the values).
    mockSend.mockResolvedValueOnce({ namespace: ['my-namespace'] });
    const observed = (await provider.readCurrentState(
      NAMESPACE_PHYSICAL_ID,
      'L',
      'AWS::S3Tables::Namespace'
    )) as Record<string, unknown> | undefined;
    expect(observed).toEqual({
      TableBucketARN: BUCKET_ARN,
      // String form matches CDK 2.x's CfnNamespace template output;
      // see provider's readNamespaceCurrentState for the drift-comparison
      // rationale.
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
    // readCurrentState mock: GetTable + ListTagsForResource (post-#609
    // Tags wiring). `tableARN` is load-bearing, not decoration:
    // readTableCurrentState gates the tags read on it
    // (`resp.tableARN ? readTagsBestEffort(...) : []`), so a response
    // without it leaves the ListTagsForResource priming queued and the
    // NEXT test consumes it as its own GetTable response (issue #1655).
    mockSend.mockResolvedValueOnce({
      name: 'my-table',
      format: 'ICEBERG',
      namespace: ['my-namespace'],
      tableARN: TABLE_ARN,
    });
    mockSend.mockResolvedValueOnce({ tags: {} });
    // GetTableMaintenanceConfiguration (go-to-k/cdkd#2762), unset.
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
      // CFn-canonical alias (#613 B-bucket fix).
      TableName: 'my-table',
      // Same dual-emit pattern for OpenTableFormat / Format (#609 backfill).
      OpenTableFormat: 'ICEBERG',
      Format: 'ICEBERG',
      // #609 backfill: empty Tags array (no tags on the live resource).
      Tags: [],
      ...TABLE_MAINTENANCE_DEFAULTS,
      ...TABLE_STORAGE_CLASS,
    });
    // GetTable + ListTagsForResource + GetTableMaintenanceConfiguration +
    // GetTableStorageClass — see the note on `tableARN` above.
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
    // No tag delta → no TagResource / UntagResource calls fire.
    expect(mockSend).not.toHaveBeenCalled();
  });

  it('AWS::S3Tables::Table — Format-less Table response: no Format key leaks to round-trip', async () => {
    // Defensive: if AWS GetTable ever returned without `format`,
    // readCurrentState must not synthesize a placeholder that
    // round-trips into a future update(). Today update() is a no-op so
    // the assertion is trivially satisfied; this test pins the contract
    // for any future provider that adds a real update().
    mockSend.mockResolvedValueOnce({
      name: 'my-table',
      // format intentionally undefined
      namespace: ['my-namespace'],
      // Same tags-read gate as the sibling test above (issue #1655).
      tableARN: TABLE_ARN,
    });
    // Second mock: ListTagsForResource (always called post-#609 readback).
    mockSend.mockResolvedValueOnce({ tags: {} });
    primeUnsetConfigs(1);
    primeTableStorageClass();

    const observed = (await provider.readCurrentState(
      TABLE_PHYSICAL_ID,
      'L',
      'AWS::S3Tables::Table'
    )) as Record<string, unknown> | undefined;

    // Format is create-only (Iceberg is the only legal value), so the
    // skip-emit on undefined is justified per § 3b "Immutable on create".
    expect(observed).toEqual({
      TableBucketARN: BUCKET_ARN,
      Namespace: 'my-namespace',
      Name: 'my-table',
      // CFn-canonical alias (#613 B-bucket fix).
      TableName: 'my-table',
      // #609 backfill: empty Tags array.
      Tags: [],
      ...TABLE_MAINTENANCE_DEFAULTS,
      ...TABLE_STORAGE_CLASS,
    });
    expect(observed).not.toHaveProperty('Format');
    // GetTable + ListTagsForResource + GetTableMaintenanceConfiguration +
    // GetTableStorageClass.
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
