import { describe, it, expect, vi, beforeEach, afterEach } from 'vite-plus/test';
import {
  DescribeTableCommand,
  DeleteTableCommand,
  ResourceInUseException,
  ResourceNotFoundException,
} from '@aws-sdk/client-dynamodb';

const { mockSend, warnSpy, debugSpy } = vi.hoisted(() => ({
  mockSend: vi.fn(),
  warnSpy: vi.fn(),
  debugSpy: vi.fn(),
}));

vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({
    dynamoDB: { send: mockSend, config: { region: () => Promise.resolve('us-east-1') } },
  }),
}));

vi.mock('../../../src/utils/logger.js', () => {
  const childLogger = {
    debug: debugSpy,
    info: vi.fn(),
    warn: warnSpy,
    error: vi.fn(),
    child: vi.fn(function (this: unknown) { return this; }),
  };
  return {
    getLogger: () => ({
      child: () => childLogger,
      debug: debugSpy,
      info: vi.fn(),
      warn: warnSpy,
      error: vi.fn(),
    }),
  };
});

import {
  DynamoDBTableProvider,
  deleteTableRetryDelays,
} from '../../../src/provisioning/providers/dynamodb-table-provider.js';
import {
  DELETE_INDEX_BUSY_REARM_MAX_ATTEMPTS,
  DELETE_INDEX_WAIT_PROCEED_NOTE,
  TABLE_DELETE_INDEX_BUSY_MAX_RETRIES,
} from '../../../src/provisioning/dynamodb-index-busy-delete.js';
import { VERBOSE_POINTER } from '../../../src/utils/aws-failure-text.js';

const RESOURCE_TYPE = 'AWS::DynamoDB::Table';
const LOGICAL_ID = 'Orders';
const TABLE_NAME = 'orders-table';

function indexBusyError(): ResourceInUseException {
  return new ResourceInUseException({
    message:
      'Attempt to change a resource which is still in use: Cannot delete table while ' +
      'indexes are being created, updated, or deleted.',
    $metadata: {},
  });
}

/**
 * Terminal conflict sharing the busy refusal's name and message prefix: the classifier must key on
 * the index-specific text, not on either of those.
 */
function terminalInUseError(): ResourceInUseException {
  return new ResourceInUseException({
    message: `Attempt to change a resource which is still in use: Table is being created: ${TABLE_NAME}`,
    $metadata: {},
  });
}

function newRnf(): ResourceNotFoundException {
  return new ResourceNotFoundException({ message: 'not found', $metadata: {} });
}

/** `isThrottlingError` reads `name`; a message-only mock would take the unclassified arm. */
function throttleError(): Error {
  return Object.assign(new Error('Rate exceeded'), {
    name: 'ThrottlingException',
    $metadata: { httpStatusCode: 400 },
  });
}

function accessDeniedError(): Error {
  return Object.assign(
    new Error(
      'User: arn:aws:sts::123456789012:assumed-role/cdkd-deploy-role/cdkd-session is not ' +
        'authorized to perform: dynamodb:DescribeTable on resource: orders-table'
    ),
    { name: 'AccessDeniedException', $metadata: { httpStatusCode: 400 } }
  );
}

function stubOneRefusalWithPoll(describe: (n: number) => Promise<unknown>): {
  deletes: () => number;
  describes: () => number;
} {
  let deletes = 0;
  let describes = 0;
  let deleted = false;
  mockSend.mockImplementation((command: unknown) => {
    if (command instanceof DescribeTableCommand) {
      // Once the delete is accepted the table is gone; the post-delete gone-wait's read is not
      // counted as a re-arm poll.
      if (deleted) return Promise.reject(newRnf());
      describes += 1;
      return describe(describes);
    }
    if (command instanceof DeleteTableCommand) {
      deletes += 1;
      if (deletes === 1) return Promise.reject(indexBusyError());
      deleted = true;
      return Promise.resolve({});
    }
    return Promise.resolve({});
  });
  return { deletes: () => deletes, describes: () => describes };
}

const LIVE_TABLE = {
  TableName: TABLE_NAME,
  TableStatus: 'ACTIVE',
  // ACTIVE so the re-arm poll returns on its first describe and never waits on the 1s cadence.
  GlobalSecondaryIndexes: [{ IndexName: 'gsi1', IndexStatus: 'ACTIVE' }],
};

function stubDeleteFailingTimes(failures: number, error: () => Error): { attempts: () => number } {
  let attempts = 0;
  let deleted = false;
  mockSend.mockImplementation((command: unknown) => {
    if (command instanceof DescribeTableCommand) {
      if (deleted) return Promise.reject(newRnf());
      return Promise.resolve({ Table: LIVE_TABLE });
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

const warnings = (): string[] => warnSpy.mock.calls.map((c) => String(c[0]));
const debugs = (): string[] => debugSpy.mock.calls.map((c) => String(c[0]));

describe('DynamoDBTable delete retry on the index-busy refusal (issue #1931)', () => {
  let provider: DynamoDBTableProvider;

  beforeEach(() => {
    mockSend.mockReset();
    warnSpy.mockReset();
    debugSpy.mockReset();
    deleteTableRetryDelays.sleep = () => Promise.resolve();
    provider = new DynamoDBTableProvider();
  });

  afterEach(() => {
    delete deleteTableRetryDelays.sleep;
  });

  it('retries the transient index-busy refusal instead of failing the destroy', async () => {
    const stub = stubDeleteFailingTimes(1, indexBusyError);

    await expect(
      provider.delete(LOGICAL_ID, TABLE_NAME, RESOURCE_TYPE, {})
    ).resolves.toBeUndefined();

    expect(stub.attempts()).toBe(2);
    const deletes = mockSend.mock.calls
      .map((c) => c[0])
      .filter((c): c is DeleteTableCommand => c instanceof DeleteTableCommand);
    expect(deletes.map((c) => c.input.TableName)).toEqual([TABLE_NAME, TABLE_NAME]);
  });

  it('re-polls the index state between attempts rather than only sleeping', async () => {
    stubDeleteFailingTimes(1, indexBusyError);

    await provider.delete(LOGICAL_ID, TABLE_NAME, RESOURCE_TYPE, {});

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

    await expect(provider.delete(LOGICAL_ID, TABLE_NAME, RESOURCE_TYPE, {})).rejects.toMatchObject({
      message: `Failed to delete DynamoDB table ${LOGICAL_ID}: ResourceInUseException. ${VERBOSE_POINTER}`,
      cause: { message: expect.stringContaining('Table is being created') },
    });

    expect(stub.attempts()).toBe(1);
    expect(
      mockSend.mock.calls.filter((c) => c[0] instanceof DescribeTableCommand)
    ).toHaveLength(0);
  });

  it('gives up after the bounded budget instead of retrying forever', async () => {
    const stub = stubDeleteFailingTimes(Number.POSITIVE_INFINITY, indexBusyError);

    await expect(provider.delete(LOGICAL_ID, TABLE_NAME, RESOURCE_TYPE, {})).rejects.toMatchObject({
      message:
        `Failed to delete DynamoDB table ${LOGICAL_ID}: ResourceInUseException. ${VERBOSE_POINTER} ` +
        'AWS reports that a global secondary index or vector index is still being created, updated or ' +
        'deleted; re-running the destroy succeeds once the index is ACTIVE.',
      cause: {
        message: expect.stringContaining('Cannot delete table while indexes are being created'),
      },
    });

    expect(stub.attempts()).toBe(1 + TABLE_DELETE_INDEX_BUSY_MAX_RETRIES);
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

    await expect(
      provider.delete(LOGICAL_ID, TABLE_NAME, RESOURCE_TYPE, {})
    ).resolves.toBeUndefined();
    expect(stub.attempts()).toBe(2);
  });

  it('WARNS once at default verbosity when it starts absorbing the refusal', async () => {
    const stub = stubDeleteFailingTimes(2, indexBusyError);

    await provider.delete(LOGICAL_ID, TABLE_NAME, RESOURCE_TYPE, {});

    expect(stub.attempts()).toBe(3);
    const refusalWarnings = warnings().filter((w) => w.includes('AWS refused DeleteTable'));
    expect(refusalWarnings).toHaveLength(1);
    expect(refusalWarnings[0]).toContain(`DynamoDB table ${LOGICAL_ID}`);
    expect(refusalWarnings[0]).not.toContain('GlobalTable');
    expect(refusalWarnings[0]).toContain(TABLE_NAME);
    expect(refusalWarnings[0]).toContain('global secondary index');
    expect(refusalWarnings[0]).toContain(
      `up to ${TABLE_DELETE_INDEX_BUSY_MAX_RETRIES - 1} more attempts`
    );
    expect(refusalWarnings[0]).toContain(
      `up to ${DELETE_INDEX_BUSY_REARM_MAX_ATTEMPTS} DescribeTable polls`
    );
    expect(refusalWarnings[0]).not.toMatch(/\b60s\b/);
    expect(refusalWarnings[0]).toMatch(/will not give up for at least ~\d+ more minutes/);
    // The warning must not quote AWS's sentence: the integ test greps the destroy log for it to
    // prove AWS refused.
    expect(refusalWarnings[0]).not.toContain('Cannot delete table while indexes are being');
  });

  it('does not warn when the delete succeeds first time', async () => {
    stubDeleteFailingTimes(0, indexBusyError);

    await provider.delete(LOGICAL_ID, TABLE_NAME, RESOURCE_TYPE, {});

    expect(warnings().filter((w) => w.includes('AWS refused DeleteTable'))).toHaveLength(0);
  });

  it('still treats a gone table as a no-op rather than an error', async () => {
    let attempts = 0;
    mockSend.mockImplementation((command: unknown) => {
      if (command instanceof DeleteTableCommand) {
        attempts += 1;
        return Promise.reject(newRnf());
      }
      return Promise.resolve({ Table: LIVE_TABLE });
    });

    await expect(
      provider.delete(LOGICAL_ID, TABLE_NAME, RESOURCE_TYPE, {})
    ).resolves.toBeUndefined();
    expect(attempts).toBe(1);
  });

  it(
    'keeps the re-arm poll waiting through a THROTTLED DescribeTable',
    { timeout: 15_000 },
    async () => {
      const stub = stubOneRefusalWithPoll((n) =>
        n === 1 ? Promise.reject(throttleError()) : Promise.resolve({ Table: LIVE_TABLE })
      );

      await expect(
        provider.delete(LOGICAL_ID, TABLE_NAME, RESOURCE_TYPE, {})
      ).resolves.toBeUndefined();

      expect(stub.deletes()).toBe(2);
      expect(stub.describes()).toBe(2);
      expect(warnings().filter((w) => w.includes('DescribeTable failed'))).toHaveLength(0);
      expect(debugs().some((d) => d.includes('DescribeTable got no answer while waiting'))).toBe(true);
    }
  );

  it('gives up the WAIT (never the delete) when the re-arm`s DescribeTable fails otherwise', async () => {
    const stub = stubOneRefusalWithPoll(() => Promise.reject(accessDeniedError()));

    await expect(
      provider.delete(LOGICAL_ID, TABLE_NAME, RESOURCE_TYPE, {})
    ).resolves.toBeUndefined();

    expect(stub.deletes()).toBe(2);
    expect(stub.describes()).toBe(1);
    const stopped = warnings().filter((w) => w.includes('DescribeTable failed'));
    expect(stopped).toHaveLength(1);
    expect(stopped[0]).toContain(DELETE_INDEX_WAIT_PROCEED_NOTE);
    expect(stopped[0]).toContain('AccessDeniedException');
    expect(stopped[0]).not.toContain('123456789012');
    expect(stopped[0]).not.toContain('assumed-role');
    expect(debugs().some((d) => d.includes('123456789012'))).toBe(true);
  });

  it('reads the sleep seam at CALL time, not when the retry options are built', async () => {
    // Set the seam inside the first refusal, after delete() built its retry options, to prove it
    // is read per sleep.
    delete deleteTableRetryDelays.sleep;
    const sleepSpy = vi.fn(() => Promise.resolve());
    let attempts = 0;
    mockSend.mockImplementation((command: unknown) => {
      if (command instanceof DeleteTableCommand) {
        attempts += 1;
        if (attempts === 1) {
          deleteTableRetryDelays.sleep = sleepSpy;
          return Promise.reject(indexBusyError());
        }
        return Promise.resolve({});
      }
      if (attempts >= 2) return Promise.reject(newRnf());
      return Promise.resolve({ Table: LIVE_TABLE });
    });

    await provider.delete(LOGICAL_ID, TABLE_NAME, RESOURCE_TYPE, {});

    expect(attempts).toBe(2);
    expect(sleepSpy).toHaveBeenCalled();
  });
});
