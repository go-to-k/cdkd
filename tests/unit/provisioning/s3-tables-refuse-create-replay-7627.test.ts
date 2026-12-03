import { describe, it, expect } from 'vite-plus/test';
import { S3TablesProvider } from '../../../src/provisioning/providers/s3-tables-provider.js';

/**
 * go-to-k/cdkd#7627: a Namespace / Table whose composite-id segment holds the
 * id's `|` is refused on a deploy, while a state replay (the rollback's
 * delete-first reversal) warns and goes on. `refuseCreate` must hand its
 * pre-flight the same replay context `create()` does, or the reversal refuses
 * a record `create()` would restore. The wire fence's bags carry no `|`, so
 * these cases pin it.
 */
const BUCKET_ARN = 'arn:aws:s3tables:us-east-1:123456789012:bucket/b';
const CASES: { type: string; props: Record<string, unknown> }[] = [
  {
    type: 'AWS::S3Tables::Namespace',
    props: { TableBucketARN: BUCKET_ARN, Namespace: 'ns|x' },
  },
  {
    type: 'AWS::S3Tables::Table',
    props: {
      TableBucketARN: BUCKET_ARN,
      Namespace: 'ns',
      TableName: 't|x',
      OpenTableFormat: 'ICEBERG',
    },
  },
];

describe('S3 Tables refuseCreate under a state replay (#7627)', () => {
  it.each(CASES)('$type: refused on a deploy', ({ type, props }) => {
    expect(() => new S3TablesProvider().refuseCreate('R', type, structuredClone(props))).toThrow(
      /\|/
    );
  });

  it.each(CASES)('$type: not refused on a replay, as create() warns instead', ({ type, props }) => {
    expect(() =>
      new S3TablesProvider().refuseCreate('R', type, structuredClone(props), {
        replayingState: true,
      })
    ).not.toThrow();
  });
});
