import { describe, it, expect, vi, beforeEach, afterEach } from 'vite-plus/test';
import type { DescribeTableCommandOutput } from '@aws-sdk/client-dynamodb';
import {
  DescribeTableCommand,
  DeleteTableCommand,
  ResourceInUseException,
  ResourceNotFoundException,
} from '@aws-sdk/client-dynamodb';

const { mockSend, mockAutoScalingSend, retrySpy, settleSpy } = vi.hoisted(() => ({
  mockSend: vi.fn(),
  mockAutoScalingSend: vi.fn(),
  retrySpy: vi.fn(),
  settleSpy: vi.fn(),
}));

vi.mock('../../../src/provisioning/dynamodb-index-busy-delete.js', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('../../../src/provisioning/dynamodb-index-busy-delete.js')>();
  return {
    ...actual,
    deleteTableWithIndexBusyRetry: (opts: Parameters<typeof actual.deleteTableWithIndexBusyRetry>[0]) => {
      retrySpy(opts);
      return actual.deleteTableWithIndexBusyRetry(opts);
    },
    waitForIndexesSettled: (opts: Parameters<typeof actual.waitForIndexesSettled>[0]) => {
      settleSpy(opts);
      return actual.waitForIndexesSettled(opts);
    },
  };
});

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
  const actual =
    await vi.importActual<typeof import('@aws-sdk/client-application-auto-scaling')>(
      '@aws-sdk/client-application-auto-scaling'
    );
  return {
    ...actual,
    ApplicationAutoScalingClient: vi.fn(() => ({
      send: mockAutoScalingSend,
    })),
  };
});

import {
  DELETE_INDEX_BUSY_REARM_MAX_ATTEMPTS,
  DELETE_INDEX_WAIT_PROCEED_NOTE,
  GLOBAL_TABLE_DELETE_INDEX_BUSY_MAX_RETRIES,
  INDEX_SETTLE_POLL_INTERVAL_MS,
  TABLE_DELETE_INDEX_BUSY_MAX_RETRIES,
  VECTOR_INDEX_BUSY_REARM_MAX_ATTEMPTS,
  deleteTableWithIndexBusyRetry,
  hasTransitionalIndex,
  indexBusyRetryWarning,
  isIndexBusyDeleteError,
  waitForIndexesSettled,
} from '../../../src/provisioning/dynamodb-index-busy-delete.js';
import { DEFAULT_RESOURCE_TIMEOUT_MS } from '../../../src/deployment/deploy-engine.js';
import {
  DYNAMODB_DELETE_BUDGET_MS,
  DYNAMODB_DELETE_DEADLINE_MARGIN_MS,
} from '../../../src/provisioning/providers/dynamodb-delete-budget.js';
import { ElapsedBudget } from '../../../src/utils/elapsed-budget.js';
import { isRetryableTransientError } from '../../../src/deployment/retryable-errors.js';
import type { Logger } from '../../../src/types/config.js';
import {
  DynamoDBTableProvider,
  TABLE_ACTIVE_WAIT_ATTEMPTS,
  deleteTableRetryDelays as tableDeleteDelays,
} from '../../../src/provisioning/providers/dynamodb-table-provider.js';
import {
  DynamoDBGlobalTableProvider,
  TABLE_GONE_WAIT_ATTEMPTS,
  deleteTableRetryDelays as globalTableDeleteDelays,
} from '../../../src/provisioning/providers/dynamodb-globaltable-provider.js';

const INDEX_BUSY_MESSAGE =
  'Attempt to change a resource which is still in use: Cannot delete table while ' +
  'indexes are being created, updated, or deleted.';

describe('isIndexBusyDeleteError (the ONE classifier, issues #1830 / #1931)', () => {
  it.each([
    ['AWS`s verbatim refusal', INDEX_BUSY_MESSAGE, true],
    [
      'the same clause upper-cased (the wrapper prefix`s casing is not ours)',
      INDEX_BUSY_MESSAGE.toUpperCase(),
      true,
    ],
    [
      'the clause without AWS`s trailing status list (which AWS may reword)',
      'Cannot delete table while indexes are being changed',
      true,
    ],
    [
      'a table still being created — same exception NAME, never self-clearing',
      'Attempt to change a resource which is still in use: Table is being created: t',
      false,
    ],
    [
      'a table already existing — same exception NAME, never self-clearing',
      'Attempt to change a resource which is still in use: Table already exists: t',
      false,
    ],
    [
      'the generic in-use prefix ALONE (a prefix-keyed classifier would say yes)',
      'Attempt to change a resource which is still in use:',
      false,
    ],
    ['a table-not-found', 'Requested resource not found: Table: t not found', false],
    ['a throttle', 'Throughput exceeds the current capacity of your table', false],
    ['an empty message', '', false],
  ])('%s', (_name, message, expected) => {
    expect(isIndexBusyDeleteError(message)).toBe(expected);
  });
});

describe('hasTransitionalIndex (the CONDITION the re-arm waits on)', () => {
  it.each([
    ['no index list at all', undefined, false],
    ['an empty list', [], false],
    ['every index ACTIVE', [{ IndexStatus: 'ACTIVE' }], false],
    ['a CREATING index', [{ IndexStatus: 'ACTIVE' }, { IndexStatus: 'CREATING' }], true],
    ['an UPDATING index', [{ IndexStatus: 'UPDATING' }], true],
    ['a DELETING index (it reports until it is gone)', [{ IndexStatus: 'DELETING' }], true],
    ['an absent status (a partial response is not a reason to wait)', [{}], false],
    ['an unrecognized status', [{ IndexStatus: 'SOMETHING_NEW' }], false],
  ])('%s', (_name, indexes, expected) => {
    expect(hasTransitionalIndex(indexes as { IndexStatus?: string }[] | undefined)).toBe(expected);
  });
});

describe('indexBusyRetryWarning (the ONE line printed at default verbosity)', () => {
  const firstRetryLine = (maxRetries = TABLE_DELETE_INDEX_BUSY_MAX_RETRIES): string =>
    indexBusyRetryWarning({
      typeLabel: 'table',
      logicalId: 'Orders',
      physicalId: 'orders-table',
      attemptNumber: 2,
      maxRetries,
    });

  it('derives the remaining attempts from the CALLER`s budget rather than spelling it', () => {
    const first = firstRetryLine();
    expect(first).toContain(`up to ${TABLE_DELETE_INDEX_BUSY_MAX_RETRIES - 1} more attempts`);
    expect(first).toContain(`up to ${DELETE_INDEX_BUSY_REARM_MAX_ATTEMPTS} DescribeTable polls`);
    expect(first).toContain('DynamoDB table Orders');
    expect(first).toContain('orders-table');

    expect(firstRetryLine(GLOBAL_TABLE_DELETE_INDEX_BUSY_MAX_RETRIES)).toContain(
      `up to ${GLOBAL_TABLE_DELETE_INDEX_BUSY_MAX_RETRIES - 1} more attempts`
    );
  });

  it('attaches the settle budget to a count that INCLUDES the announced attempt', () => {
    const first = firstRetryLine();
    expect(first).toContain(
      `this attempt plus up to ${TABLE_DELETE_INDEX_BUSY_MAX_RETRIES - 1} more attempts`
    );
    expect(first).toContain(
      `each one first waits up to ${DELETE_INDEX_BUSY_REARM_MAX_ATTEMPTS} DescribeTable polls`
    );
    expect(first).not.toContain('more attempts, each preceded by');
  });

  it('derives the poll INTERVAL too, so the sentence cannot disagree with itself', () => {
    expect(firstRetryLine()).toContain(
      `polls ~${INDEX_SETTLE_POLL_INTERVAL_MS / 1000}s apart`
    );
  });

  it('clamps, so an attempt past the budget cannot print 0 or a negative count', () => {
    const past = indexBusyRetryWarning({
      typeLabel: 'table',
      logicalId: 'Orders',
      physicalId: 'orders-table',
      attemptNumber: TABLE_DELETE_INDEX_BUSY_MAX_RETRIES + 5,
      maxRetries: TABLE_DELETE_INDEX_BUSY_MAX_RETRIES,
    });
    expect(past).toContain('up to 0 more attempts');
    expect(past).not.toMatch(/-\d/);
    expect(past).toContain('at least ~1 more minutes');
  });

  it('states how long cdkd will NOT GIVE UP for, as a floor derived from the constants', () => {
    const firstRetryMinutes = Math.round(
      (TABLE_DELETE_INDEX_BUSY_MAX_RETRIES *
        DELETE_INDEX_BUSY_REARM_MAX_ATTEMPTS *
        INDEX_SETTLE_POLL_INTERVAL_MS) /
        60_000
    );
    const first = firstRetryLine();
    expect(first).toContain(`will not give up for at least ~${firstRetryMinutes} more minutes`);

    expect(first).not.toContain('can keep retrying for at least');

    expect(
      indexBusyRetryWarning({
        typeLabel: 'table',
        logicalId: 'Orders',
        physicalId: 'orders-table',
        attemptNumber: TABLE_DELETE_INDEX_BUSY_MAX_RETRIES,
        maxRetries: TABLE_DELETE_INDEX_BUSY_MAX_RETRIES,
      })
    ).toContain(
      `at least ~${Math.round(
        (2 * DELETE_INDEX_BUSY_REARM_MAX_ATTEMPTS * INDEX_SETTLE_POLL_INTERVAL_MS) / 60_000
      )} more minutes`
    );
  });

  it('names the caller`s resource type, so neither provider claims the other`s', () => {
    const gt = indexBusyRetryWarning({
      typeLabel: 'GlobalTable',
      logicalId: 'Warm',
      physicalId: 'warm-table',
      attemptNumber: 2,
      maxRetries: GLOBAL_TABLE_DELETE_INDEX_BUSY_MAX_RETRIES,
    });
    expect(gt).toContain('DynamoDB GlobalTable Warm');
  });

  it('never quotes AWS`s own sentence', () => {
    expect(
      firstRetryLine()
    ).not.toContain('Cannot delete table while indexes are being');
  });
});

describe('the two per-type budget constants (issue #1950)', () => {
  /**
   * A poll costs the sleep interval plus a DescribeTable round trip; never price it at the
   * interval alone.
   */
  const MEASURED_POLL_RTT_MS = 200;
  const PESSIMISTIC_POLL_RTT_MS = 500;
  const TABLE_ACTIVE_WAIT_POLLS = TABLE_ACTIVE_WAIT_ATTEMPTS;
  /** AWS takes ~8 min to create a GSI even on a five-item table. */
  const MEASURED_FLOOR_MS = 8 * 60_000;

  const silent: Logger = {
    debug: () => {},
    info: () => {},
    warn: () => {},
    error: () => {},
  };

  async function measureLoop(maxRetries: number): Promise<{
    attempts: number;
    reArms: number;
    backoffMs: number;
  }> {
    let attempts = 0;
    let reArms = 0;
    let backoffMs = 0;
    await expect(
      deleteTableWithIndexBusyRetry({
        logicalId: 'Orders',
        physicalId: 'orders-table',
        typeLabel: 'table',
        logger: silent,
        maxRetries,
        deleteTable: () => {
          attempts += 1;
          return Promise.reject(
            new ResourceInUseException({ message: INDEX_BUSY_MESSAGE, $metadata: {} })
          );
        },
        reArm: () => {
          reArms += 1;
          return Promise.resolve();
        },
        // `withRetry` splits each delay into <=1s sleeps, so the backoff is the SUM of the calls.
        sleepSeam: {
          sleep: (ms: number) => {
            backoffMs += ms;
            return Promise.resolve();
          },
        },
      })
    ).rejects.toThrow(INDEX_BUSY_MESSAGE);
    return { attempts, reArms, backoffMs };
  }

  function loopMs(pollRttMs: number, measured: { reArms: number; backoffMs: number }): number {
    return (
      measured.reArms *
        DELETE_INDEX_BUSY_REARM_MAX_ATTEMPTS *
        (INDEX_SETTLE_POLL_INTERVAL_MS + pollRttMs) +
      measured.backoffMs
    );
  }

  function drainedBudget(): ElapsedBudget {
    let t = 0;
    const budget = new ElapsedBudget(60_000, () => t);
    t += 120_000;
    return budget;
  }

  async function observeGlobalTablePreDeleteGatePolls(budget?: ElapsedBudget): Promise<number> {
    mockSend.mockReset();
    settleSpy.mockReset();
    mockSend.mockImplementation(() =>
      Promise.resolve({
        Table: { TableName: 'shared-table', GlobalSecondaryIndexes: [{ IndexStatus: 'ACTIVE' }] },
      })
    );
    await (
      new DynamoDBGlobalTableProvider() as unknown as {
        waitForIndexesActive: (
          physicalId: string,
          logicalId: string,
          opts?: { budget?: ElapsedBudget }
        ) => Promise<void>;
      }
    ).waitForIndexesActive('shared-table', 'Warm', ...(budget ? [{ budget }] : []));
    const polls = settleSpy.mock.calls.at(-1)?.[0]?.maxAttempts as number | undefined;
    expect(polls).toBeGreaterThan(0);
    return polls as number;
  }

  it('spends exactly `1 + budget` attempts and one re-arm per retry', async () => {
    const table = await measureLoop(TABLE_DELETE_INDEX_BUSY_MAX_RETRIES);
    expect(table.attempts).toBe(1 + TABLE_DELETE_INDEX_BUSY_MAX_RETRIES);
    expect(table.reArms).toBe(TABLE_DELETE_INDEX_BUSY_MAX_RETRIES);

    const globalTable = await measureLoop(GLOBAL_TABLE_DELETE_INDEX_BUSY_MAX_RETRIES);
    expect(globalTable.attempts).toBe(1 + GLOBAL_TABLE_DELETE_INDEX_BUSY_MAX_RETRIES);
    expect(globalTable.reArms).toBe(GLOBAL_TABLE_DELETE_INDEX_BUSY_MAX_RETRIES);
  });

  it('Table: covers a backfill well past the FLOOR case the budget used to stop at', async () => {
    const measured = await measureLoop(TABLE_DELETE_INDEX_BUSY_MAX_RETRIES);
    expect(loopMs(MEASURED_POLL_RTT_MS, measured)).toBeGreaterThanOrEqual(2 * MEASURED_FLOOR_MS);
  });

  it('Table: the whole DELETE path stays under the per-resource deadline', async () => {
    const measured = await measureLoop(TABLE_DELETE_INDEX_BUSY_MAX_RETRIES);
    const deletePathMs = (pollRttMs: number): number =>
      loopMs(pollRttMs, measured) +
      TABLE_ACTIVE_WAIT_POLLS * (INDEX_SETTLE_POLL_INTERVAL_MS + pollRttMs);

    expect(deletePathMs(MEASURED_POLL_RTT_MS)).toBeLessThan((DEFAULT_RESOURCE_TIMEOUT_MS * 2) / 3);

    expect(deletePathMs(PESSIMISTIC_POLL_RTT_MS)).toBeLessThan(
      DEFAULT_RESOURCE_TIMEOUT_MS - 5 * 60_000
    );
  });

  it('GlobalTable: the budget still clears the FLOOR the retry exists for', async () => {
    const measured = await measureLoop(GLOBAL_TABLE_DELETE_INDEX_BUSY_MAX_RETRIES);
    expect(loopMs(MEASURED_POLL_RTT_MS, measured)).toBeGreaterThan(MEASURED_FLOOR_MS);
  });

  it('GlobalTable: the #1521 gate PLUS the loop stays under the deadline', async () => {
    const gatePolls = await observeGlobalTablePreDeleteGatePolls();
    const measured = await measureLoop(GLOBAL_TABLE_DELETE_INDEX_BUSY_MAX_RETRIES);
    const gateMs = gatePolls * (INDEX_SETTLE_POLL_INTERVAL_MS + MEASURED_POLL_RTT_MS);
    const exhaustedBudgetWorstCaseMs = gateMs + loopMs(MEASURED_POLL_RTT_MS, measured);

    // Only a one-minute margin: the pre-delete gate alone uses ~18 of the 30 minutes.
    expect(exhaustedBudgetWorstCaseMs).toBeLessThan(DEFAULT_RESOURCE_TIMEOUT_MS - 60_000);

    const goneWaitMs =
      TABLE_GONE_WAIT_ATTEMPTS * (INDEX_SETTLE_POLL_INTERVAL_MS + MEASURED_POLL_RTT_MS);
    expect(exhaustedBudgetWorstCaseMs + goneWaitMs).toBeGreaterThan(DEFAULT_RESOURCE_TIMEOUT_MS);
    expect(DYNAMODB_DELETE_BUDGET_MS).toBeLessThan(exhaustedBudgetWorstCaseMs + goneWaitMs);
    expect(DYNAMODB_DELETE_BUDGET_MS + DYNAMODB_DELETE_DEADLINE_MARGIN_MS).toBeLessThanOrEqual(
      DEFAULT_RESOURCE_TIMEOUT_MS
    );

    expect(await observeGlobalTablePreDeleteGatePolls(drainedBudget())).toBeLessThan(gatePolls);

    const atTableBudget = await measureLoop(TABLE_DELETE_INDEX_BUSY_MAX_RETRIES);
    expect(gateMs + loopMs(MEASURED_POLL_RTT_MS, atTableBudget)).toBeGreaterThan(
      DEFAULT_RESOURCE_TIMEOUT_MS
    );
  });

  it('states what proceeding costs on the delete path, not the auto-scaling one', () => {
    expect(DELETE_INDEX_WAIT_PROCEED_NOTE).toContain('DeleteTable goes ahead anyway');
  });

  it('gives each provider its OWN sleep seam rather than one shared object', () => {
    expect(tableDeleteDelays).not.toBe(globalTableDeleteDelays);

    const previousTable = tableDeleteDelays.sleep;
    const previousGlobal = globalTableDeleteDelays.sleep;
    const marker = () => Promise.resolve();
    try {
      tableDeleteDelays.sleep = marker;
      expect(globalTableDeleteDelays.sleep).not.toBe(marker);
    } finally {
      if (previousTable === undefined) delete tableDeleteDelays.sleep;
      else tableDeleteDelays.sleep = previousTable;
      if (previousGlobal === undefined) delete globalTableDeleteDelays.sleep;
      else globalTableDeleteDelays.sleep = previousGlobal;
    }
  });
});

describe('waitForIndexesSettled (the bounded re-arm poll)', () => {
  function recordingLogger(): {
    logger: Logger;
    warns: string[];
    debugs: string[];
  } {
    const warns: string[] = [];
    const debugs: string[] = [];
    const logger: Logger = {
      debug: (m: string) => {
        debugs.push(m);
      },
      info: () => {},
      warn: (m: string) => {
        warns.push(m);
      },
      error: () => {},
    };
    return { logger, warns, debugs };
  }

  const BASE = {
    tableName: 'orders-table',
    logicalId: 'Orders',
    maxAttempts: 60,
    proceedNote: DELETE_INDEX_WAIT_PROCEED_NOTE,
  };

  it('returns WITHOUT warning when the table is already gone', async () => {
    const { logger, warns, debugs } = recordingLogger();
    let describes = 0;

    await waitForIndexesSettled({
      ...BASE,
      logger,
      describeTable: () => {
        describes += 1;
        return Promise.reject(new ResourceNotFoundException({ message: 'gone', $metadata: {} }));
      },
    });

    expect(describes).toBe(1);
    expect(warns).toEqual([]);
    expect(debugs.some((d) => d.includes('no longer exists'))).toBe(true);
  });

  it('warns naming the exhausted budget when no index ever settles', async () => {
    vi.useFakeTimers();
    try {
      const { logger, warns } = recordingLogger();
      let describes = 0;
      const pending = waitForIndexesSettled({
        ...BASE,
        maxAttempts: 3,
        logger,
        describeTable: () => {
          describes += 1;
          return Promise.resolve({
            Table: { GlobalSecondaryIndexes: [{ IndexName: 'gsi1', IndexStatus: 'CREATING' }] },
          } as unknown as DescribeTableCommandOutput);
        },
      });
      await vi.advanceTimersByTimeAsync(10_000);
      await pending;

      expect(describes).toBe(3);
      expect(warns).toHaveLength(1);
      expect(warns[0]).toContain('did not all reach ACTIVE within 3 DescribeTable polls');
      const pollSeconds = INDEX_SETTLE_POLL_INTERVAL_MS / 1000;
      expect(warns[0]).toContain(`~${pollSeconds}s apart`);
      expect(warns[0]).toContain(`a little over ${3 * pollSeconds}s of wall clock`);
      expect(warns[0]).toContain(DELETE_INDEX_WAIT_PROCEED_NOTE);
    } finally {
      vi.useRealTimers();
    }
  });

  it('coerces a non-Error throw instead of printing `undefined`', async () => {
    const { logger, warns, debugs } = recordingLogger();

    await waitForIndexesSettled({
      ...BASE,
      logger,
      describeTable: () => Promise.reject('dynamodb exploded'),
    });

    expect(debugs.some((d) => d.includes('dynamodb exploded'))).toBe(true);
    expect(warns).toHaveLength(1);
    expect(warns[0]).not.toContain('undefined');
    expect(warns[0]).toContain('(string)');
  });

  it('keeps AWS`s raw message out of the default-verbosity warning', async () => {
    const denied = Object.assign(
      new Error(
        'User: arn:aws:sts::123456789012:assumed-role/cdkd-deploy-role/cdkd-session is not ' +
          'authorized to perform: dynamodb:DescribeTable on resource: orders-table'
      ),
      { name: 'AccessDeniedException' }
    );
    const { logger, warns, debugs } = recordingLogger();

    await waitForIndexesSettled({ ...BASE, logger, describeTable: () => Promise.reject(denied) });

    expect(warns).toHaveLength(1);
    expect(warns[0]).toContain('AccessDeniedException');
    expect(warns[0]).not.toContain('123456789012');
    expect(warns[0]).not.toContain('assumed-role');
    expect(warns[0]).toContain(DELETE_INDEX_WAIT_PROCEED_NOTE);
    expect(debugs.some((d) => d.includes('123456789012'))).toBe(true);
  });
});

describe('both DynamoDB providers route DeleteTable through the shared retry', () => {
  beforeEach(() => {
    mockSend.mockReset();
    mockAutoScalingSend.mockReset();
    retrySpy.mockReset();
    settleSpy.mockReset();
    mockAutoScalingSend.mockResolvedValue({ ScalableTargets: [], ScalingPolicies: [] });
    tableDeleteDelays.sleep = () => Promise.resolve();
    globalTableDeleteDelays.sleep = () => Promise.resolve();
  });

  afterEach(() => {
    delete tableDeleteDelays.sleep;
    delete globalTableDeleteDelays.sleep;
  });

  function stubOneRefusal(): { deletes: () => number } {
    let deletes = 0;
    let deleted = false;
    mockSend.mockImplementation((command: unknown) => {
      if (command instanceof DescribeTableCommand) {
        return deleted
          ? Promise.reject(new ResourceNotFoundException({ message: 'gone', $metadata: {} }))
          : Promise.resolve({
              Table: {
                TableName: 'shared-table',
                TableStatus: 'ACTIVE',
                GlobalSecondaryIndexes: [{ IndexName: 'gsi1', IndexStatus: 'ACTIVE' }],
                Replicas: [{ RegionName: 'us-east-1', ReplicaStatus: 'ACTIVE' }],
              },
            });
      }
      if (command instanceof DeleteTableCommand) {
        deletes += 1;
        if (deletes === 1) {
          return Promise.reject(
            new ResourceInUseException({ message: INDEX_BUSY_MESSAGE, $metadata: {} })
          );
        }
        deleted = true;
        return Promise.resolve({});
      }
      return Promise.resolve({});
    });
    return { deletes: () => deletes };
  }

  it('AWS::DynamoDB::Table', async () => {
    const stub = stubOneRefusal();

    await new DynamoDBTableProvider().delete(
      'Orders',
      'shared-table',
      'AWS::DynamoDB::Table',
      {}
    );

    expect(stub.deletes()).toBe(2);
    expect(retrySpy).toHaveBeenCalledTimes(1);
    expect(retrySpy.mock.calls[0]?.[0]).toMatchObject({
      typeLabel: 'table',
      maxRetries: TABLE_DELETE_INDEX_BUSY_MAX_RETRIES,
    });
  });

  it('AWS::DynamoDB::GlobalTable', async () => {
    const stub = stubOneRefusal();

    await new DynamoDBGlobalTableProvider().delete(
      'Warm',
      'shared-table',
      'AWS::DynamoDB::GlobalTable',
      {}
    );

    expect(stub.deletes()).toBe(2);
    // The auto-scaling teardown swallows its own failure, so assert that it actually reached the
    // stub.
    expect(mockAutoScalingSend).toHaveBeenCalled();
    expect(retrySpy).toHaveBeenCalledTimes(1);
    expect(retrySpy.mock.calls[0]?.[0]).toMatchObject({
      typeLabel: 'GlobalTable',
      maxRetries: GLOBAL_TABLE_DELETE_INDEX_BUSY_MAX_RETRIES,
    });
  });

  it('AWS::DynamoDB::Table re-arms with the shared bound, not a 900-poll one', async () => {
    const stub = stubOneRefusal();

    await new DynamoDBTableProvider().delete(
      'Orders',
      'shared-table',
      'AWS::DynamoDB::Table',
      {}
    );

    expect(stub.deletes()).toBe(2);
    expect(settleSpy).toHaveBeenCalledTimes(1);
    const reArmCall = settleSpy.mock.calls.at(-1)?.[0];
    expect(reArmCall).toMatchObject({
      maxAttempts: VECTOR_INDEX_BUSY_REARM_MAX_ATTEMPTS,
      shortCapUnlessVectorBusy: DELETE_INDEX_BUSY_REARM_MAX_ATTEMPTS,
    });
    expect(reArmCall?.budgetWait?.cap).toBe(VECTOR_INDEX_BUSY_REARM_MAX_ATTEMPTS);
    expect(reArmCall?.proceedNote).toBe(DELETE_INDEX_WAIT_PROCEED_NOTE);
  });

  it('the GlobalTable DELETE path re-arms with the shared bound and NOT the auto-scaling note', async () => {
    const stub = stubOneRefusal();

    await new DynamoDBGlobalTableProvider().delete(
      'Warm',
      'shared-table',
      'AWS::DynamoDB::GlobalTable',
      {}
    );

    expect(stub.deletes()).toBe(2);
    expect(mockAutoScalingSend).toHaveBeenCalled();
    expect(settleSpy).toHaveBeenCalledTimes(1);
    const reArmCall = settleSpy.mock.calls.at(-1)?.[0];
    expect(reArmCall).toMatchObject({
      shortCapUnlessVectorBusy: DELETE_INDEX_BUSY_REARM_MAX_ATTEMPTS,
    });
    expect(reArmCall?.maxAttempts).toBeGreaterThan(DELETE_INDEX_BUSY_REARM_MAX_ATTEMPTS);
    expect(reArmCall?.proceedNote).toBe(DELETE_INDEX_WAIT_PROCEED_NOTE);
    expect(reArmCall?.proceedNote).not.toMatch(/auto-scaling/i);
  });
});

describe('the moved GlobalTable defaults stay distinct from the delete path (issue #1931)', () => {
  beforeEach(() => {
    mockSend.mockReset();
    settleSpy.mockReset();
  });

  it('the AUTO-SCALING caller keeps the 900-poll cap and its own note', async () => {
    mockSend.mockImplementation((cmd: unknown) => {
      if (cmd instanceof DescribeTableCommand) {
        return Promise.resolve({
          Table: { TableName: 'shared-table', GlobalSecondaryIndexes: [] },
          $metadata: {},
        } as DescribeTableCommandOutput);
      }
      return Promise.resolve({});
    });

    const provider = new DynamoDBGlobalTableProvider();
    // Pass NO opts, as the auto-scaling caller does, so the DEFAULTS are what gets exercised.
    await (
      provider as unknown as {
        waitForIndexesActive: (physicalId: string, logicalId: string) => Promise<void>;
      }
    ).waitForIndexesActive('shared-table', 'Warm');

    const defaultCall = settleSpy.mock.calls.at(-1)?.[0];
    expect(defaultCall?.maxAttempts).toBe(900);
    expect(defaultCall?.proceedNote).toMatch(/auto-scaling/i);
    expect(defaultCall?.proceedNote).not.toBe(DELETE_INDEX_WAIT_PROCEED_NOTE);
  });
});

describe('the index-busy refusal stays OUTSIDE the outer retry classifier (issue #1931)', () => {
  it('neither AWS\'s raw sentence nor the wrapped form is treated as retryable', () => {
    const raw =
      'Attempt to change a resource which is still in use: Cannot delete table ' +
      'while indexes are being created, updated, or deleted.';
    const wrapped = `Failed to delete DynamoDB table Orders: ${raw}`;

    for (const message of [raw, wrapped]) {
      expect(isRetryableTransientError(new Error(message), message)).toBe(false);
      expect(isIndexBusyDeleteError(message)).toBe(true);
    }
  });
});
