/**
 * go-to-k/cdkd#7462 (class of go-to-k/cdkd#6696): a readback member gated on a
 * mode AWS reports is skipped ONLY when AWS reports the mode that excludes it.
 * DynamoDB omits `BillingModeSummary` for a table created PROVISIONED, and a
 * gate written as "read under PROVISIONED" skipped every capacity member, so
 * `cdkd drift` never compared them.
 *
 * Generated over each gate's input space: the discriminator ABSENT, every
 * value the SDK's enum names, and a value no SDK names yet. Each provider is
 * driven through its own `readCurrentState`, and every gated member must be
 * read unless the value is the excluding one.
 */
import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';
import { BillingMode } from '@aws-sdk/client-dynamodb';
import { StreamMode } from '@aws-sdk/client-kinesis';

const { mockDynamoSend, mockAutoScalingSend, mockKinesisSend } = vi.hoisted(() => ({
  mockDynamoSend: vi.fn(),
  mockAutoScalingSend: vi.fn(),
  mockKinesisSend: vi.fn(),
}));

vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({
    dynamoDB: {
      send: (command: unknown) => mockDynamoSend(command),
      config: { region: () => Promise.resolve('us-east-1') },
    },
  }),
}));
vi.mock('@aws-sdk/client-application-auto-scaling', async () => {
  const actual = await vi.importActual<
    typeof import('@aws-sdk/client-application-auto-scaling')
  >('@aws-sdk/client-application-auto-scaling');
  return {
    ...actual,
    ApplicationAutoScalingClient: vi.fn(() => ({ send: mockAutoScalingSend })),
  };
});
vi.mock('@aws-sdk/client-kinesis', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@aws-sdk/client-kinesis')>();
  return {
    ...actual,
    KinesisClient: vi.fn(() => ({
      send: mockKinesisSend,
      config: { region: () => Promise.resolve('us-east-1') },
    })),
  };
});
vi.mock('../../../src/utils/logger.js', () => {
  const child = {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    child: vi.fn((): unknown => child),
  };
  return { getLogger: () => ({ ...child, child: () => child }) };
});

import { DynamoDBGlobalTableProvider } from '../../../src/provisioning/providers/dynamodb-globaltable-provider.js';
import { KinesisStreamProvider } from '../../../src/provisioning/providers/kinesis-provider.js';
import { readUnlessReported } from '../../../src/provisioning/reported-mode.js';

/** absent, every SDK enum value, and one no SDK names yet. */
function inputSpace(sdkEnum: Record<string, string>): Array<string | undefined> {
  return [undefined, ...Object.values(sdkEnum), 'A_MODE_NO_SDK_NAMES_YET'];
}

interface Gate {
  type: string;
  excluding: string;
  values: Array<string | undefined>;
  /** The gated members `readCurrentState` returns for a reported `mode`. */
  read: (mode: string | undefined) => Promise<Record<string, unknown>>;
}

const replicaOf = (bag: Record<string, unknown>): Record<string, unknown> =>
  (bag['Replicas'] as Array<Record<string, unknown>>)[0]!;
const gsiOf = (list: unknown): Record<string, unknown> | undefined =>
  (list as Array<Record<string, unknown>> | undefined)?.[0];

const GATES: Gate[] = [
  {
    type: 'AWS::DynamoDB::GlobalTable',
    excluding: 'PAY_PER_REQUEST',
    values: inputSpace(BillingMode),
    read: async (mode) => {
      mockDynamoSend.mockImplementation(async (cmd: { constructor: { name: string } }) => {
        if (cmd.constructor.name === 'DescribeTableCommand') {
          return {
            Table: {
              TableName: 't',
              TableArn: 'arn:aws:dynamodb:us-east-1:123456789012:table/t',
              TableStatus: 'ACTIVE',
              ...(mode === undefined ? {} : { BillingModeSummary: { BillingMode: mode } }),
              ProvisionedThroughput: { ReadCapacityUnits: 3, WriteCapacityUnits: 4 },
              GlobalSecondaryIndexes: [
                {
                  IndexName: 'byG',
                  ProvisionedThroughput: { ReadCapacityUnits: 5, WriteCapacityUnits: 6 },
                },
              ],
            },
          };
        }
        if (cmd.constructor.name === 'DescribeTimeToLiveCommand') {
          return { TimeToLiveDescription: { TimeToLiveStatus: 'DISABLED' } };
        }
        return {};
      });
      mockAutoScalingSend.mockResolvedValue({ ScalableTargets: [], ScalingPolicies: [] });
      const bag = (await new DynamoDBGlobalTableProvider().readCurrentState(
        't',
        'T',
        'AWS::DynamoDB::GlobalTable'
      )) as Record<string, unknown>;
      return {
        WriteProvisionedThroughputSettings: (
          bag['WriteProvisionedThroughputSettings'] as Record<string, unknown>
        )['WriteCapacityUnits'],
        'GlobalSecondaryIndexes[].WriteProvisionedThroughputSettings':
          gsiOf(bag['GlobalSecondaryIndexes'])?.['WriteProvisionedThroughputSettings'],
        'Replicas[].ReadProvisionedThroughputSettings':
          replicaOf(bag)['ReadProvisionedThroughputSettings'],
        'Replicas[].GlobalSecondaryIndexes[].ReadProvisionedThroughputSettings': gsiOf(
          replicaOf(bag)['GlobalSecondaryIndexes']
        )?.['ReadProvisionedThroughputSettings'],
      };
    },
  },
  {
    type: 'AWS::Kinesis::Stream',
    excluding: 'ON_DEMAND',
    values: inputSpace(StreamMode),
    read: async (mode) => {
      const modeDetails = mode === undefined ? {} : { StreamModeDetails: { StreamMode: mode } };
      mockKinesisSend.mockImplementation(async (cmd: { constructor: { name: string } }) => {
        switch (cmd.constructor.name) {
          case 'DescribeStreamCommand':
            return {
              StreamDescription: {
                StreamName: 's',
                StreamStatus: 'ACTIVE',
                RetentionPeriodHours: 24,
                HasMoreShards: false,
                Shards: [
                  { ShardId: 'a', SequenceNumberRange: { StartingSequenceNumber: '1' } },
                  { ShardId: 'b', SequenceNumberRange: { StartingSequenceNumber: '2' } },
                ],
                ...modeDetails,
              },
            };
          case 'DescribeStreamSummaryCommand':
            return { StreamDescriptionSummary: { OpenShardCount: 2, ...modeDetails } };
          default:
            return {};
        }
      });
      const bag = (await new KinesisStreamProvider().readCurrentState(
        's',
        'S',
        'AWS::Kinesis::Stream'
      )) as Record<string, unknown>;
      return { ShardCount: bag['ShardCount'] };
    },
  },
];

describe('a reported-mode gate skips a member only under the excluding mode (go-to-k/cdkd#7462)', () => {
  beforeEach(() => {
    mockDynamoSend.mockReset();
    mockAutoScalingSend.mockReset();
    mockKinesisSend.mockReset();
  });

  it('the input space holds the absent case, the excluding mode and an including one per gate', () => {
    for (const gate of GATES) {
      expect(gate.values).toContain(undefined);
      expect(gate.values).toContain(gate.excluding);
      expect(gate.values.filter((v) => v !== undefined && v !== gate.excluding).length).toBeGreaterThan(1);
    }
  });

  for (const gate of GATES) {
    for (const mode of gate.values) {
      const reads = readUnlessReported(mode, gate.excluding);
      it(`${gate.type}: mode ${mode ?? '(absent)'} ${reads ? 'reads' : 'skips'} every gated member`, async () => {
        expect(reads).toBe(mode !== gate.excluding);
        const members = await gate.read(mode);
        expect(Object.keys(members).length).toBeGreaterThan(0);
        for (const [member, value] of Object.entries(members)) {
          expect({ member, read: value !== undefined }).toEqual({ member, read: reads });
        }
      });
    }
  }
});
