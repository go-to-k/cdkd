import { describe, it, expect, vi, beforeEach, afterEach } from 'vite-plus/test';
import {
  DescribeTableCommand,
  DeleteTableCommand,
  UpdateTableCommand,
  ResourceInUseException,
  ResourceNotFoundException,
} from '@aws-sdk/client-dynamodb';

/**
 * Inject the clock via dynamoDbDeleteBudgetOverride; vi.useFakeTimers() would freeze the
 * providers' polling loops.
 */

const { mockSend, mockAutoScalingSend, settleSpy } = vi.hoisted(() => ({
  mockSend: vi.fn(),
  mockAutoScalingSend: vi.fn(),
  settleSpy: vi.fn(),
}));

vi.mock('../../../src/provisioning/dynamodb-index-busy-delete.js', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('../../../src/provisioning/dynamodb-index-busy-delete.js')>();
  return {
    ...actual,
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
  AUTO_SCALING_TEARDOWN_MAX_RETRIES,
  DYNAMODB_DELETE_BUDGET_MS,
  DYNAMODB_DELETE_DEADLINE_MARGIN_MS,
  DYNAMODB_DELETE_MIN_RESOURCE_TIMEOUT_MS,
  DYNAMODB_DELETE_POLL_COST_MS,
  DELETE_SHORT_WAIT_POLLS,
  autoScalingRetriesWithinDeleteBudget,
  beginDeleteWait,
  deleteBudgetKey,
  dynamoDbDeleteBudgetOverride,
  pollsWithinDeleteBudget,
  resolveDynamoDbDeleteBudgetClock,
  resolveDynamoDbDeleteBudgetMs,
  deleteBudgetReuseWindowMs,
} from '../../../src/provisioning/providers/dynamodb-delete-budget.js';
import {
  clearResolvedResourceTimeouts,
  setResolvedResourceTimeouts,
} from '../../../src/provisioning/resource-timeout-registry.js';
import {
  DELETE_INDEX_BUSY_REARM_MAX_ATTEMPTS,
  GLOBAL_TABLE_DELETE_INDEX_BUSY_MAX_RETRIES,
  INDEX_SETTLE_POLL_INTERVAL_MS,
  TABLE_DELETE_INDEX_BUSY_MAX_RETRIES,
  VECTOR_INDEX_BUSY_REARM_MAX_ATTEMPTS,
} from '../../../src/provisioning/dynamodb-index-busy-delete.js';
import { DEFAULT_RESOURCE_TIMEOUT_MS } from '../../../src/deployment/deploy-engine.js';
import {
  ElapsedBudget,
  ElapsedBudgetRegistry,
  monotonicNowMs,
} from '../../../src/utils/elapsed-budget.js';
import type { Logger } from '../../../src/types/config.js';
import {
  DynamoDBGlobalTableProvider,
  GLOBAL_TABLE_ACTIVE_WAIT_ATTEMPTS,
  TABLE_GONE_WAIT_ATTEMPTS,
  autoScalingRetryDelays,
  deleteTableRetryDelays as globalTableDeleteDelays,
} from '../../../src/provisioning/providers/dynamodb-globaltable-provider.js';
import {
  DynamoDBTableProvider,
  TABLE_ACTIVE_WAIT_ATTEMPTS,
  deleteTableRetryDelays as tableDeleteDelays,
} from '../../../src/provisioning/providers/dynamodb-table-provider.js';

const INDEX_BUSY_MESSAGE =
  'Attempt to change a resource which is still in use: Cannot delete table while ' +
  'indexes are being created, updated, or deleted.';

function throttleError(): Error {
  return Object.assign(new Error('Rate exceeded'), { name: 'ThrottlingException' });
}

describe('the delete-budget constants (issue #1955)', () => {
  it('leaves the deadline a MARGIN the budget cannot spend', () => {
    expect(DYNAMODB_DELETE_BUDGET_MS).toBeLessThan(DYNAMODB_DELETE_MIN_RESOURCE_TIMEOUT_MS);
    expect(DYNAMODB_DELETE_MIN_RESOURCE_TIMEOUT_MS - DYNAMODB_DELETE_BUDGET_MS).toBe(
      DYNAMODB_DELETE_DEADLINE_MARGIN_MS
    );
    expect(DYNAMODB_DELETE_DEADLINE_MARGIN_MS).toBeGreaterThanOrEqual(60_000);
  });

  it('does not RAISE the deadline at default settings', () => {
    expect(DYNAMODB_DELETE_MIN_RESOURCE_TIMEOUT_MS).toBe(DEFAULT_RESOURCE_TIMEOUT_MS);
  });

  it('prices a poll ABOVE the bare sleep interval, and derives it from that constant', () => {
    expect(DYNAMODB_DELETE_POLL_COST_MS).toBeGreaterThan(INDEX_SETTLE_POLL_INTERVAL_MS);
    expect(DYNAMODB_DELETE_POLL_COST_MS % INDEX_SETTLE_POLL_INTERVAL_MS).not.toBe(0.5);
    expect(DYNAMODB_DELETE_POLL_COST_MS).toBe(INDEX_SETTLE_POLL_INTERVAL_MS + 200);
  });

  it('is large enough that no shape completing TODAY starts failing', () => {
    const tableSinglePass = 60 * DYNAMODB_DELETE_POLL_COST_MS + 1_103_000;
    expect(DYNAMODB_DELETE_BUDGET_MS).toBeGreaterThan(tableSinglePass);

    const globalTableSingleRegion = 900 * DYNAMODB_DELETE_POLL_COST_MS + 623_000;
    expect(globalTableSingleRegion).toBeGreaterThan(DYNAMODB_DELETE_BUDGET_MS);
    expect(globalTableSingleRegion - DYNAMODB_DELETE_BUDGET_MS).toBeLessThan(5 * 60_000);
  });

  it('the RAW caps still sum past the deadline — which is WHY the budget exists', () => {
    const gateMs = 900 * DYNAMODB_DELETE_POLL_COST_MS;
    const goneWaitMs = TABLE_GONE_WAIT_ATTEMPTS * DYNAMODB_DELETE_POLL_COST_MS;
    const lateSuccessMs = gateMs + 623_000 + goneWaitMs;
    expect(lateSuccessMs).toBeGreaterThan(DEFAULT_RESOURCE_TIMEOUT_MS);
    expect(DYNAMODB_DELETE_BUDGET_MS).toBeLessThan(lateSuccessMs);
  });

  it('keeps the two per-type RETRY budgets meaningful rather than replacing them', () => {
    expect(TABLE_DELETE_INDEX_BUSY_MAX_RETRIES).toBeGreaterThan(
      GLOBAL_TABLE_DELETE_INDEX_BUSY_MAX_RETRIES
    );
  });
});

describe('pollsWithinDeleteBudget', () => {
  it('leaves the cap untouched when there is NO budget (every CREATE / UPDATE caller)', () => {
    expect(pollsWithinDeleteBudget(900, undefined)).toEqual({
      attempts: 900,
      cap: 900,
      clampedByBudget: false,
    });
  });

  it('clamps to what the shared budget can still afford, and SAYS it clamped', () => {
    let t = 0;
    // Deliberately not a multiple of the poll cost, so floor and ceil give different results.
    const budget = new ElapsedBudget(120 * DYNAMODB_DELETE_POLL_COST_MS, () => t);
    t += 100 * DYNAMODB_DELETE_POLL_COST_MS - DYNAMODB_DELETE_POLL_COST_MS / 2;

    expect(pollsWithinDeleteBudget(900, budget)).toEqual({
      attempts: 20,
      cap: 900,
      clampedByBudget: true,
    });
    expect(pollsWithinDeleteBudget(5, budget)).toEqual({
      attempts: 5,
      cap: 5,
      clampedByBudget: false,
    });
  });

  it('rounds DOWN, never up — a poll it cannot afford must not be granted', () => {
    let t = 0;
    const budget = new ElapsedBudget(10 * DYNAMODB_DELETE_POLL_COST_MS, () => t);
    t += 6.5 * DYNAMODB_DELETE_POLL_COST_MS;

    expect(pollsWithinDeleteBudget(900, budget).attempts).toBe(3);
  });
});

describe('autoScalingRetriesWithinDeleteBudget (the unbounded teardown, issue #1955)', () => {
  it('leaves the default schedule alone with no budget, and while it is affordable', () => {
    expect(autoScalingRetriesWithinDeleteBudget(undefined, AUTO_SCALING_TEARDOWN_MAX_RETRIES)).toBe(
      AUTO_SCALING_TEARDOWN_MAX_RETRIES
    );
    const fresh = new ElapsedBudget(DYNAMODB_DELETE_BUDGET_MS, () => 0);
    expect(autoScalingRetriesWithinDeleteBudget(fresh, AUTO_SCALING_TEARDOWN_MAX_RETRIES)).toBe(
      AUTO_SCALING_TEARDOWN_MAX_RETRIES
    );
  });

  it('drops to ZERO retries once the allowance is gone — the call still runs once', () => {
    let t = 0;
    const budget = new ElapsedBudget(60_000, () => t);
    t += 120_000;

    expect(autoScalingRetriesWithinDeleteBudget(budget, AUTO_SCALING_TEARDOWN_MAX_RETRIES)).toBe(0);
  });
});

describe('deleteBudgetKey', () => {
  it('qualifies the table name by region', () => {
    expect(deleteBudgetKey('orders', 'us-east-1')).not.toBe(deleteBudgetKey('orders', 'us-west-2'));
    expect(deleteBudgetKey('orders', 'us-east-1')).toBe(deleteBudgetKey('orders', 'us-east-1'));
  });

  it('separates two tables whose names concatenate to the same string', () => {
    expect(deleteBudgetKey('b', 'a')).not.toBe(deleteBudgetKey('', 'ab'));
  });

  it('degrades to the bare name for pre-region state rather than failing', () => {
    expect(deleteBudgetKey('orders', undefined)).toContain('orders');
  });
});

describe('the budget seam resolves to production values when unset', () => {
  it('resolves the shipped total and the real clock', () => {
    expect(dynamoDbDeleteBudgetOverride.totalMs).toBeUndefined();
    expect(dynamoDbDeleteBudgetOverride.clock).toBeUndefined();
    expect(resolveDynamoDbDeleteBudgetMs()).toBe(DYNAMODB_DELETE_BUDGET_MS);
    expect(resolveDynamoDbDeleteBudgetClock()).toBe(monotonicNowMs);
    expect(monotonicNowMs).not.toBe(Date.now);
  });
});

describe('both DynamoDB providers self-report the deadline the budget needs', () => {
  it('AWS::DynamoDB::GlobalTable', () => {
    expect(new DynamoDBGlobalTableProvider().getMinResourceTimeoutMs()).toBe(
      DYNAMODB_DELETE_MIN_RESOURCE_TIMEOUT_MS
    );
  });

  it('AWS::DynamoDB::Table', () => {
    expect(new DynamoDBTableProvider().getMinResourceTimeoutMs()).toBe(
      DYNAMODB_DELETE_MIN_RESOURCE_TIMEOUT_MS
    );
  });
});

describe('the DELETE path spends ONE shared allowance (issue #1955)', () => {
  let clock: { now: () => number; advance: (ms: number) => void };

  beforeEach(() => {
    mockSend.mockReset();
    mockAutoScalingSend.mockReset();
    settleSpy.mockReset();
    mockAutoScalingSend.mockResolvedValue({ ScalableTargets: [], ScalingPolicies: [] });
    tableDeleteDelays.sleep = () => Promise.resolve();
    globalTableDeleteDelays.sleep = () => Promise.resolve();

    let t = 1_000_000;
    clock = {
      now: () => t,
      advance: (ms: number) => {
        t += ms;
      },
    };
    dynamoDbDeleteBudgetOverride.clock = clock.now;
  });

  afterEach(() => {
    delete tableDeleteDelays.sleep;
    delete globalTableDeleteDelays.sleep;
    delete dynamoDbDeleteBudgetOverride.clock;
    delete dynamoDbDeleteBudgetOverride.totalMs;
  });

  function stubTable(opts: {
    transitioningIndex?: boolean;
    replicas?: string[];
    replicaGoneAfterPolls?: number;
    onDelete: () => Promise<unknown>;
  }): { setGone: (gone: boolean) => void } {
    let deleted = false;
    let replicaPolls = 0;
    let nextDescribeTransitional = opts.transitioningIndex === true;
    mockSend.mockImplementation((command: unknown) => {
      if (command instanceof DescribeTableCommand) {
        // Report the table gone after delete, or waitForTableGone runs its real 600 polls and
        // leaks calls into the next test.
        if (deleted) {
          return Promise.reject(new ResourceNotFoundException({ message: 'gone', $metadata: {} }));
        }
        // Only the pre-delete describe is transitional; an index that never settles makes the gate
        // run its real poll loop.
        const status = nextDescribeTransitional ? 'UPDATING' : 'ACTIVE';
        nextDescribeTransitional = false;
        replicaPolls += 1;
        const replicaGone =
          opts.replicaGoneAfterPolls !== undefined && replicaPolls > opts.replicaGoneAfterPolls;
        return Promise.resolve({
          Table: {
            TableName: 'shared-table',
            TableStatus: 'ACTIVE',
            GlobalSecondaryIndexes: [{ IndexName: 'gsi1', IndexStatus: status }],
            Replicas: (opts.replicas ?? ['us-east-1'])
              .filter((r) => !(replicaGone && r !== 'us-east-1'))
              .map((r) => ({ RegionName: r, ReplicaStatus: 'ACTIVE' })),
          },
        });
      }
      if (command instanceof DeleteTableCommand) {
        nextDescribeTransitional = opts.transitioningIndex === true;
        return opts.onDelete().then(
          (value) => {
            deleted = true;
            return value;
          },
          (err) => Promise.reject(err)
        );
      }
      if (command instanceof UpdateTableCommand) return Promise.resolve({});
      return Promise.resolve({});
    });
    return {
      setGone: (gone: boolean) => {
        deleted = gone;
      },
    };
  }

  it('TERM 1: the #1521 gate takes the SHARED remaining budget, not its own 900 polls', async () => {
    dynamoDbDeleteBudgetOverride.totalMs = 26 * 60_000;
    let sawGate = false;
    stubTable({
      transitioningIndex: true,
      onDelete: () => {
        sawGate = true;
        return Promise.resolve({});
      },
    });

    const provider = new DynamoDBGlobalTableProvider();
    clock.advance(0);
    const pending = (async () => {
      const p = provider.delete('Warm', 'shared-table', 'AWS::DynamoDB::GlobalTable', {});
      // delete() acquires the budget synchronously, so this advance drains that same allowance.
      clock.advance(12 * 60_000);
      return p;
    })();
    await pending;

    expect(sawGate).toBe(true);
    const gateCall = settleSpy.mock.calls.at(0)?.[0];
    expect(gateCall).toBeDefined();
    expect(gateCall?.maxAttempts).not.toBe(900);
    expect(gateCall?.maxAttempts).toBe(
      Math.floor((26 * 60_000 - 12 * 60_000) / DYNAMODB_DELETE_POLL_COST_MS)
    );
  });

  it('TERM 1: the gate keeps its FULL cap while the budget can afford it', async () => {
    stubTable({ transitioningIndex: true, onDelete: () => Promise.resolve({}) });

    await new DynamoDBGlobalTableProvider().delete(
      'Warm',
      'shared-table',
      'AWS::DynamoDB::GlobalTable',
      {}
    );

    expect(settleSpy.mock.calls.at(0)?.[0]?.maxAttempts).toBe(900);
  });

  it('TERM 2: an exhausted budget stops the retry loop with AWS`s OWN message', async () => {
    dynamoDbDeleteBudgetOverride.totalMs = 60_000;
    let deletes = 0;
    stubTable({
      onDelete: () => {
        deletes += 1;
        clock.advance(120_000);
        return Promise.reject(new ResourceInUseException({ message: INDEX_BUSY_MESSAGE, $metadata: {} }));
      },
    });

    await expect(
      new DynamoDBGlobalTableProvider().delete(
        'Warm',
        'shared-table',
        'AWS::DynamoDB::GlobalTable',
        {}
      )
    ).rejects.toMatchObject({
      message: expect.stringMatching(
        /ResourceInUseException\. .*AWS reports that a global secondary index is still being/
      ),
      cause: { message: expect.stringMatching(/Cannot delete table while indexes are being/) },
    });

    expect(deletes).toBe(1);
  });

  it('TERM 2: the SIBLING type stops the same way', async () => {
    dynamoDbDeleteBudgetOverride.totalMs = 60_000;
    let deletes = 0;
    stubTable({
      onDelete: () => {
        deletes += 1;
        clock.advance(120_000);
        return Promise.reject(new ResourceInUseException({ message: INDEX_BUSY_MESSAGE, $metadata: {} }));
      },
    });

    await expect(
      new DynamoDBTableProvider().delete('Orders', 'shared-table', 'AWS::DynamoDB::Table', {})
    ).rejects.toMatchObject({
      message: expect.stringMatching(
        /ResourceInUseException\. .*AWS reports that a global secondary index or vector index is still being/
      ),
      cause: { message: expect.stringMatching(/Cannot delete table while indexes are being/) },
    });

    expect(deletes).toBe(1);
  });

  it('TERM 2: a budget with time LEFT still spends the full retry count', async () => {
    let deletes = 0;
    stubTable({
      onDelete: () => {
        deletes += 1;
        return Promise.reject(new ResourceInUseException({ message: INDEX_BUSY_MESSAGE, $metadata: {} }));
      },
    });

    await expect(
      new DynamoDBGlobalTableProvider().delete(
        'Warm',
        'shared-table',
        'AWS::DynamoDB::GlobalTable',
        {}
      )
    ).rejects.toMatchObject({
      message: expect.stringMatching(
        /ResourceInUseException\. .*AWS reports that a global secondary index is still being/
      ),
      cause: { message: expect.stringMatching(/Cannot delete table while indexes are being/) },
    });

    expect(deletes).toBe(1 + GLOBAL_TABLE_DELETE_INDEX_BUSY_MAX_RETRIES);
  });

  it('TERM 3: a re-entry after a THROTTLE continues the SAME allowance', async () => {
    dynamoDbDeleteBudgetOverride.totalMs = 26 * 60_000;
    let deletes = 0;
    stubTable({
      transitioningIndex: true,
      onDelete: () => {
        deletes += 1;
        if (deletes === 1) {
          clock.advance(20 * 60_000);
          return Promise.reject(throttleError());
        }
        return Promise.resolve({});
      },
    });

    const provider = new DynamoDBGlobalTableProvider();
    await expect(
      provider.delete('Warm', 'shared-table', 'AWS::DynamoDB::GlobalTable', {})
    ).rejects.toThrow(/Rate exceeded/);

    await provider.delete('Warm', 'shared-table', 'AWS::DynamoDB::GlobalTable', {});

    const secondPassGate = settleSpy.mock.calls.at(-1)?.[0];
    expect(secondPassGate).toBeDefined();
    expect(secondPassGate?.maxAttempts).not.toBe(900);
    expect(secondPassGate?.maxAttempts).toBe(
      Math.floor((26 * 60_000 - 20 * 60_000) / DYNAMODB_DELETE_POLL_COST_MS)
    );
  });

  it('TERM 3: a SUCCESSFUL delete releases the allowance, so a later one starts fresh', async () => {
    dynamoDbDeleteBudgetOverride.totalMs = 26 * 60_000;
    const stub = stubTable({ transitioningIndex: true, onDelete: () => Promise.resolve({}) });

    const provider = new DynamoDBGlobalTableProvider();
    await provider.delete('Warm', 'shared-table', 'AWS::DynamoDB::GlobalTable', {});
    const afterFirst = settleSpy.mock.calls.length;
    clock.advance(20 * 60_000);
    // Bring the table back, or the second delete() takes the already-gone skip and .at(-1)
    // re-reads the first gate.
    stub.setGone(false);
    await provider.delete('Warm', 'shared-table', 'AWS::DynamoDB::GlobalTable', {});

    expect(settleSpy.mock.calls.length).toBe(afterFirst + 1);
    expect(settleSpy.mock.calls.at(-1)?.[0]?.maxAttempts).toBe(900);
  });

  it('the re-arm ALSO draws from the shared budget', async () => {
    dynamoDbDeleteBudgetOverride.totalMs = 26 * 60_000;
    let deletes = 0;
    stubTable({
      onDelete: () => {
        deletes += 1;
        if (deletes === 1) {
          clock.advance(26 * 60_000 - 30_000);
          return Promise.reject(new ResourceInUseException({ message: INDEX_BUSY_MESSAGE, $metadata: {} }));
        }
        return Promise.resolve({});
      },
    });

    await new DynamoDBGlobalTableProvider().delete(
      'Warm',
      'shared-table',
      'AWS::DynamoDB::GlobalTable',
      {}
    );

    const reArm = settleSpy.mock.calls.at(-1)?.[0];
    expect(reArm).toBeDefined();
    expect(reArm?.maxAttempts).not.toBe(DELETE_INDEX_BUSY_REARM_MAX_ATTEMPTS);
    expect(reArm?.maxAttempts).toBe(Math.floor(30_000 / DYNAMODB_DELETE_POLL_COST_MS));
  });

  it('the gone-wait draws from it too — one poll, not the 600 its own cap allows', async () => {
    dynamoDbDeleteBudgetOverride.totalMs = 26 * 60_000;
    let describes = 0;
    mockSend.mockImplementation((command: unknown) => {
      if (command instanceof DescribeTableCommand) {
        describes += 1;
        return Promise.resolve({
          Table: {
            TableName: 'shared-table',
            TableStatus: 'ACTIVE',
            GlobalSecondaryIndexes: [],
            Replicas: [{ RegionName: 'us-east-1', ReplicaStatus: 'ACTIVE' }],
          },
        });
      }
      if (command instanceof DeleteTableCommand) {
        clock.advance(26 * 60_000);
        return Promise.resolve({});
      }
      return Promise.resolve({});
    });

    await expect(
      new DynamoDBGlobalTableProvider().delete(
        'Warm',
        'shared-table',
        'AWS::DynamoDB::GlobalTable',
        {}
      )
    ).resolves.toBeUndefined();

    expect(describes).toBe(2);
  });

  it('a table already GONE releases the allowance rather than retaining it', async () => {
    dynamoDbDeleteBudgetOverride.totalMs = 26 * 60_000;
    const stub = stubTable({ transitioningIndex: true, onDelete: () => Promise.resolve({}) });
    stub.setGone(true);

    const provider = new DynamoDBGlobalTableProvider();
    await provider.delete('Warm', 'shared-table', 'AWS::DynamoDB::GlobalTable', {});
    expect(settleSpy).not.toHaveBeenCalled();

    clock.advance(26 * 60_000);
    stub.setGone(false);
    await provider.delete('Warm', 'shared-table', 'AWS::DynamoDB::GlobalTable', {});

    expect(settleSpy).toHaveBeenCalledTimes(1);
    expect(settleSpy.mock.calls.at(-1)?.[0]?.maxAttempts).toBe(900);
  });
});

describe('every wait on the DELETE path draws from the allowance (issue #1955)', () => {
  let clock: { now: () => number; advance: (ms: number) => void };

  beforeEach(() => {
    mockSend.mockReset();
    mockAutoScalingSend.mockReset();
    settleSpy.mockReset();
    mockAutoScalingSend.mockResolvedValue({ ScalableTargets: [], ScalingPolicies: [] });
    tableDeleteDelays.sleep = () => Promise.resolve();
    globalTableDeleteDelays.sleep = () => Promise.resolve();

    let t = 1_000_000;
    clock = {
      now: () => t,
      advance: (ms: number) => {
        t += ms;
      },
    };
    dynamoDbDeleteBudgetOverride.clock = clock.now;
  });

  afterEach(() => {
    delete tableDeleteDelays.sleep;
    delete globalTableDeleteDelays.sleep;
    delete dynamoDbDeleteBudgetOverride.clock;
    delete dynamoDbDeleteBudgetOverride.totalMs;
  });

  function stubProtectionFlip(opts: { activeAtPoll: number; globalTable: boolean }): {
    pollsBeforeDelete: () => number;
  } {
    let describes = 0;
    let pollsBeforeDelete = -1;
    let deleted = false;
    let observedProtection = false;
    mockSend.mockImplementation((command: unknown) => {
      if (command instanceof DescribeTableCommand) {
        if (deleted) {
          return Promise.reject(new ResourceNotFoundException({ message: 'gone', $metadata: {} }));
        }
        // The first describe is the pre-flip observation, not an ACTIVE-wait poll, so leave it
        // uncounted.
        if (!observedProtection) {
          observedProtection = true;
          return Promise.resolve({
            Table: {
              TableName: 'shared-table',
              TableStatus: 'ACTIVE',
              DeletionProtectionEnabled: true,
              GlobalSecondaryIndexes: [{ IndexName: 'gsi1', IndexStatus: 'ACTIVE' }],
              Replicas: [{ RegionName: 'us-east-1', ReplicaStatus: 'ACTIVE' }],
            },
          });
        }
        describes += 1;
        const ready = describes >= opts.activeAtPoll;
        return Promise.resolve({
          Table: {
            TableName: 'shared-table',
            TableStatus: ready ? 'ACTIVE' : 'UPDATING',
            GlobalSecondaryIndexes: [{ IndexName: 'gsi1', IndexStatus: 'ACTIVE' }],
            Replicas: [{ RegionName: 'us-east-1', ReplicaStatus: 'ACTIVE' }],
          },
        });
      }
      if (command instanceof DeleteTableCommand) {
        if (pollsBeforeDelete < 0) {
          // The GlobalTable path does one extra pre-delete describe after the flip wait.
          pollsBeforeDelete = describes - (opts.globalTable ? 1 : 0);
        }
        deleted = true;
        return Promise.resolve({});
      }
      return Promise.resolve({});
    });
    return { pollsBeforeDelete: () => pollsBeforeDelete };
  }

  const REMOVE_PROTECTION = { removeProtection: true } as const;

  function stubGatedTable(): void {
    // Track deletion per table name, or the second table's delete() skips its gate and .at(-1)
    // re-reads the first cap.
    const deleted = new Set<string>();
    let nextDescribeTransitional = true;
    mockSend.mockImplementation((command: unknown) => {
      const name = (command as { input?: { TableName?: string } }).input?.TableName ?? '';
      if (command instanceof DeleteTableCommand) {
        deleted.add(name);
        nextDescribeTransitional = true;
        return Promise.resolve({});
      }
      if (command instanceof DescribeTableCommand) {
        if (deleted.has(name)) {
          return Promise.reject(new ResourceNotFoundException({ message: 'gone', $metadata: {} }));
        }
        const status = nextDescribeTransitional ? 'UPDATING' : 'ACTIVE';
        nextDescribeTransitional = false;
        return Promise.resolve({
          Table: {
            TableName: 'any-table',
            TableStatus: 'ACTIVE',
            GlobalSecondaryIndexes: [{ IndexName: 'gsi1', IndexStatus: status }],
            Replicas: [{ RegionName: 'us-east-1', ReplicaStatus: 'ACTIVE' }],
          },
        });
      }
      return Promise.resolve({});
    });
  }

  it('BLOCKER 1: the GlobalTable --remove-protection ACTIVE wait is CLAMPED when the allowance is short', async () => {
    dynamoDbDeleteBudgetOverride.totalMs = 60_000;
    const stub = stubProtectionFlip({ activeAtPoll: 3, globalTable: true });
    clock.advance(0);

    const pending = (async () => {
      const p = new DynamoDBGlobalTableProvider().delete(
        'Warm',
        'shared-table',
        'AWS::DynamoDB::GlobalTable',
        {},
        REMOVE_PROTECTION
      );
      clock.advance(120_000);
      return p;
    })();
    await pending;

    expect(stub.pollsBeforeDelete()).toBe(1);
  });

  it('BLOCKER 1: ...and keeps its FULL cap when the allowance can afford it', async () => {
    const stub = stubProtectionFlip({ activeAtPoll: 3, globalTable: true });

    await new DynamoDBGlobalTableProvider().delete(
      'Warm',
      'shared-table',
      'AWS::DynamoDB::GlobalTable',
      {},
      REMOVE_PROTECTION
    );

    expect(stub.pollsBeforeDelete()).toBe(3);
    expect(GLOBAL_TABLE_ACTIVE_WAIT_ATTEMPTS).toBeGreaterThan(3);
  });

  it('G3: the Table --remove-protection ACTIVE wait is clamped too', async () => {
    dynamoDbDeleteBudgetOverride.totalMs = 60_000;
    const stub = stubProtectionFlip({ activeAtPoll: 3, globalTable: false });

    const pending = (async () => {
      const p = new DynamoDBTableProvider().delete(
        'Orders',
        'shared-table',
        'AWS::DynamoDB::Table',
        {},
        REMOVE_PROTECTION
      );
      clock.advance(120_000);
      return p;
    })();
    await pending;

    expect(stub.pollsBeforeDelete()).toBe(1);
  });

  it('G3: ...and keeps its FULL cap when the allowance can afford it', async () => {
    const stub = stubProtectionFlip({ activeAtPoll: 3, globalTable: false });

    await new DynamoDBTableProvider().delete(
      'Orders',
      'shared-table',
      'AWS::DynamoDB::Table',
      {},
      REMOVE_PROTECTION
    );

    expect(stub.pollsBeforeDelete()).toBe(3);
    expect(TABLE_ACTIVE_WAIT_ATTEMPTS).toBeGreaterThan(3);
  });

  function stubReplicatedTable(opts: { replicaGoneAtPoll: number }): void {
    let describes = 0;
    let deleted = false;
    mockSend.mockImplementation((command: unknown) => {
      if (command instanceof DeleteTableCommand) {
        deleted = true;
        return Promise.resolve({});
      }
      if (command instanceof DescribeTableCommand) {
        if (deleted) {
          return Promise.reject(new ResourceNotFoundException({ message: 'gone', $metadata: {} }));
        }
        describes += 1;
        const replicas = [{ RegionName: 'us-east-1', ReplicaStatus: 'ACTIVE' }];
        if (describes < opts.replicaGoneAtPoll) {
          replicas.push({ RegionName: 'us-west-2', ReplicaStatus: 'ACTIVE' });
        }
        return Promise.resolve({
          Table: {
            TableName: 'shared-table',
            TableStatus: 'ACTIVE',
            GlobalSecondaryIndexes: [{ IndexName: 'gsi1', IndexStatus: 'ACTIVE' }],
            Replicas: replicas,
          },
        });
      }
      return Promise.resolve({});
    });
  }

  it('G1: waitForReplicaGone draws from the allowance — the headline stacked-wait term', async () => {
    dynamoDbDeleteBudgetOverride.totalMs = 60_000;
    stubReplicatedTable({ replicaGoneAtPoll: 4 });

    const pending = (async () => {
      const p = new DynamoDBGlobalTableProvider().delete(
        'Warm',
        'shared-table',
        'AWS::DynamoDB::GlobalTable',
        {}
      );
      clock.advance(120_000);
      return p;
    })();

    await expect(pending).rejects.toThrow(/Replica or witness us-west-2 .* did not disappear within 1s/);
    await expect(pending).rejects.toThrow(/delete allowance was already spent/);
    await expect(pending).rejects.toThrow(/~1-minute delete allowance/);
  });

  it('G1: ...and keeps its FULL cap when the allowance can afford it', async () => {
    stubReplicatedTable({ replicaGoneAtPoll: 3 });

    await expect(
      new DynamoDBGlobalTableProvider().delete(
        'Warm',
        'shared-table',
        'AWS::DynamoDB::GlobalTable',
        {}
      )
    ).resolves.toBeUndefined();
  });

  it('SHOULD-FIX 4: a replica-wait failure is NOT reported as a describe failure', async () => {
    dynamoDbDeleteBudgetOverride.totalMs = 60_000;
    stubReplicatedTable({ replicaGoneAtPoll: 4 });

    const pending = (async () => {
      const p = new DynamoDBGlobalTableProvider().delete(
        'Warm',
        'shared-table',
        'AWS::DynamoDB::GlobalTable',
        {}
      );
      clock.advance(120_000);
      return p;
    })();

    await expect(pending).rejects.toThrow(/Replica or witness us-west-2/);
    await expect(pending).rejects.not.toThrow(/Failed to describe/);
  });

  it('BLOCKER 3(b): a gone-wait cut short by the ALLOWANCE warns — it does not fail an accepted delete', async () => {
    dynamoDbDeleteBudgetOverride.totalMs = 26 * 60_000;
    const warns: string[] = [];
    const provider = new DynamoDBGlobalTableProvider();
    // Replace the whole logger: spreading the class instance drops its prototype methods.
    (provider as unknown as { logger: Logger }).logger = {
      debug: () => {},
      info: () => {},
      warn: (m: string) => warns.push(m),
      error: () => {},
    };

    mockSend.mockImplementation((command: unknown) => {
      if (command instanceof DescribeTableCommand) {
        return Promise.resolve({
          Table: {
            TableName: 'shared-table',
            TableStatus: 'ACTIVE',
            GlobalSecondaryIndexes: [],
            Replicas: [{ RegionName: 'us-east-1', ReplicaStatus: 'ACTIVE' }],
          },
        });
      }
      if (command instanceof DeleteTableCommand) {
        clock.advance(26 * 60_000);
        return Promise.resolve({});
      }
      return Promise.resolve({});
    });

    await expect(
      provider.delete('Warm', 'shared-table', 'AWS::DynamoDB::GlobalTable', {})
    ).resolves.toBeUndefined();
    expect(warns.some((w) => w.includes('was ACCEPTED by AWS'))).toBe(true);
    expect(
      warns.some((w) => w.includes("shared ~26-minute delete allowance was already spent"))
    ).toBe(true);
  });

  it('BLOCKER 3(b): ...while a gone-wait that spent its REAL cap still fails hard', async () => {
    let describes = 0;
    mockSend.mockImplementation((command: unknown) => {
      if (command instanceof DescribeTableCommand) {
        describes += 1;
        return Promise.resolve({
          Table: { TableName: 'shared-table', TableStatus: 'ACTIVE', GlobalSecondaryIndexes: [] },
        });
      }
      return Promise.resolve({});
    });

    const provider = new DynamoDBGlobalTableProvider();
    await expect(
      (
        provider as unknown as {
          waitForTableGone: (t: string, l: string, m?: number) => Promise<void>;
        }
      ).waitForTableGone('shared-table', 'Warm', 3)
    ).rejects.toThrow(/did not disappear within 3s/);
    expect(describes).toBe(3);
  });

  it('G2: the Table path RETAINS the allowance on a throw — the compounding term is ITS term', async () => {
    dynamoDbDeleteBudgetOverride.totalMs = 26 * 60_000;
    let deletes = 0;
    mockSend.mockImplementation((command: unknown) => {
      if (command instanceof DescribeTableCommand) {
        if (deletes >= 3) {
          return Promise.reject(new ResourceNotFoundException({ message: 'gone', $metadata: {} }));
        }
        return Promise.resolve({
          Table: {
            TableName: 'shared-table',
            TableStatus: 'ACTIVE',
            GlobalSecondaryIndexes: [{ IndexName: 'gsi1', IndexStatus: 'ACTIVE' }],
          },
        });
      }
      if (command instanceof DeleteTableCommand) {
        deletes += 1;
        if (deletes === 1) {
          clock.advance(26 * 60_000 - 30_000);
          return Promise.reject(throttleError());
        }
        if (deletes === 2) {
          return Promise.reject(
            new ResourceInUseException({ message: INDEX_BUSY_MESSAGE, $metadata: {} })
          );
        }
        return Promise.resolve({});
      }
      return Promise.resolve({});
    });

    const provider = new DynamoDBTableProvider();
    await expect(
      provider.delete('Orders', 'shared-table', 'AWS::DynamoDB::Table', {})
    ).rejects.toThrow(/Rate exceeded/);

    await provider.delete('Orders', 'shared-table', 'AWS::DynamoDB::Table', {});

    const reArm = settleSpy.mock.calls.at(-1)?.[0];
    expect(reArm).toBeDefined();
    expect(reArm?.maxAttempts).not.toBe(DELETE_INDEX_BUSY_REARM_MAX_ATTEMPTS);
    expect(reArm?.maxAttempts).toBe(Math.floor(30_000 / DYNAMODB_DELETE_POLL_COST_MS));
    expect(reArm?.budgetWait).toBeDefined();
    expect(reArm?.budgetWait?.cap).toBe(VECTOR_INDEX_BUSY_REARM_MAX_ATTEMPTS);
    expect(reArm?.shortCapUnlessVectorBusy).toBe(DELETE_INDEX_BUSY_REARM_MAX_ATTEMPTS);
    expect(reArm?.budgetWait?.note()).toContain('delete allowance');
  });

  it('G4: two tables through ONE provider instance get SEPARATE allowances', async () => {
    dynamoDbDeleteBudgetOverride.totalMs = 26 * 60_000;
    stubGatedTable();

    const provider = new DynamoDBGlobalTableProvider();
    const first = (async () => {
      const p = provider.delete('A', 'orders-table', 'AWS::DynamoDB::GlobalTable', {});
      clock.advance(20 * 60_000);
      return p;
    })();
    await first;
    const firstGate = settleSpy.mock.calls.at(-1)?.[0]?.maxAttempts as number;

    const afterFirst = settleSpy.mock.calls.length;
    await provider.delete('B', 'events-table', 'AWS::DynamoDB::GlobalTable', {});
    expect(settleSpy.mock.calls.length).toBe(afterFirst + 1);
    const secondGate = settleSpy.mock.calls.at(-1)?.[0]?.maxAttempts as number;

    expect(secondGate).toBe(900);
    expect(firstGate).toBeLessThan(secondGate);
  });

  it('G4: ...and the key is REGION-qualified, since a table name is unique per region', async () => {
    dynamoDbDeleteBudgetOverride.totalMs = 26 * 60_000;
    stubGatedTable();

    const provider = new DynamoDBGlobalTableProvider();
    const first = (async () => {
      const p = provider.delete('A', 'orders-table', 'AWS::DynamoDB::GlobalTable', {}, {
        expectedRegion: 'us-east-1',
      });
      clock.advance(20 * 60_000);
      return p;
    })();
    await first;

    const afterFirst = settleSpy.mock.calls.length;
    stubGatedTable();
    await provider.delete('A', 'orders-table', 'AWS::DynamoDB::GlobalTable', {}, {
      expectedRegion: 'us-west-2',
    });

    expect(settleSpy.mock.calls.length).toBe(afterFirst + 1);
    expect(settleSpy.mock.calls.at(-1)?.[0]?.maxAttempts).toBe(900);
  });

  it('BLOCKER 2: the auto-scaling teardown stops paying retries once the allowance is gone', async () => {
    dynamoDbDeleteBudgetOverride.totalMs = 60_000;
    let asCalls = 0;
    mockAutoScalingSend.mockImplementation(() => {
      asCalls += 1;
      return Promise.resolve({ ScalableTargets: [], ScalingPolicies: [] });
    });
    let deleted = false;
    mockSend.mockImplementation((command: unknown) => {
      if (command instanceof DeleteTableCommand) {
        deleted = true;
        return Promise.resolve({});
      }
      if (command instanceof DescribeTableCommand) {
        if (deleted) {
          return Promise.reject(new ResourceNotFoundException({ message: 'gone', $metadata: {} }));
        }
        return Promise.resolve({
          Table: {
            TableName: 'shared-table',
            TableStatus: 'ACTIVE',
            GlobalSecondaryIndexes: [{ IndexName: 'gsi1', IndexStatus: 'ACTIVE' }],
            Replicas: [{ RegionName: 'us-east-1', ReplicaStatus: 'ACTIVE' }],
          },
        });
      }
      return Promise.resolve({});
    });

    const pending = (async () => {
      const p = new DynamoDBGlobalTableProvider().delete(
        'Warm',
        'shared-table',
        'AWS::DynamoDB::GlobalTable',
        {}
      );
      clock.advance(120_000);
      return p;
    })();
    await pending;

    expect(asCalls).toBeGreaterThan(0);
    expect(autoScalingRetriesWithinDeleteBudget(new ElapsedBudget(1, () => 0), 8)).toBe(0);
  });
});

describe('the allowance is enforced per POLL, not only at wait entry (issue #1955)', () => {
  let clock: { now: () => number; advance: (ms: number) => void };

  beforeEach(() => {
    mockSend.mockReset();
    mockAutoScalingSend.mockReset();
    settleSpy.mockReset();
    mockAutoScalingSend.mockResolvedValue({ ScalableTargets: [], ScalingPolicies: [] });
    tableDeleteDelays.sleep = () => Promise.resolve();
    globalTableDeleteDelays.sleep = () => Promise.resolve();
    autoScalingRetryDelays.sleep = () => Promise.resolve();

    let t = 1_000_000;
    clock = {
      now: () => t,
      advance: (ms: number) => {
        t += ms;
      },
    };
    dynamoDbDeleteBudgetOverride.clock = clock.now;
  });

  afterEach(() => {
    delete tableDeleteDelays.sleep;
    delete globalTableDeleteDelays.sleep;
    delete autoScalingRetryDelays.sleep;
    delete dynamoDbDeleteBudgetOverride.clock;
    delete dynamoDbDeleteBudgetOverride.totalMs;
  });

  it('breaks out mid-loop when a poll costs MORE than the grant predicted', async () => {
    dynamoDbDeleteBudgetOverride.totalMs = 20 * DYNAMODB_DELETE_POLL_COST_MS;
    let describes = 0;
    mockSend.mockImplementation((command: unknown) => {
      if (command instanceof DescribeTableCommand) {
        describes += 1;
        clock.advance(10 * DYNAMODB_DELETE_POLL_COST_MS);
        return Promise.resolve({
          Table: {
            TableName: 'shared-table',
            TableStatus: 'ACTIVE',
            GlobalSecondaryIndexes: [{ IndexName: 'gsi1', IndexStatus: 'ACTIVE' }],
            Replicas: [
              { RegionName: 'us-east-1', ReplicaStatus: 'ACTIVE' },
              { RegionName: 'us-west-2', ReplicaStatus: 'ACTIVE' },
            ],
          },
        });
      }
      return Promise.resolve({});
    });

    await expect(
      new DynamoDBGlobalTableProvider().delete(
        'Warm',
        'shared-table',
        'AWS::DynamoDB::GlobalTable',
        {}
      )
    ).rejects.toThrow(/Replica or witness us-west-2/);

    expect(describes).toBeLessThanOrEqual(5);
    expect(describes).toBeGreaterThanOrEqual(2);
  });

  it('...but the one-poll FLOOR survives an allowance that is already spent', async () => {
    dynamoDbDeleteBudgetOverride.totalMs = 60_000;
    let replicaPolls = 0;
    mockSend.mockImplementation((command: unknown) => {
      if (command instanceof DescribeTableCommand) {
        replicaPolls += 1;
        return Promise.resolve({
          Table: {
            TableName: 'shared-table',
            TableStatus: 'ACTIVE',
            GlobalSecondaryIndexes: [{ IndexName: 'gsi1', IndexStatus: 'ACTIVE' }],
            Replicas: [
              { RegionName: 'us-east-1', ReplicaStatus: 'ACTIVE' },
              { RegionName: 'us-west-2', ReplicaStatus: 'ACTIVE' },
            ],
          },
        });
      }
      return Promise.resolve({});
    });

    const pending = (async () => {
      const p = new DynamoDBGlobalTableProvider().delete(
        'Warm',
        'shared-table',
        'AWS::DynamoDB::GlobalTable',
        {}
      );
      clock.advance(120_000);
      return p;
    })();
    await expect(pending).rejects.toThrow(/did not disappear within 1s/);

    expect(replicaPolls).toBe(3);
  });

  it('the SETTLE loop re-checks it too, and reports the polls it RAN', async () => {
    dynamoDbDeleteBudgetOverride.totalMs = 30 * DYNAMODB_DELETE_POLL_COST_MS;
    const warns: string[] = [];
    const provider = new DynamoDBGlobalTableProvider();
    (provider as unknown as { logger: Logger }).logger = {
      debug: () => {},
      info: () => {},
      warn: (m: string) => warns.push(m),
      error: () => {},
    };
    mockSend.mockImplementation((command: unknown) => {
      if (command instanceof DescribeTableCommand) {
        clock.advance(10 * DYNAMODB_DELETE_POLL_COST_MS);
        return Promise.resolve({
          Table: {
            TableName: 'shared-table',
            TableStatus: 'ACTIVE',
            GlobalSecondaryIndexes: [{ IndexName: 'gsi1', IndexStatus: 'UPDATING' }],
            Replicas: [{ RegionName: 'us-east-1', ReplicaStatus: 'ACTIVE' }],
          },
        });
      }
      return Promise.resolve({});
    });

    await provider.delete('Warm', 'shared-table', 'AWS::DynamoDB::GlobalTable', {});

    const giveUp = warns.find((w) => w.includes('did not all reach ACTIVE'));
    expect(giveUp).toBeDefined();
    expect(giveUp).not.toContain('within 30 DescribeTable polls');
    expect(giveUp).toContain('delete allowance');
  });

  it('SHOULD-FIX: a LONG wait ended by the allowance still throws — the floor decides, not `attempts < cap`', async () => {
    const provider = new DynamoDBGlobalTableProvider();
    const budget = new ElapsedBudget(
      (DELETE_SHORT_WAIT_POLLS + 10) * DYNAMODB_DELETE_POLL_COST_MS,
      () => 1_000_000
    );
    mockSend.mockImplementation((command: unknown) => {
      if (command instanceof DescribeTableCommand) {
        return Promise.resolve({
          Table: { TableName: 'shared-table', TableStatus: 'ACTIVE', GlobalSecondaryIndexes: [] },
        });
      }
      return Promise.resolve({});
    });

    // Fake timers because the wait runs past the 60-poll floor; the injected budget clock stays
    // frozen.
    vi.useFakeTimers();
    try {
      const pending = (
        provider as unknown as {
          waitForTableGone: (
            t: string,
            l: string,
            m?: number,
            b?: ElapsedBudget
          ) => Promise<void>;
        }
      ).waitForTableGone('shared-table', 'Warm', 600, budget);
      const settled = expect(pending).rejects.toThrow(/did not disappear/);
      await vi.advanceTimersByTimeAsync((DELETE_SHORT_WAIT_POLLS + 20) * 1000);
      await settled;
    } finally {
      vi.useRealTimers();
    }
  });

  it('SHOULD-FIX: ...while a wait cut BELOW the floor warns', async () => {
    const warns: string[] = [];
    const provider = new DynamoDBGlobalTableProvider();
    (provider as unknown as { logger: Logger }).logger = {
      debug: () => {},
      info: () => {},
      warn: (m: string) => warns.push(m),
      error: () => {},
    };
    let t = 1_000_000;
    const budget = new ElapsedBudget(60_000, () => t);
    t += 120_000;
    mockSend.mockImplementation((command: unknown) => {
      if (command instanceof DescribeTableCommand) {
        return Promise.resolve({
          Table: { TableName: 'shared-table', TableStatus: 'ACTIVE', GlobalSecondaryIndexes: [] },
        });
      }
      return Promise.resolve({});
    });

    await expect(
      (
        provider as unknown as {
          waitForTableGone: (
            t: string,
            l: string,
            m?: number,
            b?: ElapsedBudget
          ) => Promise<void>;
        }
      ).waitForTableGone('shared-table', 'Warm', 600, budget)
    ).resolves.toBeUndefined();
    expect(warns.some((w) => w.includes('was ACCEPTED by AWS'))).toBe(true);
  });

  it('NIT: no "allowance was already spent" note on a wait that was actually performed', async () => {
    const longWait = beginDeleteWait(
      600,
      new ElapsedBudget((DELETE_SHORT_WAIT_POLLS + 10) * DYNAMODB_DELETE_POLL_COST_MS, () => 0)
    );
    while (longWait.nextPoll()) {
      /** run it out */
    }
    expect(longWait.endedByBudget).toBe(true);
    expect(longWait.cutShort).toBe(false);
    expect(longWait.note()).not.toContain('was already spent');
    expect(longWait.note()).not.toContain('re-run the destroy');
    expect(longWait.note()).toContain('capped this wait');

    let t = 0;
    const drained = new ElapsedBudget(60_000, () => t);
    t += 120_000;
    const shortWait = beginDeleteWait(600, drained);
    while (shortWait.nextPoll()) {
      /** one poll, the floor */
    }
    expect(shortWait.cutShort).toBe(true);
    expect(shortWait.note()).toContain('was already spent');
    expect(shortWait.note()).toContain('~1-minute');
  });

  it('BLOCKER 2 redo: the auto-scaling TEARDOWN retries throttles, bounded by the allowance', async () => {
    dynamoDbDeleteBudgetOverride.totalMs = DYNAMODB_DELETE_BUDGET_MS;
    let asAttempts = 0;
    mockAutoScalingSend.mockImplementation(() => {
      asAttempts += 1;
      return Promise.reject(
        Object.assign(new Error('Rate exceeded'), { name: 'ThrottlingException' })
      );
    });
    let deleted = false;
    mockSend.mockImplementation((command: unknown) => {
      if (command instanceof DeleteTableCommand) {
        deleted = true;
        return Promise.resolve({});
      }
      if (command instanceof DescribeTableCommand) {
        if (deleted) {
          return Promise.reject(new ResourceNotFoundException({ message: 'gone', $metadata: {} }));
        }
        return Promise.resolve({
          Table: {
            TableName: 'shared-table',
            TableStatus: 'ACTIVE',
            GlobalSecondaryIndexes: [{ IndexName: 'gsi1', IndexStatus: 'ACTIVE' }],
            Replicas: [{ RegionName: 'us-east-1', ReplicaStatus: 'ACTIVE' }],
          },
        });
      }
      return Promise.resolve({});
    });

    await new DynamoDBGlobalTableProvider().delete(
      'Warm',
      'shared-table',
      'AWS::DynamoDB::GlobalTable',
      {}
    );

    const sends = 4 * 2;
    expect(asAttempts).toBeGreaterThan(sends);
    expect(asAttempts).toBeLessThanOrEqual(sends * (1 + AUTO_SCALING_TEARDOWN_MAX_RETRIES));
  });

  it('BLOCKER 2 redo: ...and a drained allowance issues each teardown call exactly ONCE', async () => {
    dynamoDbDeleteBudgetOverride.totalMs = 60_000;
    let asAttempts = 0;
    mockAutoScalingSend.mockImplementation(() => {
      asAttempts += 1;
      return Promise.reject(
        Object.assign(new Error('Rate exceeded'), { name: 'ThrottlingException' })
      );
    });
    let deleted = false;
    mockSend.mockImplementation((command: unknown) => {
      if (command instanceof DeleteTableCommand) {
        deleted = true;
        return Promise.resolve({});
      }
      if (command instanceof DescribeTableCommand) {
        if (deleted) {
          return Promise.reject(new ResourceNotFoundException({ message: 'gone', $metadata: {} }));
        }
        return Promise.resolve({
          Table: {
            TableName: 'shared-table',
            TableStatus: 'ACTIVE',
            GlobalSecondaryIndexes: [{ IndexName: 'gsi1', IndexStatus: 'ACTIVE' }],
            Replicas: [{ RegionName: 'us-east-1', ReplicaStatus: 'ACTIVE' }],
          },
        });
      }
      return Promise.resolve({});
    });

    const pending = (async () => {
      const p = new DynamoDBGlobalTableProvider().delete(
        'Warm',
        'shared-table',
        'AWS::DynamoDB::GlobalTable',
        {}
      );
      clock.advance(120_000);
      return p;
    })();
    await pending;

    expect(asAttempts).toBe(4 * 2);
  });

  it('BLOCKER 2 redo: the reserve keeps the teardown off the allowance the DELETE needs', async () => {
    const fresh = new ElapsedBudget(DYNAMODB_DELETE_BUDGET_MS, () => 0);
    expect(autoScalingRetriesWithinDeleteBudget(fresh, AUTO_SCALING_TEARDOWN_MAX_RETRIES)).toBe(
      AUTO_SCALING_TEARDOWN_MAX_RETRIES
    );

    let t = 0;
    const mostlySpent = new ElapsedBudget(DYNAMODB_DELETE_BUDGET_MS, () => t);
    t += DYNAMODB_DELETE_BUDGET_MS - 60_000;
    expect(mostlySpent.remainingMs()).toBeGreaterThan(0);
    expect(
      autoScalingRetriesWithinDeleteBudget(mostlySpent, AUTO_SCALING_TEARDOWN_MAX_RETRIES)
    ).toBe(0);
  });

  it('a RETAINED allowance goes stale once its deadline has certainly fired', async () => {
    const registry = new ElapsedBudgetRegistry();
    let t = 0;
    const clockFn = (): number => t;

    const first = registry.acquire('k', 26 * 60_000, clockFn, 30 * 60_000);
    t += 10 * 60_000;
    expect(registry.acquire('k', 26 * 60_000, clockFn, 30 * 60_000)).toBe(first);

    t += 25 * 60_000;
    const afterDeadline = registry.acquire('k', 26 * 60_000, clockFn, 30 * 60_000);
    expect(afterDeadline).not.toBe(first);
    expect(afterDeadline.remainingMs()).toBe(26 * 60_000);
  });
});

describe('the delete allowance and --resource-timeout (#8742)', () => {
  const TYPE = 'AWS::DynamoDB::Table';
  const HOUR_MS = 3_600_000;
  afterEach(() => clearResolvedResourceTimeouts());

  it('keeps the 26-minute allowance with no flag or a smaller one', () => {
    expect(resolveDynamoDbDeleteBudgetMs(TYPE)).toBe(DYNAMODB_DELETE_BUDGET_MS);
    setResolvedResourceTimeouts({ perTypeMs: { [TYPE]: 10 * 60_000 } });
    expect(resolveDynamoDbDeleteBudgetMs(TYPE)).toBe(DYNAMODB_DELETE_BUDGET_MS);
  });

  it('raises it to the explicit value less the deadline margin, and its reuse window with it', () => {
    setResolvedResourceTimeouts({ perTypeMs: { [TYPE]: 2 * HOUR_MS } });
    expect(resolveDynamoDbDeleteBudgetMs(TYPE)).toBe(2 * HOUR_MS - DYNAMODB_DELETE_DEADLINE_MARGIN_MS);
    expect(deleteBudgetReuseWindowMs(TYPE)).toBe(2 * HOUR_MS);
  });

  it('lets one wait spend a raised allowance; a default one keeps the wait at its cap', () => {
    const raised = new ElapsedBudget(2 * HOUR_MS - DYNAMODB_DELETE_DEADLINE_MARGIN_MS, () => 0);
    expect(beginDeleteWait(600, raised).grantedPolls).toBeGreaterThan(600);
    const plain = new ElapsedBudget(DYNAMODB_DELETE_BUDGET_MS, () => 0);
    expect(beginDeleteWait(600, plain).grantedPolls).toBe(600);
  });

  it('raises a wait with no allowance by the type, and leaves it with no flag', () => {
    expect(beginDeleteWait(600, undefined, TYPE).grantedPolls).toBe(600);
    setResolvedResourceTimeouts({ perTypeMs: { [TYPE]: 2 * HOUR_MS } });
    expect(beginDeleteWait(600, undefined, TYPE).grantedPolls).toBeGreaterThan(600);
  });
});
