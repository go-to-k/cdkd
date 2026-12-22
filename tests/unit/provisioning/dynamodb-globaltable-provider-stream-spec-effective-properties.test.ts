import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';

const { mockSend, childLogger } = vi.hoisted(() => {
  const childLogger = {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    child: vi.fn((): unknown => childLogger),
  };
  return {
    mockSend: vi.fn(),
    childLogger,
  };
});

vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({
    dynamoDB: { send: mockSend, config: { region: () => Promise.resolve('us-east-1') } },
  }),
}));

// CreateTable uses a dedicated client in the shared client's region; route it to the shared mock.
vi.mock('@aws-sdk/client-dynamodb', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@aws-sdk/client-dynamodb')>();
  const { getAwsClients } = await import('../../../src/utils/aws-clients.js');
  return {
    ...actual,
    DynamoDBClient: vi.fn((cfg: { region?: string } | undefined) =>
      cfg?.region === 'us-east-1' ? getAwsClients().dynamoDB : new actual.DynamoDBClient(cfg ?? {})
    ),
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

import { DynamoDBGlobalTableProvider } from '../../../src/provisioning/providers/dynamodb-globaltable-provider.js';

const RESOURCE_TYPE = 'AWS::DynamoDB::GlobalTable';
const TABLE_NAME = 'my-test-table-xxx';

const baseProps = {
  TableName: TABLE_NAME,
  KeySchema: [{ AttributeName: 'pk', KeyType: 'HASH' }],
  AttributeDefinitions: [{ AttributeName: 'pk', AttributeType: 'S' }],
  BillingMode: 'PAY_PER_REQUEST',
  Replicas: [{ Region: 'us-east-1' }],
};

describe('DynamoDBGlobalTableProvider StreamSpecification effectiveProperties (issue #1653)', () => {
  let provider: DynamoDBGlobalTableProvider;

  beforeEach(() => {
    mockSend.mockReset();
    childLogger.warn.mockReset();
    mockSend.mockResolvedValue({
      Table: {
        TableName: TABLE_NAME,
        TableStatus: 'ACTIVE',
        TableArn: `arn:aws:dynamodb:us-east-1:0:table/${TABLE_NAME}`,
        BillingModeSummary: { BillingMode: 'PAY_PER_REQUEST' },
        Replicas: [{ RegionName: 'us-east-1', ReplicaStatus: 'ACTIVE' }],
      },
    });
    provider = new DynamoDBGlobalTableProvider();
  });

  const updateInputs = (): Array<Record<string, unknown>> =>
    mockSend.mock.calls
      .filter((c) => c[0].constructor.name === 'UpdateTableCommand')
      .map((c) => c[0].input as Record<string, unknown>);

  it('records the PREVIOUS StreamSpecification when the update SKIPS the block', async () => {
    const previousSpec = { StreamViewType: 'KEYS_ONLY' };
    const desired = { ...baseProps, StreamSpecification: '' };

    const result = await provider.update('MyTable', TABLE_NAME, RESOURCE_TYPE, desired, {
      ...baseProps,
      StreamSpecification: previousSpec,
    }, { replayingState: true });

    expect(result.effectiveProperties?.['StreamSpecification']).toEqual({
      StreamViewType: 'KEYS_ONLY',
    });
    expect(result.effectiveProperties).toEqual({
      ...desired,
      StreamSpecification: previousSpec,
    });

    expect(updateInputs().some((i) => 'StreamSpecification' in i)).toBe(false);
    expect(childLogger.warn).toHaveBeenCalledWith(
      expect.stringContaining('AWS::DynamoDB::GlobalTable StreamSpecification')
    );
  });

  it('COPIES the previous value rather than aliasing the previous bag', async () => {
    const previousSpec = { StreamViewType: 'KEYS_ONLY' };

    const result = await provider.update(
      'MyTable',
      TABLE_NAME,
      RESOURCE_TYPE,
      { ...baseProps, StreamSpecification: '' },
      { ...baseProps, StreamSpecification: previousSpec },
      { replayingState: true }
    );

    expect(result.effectiveProperties?.['StreamSpecification']).toEqual(previousSpec);
    expect(result.effectiveProperties?.['StreamSpecification']).not.toBe(previousSpec);
  });

  // Desired must differ from every previous value: an identical pair never reaches the skip arm.
  const malformedDesired = { ...baseProps, StreamSpecification: { StreamViewType: 42 } };

  it.each([
    ['null', null],
    ['a blank string', ''],
    ['a bare string container', 'NEW_IMAGE'],
    ['an array container', []],
    ['a malformed StreamViewType field', { StreamViewType: null }],
    ['a blank StreamViewType field', { StreamViewType: '  ' }],
  ])('DROPS the key when the previous StreamSpecification is %s', async (_label, previousSpec) => {
    const result = await provider.update(
      'MyTable',
      TABLE_NAME,
      RESOURCE_TYPE,
      malformedDesired,
      { ...baseProps, StreamSpecification: previousSpec },
      { replayingState: true }
    );

    expect(result.effectiveProperties).toBeDefined();
    expect('StreamSpecification' in (result.effectiveProperties ?? {})).toBe(false);
    expect(result.effectiveProperties).toEqual(baseProps);
  });

  it('answers with NO effectiveProperties when BOTH sides are identically malformed', async () => {
    const result = await provider.update(
      'MyTable',
      TABLE_NAME,
      RESOURCE_TYPE,
      { ...baseProps, StreamSpecification: '' },
      { ...baseProps, StreamSpecification: '' }
    );

    expect(result.effectiveProperties).toBeUndefined();
    expect(updateInputs().some((i) => 'StreamSpecification' in i)).toBe(false);
  });

  it('RETAINS a previous EMPTY block, which is a legitimate recorded value', async () => {
    const result = await provider.update(
      'MyTable',
      TABLE_NAME,
      RESOURCE_TYPE,
      { ...baseProps, StreamSpecification: '' },
      { ...baseProps, StreamSpecification: {} },
      { replayingState: true }
    );

    expect(result.effectiveProperties?.['StreamSpecification']).toEqual({});
  });

  it('DROPS the key when the update skips and the previous side is ABSENT', async () => {
    const desired = { ...baseProps, StreamSpecification: '' };
    const previous = { ...baseProps };

    const result = await provider.update(
      'MyTable',
      TABLE_NAME,
      RESOURCE_TYPE,
      desired,
      previous,
      { replayingState: true }
    );

    expect(result.effectiveProperties).toBeDefined();
    expect('StreamSpecification' in (result.effectiveProperties ?? {})).toBe(false);
    expect(result.effectiveProperties).toEqual(baseProps);
  });

  it('answers with NO effectiveProperties when the desired StreamSpecification is VALID', async () => {
    const result = await provider.update(
      'MyTable',
      TABLE_NAME,
      RESOURCE_TYPE,
      { ...baseProps, StreamSpecification: { StreamViewType: 'NEW_IMAGE' } },
      { ...baseProps, StreamSpecification: { StreamViewType: 'KEYS_ONLY' } }
    );

    expect(result.effectiveProperties).toBeUndefined();
  });

  it('answers with NO effectiveProperties when no StreamSpecification is declared at all', async () => {
    const result = await provider.update('MyTable', TABLE_NAME, RESOURCE_TYPE, baseProps, {
      ...baseProps,
      TableClass: 'STANDARD',
    });

    expect(result.effectiveProperties).toBeUndefined();
  });

  it('records the SUBSTITUTED StreamSpecification on a replay create', async () => {
    const desired = { ...baseProps, StreamSpecification: '' };

    const result = await provider.create('MyTable', RESOURCE_TYPE, desired, {
      replayingState: true,
    });

    expect(result.effectiveProperties?.['StreamSpecification']).toEqual({
      StreamViewType: 'NEW_AND_OLD_IMAGES',
    });
    expect(result.effectiveProperties).toEqual({
      ...desired,
      StreamSpecification: { StreamViewType: 'NEW_AND_OLD_IMAGES' },
    });
    expect(
      mockSend.mock.calls.find((c) => c[0].constructor.name === 'CreateTableCommand')?.[0].input
        .StreamSpecification
    ).toEqual({ StreamEnabled: true, StreamViewType: 'NEW_AND_OLD_IMAGES' });
  });

  it('records the SUBSTITUTED value when only the StreamViewType FIELD is malformed', async () => {
    const result = await provider.create(
      'MyTable',
      RESOURCE_TYPE,
      { ...baseProps, StreamSpecification: { StreamViewType: null } },
      { replayingState: true }
    );

    expect(result.effectiveProperties?.['StreamSpecification']).toEqual({
      StreamViewType: 'NEW_AND_OLD_IMAGES',
    });
  });

  it('answers with NO effectiveProperties for a VALID value on a replay create', async () => {
    const result = await provider.create(
      'MyTable',
      RESOURCE_TYPE,
      { ...baseProps, StreamSpecification: { StreamViewType: 'KEYS_ONLY' } },
      { replayingState: true }
    );

    expect(result.effectiveProperties).toBeUndefined();
  });

  it('answers with NO effectiveProperties on an ordinary template-path create', async () => {
    const result = await provider.create('MyTable', RESOURCE_TYPE, {
      ...baseProps,
      StreamSpecification: { StreamViewType: 'KEYS_ONLY' },
    });

    expect(result.effectiveProperties).toBeUndefined();
  });

  it('keeps the template-path REFUSAL rather than substituting and recording', async () => {
    await expect(
      provider.create('MyTable', RESOURCE_TYPE, { ...baseProps, StreamSpecification: '' })
    ).rejects.toThrow(
      /AWS::DynamoDB::GlobalTable StreamSpecification must be an object \(got a blank string\)/
    );
    expect(mockSend.mock.calls.map((c) => c[0].constructor.name)).not.toContain(
      'CreateTableCommand'
    );
  });
});
