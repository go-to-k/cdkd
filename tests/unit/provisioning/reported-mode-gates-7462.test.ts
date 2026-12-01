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
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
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

  for (const gate of GATES) {
    for (const mode of gate.values) {
      // Spelled out rather than taken from `readUnlessReported`: only the
      // excluding mode skips.
      const reads = mode !== gate.excluding;
      it(`${gate.type}: mode ${mode ?? '(absent)'} ${reads ? 'reads' : 'skips'} every gated member`, async () => {
        const members = await gate.read(mode);
        expect(Object.keys(members).length).toBeGreaterThan(0);
        for (const [member, value] of Object.entries(members)) {
          expect({ member, read: value !== undefined }).toEqual({ member, read: reads });
        }
      });
    }
  }
});

/**
 * The population, from source (go-to-k/cdkd#7471 review): every optional
 * chain to a `*Mode` member of an SDK response (`BillingModeSummary?.BillingMode`,
 * `StreamModeDetails?.StreamMode`), and every variable bound to one, in a read
 * path of `src/provisioning/providers/**` (a file whose name says `read` or
 * that defines `readCurrentState` / `readUnsettled`). A comparison of one with
 * a string literal is a gate written by hand; it must go through
 * `readUnlessReported` instead, or be listed below with a reason. A
 * comparison with `undefined` is a presence test, not a gate.
 */
const PROVIDERS = join(import.meta.dirname, '../../../src/provisioning/providers');
const ALLOWED: ReadonlyMap<string, string> = new Map<string, string>();

function sourceFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return sourceFiles(path);
    return name.endsWith('.ts') ? [path] : [];
  });
}

interface Discriminator {
  file: string;
  /** The access or variable name compared. */
  spellings: string[];
}

function readPathDiscriminators(): { found: Discriminator[]; gates: string[]; helperCalls: number } {
  const found: Discriminator[] = [];
  const gates: string[] = [];
  let helperCalls = 0;
  for (const path of sourceFiles(PROVIDERS)) {
    const text = readFileSync(path, 'utf8');
    const file = relative(PROVIDERS, path);
    const isReadPath =
      /read/i.test(file) || /function\s+(readCurrentState|readUnsettled)\b/.test(text);
    if (!isReadPath) continue;
    const accesses = [...text.matchAll(/[\w.\]\[']+\?\.\s*([A-Za-z]*Mode)\b(?!\s*\()/g)].map((m) =>
      m[0].replace(/\s+/g, '')
    );
    // A variable bound to one: `const|let|var v = ...?.XMode` (a `?? fallback`
    // allowed), or destructured from a response block, `{ XMode: v } = ...`.
    const variables = [
      ...text.matchAll(
        /(?:const|let|var)\s+(\w+)\s*=\s*[\w.\]\[']+\?\.\s*[A-Za-z]*Mode\b\s*(?:\?\?[^;\n]*)?;/g
      ),
    ].map((m) => m[1]!);
    for (const m of text.matchAll(/(?:const|let|var)\s*\{([^}]*)\}\s*=\s*[^;\n]*/g)) {
      for (const entry of m[1]!.matchAll(/\b([A-Za-z]*Mode)\b\s*(?::\s*(\w+))?/g)) {
        variables.push(entry[2] ?? entry[1]!);
      }
    }
    if (accesses.length === 0 && variables.length === 0) continue;
    const spellings = [...new Set([...accesses, ...variables])];
    found.push({ file, spellings });
    const escaped = spellings.map((x) => x.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
    const subject = `(?:${escaped.join('|')})`;
    const literal = `'[^']*'`;
    // A comparison either way round, or a `switch` on one (its `case` literals).
    const comparison = new RegExp(
      `(?:${subject}\\s*[!=]==?\\s*${literal})|(?:${literal}\\s*[!=]==?\\s*${subject})` +
        `|(?:switch\\s*\\(\\s*${subject}\\s*\\))`,
      'g'
    );
    text.split('\n').forEach((line, i) => {
      for (const match of line.matchAll(comparison)) {
        const site = `${file}:${i + 1}: ${match[0]}`;
        if (!ALLOWED.has(`${file}:${match[0]}`)) gates.push(site);
      }
      helperCalls += [...line.matchAll(new RegExp(`readUnlessReported\\(\\s*${subject}\\b`, 'g'))]
        .length;
    });
  }
  return { found, gates, helperCalls };
}

describe('the reported-mode gates in the read paths (go-to-k/cdkd#7462 class)', () => {
  const scan = readPathDiscriminators();

  it('finds the known discriminators (a floor: the scan must not go blind)', () => {
    const spelled = scan.found.flatMap((d) => d.spellings.map((s) => `${d.file}:${s}`));
    expect(spelled).toEqual(
      expect.arrayContaining([
        'dynamodb-globaltable/read.ts:billingMode',
        'kinesis/read-state.ts:streamMode',
      ])
    );
    // A literal: the read paths' gates that go through the helper today
    // (GlobalTable capacity and on-demand ceilings, Kinesis ShardCount).
    expect(scan.helperCalls).toBeGreaterThanOrEqual(3);
  });

  it('compares no such discriminator with a string literal outside readUnlessReported', () => {
    expect(scan.gates).toEqual([]);
  });
});
