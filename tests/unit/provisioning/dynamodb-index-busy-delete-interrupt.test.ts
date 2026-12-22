import { describe, it, expect, vi, beforeEach, afterEach } from 'vite-plus/test';
import type { DescribeTableCommandOutput } from '@aws-sdk/client-dynamodb';
import { ResourceInUseException } from '@aws-sdk/client-dynamodb';

import {
  DELETE_INDEX_BUSY_REARM_MAX_ATTEMPTS,
  DELETE_INDEX_WAIT_PROCEED_NOTE,
  TABLE_DELETE_INDEX_BUSY_MAX_RETRIES,
  deleteTableWithIndexBusyRetry,
  waitForIndexesSettled,
} from '../../../src/provisioning/dynamodb-index-busy-delete.js';
import type { Logger } from '../../../src/types/config.js';
import {
  disarmInterruptWatchForTests,
  interruptWatchTestSeam,
} from '../../../src/provisioning/interrupt-watch.js';

function makeLogger(): Logger & { warns: string[]; debugs: string[] } {
  const warns: string[] = [];
  const debugs: string[] = [];
  return {
    warns,
    debugs,
    debug: (m: string) => debugs.push(m),
    info: () => {},
    warn: (m: string) => warns.push(m),
    error: () => {},
    child() {
      return this;
    },
  } as unknown as Logger & { warns: string[]; debugs: string[] };
}

function indexBusyError(): Error {
  return new ResourceInUseException({
    message:
      'Attempt to change a resource which is still in use: Cannot delete table while ' +
      'indexes are being created, updated, or deleted.',
    $metadata: {},
  });
}

function transitioningTable(): DescribeTableCommandOutput {
  return {
    Table: {
      TableName: 't',
      GlobalSecondaryIndexes: [{ IndexName: 'gsi1', IndexStatus: 'CREATING' }],
    },
    $metadata: {},
  } as unknown as DescribeTableCommandOutput;
}


/**
 * The watch never installs the first SIGINT listener and vitest has none; disarm too, since arming
 * and the latch are sticky.
 */
function armInterruptWatchForSuite(): void {
  disarmInterruptWatchForTests();
  interruptWatchTestSeam.commandOwnsInterrupts = () => true;
}

let baseline: readonly unknown[] = [];
let watchersSeenAtFire = -1;

function fireInterrupt(): void {
  const ours = process.listeners('SIGINT').filter((l) => !baseline.includes(l));
  watchersSeenAtFire = ours.length;
  for (const listener of ours) (listener as unknown as () => void)();
}

describe('the index-busy DeleteTable loop honours Ctrl-C (#1952)', () => {
  beforeEach(() => {
    armInterruptWatchForSuite();
    baseline = process.listeners('SIGINT');
    watchersSeenAtFire = -1;
  });

  afterEach(() => {
    expect(process.listeners('SIGINT').length).toBeLessThanOrEqual(baseline.length + 1);
    disarmInterruptWatchForTests();
    delete interruptWatchTestSeam.commandOwnsInterrupts;
  });

  it('stops at the attempt the signal landed in, not after the whole budget', async () => {
    const logger = makeLogger();
    let deletes = 0;
    let reArms = 0;

    await expect(
      deleteTableWithIndexBusyRetry({
        logicalId: 'Orders',
        physicalId: 'orders-table',
        typeLabel: 'table',
        logger,
        deleteTable: () => {
          deletes += 1;
          if (deletes === 2) fireInterrupt();
          return Promise.reject(indexBusyError());
        },
        reArm: () => {
          reArms += 1;
          return Promise.resolve();
        },
        sleepSeam: { sleep: () => Promise.resolve() },
        maxRetries: TABLE_DELETE_INDEX_BUSY_MAX_RETRIES,
      })
    ).rejects.toThrow(/interrupted by user \(SIGINT\)/);

    expect(deletes).toBe(2);
    expect(reArms).toBe(1);
    expect(watchersSeenAtFire).toBe(1);
  });

  it('retries normally when nothing interrupts — the abort is the SIGNAL, not the wiring', async () => {
    const logger = makeLogger();
    let deletes = 0;

    await deleteTableWithIndexBusyRetry({
      logicalId: 'Orders',
      physicalId: 'orders-table',
      typeLabel: 'table',
      logger,
      deleteTable: () => {
        deletes += 1;
        return deletes < 3 ? Promise.reject(indexBusyError()) : Promise.resolve();
      },
      reArm: () => Promise.resolve(),
      sleepSeam: { sleep: () => Promise.resolve() },
      maxRetries: TABLE_DELETE_INDEX_BUSY_MAX_RETRIES,
    });

    expect(deletes).toBe(3);
    expect(logger.warns.join('\n')).toContain('a global secondary index is still being');
  });
});

describe('the delete-path settle poll honours Ctrl-C (#1952)', () => {
  beforeEach(() => {
    armInterruptWatchForSuite();
    baseline = process.listeners('SIGINT');
    watchersSeenAtFire = -1;
  });

  afterEach(() => {
    expect(process.listeners('SIGINT').length).toBeLessThanOrEqual(baseline.length + 1);
    disarmInterruptWatchForTests();
    delete interruptWatchTestSeam.commandOwnsInterrupts;
  });

  it('stops polling on the signal instead of running its whole cap', async () => {
    const logger = makeLogger();
    let describes = 0;

    await waitForIndexesSettled({
      tableName: 'orders-table',
      logicalId: 'Orders',
      logger,
      describeTable: () => {
        describes += 1;
        if (describes === 1) fireInterrupt();
        return Promise.resolve(transitioningTable());
      },
      maxAttempts: DELETE_INDEX_BUSY_REARM_MAX_ATTEMPTS,
      proceedNote: DELETE_INDEX_WAIT_PROCEED_NOTE,
    });

    expect(describes).toBe(1);
    expect(watchersSeenAtFire).toBe(1);
    expect(logger.debugs.join('\n')).toContain('Interrupted while waiting for indexes');
    expect(logger.warns.join('\n')).not.toContain('did not all reach ACTIVE');
  });

  it('polls to its cap when nothing interrupts', async () => {
    const logger = makeLogger();
    let describes = 0;

    await waitForIndexesSettled({
      tableName: 'orders-table',
      logicalId: 'Orders',
      logger,
      describeTable: () => {
        describes += 1;
        return Promise.resolve(transitioningTable());
      },
      maxAttempts: 2,
      proceedNote: DELETE_INDEX_WAIT_PROCEED_NOTE,
    });

    expect(describes).toBe(2);
    expect(logger.warns.join('\n')).toContain('did not all reach ACTIVE');
  }, 30_000);
});
