import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';

const { mockSend, childLogger } = vi.hoisted(() => ({
  mockSend: vi.fn(),
  childLogger: {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    child: vi.fn((): unknown => childLogger),
  },
}));

vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({
    dynamoDB: { send: mockSend, config: { region: () => Promise.resolve('us-east-1') } },
  }),
}));

// `CreateTable` uses a dedicated client in the shared client's region; route it to `mockSend` too.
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
import { ProvisioningError } from '../../../src/utils/error-handler.js';

const RESOURCE_TYPE = 'AWS::DynamoDB::Table';
const TABLE_NAME = 'my-test-table-xxx';
const TABLE_ARN = 'arn:aws:dynamodb:us-east-1:123:table/my-test-table-xxx';

describe('DynamoDBTableProvider malformed BillingMode (issue #1545)', () => {
  let provider: DynamoDBTableProvider;

  beforeEach(() => {
    mockSend.mockReset();
    childLogger.warn.mockReset();
    provider = new DynamoDBTableProvider();
  });

  const baseProps = {
    TableName: TABLE_NAME,
    KeySchema: [{ AttributeName: 'pk', KeyType: 'HASH' }],
    AttributeDefinitions: [{ AttributeName: 'pk', AttributeType: 'S' }],
  };

  const activeTable = () =>
    mockSend.mockResolvedValue({
      Table: {
        TableName: TABLE_NAME,
        TableArn: TABLE_ARN,
        TableStatus: 'ACTIVE',
      },
    });

  const commandNames = () => mockSend.mock.calls.map((c) => c[0].constructor.name);

  const billingUpdateCalls = () =>
    mockSend.mock.calls
      .filter((c) => c[0].constructor.name === 'UpdateTableCommand')
      .filter((c) => c[0].input.BillingMode !== undefined);

  /**
   * Use for "no call at all": `billingUpdateCalls` misses an UpdateTable that carries no
   * BillingMode.
   */
  const allUpdateCalls = () =>
    mockSend.mock.calls.filter((c) => c[0].constructor.name === 'UpdateTableCommand');

  it.each([
    ['null', null, 'null'],
    ['a blank string', '', 'a blank string'],
    ['a number', 5, 'a number'],
    [
      'an unresolved intrinsic',
      { Ref: 'Unresolved' },
      'an unresolved Ref intrinsic — nothing substituted it before this call',
    ],
    ['an object', { Nested: 'value' }, 'an object'],
    ['an array', ['PAY_PER_REQUEST'], 'an array'],
  ])(
    'refuses %s on create instead of silently deploying a PROVISIONED table',
    async (_label, value, described) => {
      activeTable();

      await expect(
        provider.create('MyTable', RESOURCE_TYPE, { ...baseProps, BillingMode: value })
      ).rejects.toThrow(
        new RegExp(
          `AWS::DynamoDB::Table BillingMode must be a non-empty string \\(got ${described}\\)`
        )
      );

      expect(commandNames()).not.toContain('CreateTableCommand');
    }
  );

  it('surfaces the create refusal as a ProvisioningError, not a bare Error', async () => {
    activeTable();
    const err = await provider
      .create('MyTable', RESOURCE_TYPE, { ...baseProps, BillingMode: null })
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ProvisioningError);
    expect(err).toMatchObject({ resourceType: RESOURCE_TYPE, logicalId: 'MyTable' });
  });

  it('names the field and the way out in the message', async () => {
    activeTable();
    await expect(
      provider.create('MyTable', RESOURCE_TYPE, { ...baseProps, BillingMode: null })
    ).rejects.toThrow(/Omit the field entirely to use the default \(PROVISIONED\)/);
  });

  it('still defaults an ABSENT BillingMode to PROVISIONED', async () => {
    activeTable();

    await provider.create('MyTable', RESOURCE_TYPE, { ...baseProps });

    const createCall = mockSend.mock.calls.find(
      (c) => c[0].constructor.name === 'CreateTableCommand'
    );
    expect(createCall?.[0].input.BillingMode).toBe('PROVISIONED');
    expect(createCall?.[0].input.ProvisionedThroughput).toEqual({
      ReadCapacityUnits: 5,
      WriteCapacityUnits: 5,
    });
  });

  it('passes an explicit PAY_PER_REQUEST through unchanged, with no capacity block', async () => {
    activeTable();

    await provider.create('MyTable', RESOURCE_TYPE, {
      ...baseProps,
      BillingMode: 'PAY_PER_REQUEST',
    });

    const createCall = mockSend.mock.calls.find(
      (c) => c[0].constructor.name === 'CreateTableCommand'
    );
    expect(createCall?.[0].input.BillingMode).toBe('PAY_PER_REQUEST');
    expect(createCall?.[0].input).not.toHaveProperty('ProvisionedThroughput');
  });

  it('WARNS instead of throwing when the create is a state replay', async () => {
    activeTable();

    await expect(
      provider.create(
        'MyTable',
        RESOURCE_TYPE,
        { ...baseProps, BillingMode: null },
        { replayingState: true }
      )
    ).resolves.toBeDefined();

    const createCall = mockSend.mock.calls.find(
      (c) => c[0].constructor.name === 'CreateTableCommand'
    );
    expect(createCall?.[0].input.BillingMode).toBe('PROVISIONED');
    expect(childLogger.warn).toHaveBeenCalledWith(
      expect.stringContaining('AWS::DynamoDB::Table BillingMode must be a non-empty string')
    );
  });

  it('keeps the refusal when the context is present but carries no replay flag', async () => {
    activeTable();

    await expect(
      provider.create('MyTable', RESOURCE_TYPE, { ...baseProps, BillingMode: null }, {})
    ).rejects.toThrow(/AWS::DynamoDB::Table BillingMode must be a non-empty string/);
  });

  it('keeps the refusal on an ordinary template-path create that passes a context', async () => {
    activeTable();

    await expect(
      provider.create(
        'MyTable',
        RESOURCE_TYPE,
        { ...baseProps, BillingMode: null },
        { replayingState: false }
      )
    ).rejects.toThrow(/AWS::DynamoDB::Table BillingMode must be a non-empty string/);
  });

  it.each([
    ['null', null],
    ['a blank string', ''],
    ['a number', 5],
    ['an object', { Ref: 'Unresolved' }],
    ['an array', ['PAY_PER_REQUEST']],
  ])(
    'an UNUSABLE desired value (%s) must NOT flip a live PROVISIONED table',
    async (_label, value) => {
      activeTable();

      await expect(
        provider.update(
          'MyTable',
          TABLE_NAME,
          RESOURCE_TYPE,
          { ...baseProps, BillingMode: value },
          { ...baseProps, BillingMode: 'PROVISIONED' },
          { replayingState: true }
        )
      ).resolves.toBeDefined();

      expect(billingUpdateCalls()).toHaveLength(0);
      expect(childLogger.warn).toHaveBeenCalledWith(
        expect.stringContaining('AWS::DynamoDB::Table BillingMode must be a non-empty string')
      );
      expect(childLogger.warn).toHaveBeenCalledWith(
        expect.stringContaining('The mode this update compared against (PROVISIONED) is kept')
      );
      // Keep anchored with the full sentence: other warnings share the prefix, and the guard text
      // names the type.
      expect(childLogger.warn).toHaveBeenCalledWith(
        expect.stringMatching(
          /^AWS::DynamoDB::Table MyTable: AWS::DynamoDB::Table BillingMode must be a non-empty string/
        )
      );
    }
  );

  it('handles an unusable desired value with NO previous mode on record', async () => {
    activeTable();

    await expect(
      provider.update(
        'MyTable',
        TABLE_NAME,
        RESOURCE_TYPE,
        { ...baseProps, BillingMode: '' },
        { ...baseProps },
        { replayingState: true }
      )
    ).resolves.toBeDefined();

    expect(billingUpdateCalls()).toHaveLength(0);
    expect(allUpdateCalls()).toHaveLength(0);
    expect(childLogger.warn).toHaveBeenCalledWith(
      expect.stringContaining('The mode this update compared against (PROVISIONED) is kept')
    );
    expect(childLogger.warn).toHaveBeenCalledWith(
      expect.stringMatching(
        /^AWS::DynamoDB::Table MyTable: AWS::DynamoDB::Table BillingMode must be a non-empty string/
      )
    );
  });

  // Live mode PAY_PER_REQUEST differs from the type default, so a hardcoded PROVISIONED would fail
  // here.
  it('names the LIVE mode when no previous is on record', async () => {
    mockSend.mockResolvedValue({
      Table: {
        TableName: TABLE_NAME,
        TableArn: TABLE_ARN,
        TableStatus: 'ACTIVE',
        BillingModeSummary: { BillingMode: 'PAY_PER_REQUEST' },
      },
    });

    await expect(
      provider.update(
        'MyTable',
        TABLE_NAME,
        RESOURCE_TYPE,
        { ...baseProps, BillingMode: '' },
        { ...baseProps },
        { replayingState: true }
      )
    ).resolves.toBeDefined();

    expect(childLogger.warn).toHaveBeenCalledWith(
      expect.stringContaining('The mode this update compared against (PAY_PER_REQUEST) is kept')
    );
    expect(childLogger.warn).not.toHaveBeenCalledWith(
      expect.stringContaining('compared against (PROVISIONED)')
    );
  });

  it('keeps the PREVIOUS mode (not the default) when an unusable value rides a capacity change', async () => {
    activeTable();

    await provider.update(
      'MyTable',
      TABLE_NAME,
      RESOURCE_TYPE,
      {
        ...baseProps,
        BillingMode: null,
        ProvisionedThroughput: { ReadCapacityUnits: 10, WriteCapacityUnits: 10 },
      },
      {
        ...baseProps,
        BillingMode: 'PROVISIONED',
        ProvisionedThroughput: { ReadCapacityUnits: 5, WriteCapacityUnits: 5 },
      },
      { replayingState: true }
    );

    const updates = billingUpdateCalls();
    expect(updates).toHaveLength(1);
    expect(updates[0][0].input.BillingMode).toBe('PROVISIONED');
    expect(updates[0][0].input.ProvisionedThroughput).toEqual({
      ReadCapacityUnits: 10,
      WriteCapacityUnits: 10,
    });
  });

  it('a well-formed flip still reaches AWS', async () => {
    activeTable();

    await provider.update(
      'MyTable',
      TABLE_NAME,
      RESOURCE_TYPE,
      { ...baseProps, BillingMode: 'PAY_PER_REQUEST' },
      { ...baseProps, BillingMode: 'PROVISIONED' }
    );

    const updates = billingUpdateCalls();
    expect(updates).toHaveLength(1);
    expect(updates[0][0].input.BillingMode).toBe('PAY_PER_REQUEST');
    expect(childLogger.warn).not.toHaveBeenCalledWith(
      expect.stringContaining('AWS::DynamoDB::Table BillingMode')
    );
  });

  it('leaves the PREVIOUS side unguarded, so a malformed state record still deploys', async () => {
    // Live mode must be PAY_PER_REQUEST so that the PROVISIONED desired value is a real flip.
    mockSend.mockResolvedValue({
      Table: {
        TableName: TABLE_NAME,
        TableArn: TABLE_ARN,
        TableStatus: 'ACTIVE',
        BillingModeSummary: { BillingMode: 'PAY_PER_REQUEST' },
      },
    });

    await expect(
      provider.update(
        'MyTable',
        TABLE_NAME,
        RESOURCE_TYPE,
        { ...baseProps, BillingMode: 'PROVISIONED' },
        { ...baseProps, BillingMode: null }
      )
    ).resolves.toBeDefined();

    expect(childLogger.warn).not.toHaveBeenCalledWith(
      expect.stringContaining('AWS::DynamoDB::Table BillingMode')
    );
    const updates = billingUpdateCalls();
    expect(updates).toHaveLength(1);
    expect(updates[0][0].input.BillingMode).toBe('PROVISIONED');
  });

  it('an ABSENT desired value is not treated as unusable', async () => {
    activeTable();

    await provider.update(
      'MyTable',
      TABLE_NAME,
      RESOURCE_TYPE,
      { ...baseProps },
      { ...baseProps, BillingMode: 'PROVISIONED' }
    );

    expect(billingUpdateCalls()).toHaveLength(0);
    expect(allUpdateCalls()).toHaveLength(0);
    expect(childLogger.warn).not.toHaveBeenCalledWith(
      expect.stringContaining('AWS::DynamoDB::Table BillingMode')
    );
  });

  it('does not warn on a no-op update', async () => {
    activeTable();

    await provider.update(
      'MyTable',
      TABLE_NAME,
      RESOURCE_TYPE,
      { ...baseProps, BillingMode: 'PROVISIONED' },
      { ...baseProps, BillingMode: 'PROVISIONED' }
    );

    expect(childLogger.warn).not.toHaveBeenCalledWith(
      expect.stringContaining('AWS::DynamoDB::Table BillingMode')
    );
    expect(billingUpdateCalls()).toHaveLength(0);
  });
});
