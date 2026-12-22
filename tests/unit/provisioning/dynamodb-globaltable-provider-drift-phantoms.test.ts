import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';
import { RESOURCE_NOT_FOUND } from '../../../src/types/resource.js';

const { mockSend, childLogger } = vi.hoisted(() => {
  const childLogger = {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    child: vi.fn((): unknown => childLogger),
  };
  return {
    mockSend: vi.fn(),
    childLogger,
  };
});

vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({
    dynamoDB: { send: mockSend, config: { region: () => Promise.resolve('us-east-1') } },
  }),
}));

vi.mock('../../../src/utils/logger.js', () => {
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

import { DynamoDBGlobalTableProvider } from '../../../src/provisioning/providers/dynamodb-globaltable-provider.js';
import { canonicalizeUnorderedArraysAtPaths } from '../../../src/analyzer/drift-normalize.js';
import { calculateResourceDrift } from '../../../src/analyzer/drift-calculator.js';
import { canonicalizeIndexWarmThroughput } from '../../../src/provisioning/providers/dynamodb-globaltable/drift.js';

const RESOURCE_TYPE = 'AWS::DynamoDB::GlobalTable';

function bagOf(
  r: Record<string, unknown> | typeof RESOURCE_NOT_FOUND | undefined
): Record<string, unknown> | undefined {
  expect(r).not.toBe(RESOURCE_NOT_FOUND);
  return r as Record<string, unknown> | undefined;
}

describe('DynamoDBGlobalTableProvider drift phantoms (issue #1742)', () => {
  let provider: DynamoDBGlobalTableProvider;

  beforeEach(() => {
    provider = new DynamoDBGlobalTableProvider();
  });

  describe('AttributeDefinitions ordering', () => {
    it('declares AttributeDefinitions as an unordered path', () => {
      expect(provider.getDriftUnorderedPaths(RESOURCE_TYPE)).toContain('AttributeDefinitions');
    });

    it('does NOT declare KeySchema, which is order-SIGNIFICANT', () => {
      const paths = provider.getDriftUnorderedPaths(RESOURCE_TYPE);
      expect(paths).not.toContain('KeySchema');
      expect(paths.some((p) => p.includes('KeySchema'))).toBe(false);
    });

    it('collapses the measured readback reordering through the normalizer', () => {
      const declared = [
        { AttributeName: 'pk', AttributeType: 'S' },
        { AttributeName: 'gsipk', AttributeType: 'S' },
      ];
      const readBack = [
        { AttributeName: 'gsipk', AttributeType: 'S' },
        { AttributeName: 'pk', AttributeType: 'S' },
      ];
      const paths = provider.getDriftUnorderedPaths(RESOURCE_TYPE);

      expect(
        canonicalizeUnorderedArraysAtPaths({ AttributeDefinitions: declared }, paths)
      ).toEqual(canonicalizeUnorderedArraysAtPaths({ AttributeDefinitions: readBack }, paths));
    });

    it('still reports a REAL AttributeDefinitions change after canonicalization', () => {
      const paths = provider.getDriftUnorderedPaths(RESOURCE_TYPE);
      const before = canonicalizeUnorderedArraysAtPaths(
        { AttributeDefinitions: [{ AttributeName: 'pk', AttributeType: 'S' }] },
        paths
      );
      const after = canonicalizeUnorderedArraysAtPaths(
        { AttributeDefinitions: [{ AttributeName: 'pk', AttributeType: 'N' }] },
        paths
      );
      expect(before).not.toEqual(after);
    });
  });

  describe('computed per-index WarmThroughput', () => {
    const AWS_COMPUTED_WARM = {
      ReadUnitsPerSecond: 12000,
      WriteUnitsPerSecond: 4000,
      Status: 'ACTIVE',
    };

    it('strips the member from an AWS-side readback bag', () => {
      const canonical = canonicalizeIndexWarmThroughput({
        GlobalSecondaryIndexes: [
          { IndexName: 'gsi1', KeySchema: [], WarmThroughput: AWS_COMPUTED_WARM },
        ],
      });

      expect(canonical['GlobalSecondaryIndexes']).toEqual([{ IndexName: 'gsi1', KeySchema: [] }]);
    });

    it('converges a STALE observedProperties baseline with a post-fix readback', () => {
      const staleObserved = {
        GlobalSecondaryIndexes: [
          { IndexName: 'gsi1', Projection: { ProjectionType: 'ALL' }, WarmThroughput: AWS_COMPUTED_WARM },
        ],
      };
      const freshReadback = {
        GlobalSecondaryIndexes: [
          {
            IndexName: 'gsi1',
            Projection: { ProjectionType: 'ALL' },
            WarmThroughput: { ReadUnitsPerSecond: 12000, WriteUnitsPerSecond: 4000 },
          },
        ],
      };

      const changes = calculateResourceDrift(
        canonicalizeIndexWarmThroughput(staleObserved),
        canonicalizeIndexWarmThroughput(freshReadback)
      );

      expect(changes).toEqual([]);
    });

    it('reports that same pair as drift WITHOUT the canonicalizer', () => {
      const changes = calculateResourceDrift(
        {
          GlobalSecondaryIndexes: [{ IndexName: 'gsi1', WarmThroughput: AWS_COMPUTED_WARM }],
        },
        {
          GlobalSecondaryIndexes: [
            {
              IndexName: 'gsi1',
              WarmThroughput: { ReadUnitsPerSecond: 12000, WriteUnitsPerSecond: 4000 },
            },
          ],
        }
      );

      expect(changes).toHaveLength(1);
      expect(changes[0]!.path).toBe('GlobalSecondaryIndexes');
    });

    it('converges a template-only baseline, which never carried the member at all', () => {
      const changes = calculateResourceDrift(
        { GlobalSecondaryIndexes: [{ IndexName: 'gsi1' }] },
        {
          GlobalSecondaryIndexes: [
            {
              IndexName: 'gsi1',
              WarmThroughput: { ReadUnitsPerSecond: 12000, WriteUnitsPerSecond: 4000 },
            },
          ],
        }
      );
      expect(changes).toHaveLength(1);

      const canonicalized = calculateResourceDrift(
        canonicalizeIndexWarmThroughput({
          GlobalSecondaryIndexes: [{ IndexName: 'gsi1' }],
        }),
        canonicalizeIndexWarmThroughput({
          GlobalSecondaryIndexes: [
            {
              IndexName: 'gsi1',
              WarmThroughput: { ReadUnitsPerSecond: 12000, WriteUnitsPerSecond: 4000 },
            },
          ],
        })
      );
      expect(canonicalized).toEqual([]);
    });

    it('keeps a REAL index change visible through canonicalization', () => {
      const changes = calculateResourceDrift(
        canonicalizeIndexWarmThroughput({
          GlobalSecondaryIndexes: [
            { IndexName: 'gsi1', WarmThroughput: AWS_COMPUTED_WARM },
            { IndexName: 'gsi2', WarmThroughput: AWS_COMPUTED_WARM },
          ],
        }),
        canonicalizeIndexWarmThroughput({
          GlobalSecondaryIndexes: [{ IndexName: 'gsi1', WarmThroughput: AWS_COMPUTED_WARM }],
        })
      );

      expect(changes).toHaveLength(1);
      expect(changes[0]!.path).toBe('GlobalSecondaryIndexes');
    });

    it('returns the input by IDENTITY when no index declares the member', () => {
      const bag = {
        GlobalSecondaryIndexes: [{ IndexName: 'gsi1', Projection: { ProjectionType: 'ALL' } }],
      };
      expect(canonicalizeIndexWarmThroughput(bag)).toBe(bag);
    });

    it('strips a member declared as an explicit undefined, not just a present value', () => {
      const withExplicitUndefined = {
        GlobalSecondaryIndexes: [{ IndexName: 'gsi1', WarmThroughput: undefined }],
      };
      const result = canonicalizeIndexWarmThroughput(withExplicitUndefined
      ) as { GlobalSecondaryIndexes: Array<Record<string, unknown>> };

      expect(Object.keys(result.GlobalSecondaryIndexes[0]!)).toEqual(['IndexName']);
      expect(result).not.toBe(withExplicitUndefined);
    });

    it('returns the input by IDENTITY for a bag with no index list', () => {
      const noIndexes = { TableName: 't', AttributeDefinitions: [] };
      expect(canonicalizeIndexWarmThroughput(noIndexes)).toBe(noIndexes);
    });

    it('shape-guards a NON-ARRAY index list and a non-object element', () => {
      const malformed = { GlobalSecondaryIndexes: 'not-an-array' };
      expect(canonicalizeIndexWarmThroughput(malformed)).toBe(malformed);

      const intrinsicElement = { Ref: 'SomeParam' };
      const mixed = {
        GlobalSecondaryIndexes: [
          intrinsicElement,
          null,
          { IndexName: 'gsi1', WarmThroughput: AWS_COMPUTED_WARM },
        ],
      };
      const canonical = canonicalizeIndexWarmThroughput(mixed);
      const list = canonical['GlobalSecondaryIndexes'] as unknown[];
      expect(list[0]).toBe(intrinsicElement);
      expect(list[1]).toBeNull();
      expect(list[2]).toEqual({ IndexName: 'gsi1' });
    });

    it('does NOT mutate the bag it is handed, at either level', () => {
      const bag = {
        GlobalSecondaryIndexes: [{ IndexName: 'gsi1', WarmThroughput: { ...AWS_COMPUTED_WARM } }],
      };
      const before = JSON.parse(JSON.stringify(bag)) as unknown;

      canonicalizeIndexWarmThroughput(bag);

      expect(bag).toEqual(before);
    });

    it('does NOT declare the index list as an unknown path (that would blind the whole array)', () => {
      const paths = provider.getDriftUnknownPaths(RESOURCE_TYPE);
      expect(paths).not.toContain('GlobalSecondaryIndexes');
      expect(paths.some((p) => p.includes('GlobalSecondaryIndexes') && !p.endsWith('.SeedCapacity'))).toBe(false);
    });
  });

  describe('readCurrentState WarmThroughput reverse map', () => {
    beforeEach(() => {
      mockSend.mockReset();
    });

    function stubDescribeTable(gsi: Record<string, unknown>): void {
      mockSend.mockImplementation((command: { constructor: { name: string } }) => {
        switch (command.constructor.name) {
          case 'DescribeTableCommand':
            return Promise.resolve({
              Table: {
                TableName: 'table-1',
                TableArn: 'arn:aws:dynamodb:us-east-1:123456789012:table/table-1',
                BillingModeSummary: { BillingMode: 'PAY_PER_REQUEST' },
                Replicas: [{ RegionName: 'us-east-1' }],
                GlobalSecondaryIndexes: [gsi],
              },
            });
          case 'DescribeContributorInsightsCommand':
            return Promise.resolve({ ContributorInsightsStatus: 'DISABLED' });
          case 'DescribeContinuousBackupsCommand':
            return Promise.resolve({
              ContinuousBackupsDescription: {
                ContinuousBackupsStatus: 'ENABLED',
                PointInTimeRecoveryDescription: { PointInTimeRecoveryStatus: 'DISABLED' },
              },
            });
          case 'DescribeKinesisStreamingDestinationCommand':
            return Promise.resolve({ KinesisDataStreamDestinations: [] });
          case 'ListTagsOfResourceCommand':
            return Promise.resolve({ Tags: [] });
          case 'DescribeTimeToLiveCommand':
            return Promise.resolve({ TimeToLiveDescription: { TimeToLiveStatus: 'DISABLED' } });
          default:
            return Promise.resolve({});
        }
      });
    }

    it('drops the AWS-managed Status the CFn type has no concept of', async () => {
      stubDescribeTable({
        IndexName: 'gsi1',
        KeySchema: [{ AttributeName: 'gsipk', KeyType: 'HASH' }],
        Projection: { ProjectionType: 'ALL' },
        WarmThroughput: { ReadUnitsPerSecond: 12000, WriteUnitsPerSecond: 4000, Status: 'ACTIVE' },
      });

      const observed = bagOf(await provider.readCurrentState('table-1', 'GlobalTable', RESOURCE_TYPE));

      const indexes = observed!['GlobalSecondaryIndexes'] as Array<Record<string, unknown>>;
      expect(indexes[0]!['WarmThroughput']).toEqual({
        ReadUnitsPerSecond: 12000,
        WriteUnitsPerSecond: 4000,
      });
    });

    it('omits the key entirely when AWS reports no warm throughput for the index', async () => {
      stubDescribeTable({
        IndexName: 'gsi1',
        KeySchema: [{ AttributeName: 'gsipk', KeyType: 'HASH' }],
        Projection: { ProjectionType: 'ALL' },
      });

      const observed = bagOf(await provider.readCurrentState('table-1', 'GlobalTable', RESOURCE_TYPE));

      const indexes = observed!['GlobalSecondaryIndexes'] as Array<Record<string, unknown>>;
      expect(indexes[0]).not.toHaveProperty('WarmThroughput');
    });

    it('omits the key when AWS reports ONLY the managed Status, rather than emitting {}', async () => {
      stubDescribeTable({
        IndexName: 'gsi1',
        KeySchema: [{ AttributeName: 'gsipk', KeyType: 'HASH' }],
        Projection: { ProjectionType: 'ALL' },
        WarmThroughput: { Status: 'CREATING' },
      });

      const observed = bagOf(await provider.readCurrentState('table-1', 'GlobalTable', RESOURCE_TYPE));

      const indexes = observed!['GlobalSecondaryIndexes'] as Array<Record<string, unknown>>;
      expect(indexes[0]).not.toHaveProperty('WarmThroughput');
    });

    it('keeps a PARTIAL unit pair rather than dropping the half AWS did report', async () => {
      stubDescribeTable({
        IndexName: 'gsi1',
        KeySchema: [{ AttributeName: 'gsipk', KeyType: 'HASH' }],
        Projection: { ProjectionType: 'ALL' },
        WarmThroughput: { ReadUnitsPerSecond: 12000, Status: 'ACTIVE' },
      });

      const observed = bagOf(await provider.readCurrentState('table-1', 'GlobalTable', RESOURCE_TYPE));

      const indexes = observed!['GlobalSecondaryIndexes'] as Array<Record<string, unknown>>;
      expect(indexes[0]!['WarmThroughput']).toEqual({ ReadUnitsPerSecond: 12000 });
    });
  });
});
