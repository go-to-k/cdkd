import { describe, it, expect, vi, beforeEach, afterEach } from 'vite-plus/test';
import {
  CreateTableCommand,
  DescribeTableCommand,
  DeleteTableCommand,
  UpdateTableCommand,
  ResourceInUseException,
  ResourceNotFoundException,
} from '@aws-sdk/client-dynamodb';

const { mockSend, mockAutoScalingSend, warnSpy } = vi.hoisted(() => ({
  mockSend: vi.fn(),
  mockAutoScalingSend: vi.fn(),
  warnSpy: vi.fn(),
}));

vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({
    dynamoDB: { send: mockSend, config: { region: () => Promise.resolve('us-east-1') } },
  }),
}));

vi.mock('@aws-sdk/client-dynamodb', async () => {
  const actual = await vi.importActual<typeof import('@aws-sdk/client-dynamodb')>(
    '@aws-sdk/client-dynamodb'
  );
  return {
    ...actual,
    DynamoDBClient: vi.fn((cfg: { region?: string } | undefined) => ({
      send: mockSend,
      config: { region: () => Promise.resolve(cfg?.region ?? 'us-east-1') },
    })),
  };
});

vi.mock('@aws-sdk/client-application-auto-scaling', async () => {
  const actual = await vi.importActual<
    typeof import('@aws-sdk/client-application-auto-scaling')
  >('@aws-sdk/client-application-auto-scaling');
  return {
    ...actual,
    ApplicationAutoScalingClient: vi.fn(() => ({
      send: mockAutoScalingSend,
    })),
  };
});

vi.mock('../../../src/utils/logger.js', () => {
  const childLogger = {
    debug: vi.fn(),
    info: vi.fn(),
    warn: warnSpy,
    error: vi.fn(),
    child: vi.fn(function (this: unknown) { return this; }),
  };
  return {
    getLogger: () => ({
      child: () => childLogger,
      debug: vi.fn(),
      info: vi.fn(),
      warn: warnSpy,
      error: vi.fn(),
    }),
  };
});

import {
  DynamoDBGlobalTableProvider,
  deleteTableRetryDelays,
} from '../../../src/provisioning/providers/dynamodb-globaltable-provider.js';
import {
  DELETE_INDEX_BUSY_REARM_MAX_ATTEMPTS,
  GLOBAL_TABLE_DELETE_INDEX_BUSY_MAX_RETRIES,
} from '../../../src/provisioning/dynamodb-index-busy-delete.js';
import { VERBOSE_POINTER } from '../../../src/utils/aws-failure-text.js';

const RESOURCE_TYPE = 'AWS::DynamoDB::GlobalTable';
const TABLE_NAME = 'warm-table';
const TABLE_ARN = `arn:aws:dynamodb:us-east-1:123:table/${TABLE_NAME}`;

/**
 * Verbatim AWS refusal; its exception name is shared with terminal conflicts, so the classifier
 * keys on the message.
 */
function indexBusyError(): ResourceInUseException {
  return new ResourceInUseException({
    message:
      'Attempt to change a resource which is still in use: Cannot delete table while ' +
      'indexes are being created, updated, or deleted.',
    $metadata: {},
  });
}

/** Same exception name and prefix as the index-busy error on purpose, but not retryable. */
function terminalInUseError(): ResourceInUseException {
  return new ResourceInUseException({
    message: `Attempt to change a resource which is still in use: Table is being created: ${TABLE_NAME}`,
    $metadata: {},
  });
}

function newRnf(): ResourceNotFoundException {
  return new ResourceNotFoundException({ message: 'not found', $metadata: {} });
}

const LIVE_TABLE = {
  TableName: TABLE_NAME,
  TableArn: TABLE_ARN,
  TableId: 'tid-1',
  TableStatus: 'ACTIVE',
  // ACTIVE on purpose: the pre-delete gate must not fire, so only the delete retry is observed.
  GlobalSecondaryIndexes: [{ IndexName: 'gsi1', IndexStatus: 'ACTIVE' }],
  Replicas: [{ RegionName: 'us-east-1', ReplicaStatus: 'ACTIVE' }],
};

function stubDeleteFailingTimes(failures: number, error: () => Error): { attempts: () => number } {
  let attempts = 0;
  let deleted = false;
  mockSend.mockImplementation((command: unknown) => {
    if (command instanceof DescribeTableCommand) {
      return deleted ? Promise.reject(newRnf()) : Promise.resolve({ Table: LIVE_TABLE });
    }
    if (command instanceof DeleteTableCommand) {
      attempts += 1;
      if (attempts <= failures) return Promise.reject(error());
      deleted = true;
      return Promise.resolve({});
    }
    return Promise.resolve({});
  });
  return { attempts: () => attempts };
}

const deleteCommands = (): DeleteTableCommand[] =>
  mockSend.mock.calls
    .map((c) => c[0])
    .filter((c): c is DeleteTableCommand => c instanceof DeleteTableCommand);

const gsiUpdateCommands = (): UpdateTableCommand[] =>
  mockSend.mock.calls
    .map((c) => c[0])
    .filter(
      (c): c is UpdateTableCommand =>
        c instanceof UpdateTableCommand &&
        (c.input.GlobalSecondaryIndexUpdates ?? []).some((u) => u.Update !== undefined)
    );

const warnings = (): string[] => warnSpy.mock.calls.map((c) => String(c[0]));

describe('DynamoDBGlobalTable delete retry on the index-busy refusal (issue #1830)', () => {
  let provider: DynamoDBGlobalTableProvider;

  beforeEach(() => {
    mockSend.mockReset();
    mockAutoScalingSend.mockReset();
    warnSpy.mockReset();
    mockAutoScalingSend.mockResolvedValue({ ScalableTargets: [], ScalingPolicies: [] });
    deleteTableRetryDelays.sleep = () => Promise.resolve();
    provider = new DynamoDBGlobalTableProvider();
  });

  afterEach(() => {
    delete deleteTableRetryDelays.sleep;
  });

  it('retries the transient index-busy refusal instead of failing the destroy', async () => {
    const stub = stubDeleteFailingTimes(1, indexBusyError);

    await expect(
      provider.delete('Warm', TABLE_NAME, RESOURCE_TYPE, {})
    ).resolves.toBeUndefined();

    expect(stub.attempts()).toBe(2);
    expect(deleteCommands().map((c) => c.input.TableName)).toEqual([TABLE_NAME, TABLE_NAME]);
  });

  it('re-polls the index state between attempts rather than only sleeping', async () => {
    stubDeleteFailingTimes(1, indexBusyError);

    await provider.delete('Warm', TABLE_NAME, RESOURCE_TYPE, {});

    const kinds = mockSend.mock.calls.map((c) => {
      if (c[0] instanceof DeleteTableCommand) return 'delete';
      if (c[0] instanceof DescribeTableCommand) return 'describe';
      return 'other';
    });
    const firstDelete = kinds.indexOf('delete');
    const secondDelete = kinds.indexOf('delete', firstDelete + 1);
    expect(firstDelete).toBeGreaterThanOrEqual(0);
    expect(secondDelete).toBeGreaterThan(firstDelete);
    expect(kinds.slice(firstDelete + 1, secondDelete)).toContain('describe');
  });

  it('does NOT retry a ResourceInUseException that is not the index-busy one', async () => {
    const stub = stubDeleteFailingTimes(Number.POSITIVE_INFINITY, terminalInUseError);

    await expect(provider.delete('Warm', TABLE_NAME, RESOURCE_TYPE, {})).rejects.toMatchObject({
      message: `Failed to delete DynamoDB GlobalTable Warm: ResourceInUseException. ${VERBOSE_POINTER}`,
      cause: { message: expect.stringContaining('Table is being created') },
    });

    expect(stub.attempts()).toBe(1);
  });

  it('gives up after the bounded budget instead of retrying forever', async () => {
    const stub = stubDeleteFailingTimes(Number.POSITIVE_INFINITY, indexBusyError);

    await expect(provider.delete('Warm', TABLE_NAME, RESOURCE_TYPE, {})).rejects.toMatchObject({
      message:
        `Failed to delete DynamoDB GlobalTable Warm: ResourceInUseException. ${VERBOSE_POINTER} ` +
        'AWS reports that a global secondary index is still being created, updated or ' +
        'deleted; re-running the destroy succeeds once the index is ACTIVE.',
      cause: {
        message: expect.stringContaining('Cannot delete table while indexes are being created'),
      },
    });

    expect(stub.attempts()).toBe(1 + GLOBAL_TABLE_DELETE_INDEX_BUSY_MAX_RETRIES);
  });

  it('matches the refusal case-INSENSITIVELY (the classifier`s /i flag)', async () => {
    const stub = stubDeleteFailingTimes(
      1,
      () =>
        new ResourceInUseException({
          message:
            'ATTEMPT TO CHANGE A RESOURCE WHICH IS STILL IN USE: CANNOT DELETE TABLE WHILE ' +
            'INDEXES ARE BEING CREATED, UPDATED, OR DELETED.',
          $metadata: {},
        })
    );

    await expect(provider.delete('Warm', TABLE_NAME, RESOURCE_TYPE, {})).resolves.toBeUndefined();
    expect(stub.attempts()).toBe(2);
  });

  it('WARNS once at default verbosity when it starts absorbing the refusal', async () => {
    const stub = stubDeleteFailingTimes(2, indexBusyError);

    await provider.delete('Warm', TABLE_NAME, RESOURCE_TYPE, {});

    expect(stub.attempts()).toBe(3);
    const refusalWarnings = warnings().filter((w) => w.includes('AWS refused DeleteTable'));
    expect(refusalWarnings).toHaveLength(1);
    expect(refusalWarnings[0]).toContain(TABLE_NAME);
    expect(refusalWarnings[0]).toContain('global secondary index');
    // verify.sh greps the destroy log for AWS's sentence, so cdkd's own warning must not contain
    // it.
    expect(refusalWarnings[0]).not.toContain('Cannot delete table while indexes are being');
  });

  it('counts the REMAINING attempts in the warning, not the whole retry budget', async () => {
    stubDeleteFailingTimes(1, indexBusyError);

    await provider.delete('Warm', TABLE_NAME, RESOURCE_TYPE, {});

    const refusalWarnings = warnings().filter((w) => w.includes('AWS refused DeleteTable'));
    expect(refusalWarnings).toHaveLength(1);
    expect(refusalWarnings[0]).toContain(
      `up to ${GLOBAL_TABLE_DELETE_INDEX_BUSY_MAX_RETRIES - 1} more attempts`
    );
    expect(refusalWarnings[0]).toContain(
      `up to ${DELETE_INDEX_BUSY_REARM_MAX_ATTEMPTS} DescribeTable polls`
    );
    expect(refusalWarnings[0]).not.toMatch(/\b60s\b/);
    expect(refusalWarnings[0]).toMatch(/will not give up for at least ~\d+ more minutes/);
  });

  it('does not warn when the delete succeeds first time', async () => {
    stubDeleteFailingTimes(0, indexBusyError);

    await provider.delete('Warm', TABLE_NAME, RESOURCE_TYPE, {});

    expect(warnings().filter((w) => w.includes('AWS refused DeleteTable'))).toHaveLength(0);
  });

  it('reads the sleep seam at CALL time, not when the retry options are built', async () => {
    // Set the seam inside the first refusal, after delete() has built its retry options.
    delete deleteTableRetryDelays.sleep;
    const sleepSpy = vi.fn(() => Promise.resolve());
    let attempts = 0;
    let deleted = false;
    mockSend.mockImplementation((command: unknown) => {
      if (command instanceof DescribeTableCommand) {
        return deleted ? Promise.reject(newRnf()) : Promise.resolve({ Table: LIVE_TABLE });
      }
      if (command instanceof DeleteTableCommand) {
        attempts += 1;
        if (attempts === 1) {
          deleteTableRetryDelays.sleep = sleepSpy;
          return Promise.reject(indexBusyError());
        }
        deleted = true;
        return Promise.resolve({});
      }
      return Promise.resolve({});
    });

    await provider.delete('Warm', TABLE_NAME, RESOURCE_TYPE, {});

    expect(attempts).toBe(2);
    expect(sleepSpy).toHaveBeenCalled();
  });
});

describe('DynamoDBGlobalTable index-busy delete retry: wall-clock budget (issue #1830)', () => {
  let provider: DynamoDBGlobalTableProvider;

  beforeEach(() => {
    vi.useFakeTimers();
    mockSend.mockReset();
    mockAutoScalingSend.mockReset();
    warnSpy.mockReset();
    mockAutoScalingSend.mockResolvedValue({ ScalableTargets: [], ScalingPolicies: [] });
    deleteTableRetryDelays.sleep = () => Promise.resolve();
    provider = new DynamoDBGlobalTableProvider();
  });

  afterEach(() => {
    delete deleteTableRetryDelays.sleep;
    vi.useRealTimers();
  });

  async function drive(settled: () => boolean, maxSeconds: number): Promise<number> {
    for (let second = 1; second <= maxSeconds; second++) {
      if (settled()) return second;
      await vi.advanceTimersByTimeAsync(1000);
    }
    return maxSeconds;
  }

  it('bounds the per-retry re-arm poll instead of re-running the 15-minute one', async () => {
    let deleteAttempts = 0;
    mockSend.mockImplementation((command: unknown) => {
      if (command instanceof DescribeTableCommand) {
        return Promise.resolve({
          Table: {
            ...LIVE_TABLE,
            // ACTIVE until the first delete, so the pre-delete gate never fires and only the
            // re-arm is measured.
            GlobalSecondaryIndexes: [
              { IndexName: 'gsi1', IndexStatus: deleteAttempts === 0 ? 'ACTIVE' : 'UPDATING' },
            ],
          },
        });
      }
      if (command instanceof DeleteTableCommand) {
        deleteAttempts += 1;
        return Promise.reject(indexBusyError());
      }
      return Promise.resolve({});
    });

    let settled = false;
    const outcome = provider
      .delete('Warm', TABLE_NAME, RESOURCE_TYPE, {})
      .then(
        () => 'resolved',
        () => 'rejected'
      )
      .finally(() => {
        settled = true;
      });

    // The window must stay below one unbounded 900s poll, or the test cannot tell bounded from
    // unbounded.
    const driveSeconds =
      GLOBAL_TABLE_DELETE_INDEX_BUSY_MAX_RETRIES * (DELETE_INDEX_BUSY_REARM_MAX_ATTEMPTS + 8) + 60;
    expect(driveSeconds).toBeLessThan(900);
    await drive(() => settled, driveSeconds);

    expect(settled).toBe(true);
    await expect(outcome).resolves.toBe('rejected');
    expect(deleteAttempts).toBe(1 + GLOBAL_TABLE_DELETE_INDEX_BUSY_MAX_RETRIES);
  });

  it('keeps waiting through a THROTTLED DescribeTable rather than treating it as settled', async () => {
    const throttle = (): Error =>
      Object.assign(new Error('Rate exceeded'), { name: 'ThrottlingException' });
    let describes = 0;
    let deleted = false;
    mockSend.mockImplementation((command: unknown) => {
      if (command instanceof DescribeTableCommand) {
        describes += 1;
        if (deleted) return Promise.reject(newRnf());
        if (describes === 1) {
          return Promise.resolve({
            Table: {
              ...LIVE_TABLE,
              GlobalSecondaryIndexes: [{ IndexName: 'gsi1', IndexStatus: 'UPDATING' }],
            },
          });
        }
        if (describes <= 4) return Promise.reject(throttle());
        return Promise.resolve({ Table: LIVE_TABLE });
      }
      if (command instanceof DeleteTableCommand) {
        deleted = true;
        return Promise.resolve({});
      }
      return Promise.resolve({});
    });

    let settled = false;
    const outcome = provider
      .delete('Warm', TABLE_NAME, RESOURCE_TYPE, {})
      .then(
        () => 'resolved',
        (e: unknown) => String(e)
      )
      .finally(() => {
        settled = true;
      });
    await drive(() => settled, 60);

    await expect(outcome).resolves.toBe('resolved');
    expect(
      mockSend.mock.calls
        .map((c) => c[0])
        .filter((c) => c instanceof DescribeTableCommand)
        .length
    ).toBeGreaterThanOrEqual(5);
  });

  it('WARNS and proceeds when the settle poll`s DescribeTable fails for another reason', async () => {
    let describes = 0;
    let deleted = false;
    mockSend.mockImplementation((command: unknown) => {
      if (command instanceof DescribeTableCommand) {
        describes += 1;
        if (deleted) return Promise.reject(newRnf());
        if (describes === 1) {
          return Promise.resolve({
            Table: {
              ...LIVE_TABLE,
              GlobalSecondaryIndexes: [{ IndexName: 'gsi1', IndexStatus: 'UPDATING' }],
            },
          });
        }
        // Shaped like an SDK error: code on `name`, account id and role ARN in the message, to
        // test redaction.
        return Promise.reject(
          Object.assign(
            new Error(
              'User: arn:aws:sts::123456789012:assumed-role/cdkd-deploy-role/cdkd-session is ' +
                'not authorized to perform: dynamodb:DescribeTable'
            ),
            { name: 'AccessDeniedException', $metadata: { httpStatusCode: 400 } }
          )
        );
      }
      if (command instanceof DeleteTableCommand) {
        deleted = true;
        return Promise.resolve({});
      }
      return Promise.resolve({});
    });

    let settled = false;
    const outcome = provider
      .delete('Warm', TABLE_NAME, RESOURCE_TYPE, {})
      .then(
        () => 'resolved',
        (e: unknown) => String(e)
      )
      .finally(() => {
        settled = true;
      });
    await drive(() => settled, 60);

    await expect(outcome).resolves.toBe('resolved');
    const stopped = warnings().filter((w) => w.includes('DescribeTable failed'));
    expect(stopped).toHaveLength(1);
    expect(stopped[0]).toContain('AccessDeniedException');
    expect(stopped[0]).not.toContain('123456789012');
    expect(stopped[0]).not.toContain('assumed-role');
  });
});

/** null means no on-demand ceiling; undefined would trigger the default parameter. */
const NO_ON_DEMAND = null;

function propsWithWarm(warm: unknown, maxRead: number | null = 50): Record<string, unknown> {
  return {
    TableName: TABLE_NAME,
    BillingMode: 'PAY_PER_REQUEST',
    AttributeDefinitions: [
      { AttributeName: 'pk', AttributeType: 'S' },
      { AttributeName: 'g1pk', AttributeType: 'S' },
    ],
    KeySchema: [{ AttributeName: 'pk', KeyType: 'HASH' }],
    GlobalSecondaryIndexes: [
      {
        IndexName: 'gsi1',
        KeySchema: [{ AttributeName: 'g1pk', KeyType: 'HASH' }],
        Projection: { ProjectionType: 'ALL' },
        ...(warm !== undefined && { WarmThroughput: warm }),
      },
    ],
    Replicas: [
      {
        Region: 'us-east-1',
        GlobalSecondaryIndexes: [
          {
            IndexName: 'gsi1',
            ...(maxRead !== null && {
              ReadOnDemandThroughputSettings: { MaxReadRequestUnits: maxRead },
            }),
          },
        ],
      },
    ],
  };
}

function stubLiveWarm(live: Record<string, unknown> | undefined): void {
  mockSend.mockImplementation((command: unknown) => {
    if (command instanceof DescribeTableCommand) {
      return Promise.resolve({
        Table: {
          TableName: TABLE_NAME,
          TableArn: TABLE_ARN,
          TableId: 'tid-1',
          TableStatus: 'ACTIVE',
          BillingModeSummary: { BillingMode: 'PAY_PER_REQUEST' },
          GlobalSecondaryIndexes: [
            {
              IndexName: 'gsi1',
              IndexStatus: 'ACTIVE',
              ...(live !== undefined && { WarmThroughput: live }),
            },
          ],
          Replicas: [{ RegionName: 'us-east-1', ReplicaStatus: 'ACTIVE' }],
        },
      });
    }
    return Promise.resolve({});
  });
}

describe('WarmThroughput on the wire (issue #1857)', () => {
  let provider: DynamoDBGlobalTableProvider;

  beforeEach(() => {
    mockSend.mockReset();
    mockAutoScalingSend.mockReset();
    warnSpy.mockReset();
    mockAutoScalingSend.mockResolvedValue({ ScalableTargets: [], ScalingPolicies: [] });
    provider = new DynamoDBGlobalTableProvider();
  });

  it('sends a quoted WarmThroughput as a NUMBER on update', async () => {
    stubLiveWarm({ ReadUnitsPerSecond: 12000, WriteUnitsPerSecond: 4000, Status: 'ACTIVE' });
    const previous = propsWithWarm({ ReadUnitsPerSecond: 12000 });
    const next = propsWithWarm({ ReadUnitsPerSecond: '15000' });

    await provider.update('Warm', TABLE_NAME, RESOURCE_TYPE, next, previous);

    const updates = gsiUpdateCommands();
    expect(updates).toHaveLength(1);
    const warm = updates[0]!.input.GlobalSecondaryIndexUpdates![0]!.Update!.WarmThroughput;
    expect(warm).toEqual({ ReadUnitsPerSecond: 15000 });
    expect(typeof warm!.ReadUnitsPerSecond).toBe('number');
    expect(JSON.stringify(warm)).toBe('{"ReadUnitsPerSecond":15000}');
  });

  it('sends a byte-identical block whether the template quoted the number or not', async () => {
    stubLiveWarm({ ReadUnitsPerSecond: 12000 });
    const capture = async (declaredRead: unknown): Promise<string> => {
      mockSend.mockClear();
      await provider.update(
        'Warm',
        TABLE_NAME,
        RESOURCE_TYPE,
        propsWithWarm({ ReadUnitsPerSecond: declaredRead }),
        propsWithWarm({ ReadUnitsPerSecond: 12000 })
      );
      return JSON.stringify(
        gsiUpdateCommands()[0]!.input.GlobalSecondaryIndexUpdates![0]!.Update!.WarmThroughput
      );
    };

    const quoted = await capture('15000');
    const numeric = await capture(15000);
    expect(quoted).toBe(numeric);
    expect(quoted).toBe('{"ReadUnitsPerSecond":15000}');
  });

  it('still sends an INCREASE — the guard must not swallow a real capacity change', async () => {
    stubLiveWarm({ ReadUnitsPerSecond: 12000, WriteUnitsPerSecond: 4000, Status: 'ACTIVE' });
    const previous = propsWithWarm({ ReadUnitsPerSecond: 12000 });
    const next = propsWithWarm({ ReadUnitsPerSecond: 20000 });

    await provider.update('Warm', TABLE_NAME, RESOURCE_TYPE, next, previous);

    const updates = gsiUpdateCommands();
    expect(updates).toHaveLength(1);
    expect(updates[0]!.input.GlobalSecondaryIndexUpdates![0]!.Update!.WarmThroughput).toEqual({
      ReadUnitsPerSecond: 20000,
    });
    expect(warnings().filter((w) => w.includes('decreasing WarmThroughput'))).toHaveLength(0);
  });

  it('refuses a DECREASE, names the property, and issues no UpdateTable for it', async () => {
    stubLiveWarm({ ReadUnitsPerSecond: 20000, WriteUnitsPerSecond: 4000, Status: 'ACTIVE' });
    // No on-demand ceilings, so the decrease is the index's only change and no call at all is
    // expected.
    const previous = propsWithWarm({ ReadUnitsPerSecond: 20000 }, NO_ON_DEMAND);
    const next = propsWithWarm({ ReadUnitsPerSecond: 12000 }, NO_ON_DEMAND);

    await provider.update('Warm', TABLE_NAME, RESOURCE_TYPE, next, previous);

    expect(gsiUpdateCommands()).toHaveLength(0);
    const decrease = warnings().filter((w) => w.includes('WarmThroughput was NOT sent'));
    expect(decrease).toHaveLength(1);
    expect(decrease[0]).toContain("GSI 'gsi1'");
    expect(decrease[0]).toContain('ReadUnitsPerSecond=12000');
    expect(decrease[0]).toContain('ReadUnitsPerSecond=20000');
    expect(warnings().filter((w) => w.includes('KeySchema / Projection are immutable'))).toEqual(
      []
    );
  });

  it('applies the rest of the index change while refusing only the decrease', async () => {
    stubLiveWarm({ ReadUnitsPerSecond: 20000, Status: 'ACTIVE' });
    const previous = propsWithWarm({ ReadUnitsPerSecond: 20000 }, 50);
    const next = propsWithWarm({ ReadUnitsPerSecond: 12000 }, 99);

    await provider.update('Warm', TABLE_NAME, RESOURCE_TYPE, next, previous);

    const updates = gsiUpdateCommands();
    expect(updates).toHaveLength(1);
    const update = updates[0]!.input.GlobalSecondaryIndexUpdates![0]!.Update!;
    expect(update.OnDemandThroughput).toEqual({ MaxReadRequestUnits: 99 });
    expect(update.WarmThroughput).toBeUndefined();
  });

  it('sends WarmThroughput on a newly ADDED index, which has no live value to decrease from', async () => {
    stubLiveWarm(undefined);
    const previous = propsWithWarm(undefined);
    (previous['GlobalSecondaryIndexes'] as unknown[]).length = 0;
    const next = propsWithWarm({ ReadUnitsPerSecond: '18000' });

    await provider.update('Warm', TABLE_NAME, RESOURCE_TYPE, next, previous);

    const creates = mockSend.mock.calls
      .map((c) => c[0])
      .filter(
        (c): c is UpdateTableCommand =>
          c instanceof UpdateTableCommand &&
          (c.input.GlobalSecondaryIndexUpdates ?? []).some((u) => u.Create !== undefined)
      );
    expect(creates).toHaveLength(1);
    expect(creates[0]!.input.GlobalSecondaryIndexUpdates![0]!.Create!.WarmThroughput).toEqual({
      ReadUnitsPerSecond: 18000,
    });
  });

  it('refuses an unusable block on create, naming the property instead of forwarding it', async () => {
    mockSend.mockResolvedValue({
      Table: { TableName: TABLE_NAME, TableArn: TABLE_ARN, TableId: 'tid-1', TableStatus: 'ACTIVE' },
    });

    await provider.create('Warm', RESOURCE_TYPE, propsWithWarm({ ReadUnitsPerSecond: { Ref: 'X' } }));

    const creates = mockSend.mock.calls
      .map((c) => c[0])
      .filter((c): c is CreateTableCommand => c instanceof CreateTableCommand);
    expect(creates).toHaveLength(1);
    expect(creates[0]!.input.GlobalSecondaryIndexes![0]!.WarmThroughput).toBeUndefined();
    const refusal = warnings().filter((w) => w.includes('WarmThroughput is declared but no member'));
    expect(refusal).toHaveLength(1);
    expect(refusal[0]).toContain("GSI 'gsi1'");
    expect(refusal[0]).toContain('ReadUnitsPerSecond');
  });

  it('sends the usable half of a partial block on create and names the dropped half', async () => {
    mockSend.mockResolvedValue({
      Table: { TableName: TABLE_NAME, TableArn: TABLE_ARN, TableId: 'tid-1', TableStatus: 'ACTIVE' },
    });

    await provider.create(
      'Warm',
      RESOURCE_TYPE,
      propsWithWarm({ ReadUnitsPerSecond: '12000', WriteUnitsPerSecond: { Ref: 'X' } })
    );

    const creates = mockSend.mock.calls
      .map((c) => c[0])
      .filter((c): c is CreateTableCommand => c instanceof CreateTableCommand);
    expect(creates[0]!.input.GlobalSecondaryIndexes![0]!.WarmThroughput).toEqual({
      ReadUnitsPerSecond: 12000,
    });
    const dropped = warnings().filter((w) => w.includes('WarmThroughput.WriteUnitsPerSecond'));
    expect(dropped).toHaveLength(1);
    expect(dropped[0]).toContain('was DROPPED');
    expect(dropped[0]).toContain('ReadUnitsPerSecond is still sent');
  });
});

function provisionedPropsWithWarm(
  billingMode: 'PROVISIONED' | 'PAY_PER_REQUEST',
  warm: unknown,
  readCapacity = 5
): Record<string, unknown> {
  return {
    TableName: TABLE_NAME,
    BillingMode: billingMode,
    AttributeDefinitions: [
      { AttributeName: 'pk', AttributeType: 'S' },
      { AttributeName: 'g1pk', AttributeType: 'S' },
    ],
    KeySchema: [{ AttributeName: 'pk', KeyType: 'HASH' }],
    GlobalSecondaryIndexes: [
      {
        IndexName: 'gsi1',
        KeySchema: [{ AttributeName: 'g1pk', KeyType: 'HASH' }],
        Projection: { ProjectionType: 'ALL' },
        WriteProvisionedThroughputSettings: {
          WriteCapacityAutoScalingSettings: { MinCapacity: 1, MaxCapacity: 10 },
        },
        ...(warm !== undefined && { WarmThroughput: warm }),
      },
    ],
    Replicas: [
      {
        Region: 'us-east-1',
        GlobalSecondaryIndexes: [
          {
            IndexName: 'gsi1',
            ReadProvisionedThroughputSettings: { ReadCapacityUnits: readCapacity },
          },
        ],
      },
    ],
  };
}

function stubLiveFlipWarm(live: Record<string, unknown> | undefined): void {
  mockSend.mockImplementation((command: unknown) => {
    if (command instanceof DescribeTableCommand) {
      return Promise.resolve({
        Table: {
          TableName: TABLE_NAME,
          TableArn: TABLE_ARN,
          TableId: 'tid-1',
          TableStatus: 'ACTIVE',
          BillingModeSummary: { BillingMode: 'PAY_PER_REQUEST' },
          GlobalSecondaryIndexes: [
            {
              IndexName: 'gsi1',
              IndexStatus: 'ACTIVE',
              ...(live !== undefined && { WarmThroughput: live }),
            },
          ],
          Replicas: [{ RegionName: 'us-east-1', ReplicaStatus: 'ACTIVE' }],
        },
      });
    }
    return Promise.resolve({});
  });
}

const billingFlipIndexUpdates = (): Array<Record<string, unknown>> => {
  const flip = mockSend.mock.calls
    .map((c) => c[0])
    .find(
      (c): c is UpdateTableCommand =>
        c instanceof UpdateTableCommand && c.input.BillingMode !== undefined
    );
  return (flip?.input.GlobalSecondaryIndexUpdates ?? []) as Array<Record<string, unknown>>;
};

describe('WarmThroughput on the billing-flip ride-along (issue #1857)', () => {
  let provider: DynamoDBGlobalTableProvider;

  beforeEach(() => {
    mockSend.mockReset();
    mockAutoScalingSend.mockReset();
    warnSpy.mockReset();
    mockAutoScalingSend.mockResolvedValue({ ScalableTargets: [], ScalingPolicies: [] });
    provider = new DynamoDBGlobalTableProvider();
  });

  it('rides a changed WarmThroughput along with the flip when it is an INCREASE', async () => {
    stubLiveFlipWarm({ ReadUnitsPerSecond: 12000, Status: 'ACTIVE' });
    const previous = provisionedPropsWithWarm('PAY_PER_REQUEST', { ReadUnitsPerSecond: 12000 });
    const next = provisionedPropsWithWarm('PROVISIONED', { ReadUnitsPerSecond: 20000 });

    await provider.update('Warm', TABLE_NAME, RESOURCE_TYPE, next, previous);

    const updates = billingFlipIndexUpdates();
    expect(updates).toHaveLength(1);
    const update = updates[0]!['Update'] as Record<string, unknown>;
    expect(update['IndexName']).toBe('gsi1');
    expect(update['ProvisionedThroughput']).toBeDefined();
    expect(update['WarmThroughput']).toEqual({ ReadUnitsPerSecond: 20000 });
  });

  it('does NOT ride a DECREASE along, and still carries the ProvisionedThroughput the flip needs', async () => {
    stubLiveFlipWarm({ ReadUnitsPerSecond: 20000, Status: 'ACTIVE' });
    const previous = provisionedPropsWithWarm('PAY_PER_REQUEST', { ReadUnitsPerSecond: 20000 });
    const next = provisionedPropsWithWarm('PROVISIONED', { ReadUnitsPerSecond: 12000 });

    await provider.update('Warm', TABLE_NAME, RESOURCE_TYPE, next, previous);

    const updates = billingFlipIndexUpdates();
    expect(updates).toHaveLength(1);
    const update = updates[0]!['Update'] as Record<string, unknown>;
    expect(update['IndexName']).toBe('gsi1');
    expect(update['ProvisionedThroughput']).toBeDefined();
    expect(update['WarmThroughput']).toBeUndefined();

    const refusal = warnings().filter((w) => w.includes('WarmThroughput was NOT sent'));
    expect(refusal).toHaveLength(1);
    expect(refusal[0]).toContain("GSI 'gsi1'");
    expect(refusal[0]).toContain('ReadUnitsPerSecond=12000');
    expect(refusal[0]).toContain('ReadUnitsPerSecond=20000');
    expect(refusal[0]).not.toContain('(none)');
  });

  it('skips the live-warm baseline for an index whose live block carries only Status', async () => {
    stubLiveFlipWarm({ Status: 'UPDATING' });
    const previous = provisionedPropsWithWarm('PAY_PER_REQUEST', { ReadUnitsPerSecond: 20000 });
    const next = provisionedPropsWithWarm('PROVISIONED', { ReadUnitsPerSecond: 12000 });

    await provider.update('Warm', TABLE_NAME, RESOURCE_TYPE, next, previous);

    const update = billingFlipIndexUpdates()[0]!['Update'] as Record<string, unknown>;
    expect(update['WarmThroughput']).toEqual({ ReadUnitsPerSecond: 12000 });
    expect(warnings().filter((w) => w.includes('WarmThroughput was NOT sent'))).toHaveLength(0);
  });
});

describe('toFiniteNumber whitespace parity with the shared WarmThroughput rule', () => {
  let provider: DynamoDBGlobalTableProvider;

  beforeEach(() => {
    mockSend.mockReset();
    mockAutoScalingSend.mockReset();
    warnSpy.mockReset();
    mockAutoScalingSend.mockResolvedValue({ ScalableTargets: [], ScalingPolicies: [] });
    mockSend.mockResolvedValue({
      Table: { TableName: TABLE_NAME, TableArn: TABLE_ARN, TableId: 'tid-1', TableStatus: 'ACTIVE' },
    });
    provider = new DynamoDBGlobalTableProvider();
  });

  const createdIndex = (): Record<string, unknown> => {
    const creates = mockSend.mock.calls
      .map((c) => c[0])
      .filter((c): c is CreateTableCommand => c instanceof CreateTableCommand);
    expect(creates).toHaveLength(1);
    return creates[0]!.input.GlobalSecondaryIndexes![0]! as unknown as Record<string, unknown>;
  };

  it('refuses a WHITESPACE-only on-demand ceiling instead of sending zero', async () => {
    await provider.create(
      'Warm',
      RESOURCE_TYPE,
      propsWithWarm(undefined, '   ' as unknown as number)
    );

    expect(createdIndex()['OnDemandThroughput']).toBeUndefined();
    const unresolved = warnings().filter((w) => w.includes('MaxReadRequestUnits'));
    expect(unresolved.length).toBeGreaterThanOrEqual(1);
  });

  it('still accepts a QUOTED numeric ceiling — the guard must not refuse a real template', async () => {
    await provider.create('Warm', RESOURCE_TYPE, propsWithWarm(undefined, '77' as unknown as number));

    expect(createdIndex()['OnDemandThroughput']).toEqual({ MaxReadRequestUnits: 77 });
    expect(warnings().filter((w) => w.includes('MaxReadRequestUnits'))).toHaveLength(0);
  });

  it('agrees with the shared WarmThroughput coercion on the same bag', async () => {
    await provider.create(
      'Warm',
      RESOURCE_TYPE,
      propsWithWarm({ ReadUnitsPerSecond: '   ' }, '   ' as unknown as number)
    );

    const index = createdIndex();
    expect(index['OnDemandThroughput']).toBeUndefined();
    expect(index['WarmThroughput']).toBeUndefined();
  });
});
