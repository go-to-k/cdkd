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

// The provider builds its own Application Auto Scaling client, which the aws-clients mock misses;
// unmocked, it calls real AWS.
const autoScalingSend = vi.hoisted(() =>
  vi.fn(async (command: { constructor: { name: string } }) => {
    switch (command.constructor.name) {
      case 'DescribeScalableTargetsCommand':
        return { ScalableTargets: [] };
      case 'DescribeScalingPoliciesCommand':
        return { ScalingPolicies: [] };
      case 'RegisterScalableTargetCommand':
        return {
          ScalableTargetARN:
            'arn:aws:application-autoscaling:us-east-1:123456789012:scalable-target/1234',
        };
      case 'PutScalingPolicyCommand':
        return {
          PolicyARN:
            'arn:aws:autoscaling:us-east-1:123456789012:scalingPolicy:1234:resource/dynamodb/table/my-test-table-xxx:policyName/test',
          Alarms: [],
        };
      case 'DeleteScalingPolicyCommand':
      case 'DeregisterScalableTargetCommand':
        return {};
      default:
        throw new Error(
          `unmocked application-autoscaling command: ${command.constructor.name}`
        );
    }
  })
);

vi.mock('@aws-sdk/client-application-auto-scaling', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('@aws-sdk/client-application-auto-scaling')>();
  return {
    ...actual,
    ApplicationAutoScalingClient: vi.fn(() => ({ send: autoScalingSend, destroy: vi.fn() })),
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
import { DynamoDBGlobalTableProvider } from '../../../src/provisioning/providers/dynamodb-globaltable-provider.js';

const TABLE_NAME = 'my-test-table-xxx';
const TABLE_ARN = `arn:aws:dynamodb:us-east-1:0:table/${TABLE_NAME}`;

describe('DynamoDBTableProvider junk previous BillingMode (issue #1552)', () => {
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

  const liveTable = (mode?: string) =>
    mockSend.mockResolvedValue({
      Table: {
        TableName: TABLE_NAME,
        TableArn: TABLE_ARN,
        TableStatus: 'ACTIVE',
        ...(mode !== undefined && { BillingModeSummary: { BillingMode: mode } }),
      },
    });

  const updateTableInputs = (): Array<Record<string, unknown>> =>
    mockSend.mock.calls
      .filter((c) => c[0].constructor.name === 'UpdateTableCommand')
      .map((c) => c[0].input as Record<string, unknown>);

  it.each([
    ['null', null],
    ['a blank string', ''],
    ['an unresolved intrinsic', { Ref: 'Unresolved' }],
  ])(
    'issues NO UpdateTable when the template re-asserts the live mode over %s in state',
    async (_label, junk) => {
      liveTable('PAY_PER_REQUEST');

      await provider.update(
        'MyTable',
        TABLE_NAME,
        'AWS::DynamoDB::Table',
        { ...baseProps, BillingMode: 'PAY_PER_REQUEST' },
        { ...baseProps, BillingMode: junk }
      );

      expect(updateTableInputs()).toEqual([]);
      expect(childLogger.warn).toHaveBeenCalledWith(
        expect.stringContaining('recorded previous BillingMode is unusable')
      );
    }
  );

  it('still applies a REAL flip against a junk previous', async () => {
    liveTable('PAY_PER_REQUEST');

    await provider.update(
      'MyTable',
      TABLE_NAME,
      'AWS::DynamoDB::Table',
      {
        ...baseProps,
        BillingMode: 'PROVISIONED',
        ProvisionedThroughput: { ReadCapacityUnits: 5, WriteCapacityUnits: 5 },
      },
      { ...baseProps, BillingMode: null }
    );

    expect(updateTableInputs()).toHaveLength(1);
    expect(updateTableInputs()[0]).toMatchObject({ BillingMode: 'PROVISIONED' });
  });

  it('treats a live table with NO BillingModeSummary as PROVISIONED', async () => {
    liveTable(undefined);

    await provider.update(
      'MyTable',
      TABLE_NAME,
      'AWS::DynamoDB::Table',
      { ...baseProps, BillingMode: 'PROVISIONED' },
      { ...baseProps, BillingMode: null }
    );

    expect(updateTableInputs()).toEqual([]);
  });

  it('leaves an ABSENT previous alone (no AWS-seeded baseline, no spurious change)', async () => {
    liveTable('PAY_PER_REQUEST');

    await provider.update(
      'MyTable',
      TABLE_NAME,
      'AWS::DynamoDB::Table',
      { ...baseProps },
      { ...baseProps }
    );

    expect(updateTableInputs()).toEqual([]);
    expect(childLogger.warn).not.toHaveBeenCalledWith(
      expect.stringContaining('recorded previous BillingMode')
    );
  });

  it('resolves an ABSENT previous from the LIVE mode when the DESIRED side DECLARES one', async () => {
    liveTable('PROVISIONED');

    await provider.update(
      'MyTable',
      TABLE_NAME,
      'AWS::DynamoDB::Table',
      { ...baseProps, BillingMode: 'PAY_PER_REQUEST' },
      { ...baseProps }
    );

    expect(updateTableInputs()).toHaveLength(1);
    expect(updateTableInputs()[0]).toMatchObject({ BillingMode: 'PAY_PER_REQUEST' });
  });

  it('keeps the live mode when the DESIRED value is unusable and the previous is junk too', async () => {
    // Live mode must differ from the PAY_PER_REQUEST create default, or the assertion can pass for
    // the wrong reason.
    liveTable('PROVISIONED');

    await provider.update(
      'MyTable',
      TABLE_NAME,
      'AWS::DynamoDB::Table',
      { ...baseProps, BillingMode: null },
      { ...baseProps, BillingMode: '' },
      { replayingState: true }
    );

    expect(updateTableInputs()).toEqual([]);
    expect(childLogger.warn).toHaveBeenCalledWith(
      expect.stringContaining('recorded previous BillingMode is unusable')
    );
    expect(childLogger.warn).toHaveBeenCalledWith(expect.stringContaining('(PROVISIONED)'));
  });
});

describe('DynamoDBGlobalTableProvider junk previous BillingMode (issue #1552)', () => {
  let provider: DynamoDBGlobalTableProvider;

  beforeEach(() => {
    mockSend.mockReset();
    childLogger.warn.mockReset();
    provider = new DynamoDBGlobalTableProvider();
  });

  const baseProps = {
    TableName: TABLE_NAME,
    KeySchema: [{ AttributeName: 'pk', KeyType: 'HASH' }],
    AttributeDefinitions: [{ AttributeName: 'pk', AttributeType: 'S' }],
    Replicas: [{ Region: 'us-east-1' }],
  };

  const liveTable = (mode: string) =>
    mockSend.mockResolvedValue({
      Table: {
        TableName: TABLE_NAME,
        TableArn: TABLE_ARN,
        TableStatus: 'ACTIVE',
        BillingModeSummary: { BillingMode: mode },
        Replicas: [{ RegionName: 'us-east-1', ReplicaStatus: 'ACTIVE' }],
      },
    });

  const billingUpdateInputs = (): Array<Record<string, unknown>> =>
    mockSend.mock.calls
      .filter((c) => c[0].constructor.name === 'UpdateTableCommand')
      .map((c) => c[0].input as Record<string, unknown>)
      .filter((i) => i['BillingMode'] !== undefined);

  it('does not flip a live PROVISIONED table when state recorded a blank previous', async () => {
    liveTable('PROVISIONED');

    await provider.update(
      'MyTable',
      TABLE_NAME,
      'AWS::DynamoDB::GlobalTable',
      {
        ...baseProps,
        BillingMode: 'PROVISIONED',
        WriteProvisionedThroughputSettings: {
          WriteCapacityAutoScalingSettings: { MinCapacity: 1, MaxCapacity: 5, TargetTrackingScalingPolicyConfiguration: { TargetValue: 70 } },
        },
      },
      { ...baseProps, BillingMode: '' }
    );

    expect(billingUpdateInputs()).toEqual([]);
    expect(childLogger.warn).toHaveBeenCalledWith(
      expect.stringContaining('recorded previous BillingMode is unusable')
    );
  });

  it('still applies a REAL flip against a junk previous', async () => {
    liveTable('PROVISIONED');

    await provider.update(
      'MyTable',
      TABLE_NAME,
      'AWS::DynamoDB::GlobalTable',
      { ...baseProps, BillingMode: 'PAY_PER_REQUEST' },
      { ...baseProps, BillingMode: null }
    );

    expect(billingUpdateInputs()).toHaveLength(1);
    expect(billingUpdateInputs()[0]).toMatchObject({ BillingMode: 'PAY_PER_REQUEST' });
  });

  const liveTableWithoutSummary = () =>
    mockSend.mockResolvedValue({
      Table: {
        TableName: TABLE_NAME,
        TableArn: TABLE_ARN,
        TableStatus: 'ACTIVE',
        Replicas: [{ RegionName: 'us-east-1', ReplicaStatus: 'ACTIVE' }],
      },
    });

  it('APPLIES the flip a corrected template asks for over an ABSENT previous', async () => {
    liveTable('PROVISIONED');

    await provider.update(
      'MyTable',
      TABLE_NAME,
      'AWS::DynamoDB::GlobalTable',
      { ...baseProps, BillingMode: 'PAY_PER_REQUEST' },
      { ...baseProps }
    );

    expect(billingUpdateInputs()).toHaveLength(1);
    expect(billingUpdateInputs()[0]).toMatchObject({ BillingMode: 'PAY_PER_REQUEST' });
    expect(childLogger.warn).toHaveBeenCalledWith(
      expect.stringMatching(
        /AWS::DynamoDB::GlobalTable MyTable: the cdkd state record declares no BillingMode — using PROVISIONED as the comparison baseline.*the mode DescribeTable reports/s
      )
    );
    expect(childLogger.warn).not.toHaveBeenCalledWith(
      expect.stringContaining('recorded previous BillingMode is unusable')
    );
  });

  it('issues NO UpdateTable when the ABSENT previous seeds a mode the template re-asserts', async () => {
    liveTable('PAY_PER_REQUEST');

    await provider.update(
      'MyTable',
      TABLE_NAME,
      'AWS::DynamoDB::GlobalTable',
      { ...baseProps, BillingMode: 'PAY_PER_REQUEST' },
      { ...baseProps }
    );

    expect(billingUpdateInputs()).toEqual([]);
    expect(childLogger.warn).not.toHaveBeenCalledWith(
      expect.stringContaining('declares no BillingMode')
    );
  });

  it('issues NO UpdateTable when the ABSENT previous seeds a live PROVISIONED mode the template keeps', async () => {
    liveTable('PROVISIONED');

    await provider.update(
      'MyTable',
      TABLE_NAME,
      'AWS::DynamoDB::GlobalTable',
      {
        ...baseProps,
        BillingMode: 'PROVISIONED',
        WriteProvisionedThroughputSettings: {
          WriteCapacityAutoScalingSettings: {
            MinCapacity: 1,
            MaxCapacity: 5,
            TargetTrackingScalingPolicyConfiguration: { TargetValue: 70 },
          },
        },
      },
      { ...baseProps }
    );

    expect(billingUpdateInputs()).toEqual([]);
  });

  it('seeds PROVISIONED when AWS reports NO BillingModeSummary, and APPLIES the flip', async () => {
    liveTableWithoutSummary();

    await provider.update(
      'MyTable',
      TABLE_NAME,
      'AWS::DynamoDB::GlobalTable',
      { ...baseProps, BillingMode: 'PAY_PER_REQUEST' },
      { ...baseProps }
    );

    expect(billingUpdateInputs()).toHaveLength(1);
    expect(billingUpdateInputs()[0]).toMatchObject({ BillingMode: 'PAY_PER_REQUEST' });
    expect(childLogger.warn).toHaveBeenCalledWith(
      expect.stringMatching(/declares no BillingMode.*inferred: DescribeTable reports no/s)
    );
  });

  it('issues NO UpdateTable when the no-summary inference MATCHES the template', async () => {
    liveTableWithoutSummary();

    await provider.update(
      'MyTable',
      TABLE_NAME,
      'AWS::DynamoDB::GlobalTable',
      {
        ...baseProps,
        BillingMode: 'PROVISIONED',
        WriteProvisionedThroughputSettings: {
          WriteCapacityAutoScalingSettings: {
            MinCapacity: 1,
            MaxCapacity: 5,
            TargetTrackingScalingPolicyConfiguration: { TargetValue: 70 },
          },
        },
      },
      { ...baseProps }
    );

    expect(billingUpdateInputs()).toEqual([]);
  });

  it('does NOT consult AWS when the DESIRED side declares no BillingMode either', async () => {
    liveTable('PROVISIONED');

    const previous: Record<string, unknown> = { ...baseProps };

    await provider.update(
      'MyTable',
      TABLE_NAME,
      'AWS::DynamoDB::GlobalTable',
      { ...baseProps },
      previous
    );

    expect(billingUpdateInputs()).toEqual([]);
    expect(childLogger.warn).not.toHaveBeenCalledWith(
      expect.stringContaining('declares no BillingMode')
    );
  });
});
