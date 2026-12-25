/**
 * go-to-k/cdkd#7453: a replica index's `ContributorInsightsSpecification` is
 * read when `Replicas` is unsettled, so the proof after a failed update settles
 * once AWS holds the declared value, and is not read for another name.
 */
import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';

const { mockSend } = vi.hoisted(() => ({ mockSend: vi.fn() }));
vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({
    dynamoDB: { send: mockSend, config: { region: () => Promise.resolve('us-east-1') } },
  }),
}));
vi.mock('@aws-sdk/client-dynamodb', async () => {
  const actual = await vi.importActual<typeof import('@aws-sdk/client-dynamodb')>('@aws-sdk/client-dynamodb');
  return {
    ...actual,
    DynamoDBClient: vi.fn((cfg: { region?: string } | undefined) => ({
      send: (command: unknown) => mockSend(command, cfg?.region ?? 'us-east-1'),
      config: { region: () => Promise.resolve(cfg?.region ?? 'us-east-1') },
    })),
  };
});
vi.mock('@aws-sdk/client-application-auto-scaling', async () => {
  const actual = await vi.importActual<typeof import('@aws-sdk/client-application-auto-scaling')>(
    '@aws-sdk/client-application-auto-scaling'
  );
  return { ...actual, ApplicationAutoScalingClient: vi.fn(() => ({ send: vi.fn(async () => ({})) })) };
});
vi.mock('../../../src/utils/logger.js', () => {
  const child = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), child: vi.fn((): unknown => child) };
  return { getLogger: () => ({ ...child, child: () => child }) };
});

import { ResourceNotFoundException } from '@aws-sdk/client-dynamodb';
import { DynamoDBGlobalTableProvider } from '../../../src/provisioning/providers/dynamodb-globaltable-provider.js';
import { settleUnsettledPrevious, unsettledAfterUpdate } from '../../../src/deployment/unsettled-convergence.js';

const TYPE = 'AWS::DynamoDB::GlobalTable';
const TABLE = 'gt';
const ARN = `arn:aws:dynamodb:us-east-1:123456789012:table/${TABLE}`;

/** Per `<region>/<index>`: the index's insights status, or `'missing'` / `'error'`. */
type IndexAnswers = Record<string, string>;

function serve(indexAnswers: IndexAnswers): void {
  mockSend.mockImplementation(
    async (cmd: { constructor: { name: string }; input: Record<string, unknown> }, region = 'us-east-1') => {
      switch (cmd.constructor.name) {
        case 'DescribeTableCommand':
          return {
            Table: {
              TableName: TABLE,
              TableArn: region === 'us-east-1' ? ARN : ARN.replace('us-east-1', region),
              TableStatus: 'ACTIVE',
              KeySchema: [{ AttributeName: 'pk', KeyType: 'HASH' }],
              AttributeDefinitions: [
                { AttributeName: 'pk', AttributeType: 'S' },
                { AttributeName: 'g', AttributeType: 'S' },
              ],
              BillingModeSummary: { BillingMode: 'PAY_PER_REQUEST' },
              DeletionProtectionEnabled: false,
              Replicas: [{ RegionName: 'eu-west-1', ReplicaStatus: 'ACTIVE' }],
              GlobalSecondaryIndexes: [
                {
                  IndexName: 'byG',
                  IndexStatus: 'ACTIVE',
                  KeySchema: [{ AttributeName: 'g', KeyType: 'HASH' }],
                  Projection: { ProjectionType: 'ALL' },
                },
              ],
            },
          };
        case 'ListTagsOfResourceCommand':
          return { Tags: [] };
        case 'DescribeTimeToLiveCommand':
          return { TimeToLiveDescription: { TimeToLiveStatus: 'DISABLED' } };
        case 'DescribeContributorInsightsCommand': {
          const index = cmd.input['IndexName'];
          if (index === undefined) return { ContributorInsightsStatus: 'ENABLED' };
          const answer = indexAnswers[`${region}/${String(index)}`];
          if (answer === 'missing') {
            throw new ResourceNotFoundException({ message: 'not found', $metadata: {} });
          }
          if (answer === 'error') throw new Error('Rate exceeded');
          return { ContributorInsightsStatus: answer ?? 'DISABLED' };
        }
        case 'DescribeContinuousBackupsCommand':
          return {
            ContinuousBackupsDescription: {
              PointInTimeRecoveryDescription: { PointInTimeRecoveryStatus: 'ENABLED' },
            },
          };
        case 'DescribeKinesisStreamingDestinationCommand':
          return { KinesisDataStreamDestinations: [] };
        default:
          return {};
      }
    }
  );
}

/** A replica entry as CDK's `TableV2` renders it with `contributorInsights: true`. */
function replica(region: string, indexInsights: boolean): Record<string, unknown> {
  return {
    Region: region,
    ContributorInsightsSpecification: { Enabled: true },
    PointInTimeRecoverySpecification: { PointInTimeRecoveryEnabled: true },
    ...(indexInsights && {
      GlobalSecondaryIndexes: [
        { IndexName: 'byG', ContributorInsightsSpecification: { Enabled: true } },
      ],
    }),
    TableClass: 'STANDARD',
  };
}

function desired(indexInsights = true): Record<string, unknown> {
  return {
    TableName: TABLE,
    BillingMode: 'PAY_PER_REQUEST',
    KeySchema: [{ AttributeName: 'pk', KeyType: 'HASH' }],
    AttributeDefinitions: [
      { AttributeName: 'pk', AttributeType: 'S' },
      { AttributeName: 'g', AttributeType: 'S' },
    ],
    GlobalSecondaryIndexes: [
      {
        IndexName: 'byG',
        KeySchema: [{ AttributeName: 'g', KeyType: 'HASH' }],
        Projection: { ProjectionType: 'ALL' },
      },
    ],
    Replicas: [replica('eu-west-1', indexInsights), replica('us-east-1', indexInsights)],
  };
}

function indexInsightReads(): string[] {
  return mockSend.mock.calls
    .filter(
      ([cmd]) =>
        (cmd as { constructor: { name: string } }).constructor.name ===
          'DescribeContributorInsightsCommand' &&
        (cmd as { input: Record<string, unknown> }).input['IndexName'] !== undefined
    )
    .map(([cmd, region]) => `${String(region ?? 'us-east-1')}/${String((cmd as { input: Record<string, unknown> }).input['IndexName'])}`)
    .sort();
}

async function stillUnsettled(names: string[], props = desired()): Promise<string[]> {
  return unsettledAfterUpdate({
    provider: new DynamoDBGlobalTableProvider(),
    logicalId: 'T',
    physicalId: TABLE,
    resourceType: TYPE,
    recordedProperties: props,
    names: new Set(names),
    desired: props,
  });
}

describe('GlobalTable replica index insights on the unsettled proof (#7453)', () => {
  beforeEach(() => {
    mockSend.mockReset();
  });

  it('settles Replicas once every replica index holds the declared insights', async () => {
    serve({ 'us-east-1/byG': 'ENABLED', 'eu-west-1/byG': 'ENABLED' });

    expect(await stillUnsettled(['Replicas'])).toEqual([]);
    expect(indexInsightReads()).toEqual(['eu-west-1/byG', 'us-east-1/byG']);
  });

  it('reads an index still ENABLING as enabled, as the table-level read does', async () => {
    serve({ 'us-east-1/byG': 'ENABLING', 'eu-west-1/byG': 'ENABLED' });

    expect(await stillUnsettled(['Replicas'])).toEqual([]);
  });

  it('keeps Replicas unsettled while a replica index does not hold the declared insights', async () => {
    serve({ 'us-east-1/byG': 'ENABLED', 'eu-west-1/byG': 'DISABLED' });

    expect(await stillUnsettled(['Replicas'])).toEqual(['Replicas']);
  });

  it('keeps Replicas unsettled when a replica index is not found', async () => {
    serve({ 'us-east-1/byG': 'ENABLED', 'eu-west-1/byG': 'missing' });

    expect(await stillUnsettled(['Replicas', 'TimeToLiveSpecification'])).toEqual(['Replicas']);
  });

  it('keeps every name when an index read fails for another reason', async () => {
    serve({ 'us-east-1/byG': 'ENABLED', 'eu-west-1/byG': 'error' });

    expect(await stillUnsettled(['Replicas', 'TimeToLiveSpecification'])).toEqual([
      'Replicas',
      'TimeToLiveSpecification',
    ]);
  });

  it('reads no index insights when Replicas is not unsettled', async () => {
    serve({ 'us-east-1/byG': 'ENABLED', 'eu-west-1/byG': 'ENABLED' });

    expect(await stillUnsettled(['TimeToLiveSpecification'])).toEqual([]);
    expect(indexInsightReads()).toEqual([]);
  });

  it('reads no index insights when no replica index declares them', async () => {
    serve({});

    expect(await stillUnsettled(['Replicas'], desired(false))).toEqual([]);
    expect(indexInsightReads()).toEqual([]);
  });

  it('asks once per index, though the read below it asks for declared indexes too', async () => {
    serve({ 'us-east-1/byG': 'ENABLED', 'eu-west-1/byG': 'ENABLED' });

    await stillUnsettled(['Replicas', 'TimeToLiveSpecification']);

    expect(indexInsightReads()).toEqual(['eu-west-1/byG', 'us-east-1/byG']);
  });
});

describe('replica index insights only a failed update declared (go-to-k/cdkd#9327)', () => {
  it('are turned off by the revert', async () => {
    serve({ 'eu-west-1/byG': 'ENABLED', 'us-east-1/byG': 'ENABLED' });
    const provider = new DynamoDBGlobalTableProvider();
    const recorded = desired(false);
    const converge = (sent: Array<Record<string, unknown>>) =>
      settleUnsettledPrevious({
        provider,
        logicalId: 'T',
        physicalId: TABLE,
        resourceType: TYPE,
        recordedProperties: recorded,
        names: new Set(['Replicas']),
        previous: recorded,
        desired: recorded,
        sent,
      });
    const insights = [
      { IndexName: 'byG', ContributorInsightsSpecification: { Enabled: true } },
    ];
    expect((await converge([desired(true)]))['Replicas']).toEqual([
      expect.objectContaining({ Region: 'eu-west-1', GlobalSecondaryIndexes: insights }),
      expect.objectContaining({ Region: 'us-east-1', GlobalSecondaryIndexes: insights }),
    ]);
  });

  it('are turned off in a replica the failed update made and the template keeps', async () => {
    serve({ 'eu-west-1/byG': 'ENABLED', 'us-east-1/byG': 'ENABLED' });
    const recorded = { ...desired(false), Replicas: [replica('us-east-1', false)] };
    const previous = await settleUnsettledPrevious({
      provider: new DynamoDBGlobalTableProvider(),
      logicalId: 'T',
      physicalId: TABLE,
      resourceType: TYPE,
      recordedProperties: recorded,
      names: new Set(['Replicas']),
      previous: recorded,
      desired: desired(false),
      sent: [desired(true)],
    });
    expect(previous['Replicas']).toContainEqual(
      expect.objectContaining({
        Region: 'eu-west-1',
        GlobalSecondaryIndexes: [
          { IndexName: 'byG', ContributorInsightsSpecification: { Enabled: true } },
        ],
      })
    );
  });
});
