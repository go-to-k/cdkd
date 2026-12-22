import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';
import { UpdateStateMachineCommand } from '@aws-sdk/client-sfn';

const mockSend = vi.fn();

vi.mock('@aws-sdk/client-sfn', async (importOriginal) => {
  const orig = (await importOriginal()) as Record<string, unknown>;
  return {
    ...orig,
    SFNClient: vi.fn(() => ({
      send: mockSend,
      config: { region: () => Promise.resolve('us-east-1') },
    })),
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

import { StepFunctionsProvider } from '../../../src/provisioning/providers/stepfunctions-provider.js';
import { RESOURCE_NOT_FOUND, type ResourceNotFound } from '../../../src/types/resource.js';

function bagOf(
  r: Record<string, unknown> | ResourceNotFound | undefined
): Record<string, unknown> | undefined {
  expect(r).not.toBe(RESOURCE_NOT_FOUND);
  return r as Record<string, unknown> | undefined;
}

const SM_ARN = 'arn:aws:states:us-east-1:123456789012:stateMachine:my-sm';
const RESOURCE_TYPE = 'AWS::StepFunctions::StateMachine';

interface UpdateInput {
  encryptionConfiguration?: { type?: unknown };
  loggingConfiguration?: {
    level?: string;
    includeExecutionData?: boolean;
    destinations?: Array<{ cloudWatchLogsLogGroup?: { logGroupArn?: string } }>;
  };
  tracingConfiguration?: { enabled?: boolean };
  roleArn?: string;
  definition?: string;
}

function findUpdateInput(): UpdateInput | undefined {
  const call = mockSend.mock.calls.find(
    (c: unknown[]) => c[0] instanceof UpdateStateMachineCommand
  );
  if (!call) return undefined;
  return (call[0] as UpdateStateMachineCommand).input as UpdateInput;
}

describe('StepFunctionsProvider read-update round-trip', () => {
  let provider: StepFunctionsProvider;

  beforeEach(() => {
    vi.clearAllMocks();
    provider = new StepFunctionsProvider();
  });

  it('Class 2 — EncryptionConfiguration {} placeholder does NOT reach UpdateStateMachine', async () => {
    mockSend.mockResolvedValueOnce({
      stateMachineArn: SM_ARN,
      name: 'my-sm',
      type: 'STANDARD',
    });
    mockSend.mockResolvedValueOnce({ tags: [] });

    const observed = bagOf(await provider.readCurrentState(SM_ARN, 'L', RESOURCE_TYPE));
    expect(observed?.['EncryptionConfiguration']).toEqual({});

    vi.clearAllMocks();
    mockSend.mockResolvedValueOnce({});
    mockSend.mockResolvedValueOnce({
      stateMachineArn: SM_ARN,
      name: 'my-sm',
      revisionId: 'rev-1',
    });

    await provider.update('L', SM_ARN, RESOURCE_TYPE, observed!, observed!);

    const input = findUpdateInput();
    expect(input).toBeDefined();
    expect(input?.encryptionConfiguration).toBeUndefined();
  });

  it('Class 2 — LoggingConfiguration {} placeholder does NOT reach UpdateStateMachine', async () => {
    mockSend.mockResolvedValueOnce({
      stateMachineArn: SM_ARN,
      name: 'my-sm',
      type: 'STANDARD',
    });
    mockSend.mockResolvedValueOnce({ tags: [] });

    const observed = bagOf(await provider.readCurrentState(SM_ARN, 'L', RESOURCE_TYPE));
    expect(observed?.['LoggingConfiguration']).toEqual({});

    vi.clearAllMocks();
    mockSend.mockResolvedValueOnce({});
    mockSend.mockResolvedValueOnce({
      stateMachineArn: SM_ARN,
      name: 'my-sm',
      revisionId: 'rev-1',
    });

    await provider.update('L', SM_ARN, RESOURCE_TYPE, observed!, observed!);

    const input = findUpdateInput();
    expect(input?.loggingConfiguration).toBeUndefined();
  });

  it('Case mapping — populated LoggingConfiguration round-trips as SDK camelCase, not CFn PascalCase', async () => {
    mockSend.mockResolvedValueOnce({
      stateMachineArn: SM_ARN,
      name: 'my-sm',
      type: 'STANDARD',
      loggingConfiguration: {
        level: 'ALL',
        includeExecutionData: true,
        destinations: [
          {
            cloudWatchLogsLogGroup: {
              logGroupArn: 'arn:aws:logs:us-east-1:123:log-group:/aws/sfn',
            },
          },
        ],
      },
      tracingConfiguration: { enabled: true },
    });
    mockSend.mockResolvedValueOnce({ tags: [] });

    const observed = bagOf(await provider.readCurrentState(SM_ARN, 'L', RESOURCE_TYPE));
    expect(observed?.['LoggingConfiguration']).toEqual({
      Level: 'ALL',
      IncludeExecutionData: true,
      Destinations: [
        {
          CloudWatchLogsLogGroup: {
            LogGroupArn: 'arn:aws:logs:us-east-1:123:log-group:/aws/sfn',
          },
        },
      ],
    });

    vi.clearAllMocks();
    mockSend.mockResolvedValueOnce({});
    mockSend.mockResolvedValueOnce({
      stateMachineArn: SM_ARN,
      name: 'my-sm',
      revisionId: 'rev-1',
    });

    await provider.update('L', SM_ARN, RESOURCE_TYPE, observed!, observed!);

    const input = findUpdateInput();
    expect(input?.loggingConfiguration).toEqual({
      level: 'ALL',
      includeExecutionData: true,
      destinations: [
        {
          cloudWatchLogsLogGroup: {
            logGroupArn: 'arn:aws:logs:us-east-1:123:log-group:/aws/sfn',
          },
        },
      ],
    });
    expect(input?.tracingConfiguration).toEqual({ enabled: true });
  });

  it('Truthy-gate class — RoleArn / Definition forwarded as-is on round-trip (no truthy filtering)', async () => {
    mockSend.mockResolvedValueOnce({
      stateMachineArn: SM_ARN,
      name: 'my-sm',
      type: 'STANDARD',
      roleArn: 'arn:aws:iam::123:role/sfn',
      definition: '{"StartAt":"P","States":{"P":{"Type":"Pass","End":true}}}',
    });
    mockSend.mockResolvedValueOnce({ tags: [] });

    const observed = bagOf(await provider.readCurrentState(SM_ARN, 'L', RESOURCE_TYPE));

    vi.clearAllMocks();
    mockSend.mockResolvedValueOnce({});
    mockSend.mockResolvedValueOnce({
      stateMachineArn: SM_ARN,
      name: 'my-sm',
      revisionId: 'rev-1',
    });

    await provider.update('L', SM_ARN, RESOURCE_TYPE, observed!, observed!);

    const input = findUpdateInput();
    expect(input?.roleArn).toBe('arn:aws:iam::123:role/sfn');
    expect(typeof input?.definition).toBe('string');
    expect(JSON.parse(input!.definition!)).toEqual({
      StartAt: 'P',
      States: { P: { Type: 'Pass', End: true } },
    });
  });

  it('round-trip on no-drift snapshot does not produce an AWS-rejection-shaped UpdateStateMachine input', async () => {
    mockSend.mockResolvedValueOnce({
      stateMachineArn: SM_ARN,
      name: 'my-sm',
      type: 'STANDARD',
    });
    mockSend.mockResolvedValueOnce({ tags: [] });

    const observed = bagOf(await provider.readCurrentState(SM_ARN, 'L', RESOURCE_TYPE));

    vi.clearAllMocks();
    mockSend.mockResolvedValueOnce({});
    mockSend.mockResolvedValueOnce({
      stateMachineArn: SM_ARN,
      name: 'my-sm',
      revisionId: 'rev-1',
    });

    await provider.update('L', SM_ARN, RESOURCE_TYPE, observed!, observed!);

    const input = findUpdateInput();
    expect(input).toBeDefined();

    if (input?.encryptionConfiguration !== undefined) {
      expect(input.encryptionConfiguration.type).toBeDefined();
    }
    if (input?.loggingConfiguration !== undefined) {
      expect(input.loggingConfiguration.level).toBeDefined();
    }
    if (input?.loggingConfiguration !== undefined) {
      expect(
        (input.loggingConfiguration as Record<string, unknown>)['Level']
      ).toBeUndefined();
    }
    if (input?.tracingConfiguration !== undefined) {
      expect(
        (input.tracingConfiguration as Record<string, unknown>)['Enabled']
      ).toBeUndefined();
    }
  });
});
