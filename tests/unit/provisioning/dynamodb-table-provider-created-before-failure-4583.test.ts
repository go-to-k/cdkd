/**
 * go-to-k/cdkd#4583: a post-CreateTable failure whose rollback DeleteTable
 * also failed leaves the table in AWS with no state record, so `create()`
 * marks the thrown error with the table name `delete()` takes. A rollback
 * that succeeded, CreateTable's own failure and a pre-flight refusal leave
 * nothing behind and carry no mark.
 */
import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';
import {
  CreateTableCommand,
  DeleteTableCommand,
  DescribeTableCommand,
  ResourceInUseException,
  UpdateContinuousBackupsCommand,
} from '@aws-sdk/client-dynamodb';

const mockSend = vi.fn();

vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({
    dynamoDB: { send: mockSend, config: { region: () => Promise.resolve('us-east-1') } },
  }),
}));

// Issue #4639: `CreateTable` goes through a dedicated client built in the
// shared client's region. Route that one to the shared double, so `mockSend`
// still sees every call; any other region keeps the real class.
vi.mock('@aws-sdk/client-dynamodb', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@aws-sdk/client-dynamodb')>();
  const { getAwsClients } = await import('../../../src/utils/aws-clients.js');
  return {
    ...actual,
    DynamoDBClient: vi.fn((cfg: { region?: string } | undefined) =>
      cfg?.region === 'us-east-1' ? getAwsClients().dynamoDB : new actual.DynamoDBClient(cfg ?? {})),
  };
});

vi.mock('../../../src/utils/logger.js', () => {
  const childLogger = {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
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
import { createdBeforeFailure } from '../../../src/provisioning/auxiliary-failure.js';
import {
  CreatedResourceSink,
  collectCreatedResources,
} from '../../../src/provisioning/created-resource-sink.js';
import { ProvisioningError } from '../../../src/utils/error-handler.js';
import { withResourceDeadline } from '../../../src/deployment/resource-deadline.js';

const TABLE_NAME = 'my-table';
const TABLE_ARN = 'arn:aws:dynamodb:us-east-1:123:table/my-table';
const RESOURCE_TYPE = 'AWS::DynamoDB::Table';
const LOGICAL_ID = 'MyTable';

const PROPS = {
  TableName: TABLE_NAME,
  KeySchema: [{ AttributeName: 'id', KeyType: 'HASH' }],
  AttributeDefinitions: [{ AttributeName: 'id', AttributeType: 'S' }],
  BillingMode: 'PAY_PER_REQUEST',
  PointInTimeRecoverySpecification: { PointInTimeRecoveryEnabled: true },
};

function accessDenied(op: string): Error {
  const e = new Error(`User is not authorized to perform: dynamodb:${op}`);
  e.name = 'AccessDeniedException';
  return e;
}

/** Route by command name; `fail` names the commands that reject. */
function route(fail: Record<string, Error>): void {
  mockSend.mockImplementation(async (cmd: { constructor: { name: string } }) => {
    const name = cmd.constructor.name;
    if (fail[name]) throw fail[name];
    if (name === 'DescribeTableCommand') {
      return { Table: { TableName: TABLE_NAME, TableArn: TABLE_ARN, TableStatus: 'ACTIVE' } };
    }
    return {};
  });
}

async function createError(props: Record<string, unknown> = PROPS): Promise<unknown> {
  const provider = new DynamoDBTableProvider();
  try {
    await provider.create(LOGICAL_ID, RESOURCE_TYPE, props);
  } catch (error) {
    return error;
  }
  throw new Error('create() did not throw');
}

function sentNames(): string[] {
  return mockSend.mock.calls.map((c) => (c[0] as { constructor: { name: string } }).constructor.name);
}

describe('DynamoDBTableProvider create() created-before-failure mark (#4583)', () => {
  beforeEach(() => {
    mockSend.mockReset();
  });

  it('marks the table name when a post-create step fails and the rollback DeleteTable fails', async () => {
    route({
      UpdateContinuousBackupsCommand: accessDenied('UpdateContinuousBackups'),
      DeleteTableCommand: accessDenied('DeleteTable'),
    });
    const error = await createError();
    expect(sentNames()).toContain('DeleteTableCommand');
    expect(createdBeforeFailure(error, LOGICAL_ID, RESOURCE_TYPE)).toBe(TABLE_NAME);
  });

  // The `error instanceof ProvisioningError ? error : wrap` arm: a cdkd-raised
  // post-ACTIVE failure (the stream-member step finds no LatestStreamArn) must
  // carry the mark too, not only a wrapped AWS error.
  it('marks the table name when a post-ACTIVE ProvisioningError is thrown and the rollback DeleteTable fails', async () => {
    route({ DeleteTableCommand: accessDenied('DeleteTable') });
    const error = await createError({
      ...PROPS,
      PointInTimeRecoverySpecification: undefined,
      StreamSpecification: { StreamViewType: 'NEW_IMAGE', Tags: [{ Key: 'k', Value: 'v' }] },
    });
    expect(error).toBeInstanceOf(ProvisioningError);
    expect((error as Error).message).toContain('returned no LatestStreamArn');
    expect(sentNames()).toContain('DeleteTableCommand');
    expect(createdBeforeFailure(error, LOGICAL_ID, RESOURCE_TYPE)).toBe(TABLE_NAME);
  });

  it('does not mark when the rollback DeleteTable succeeded', async () => {
    route({ UpdateContinuousBackupsCommand: accessDenied('UpdateContinuousBackups') });
    const error = await createError();
    expect(sentNames()).toContain('DeleteTableCommand');
    expect(createdBeforeFailure(error, LOGICAL_ID, RESOURCE_TYPE)).toBeUndefined();
  });

  it("does not mark CreateTable's own failure", async () => {
    const exists = new Error('Table already exists: my-table');
    exists.name = 'ResourceInUseException';
    route({ CreateTableCommand: exists });
    const error = await createError();
    expect(sentNames()).not.toContain('DeleteTableCommand');
    expect(createdBeforeFailure(error, LOGICAL_ID, RESOURCE_TYPE)).toBeUndefined();
  });

  it('does not mark a pre-flight refusal', async () => {
    route({});
    const { KeySchema: _omitted, ...noKeySchema } = PROPS;
    const error = await createError(noKeySchema);
    expect(mockSend).not.toHaveBeenCalled();
    expect(createdBeforeFailure(error, LOGICAL_ID, RESOURCE_TYPE)).toBeUndefined();
  });

  // go-to-k/cdkd#5511: the sink holds the table name (and TableId) once
  // CreateTable returned, before the ACTIVE wait.
  it('reports the table name and TableId before the ACTIVE wait', async () => {
    const sink = new CreatedResourceSink(LOGICAL_ID, RESOURCE_TYPE);
    let atWait: unknown = 'unset';
    route({
      UpdateContinuousBackupsCommand: accessDenied('UpdateContinuousBackups'),
      DeleteTableCommand: accessDenied('DeleteTable'),
    });
    const base = mockSend.getMockImplementation()!;
    mockSend.mockImplementation(async (cmd: { constructor: { name: string } }) => {
      if (cmd.constructor.name === 'CreateTableCommand') {
        return { TableDescription: { TableId: 'tid-1' } };
      }
      if (cmd.constructor.name === 'DescribeTableCommand' && atWait === 'unset') {
        atWait = sink.report;
      }
      return base(cmd);
    });
    await collectCreatedResources(sink, () => createError());
    expect(atWait).toEqual({ physicalId: TABLE_NAME, createdResourceIdentity: 'tid-1' });
    expect(sink.report).toEqual({ physicalId: TABLE_NAME, createdResourceIdentity: 'tid-1' });
  });

  it('leaves nothing reported when the cleanup DeleteTable succeeded', async () => {
    const sink = new CreatedResourceSink(LOGICAL_ID, RESOURCE_TYPE);
    route({ UpdateContinuousBackupsCommand: accessDenied('UpdateContinuousBackups') });
    await collectCreatedResources(sink, () => createError());
    expect(sentNames()).toContain('DeleteTableCommand');
    expect(sink.report).toBeUndefined();
  });

  it.each([
    { scenario: 'retries cleanup for the same table', outcome: 'retry' },
    { scenario: 'leaves the record when there is no cleanup budget', outcome: 'no budget' },
    {
      scenario: 'leaves the record when a replacement table has the same name',
      outcome: 'replaced',
    },
  ])('$scenario after a cleanup DeleteTable tag conflict', async ({ outcome }) => {
    let deletes = 0;
    let describesAfterRefusal = 0;
    let refusedAt = Infinity;
    mockSend.mockImplementation(async (command: unknown) => {
      if (command instanceof CreateTableCommand) {
        return { TableDescription: { TableId: 'tid-original' } };
      }
      if (command instanceof UpdateContinuousBackupsCommand) {
        throw accessDenied('UpdateContinuousBackups');
      }
      if (command instanceof DescribeTableCommand) {
        if (deletes === 1) describesAfterRefusal += 1;
        return {
          Table: {
            TableName: TABLE_NAME,
            TableArn: TABLE_ARN,
            TableStatus: 'ACTIVE',
            TableId: outcome === 'replaced' && Date.now() > refusedAt ? 'tid-replacement' : 'tid-original',
          },
        };
      }
      if (command instanceof DeleteTableCommand && ++deletes === 1) {
        refusedAt = Date.now();
        throw new ResourceInUseException({
          message:
            'Attempt to change a resource which is still in use: Table tags are being updated: example',
          $metadata: {},
        });
      }
      return {};
    });

    vi.useFakeTimers();
    try {
      const sink = new CreatedResourceSink(LOGICAL_ID, RESOURCE_TYPE);
      const creation = collectCreatedResources(sink, () =>
        withResourceDeadline(() => createError(), {
          warnAfterMs: 30_000,
          timeoutMs: outcome === 'no budget' ? 60_000 : 360_000,
          onTimeout: () => new Error('deadline'),
        })
      );
      await vi.runAllTimersAsync();
      const error = await creation;

      expect(deletes).toBe(outcome === 'retry' ? 2 : 1);
      if (outcome !== 'no budget') expect(describesAfterRefusal).toBeGreaterThan(0);
      if (outcome === 'retry') {
        expect(sink.report).toBeUndefined();
        expect(createdBeforeFailure(error, LOGICAL_ID, RESOURCE_TYPE)).toBeUndefined();
      } else {
        expect(sink.report).toEqual({
          physicalId: TABLE_NAME,
          createdResourceIdentity: 'tid-original',
        });
        expect(createdBeforeFailure(error, LOGICAL_ID, RESOURCE_TYPE)).toBe(TABLE_NAME);
      }
    } finally {
      vi.useRealTimers();
    }
  });

  it("reports nothing when CreateTable's own call fails", async () => {
    const sink = new CreatedResourceSink(LOGICAL_ID, RESOURCE_TYPE);
    const exists = new Error('Table already exists: my-table');
    exists.name = 'ResourceInUseException';
    route({ CreateTableCommand: exists });
    await collectCreatedResources(sink, () => createError());
    expect(sink.report).toBeUndefined();
  });
});
