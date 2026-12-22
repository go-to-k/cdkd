import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';
import { RESOURCE_NOT_FOUND } from '../../../src/types/resource.js';
import { DescribeTableCommand, UpdateTableCommand } from '@aws-sdk/client-dynamodb';

const mockSend = vi.fn();
const warn = vi.fn();

vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({
    dynamoDB: { send: mockSend, config: { region: () => Promise.resolve('us-east-1') } },
  }),
}));

vi.mock('../../../src/utils/logger.js', () => {
  const childLogger = {
    debug: vi.fn(),
    info: vi.fn(),
    warn: (...args: unknown[]) => warn(...args),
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

import { DynamoDBTableProvider } from '../../../src/provisioning/providers/dynamodb-table-provider.js';
import { calculateResourceDrift } from '../../../src/analyzer/drift-calculator.js';

const TABLE_NAME = 'my-table';
const TABLE_ARN = 'arn:aws:dynamodb:us-east-1:111111111111:table/my-table';
const RESOURCE_TYPE = 'AWS::DynamoDB::Table';

const LIVE_WARM_THROUGHPUT = {
  ReadUnitsPerSecond: 12000,
  WriteUnitsPerSecond: 4000,
  Status: 'ACTIVE',
};

function warmThroughputUpdates(): UpdateTableCommand[] {
  return mockSend.mock.calls
    .filter((c) => c[0] instanceof UpdateTableCommand)
    .map((c) => c[0] as UpdateTableCommand)
    .filter((cmd) => cmd.input.WarmThroughput !== undefined);
}

function primeLiveTable(table: Record<string, unknown>): void {
  mockSend.mockImplementation((cmd: unknown) => {
    if (cmd instanceof DescribeTableCommand) {
      return Promise.resolve({
        Table: { TableName: TABLE_NAME, TableArn: TABLE_ARN, TableStatus: 'ACTIVE', ...table },
      });
    }
    return Promise.resolve({});
  });
}

function bagOf(
  r: Record<string, unknown> | typeof RESOURCE_NOT_FOUND | undefined
): Record<string, unknown> | undefined {
  expect(r).not.toBe(RESOURCE_NOT_FOUND);
  return r as Record<string, unknown> | undefined;
}

describe('DynamoDBTableProvider WarmThroughput decrease (issue #1768)', () => {
  let provider: DynamoDBTableProvider;

  beforeEach(() => {
    vi.clearAllMocks();
    mockSend.mockReset();
    warn.mockReset();
    provider = new DynamoDBTableProvider();
  });

  it('skips the UpdateTable when BOTH members would decrease, and says why', async () => {
    primeLiveTable({ WarmThroughput: LIVE_WARM_THROUGHPUT });

    await provider.update(
      'L',
      TABLE_NAME,
      RESOURCE_TYPE,
      { WarmThroughput: { ReadUnitsPerSecond: 6000, WriteUnitsPerSecond: 2000 } },
      { WarmThroughput: { ReadUnitsPerSecond: 24000, WriteUnitsPerSecond: 8000 } }
    );

    expect(warmThroughputUpdates()).toHaveLength(0);
    const message = warn.mock.calls.map((c) => String(c[0])).join('\n');
    expect(message).toContain('decreasing WarmThroughput is not supported');
    expect(message).toContain('12000');
    expect(message).toContain('4000');
  });

  it('skips when only the READ member would decrease', async () => {
    primeLiveTable({ WarmThroughput: LIVE_WARM_THROUGHPUT });

    await provider.update(
      'L',
      TABLE_NAME,
      RESOURCE_TYPE,
      { WarmThroughput: { ReadUnitsPerSecond: 6000 } },
      { WarmThroughput: { ReadUnitsPerSecond: 24000 } }
    );

    expect(warmThroughputUpdates()).toHaveLength(0);
  });

  it('skips when only the WRITE member would decrease', async () => {
    primeLiveTable({ WarmThroughput: LIVE_WARM_THROUGHPUT });

    await provider.update(
      'L',
      TABLE_NAME,
      RESOURCE_TYPE,
      { WarmThroughput: { WriteUnitsPerSecond: 2000 } },
      { WarmThroughput: { WriteUnitsPerSecond: 8000 } }
    );

    expect(warmThroughputUpdates()).toHaveLength(0);
  });

  it('still SENDS an increase', async () => {
    primeLiveTable({ WarmThroughput: LIVE_WARM_THROUGHPUT });

    await provider.update(
      'L',
      TABLE_NAME,
      RESOURCE_TYPE,
      { WarmThroughput: { ReadUnitsPerSecond: 24000, WriteUnitsPerSecond: 8000 } },
      { WarmThroughput: { ReadUnitsPerSecond: 12000, WriteUnitsPerSecond: 4000 } }
    );

    expect(warmThroughputUpdates().map((c) => c.input.WarmThroughput)).toEqual([
      { ReadUnitsPerSecond: 24000, WriteUnitsPerSecond: 8000 },
    ]);
    expect(warn).not.toHaveBeenCalled();
  });

  it('still SENDS a value equal to what AWS holds (a re-assert is accepted)', async () => {
    primeLiveTable({ WarmThroughput: LIVE_WARM_THROUGHPUT });

    await provider.update(
      'L',
      TABLE_NAME,
      RESOURCE_TYPE,
      { WarmThroughput: { ReadUnitsPerSecond: 12000, WriteUnitsPerSecond: 4000 } },
      { WarmThroughput: { ReadUnitsPerSecond: 24000, WriteUnitsPerSecond: 8000 } }
    );

    expect(warmThroughputUpdates()).toHaveLength(1);
  });

  it('still SENDS a MIXED request (one member up, one down) — AWS names the offender', async () => {
    primeLiveTable({ WarmThroughput: LIVE_WARM_THROUGHPUT });

    await provider.update(
      'L',
      TABLE_NAME,
      RESOURCE_TYPE,
      { WarmThroughput: { ReadUnitsPerSecond: 24000, WriteUnitsPerSecond: 2000 } },
      { WarmThroughput: { ReadUnitsPerSecond: 12000, WriteUnitsPerSecond: 4000 } }
    );

    expect(warmThroughputUpdates()).toHaveLength(1);
  });

  it('still SENDS when AWS reports no WarmThroughput at all (fail open)', async () => {
    primeLiveTable({});

    await provider.update(
      'L',
      TABLE_NAME,
      RESOURCE_TYPE,
      { WarmThroughput: { ReadUnitsPerSecond: 6000, WriteUnitsPerSecond: 2000 } },
      { WarmThroughput: { ReadUnitsPerSecond: 24000, WriteUnitsPerSecond: 8000 } }
    );

    expect(warmThroughputUpdates()).toHaveLength(1);
  });

  it('still SENDS when an unusable member sits beside a usable INCREASE (fail open)', async () => {
    primeLiveTable({ WarmThroughput: LIVE_WARM_THROUGHPUT });

    await provider.update(
      'L',
      TABLE_NAME,
      RESOURCE_TYPE,
      {
        WarmThroughput: { ReadUnitsPerSecond: { Ref: 'Unresolved' }, WriteUnitsPerSecond: 8000 },
      },
      { WarmThroughput: { ReadUnitsPerSecond: 24000, WriteUnitsPerSecond: 4000 } }
    );

    expect(warmThroughputUpdates().map((c) => c.input.WarmThroughput)).toEqual([
      { WriteUnitsPerSecond: 8000 },
    ]);
  });

  it('SKIPS when the COERCED remainder is a decrease, though the raw bag is unanalysable', async () => {
    primeLiveTable({ WarmThroughput: LIVE_WARM_THROUGHPUT });

    await provider.update(
      'L',
      TABLE_NAME,
      RESOURCE_TYPE,
      {
        WarmThroughput: { ReadUnitsPerSecond: { Ref: 'Unresolved' }, WriteUnitsPerSecond: 2000 },
      },
      { WarmThroughput: { ReadUnitsPerSecond: 24000, WriteUnitsPerSecond: 8000 } }
    );

    expect(warmThroughputUpdates()).toHaveLength(0);
    // Assert per message: the decrease warning also prints both member names, so a joined-blob
    // check is vacuous.
    const messages = warn.mock.calls.map((c) => String(c[0]));
    const decrease = messages.find((m) => m.includes('decreasing WarmThroughput is not supported'));
    const announcement = messages.find((m) => m.includes('were dropped from the request'));
    expect(decrease).toBeDefined();
    expect(decrease).toContain('{"WriteUnitsPerSecond":2000}');
    expect(announcement).toBeDefined();
    expect(announcement).toContain('ReadUnitsPerSecond');
    expect(announcement).toContain('no surrounding whitespace, hex, exponent or decimal point');
  });

  it('DROPS and announces a padded member the way it drops an unresolved one (issue #3135)', async () => {
    primeLiveTable({ WarmThroughput: LIVE_WARM_THROUGHPUT });

    await provider.update(
      'L',
      TABLE_NAME,
      RESOURCE_TYPE,
      { WarmThroughput: { ReadUnitsPerSecond: ' 7000 ', WriteUnitsPerSecond: 9000 } },
      { WarmThroughput: { ReadUnitsPerSecond: 24000, WriteUnitsPerSecond: 8000 } }
    );

    const updates = warmThroughputUpdates();
    expect(updates).toHaveLength(1);
    expect(updates[0]!.input.WarmThroughput).toEqual({ WriteUnitsPerSecond: 9000 });
    const messages = warn.mock.calls.map((c) => String(c[0]));
    const announcement = messages.find((m) => m.includes('were dropped from the request'));
    expect(announcement).toBeDefined();
    expect(announcement).toContain('ReadUnitsPerSecond');
    expect(announcement).toContain('" 7000 "');
  });

  it('accepts a YAML-borne numeric STRING on the desired side', async () => {
    primeLiveTable({ WarmThroughput: LIVE_WARM_THROUGHPUT });

    await provider.update(
      'L',
      TABLE_NAME,
      RESOURCE_TYPE,
      { WarmThroughput: { ReadUnitsPerSecond: '6000', WriteUnitsPerSecond: '2000' } },
      { WarmThroughput: { ReadUnitsPerSecond: 24000, WriteUnitsPerSecond: 8000 } }
    );

    expect(warmThroughputUpdates()).toHaveLength(0);
  });

  it('reverts everything ELSE on the resource and leaves only this key (the --revert caller)', async () => {
    primeLiveTable({
      WarmThroughput: LIVE_WARM_THROUGHPUT,
      TableClassSummary: { TableClass: 'STANDARD_INFREQUENT_ACCESS' },
    });

    await provider.update(
      'L',
      TABLE_NAME,
      RESOURCE_TYPE,
      {
        TableClass: 'STANDARD',
        WarmThroughput: { ReadUnitsPerSecond: 6000, WriteUnitsPerSecond: 2000 },
      },
      {
        TableClass: 'STANDARD_INFREQUENT_ACCESS',
        WarmThroughput: { ReadUnitsPerSecond: 24000, WriteUnitsPerSecond: 8000 },
      }
    );

    expect(warmThroughputUpdates()).toHaveLength(0);
    const tableClassUpdates = mockSend.mock.calls
      .filter((c) => c[0] instanceof UpdateTableCommand)
      .map((c) => (c[0] as UpdateTableCommand).input)
      .filter((input) => input.TableClass !== undefined);
    expect(tableClassUpdates.map((i) => i.TableClass)).toEqual(['STANDARD']);
  });

  it('sends NOTHING for an empty or non-object WarmThroughput', async () => {
    for (const junk of [{}, 'nonsense', []]) {
      mockSend.mockReset();
      warn.mockReset();
      provider = new DynamoDBTableProvider();
      primeLiveTable({ WarmThroughput: LIVE_WARM_THROUGHPUT });

      await provider.update(
        'L',
        TABLE_NAME,
        RESOURCE_TYPE,
        { WarmThroughput: junk },
        { WarmThroughput: { ReadUnitsPerSecond: 12000, WriteUnitsPerSecond: 4000 } }
      );

      expect({ junk, calls: warmThroughputUpdates().length }).toEqual({ junk, calls: 0 });
    }
  });

  it('WARNS when the table-level send rule refuses a declared value', async () => {
    primeLiveTable({ WarmThroughput: LIVE_WARM_THROUGHPUT });

    await provider.update(
      'L',
      TABLE_NAME,
      RESOURCE_TYPE,
      { WarmThroughput: { ReadUnitsPerSecnd: 20000 } },
      { WarmThroughput: { ReadUnitsPerSecond: 12000, WriteUnitsPerSecond: 4000 } }
    );

    expect(warmThroughputUpdates()).toHaveLength(0);
    const message = warn.mock.calls.map((c) => String(c[0])).join('\n');
    expect(message).toContain('carries no usable');
    expect(message).toContain('ReadUnitsPerSecnd');
  });

  it('stays SILENT when WarmThroughput is absent or falsy', async () => {
    for (const declared of [{}, { WarmThroughput: null }]) {
      mockSend.mockReset();
      warn.mockReset();
      provider = new DynamoDBTableProvider();
      primeLiveTable({ WarmThroughput: LIVE_WARM_THROUGHPUT });

      await provider.update('L', TABLE_NAME, RESOURCE_TYPE, declared, {
        WarmThroughput: { ReadUnitsPerSecond: 12000, WriteUnitsPerSecond: 4000 },
      });

      expect({ declared, warned: warn.mock.calls.length }).toEqual({ declared, warned: 0 });
    }
  });

  it('the announcement does NOT claim the value was sent when a gate then skips it', async () => {
    // Match `which leaves`: it is unique to the announcement, unlike the member names.
    primeLiveTable({ WarmThroughput: LIVE_WARM_THROUGHPUT });

    await provider.update(
      'L',
      TABLE_NAME,
      RESOURCE_TYPE,
      { WarmThroughput: { ReadUnitsPerSecond: { Ref: 'Unresolved' }, WriteUnitsPerSecond: 2000 } },
      { WarmThroughput: { ReadUnitsPerSecond: 24000, WriteUnitsPerSecond: 8000 } }
    );

    expect(warmThroughputUpdates()).toHaveLength(0);
    const announcement = warn.mock.calls
      .map((c) => String(c[0]))
      .find((m) => m.includes('were dropped from the request'));
    expect(announcement).toBeDefined();
    expect(announcement).toContain('which leaves {"WriteUnitsPerSecond":2000}');
    expect(announcement).not.toContain('was sent');
  });

  it('does NOT re-warn for an UNCHANGED unsendable value when something else changed', async () => {
    primeLiveTable({
      WarmThroughput: LIVE_WARM_THROUGHPUT,
      TableClassSummary: { TableClass: 'STANDARD' },
    });

    await provider.update(
      'L',
      TABLE_NAME,
      RESOURCE_TYPE,
      { WarmThroughput: {}, TableClass: 'STANDARD_INFREQUENT_ACCESS' },
      { WarmThroughput: {}, TableClass: 'STANDARD' }
    );

    const tableClassSent = mockSend.mock.calls
      .filter((c) => c[0] instanceof UpdateTableCommand)
      .map((c) => (c[0] as UpdateTableCommand).input)
      .filter((i) => i.TableClass !== undefined);
    expect(tableClassSent.map((i) => i.TableClass)).toEqual(['STANDARD_INFREQUENT_ACCESS']);
    expect(warn.mock.calls.map((c) => String(c[0])).join('\n')).not.toContain('carries no usable');
  });

  it('SKIPS on a partially-reported live value, and fails OPEN on the member AWS omits', async () => {
    primeLiveTable({ WarmThroughput: { ReadUnitsPerSecond: 12000, Status: 'ACTIVE' } });

    await provider.update(
      'L',
      TABLE_NAME,
      RESOURCE_TYPE,
      { WarmThroughput: { ReadUnitsPerSecond: 6000 } },
      { WarmThroughput: { ReadUnitsPerSecond: 24000 } }
    );

    expect(warmThroughputUpdates()).toHaveLength(0);
  });

  it('fails OPEN when the declared member has no live counterpart', async () => {
    primeLiveTable({ WarmThroughput: { ReadUnitsPerSecond: 12000, Status: 'ACTIVE' } });

    await provider.update(
      'L',
      TABLE_NAME,
      RESOURCE_TYPE,
      { WarmThroughput: { WriteUnitsPerSecond: 2000 } },
      { WarmThroughput: { WriteUnitsPerSecond: 8000 } }
    );

    expect(warmThroughputUpdates()).toHaveLength(1);
  });

  it('returns a usable result rather than throwing — a rollback replay must stay applicable', async () => {
    primeLiveTable({ WarmThroughput: LIVE_WARM_THROUGHPUT });

    const result = await provider.update(
      'L',
      TABLE_NAME,
      RESOURCE_TYPE,
      { WarmThroughput: { ReadUnitsPerSecond: 6000, WriteUnitsPerSecond: 2000 } },
      { WarmThroughput: { ReadUnitsPerSecond: 24000, WriteUnitsPerSecond: 8000 } }
    );

    expect(result.physicalId).toBe(TABLE_NAME);
    expect(result.wasReplaced).toBe(false);
    expect(result.effectiveProperties).toBeUndefined();
  });

  it('the warning does NOT promise a drift report the deploy path erases', async () => {
    const declared = { TableName: TABLE_NAME, WarmThroughput: { ReadUnitsPerSecond: 12000, WriteUnitsPerSecond: 4000 } };
    mockSend.mockImplementation(() =>
      Promise.resolve({
        Table: {
          TableName: TABLE_NAME,
          TableArn: TABLE_ARN,
          WarmThroughput: { ReadUnitsPerSecond: 24000, WriteUnitsPerSecond: 8000, Status: 'ACTIVE' },
        },
      })
    );

    const captured = bagOf(await provider.readCurrentState(TABLE_NAME, 'L', RESOURCE_TYPE, declared));
    const current = bagOf(await provider.readCurrentState(TABLE_NAME, 'L', RESOURCE_TYPE, declared));

    expect(captured?.['WarmThroughput']).toEqual({
      ReadUnitsPerSecond: 24000,
      WriteUnitsPerSecond: 8000,
    });
    expect(
      calculateResourceDrift(captured!, current!, {
        ignorePaths: provider.getDriftUnknownPaths(RESOURCE_TYPE, declared),
        unionWalkObjects: true,
      })
    ).toEqual([]);
    expect(
      calculateResourceDrift(declared, current!, {
        ignorePaths: provider.getDriftUnknownPaths(RESOURCE_TYPE, declared),
      }).map((d) => d.path)
    ).toEqual(['WarmThroughput.ReadUnitsPerSecond', 'WarmThroughput.WriteUnitsPerSecond']);
  });
});
