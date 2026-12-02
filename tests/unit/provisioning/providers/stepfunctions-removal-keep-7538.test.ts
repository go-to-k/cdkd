import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';
import { DescribeStateMachineCommand, UpdateStateMachineCommand } from '@aws-sdk/client-sfn';

/**
 * go-to-k/cdkd#7538: removing `EncryptionConfiguration`, `LoggingConfiguration`
 * or `TracingConfiguration` from a template keeps the live value, as
 * CloudFormation does (real CloudFormation A/B: a customer-managed key,
 * logging level ALL with its log group, and tracing enabled all stayed). Only a
 * rollback revert sends anything for an absent side: what AWS reported after
 * the restored record's deploy, or nothing and a warning with no usable
 * reading. Once removal keeps, a blind reset on the revert would be wrong
 * (#7507): the failed deploy may have overwritten a value the restored record
 * never declared.
 */

const mockSend = vi.fn();

vi.mock('@aws-sdk/client-sfn', async () => {
  const actual = await vi.importActual<typeof import('@aws-sdk/client-sfn')>('@aws-sdk/client-sfn');
  return {
    ...actual,
    SFNClient: vi.fn(() => ({
      send: mockSend,
      config: { region: () => Promise.resolve('us-east-1') },
    })),
  };
});

const { warnSpy } = vi.hoisted(() => ({ warnSpy: vi.fn() }));

vi.mock('../../../../src/utils/logger.js', () => {
  const childLogger = {
    debug: vi.fn(),
    info: vi.fn(),
    warn: warnSpy,
    error: vi.fn(),
    child: vi.fn(function (this: unknown) {
      return this;
    }),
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

import { StepFunctionsProvider } from '../../../../src/provisioning/providers/stepfunctions-provider.js';
import type { UpdateContext } from '../../../../src/types/resource.js';

const TYPE = 'AWS::StepFunctions::StateMachine';
const ARN = 'arn:aws:states:us-east-1:123456789012:stateMachine:sm';
const BASE = {
  RoleArn: 'arn:aws:iam::123456789012:role/r',
  DefinitionString: '{"StartAt":"P","States":{"P":{"Type":"Pass","End":true}}}',
};
const LOG_ARN = 'arn:aws:logs:us-east-1:123456789012:log-group:lg:*';
const KEY = 'arn:aws:kms:us-east-1:123456789012:key/k';

type Key = 'EncryptionConfiguration' | 'LoggingConfiguration' | 'TracingConfiguration';
type SdkKey = 'encryptionConfiguration' | 'loggingConfiguration' | 'tracingConfiguration';

interface Row {
  key: Key;
  sdk: SdkKey;
  /** What the failed deploy declared (a value that differs from the observed one). */
  failed: Record<string, unknown>;
  /** The restored record's snapshot, CFn shape, as `readCurrentState` writes it. */
  observed: Record<string, unknown>;
  /** What the revert must send for `observed`. */
  restored: Record<string, unknown>;
  /** Snapshot values that are not usable, so the revert sends nothing. */
  unusable: unknown[];
}

const ROWS: Row[] = [
  {
    key: 'EncryptionConfiguration',
    sdk: 'encryptionConfiguration',
    failed: { Type: 'AWS_OWNED_KEY' },
    observed: { Type: 'CUSTOMER_MANAGED_KMS_KEY', KmsKeyId: KEY, KmsDataKeyReusePeriodSeconds: 300 },
    restored: { type: 'CUSTOMER_MANAGED_KMS_KEY', kmsKeyId: KEY, kmsDataKeyReusePeriodSeconds: 300 },
    unusable: [
      {},
      { Type: 'NOPE' },
      { Type: 'NOPE', KmsKeyId: KEY },
      { Type: 'CUSTOMER_MANAGED_KMS_KEY', KmsKeyId: '' },
      { Type: 'CUSTOMER_MANAGED_KMS_KEY' },
      { Type: 'CUSTOMER_MANAGED_KMS_KEY', KmsKeyId: '***' },
      'AWS_OWNED_KEY',
    ],
  },
  {
    key: 'LoggingConfiguration',
    sdk: 'loggingConfiguration',
    failed: { Level: 'ERROR', Destinations: [{ CloudWatchLogsLogGroup: { LogGroupArn: LOG_ARN } }] },
    observed: {
      Level: 'ALL',
      IncludeExecutionData: true,
      Destinations: [{ CloudWatchLogsLogGroup: { LogGroupArn: LOG_ARN } }],
    },
    restored: {
      level: 'ALL',
      includeExecutionData: true,
      destinations: [{ cloudWatchLogsLogGroup: { logGroupArn: LOG_ARN } }],
    },
    unusable: [
      {},
      { Level: 'LOUD' },
      { Level: 'LOUD', Destinations: [{ CloudWatchLogsLogGroup: { LogGroupArn: LOG_ARN } }] },
      { Level: 'ALL', Destinations: { CloudWatchLogsLogGroup: { LogGroupArn: LOG_ARN } } },
      { Level: 'ALL', Destinations: [{ CloudWatchLogsLogGroup: { LogGroupArn: '' } }] },
      { Level: 'ALL' },
      { Level: 'ALL', Destinations: [{}] },
      { Level: 'OFF', IncludeExecutionData: 'yes' },
      { Level: 'ALL', Destinations: [{ CloudWatchLogsLogGroup: { LogGroupArn: '***' } }] },
    ],
  },
  {
    key: 'TracingConfiguration',
    sdk: 'tracingConfiguration',
    failed: { Enabled: false },
    observed: { Enabled: true },
    restored: { enabled: true },
    unusable: [{}, { Enabled: 'true' }, '***'],
  },
];

const updateInputs = (): Record<string, unknown>[] =>
  mockSend.mock.calls
    .map((c) => c[0] as { input: Record<string, unknown> })
    .filter((c) => c instanceof UpdateStateMachineCommand)
    .map((c) => c.input);

describe('Step Functions config removal keeps the live value (go-to-k/cdkd#7538)', () => {
  let provider: StepFunctionsProvider;

  beforeEach(() => {
    vi.clearAllMocks();
    mockSend.mockImplementation(async (cmd: unknown) => {
      if (cmd instanceof DescribeStateMachineCommand) return { name: 'sm', revisionId: 'r' };
      return {};
    });
    provider = new StepFunctionsProvider();
  });

  const run = async (
    properties: Record<string, unknown>,
    previous: Record<string, unknown>,
    context?: UpdateContext
  ): Promise<Record<string, unknown>> => {
    await provider.update('SM', ARN, TYPE, properties, previous, context);
    const inputs = updateInputs();
    expect(inputs).toHaveLength(1);
    return inputs[0]!;
  };

  describe.each(ROWS)('$key', (row) => {
    const replay = (observed?: Record<string, unknown>): UpdateContext => ({
      replayingState: true,
      ...(observed !== undefined && { restoredObservedProperties: observed }),
    });

    it('a template removal sends nothing, and the companion definition still reaches AWS', async () => {
      const input = await run({ ...BASE }, { ...BASE, [row.key]: row.observed });
      expect(input[row.sdk]).toBeUndefined();
      expect(input['definition']).toBe(BASE.DefinitionString);
      expect(warnSpy).not.toHaveBeenCalled();
    });

    it('a declared value is sent as declared, on a deploy and on a revert alike', async () => {
      const declared = await run({ ...BASE, [row.key]: row.observed }, { ...BASE });
      expect(declared[row.sdk]).toEqual(row.restored);
      mockSend.mockClear();
      const reverted = await run(
        { ...BASE, [row.key]: row.observed },
        { ...BASE, [row.key]: row.failed },
        replay({ [row.key]: row.failed })
      );
      expect(reverted[row.sdk]).toEqual(row.restored);
    });

    it('a revert of a failed deploy that declared it puts back the observed pre-deploy value', async () => {
      const input = await run(
        { ...BASE },
        { ...BASE, [row.key]: row.failed },
        replay({ [row.key]: row.observed })
      );
      expect(input[row.sdk]).toEqual(row.restored);
      expect(warnSpy).not.toHaveBeenCalled();
    });

    it('a revert of a failed deploy that declared nothing sends nothing (it changed nothing)', async () => {
      const input = await run({ ...BASE }, { ...BASE }, replay({ [row.key]: row.observed }));
      expect(input[row.sdk]).toBeUndefined();
      expect(warnSpy).not.toHaveBeenCalled();
    });

    it('a revert with no snapshot (an older record) sends nothing and warns', async () => {
      const input = await run({ ...BASE }, { ...BASE, [row.key]: row.failed }, replay());
      expect(input[row.sdk]).toBeUndefined();
      expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining(`declares no ${row.key}`));
    });

    it.each(row.unusable.map((value) => [JSON.stringify(value), value]))(
      'a revert whose snapshot holds an unusable %s sends nothing and warns',
      async (_label, value) => {
        const input = await run(
          { ...BASE },
          { ...BASE, [row.key]: row.failed },
          replay({ [row.key]: value as Record<string, unknown> })
        );
        expect(input[row.sdk]).toBeUndefined();
        expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining(`declares no ${row.key}`));
      }
    );
  });

  it('an observed logging level OFF with no log group restores OFF and clears the failed log group', async () => {
    const input = await run(
      { ...BASE },
      {
        ...BASE,
        LoggingConfiguration: {
          Level: 'ALL',
          Destinations: [{ CloudWatchLogsLogGroup: { LogGroupArn: LOG_ARN } }],
        },
      },
      {
        replayingState: true,
        restoredObservedProperties: {
          LoggingConfiguration: { Level: 'OFF', IncludeExecutionData: false },
        },
      }
    );
    expect(input['loggingConfiguration']).toEqual({
      level: 'OFF',
      includeExecutionData: false,
      destinations: [],
    });
  });

  it('an observed level with no IncludeExecutionData restores it as false', async () => {
    const input = await run(
      { ...BASE },
      { ...BASE, LoggingConfiguration: { Level: 'OFF' } },
      {
        replayingState: true,
        restoredObservedProperties: {
          LoggingConfiguration: {
            Level: 'ERROR',
            Destinations: [{ CloudWatchLogsLogGroup: { LogGroupArn: LOG_ARN } }],
          },
        },
      }
    );
    expect(input['loggingConfiguration']).toEqual({
      level: 'ERROR',
      includeExecutionData: false,
      destinations: [{ cloudWatchLogsLogGroup: { logGroupArn: LOG_ARN } }],
    });
  });

  it('a failed record holding only the readCurrentState placeholders declared nothing to put back', async () => {
    const input = await run(
      { ...BASE },
      { ...BASE, EncryptionConfiguration: {}, LoggingConfiguration: {}, TracingConfiguration: {} },
      {
        replayingState: true,
        restoredObservedProperties: {
          EncryptionConfiguration: { Type: 'AWS_OWNED_KEY' },
          LoggingConfiguration: { Level: 'OFF' },
          TracingConfiguration: { Enabled: false },
        },
      }
    );
    expect(input['encryptionConfiguration']).toBeUndefined();
    expect(input['loggingConfiguration']).toBeUndefined();
    expect(input['tracingConfiguration']).toBeUndefined();
    expect(warnSpy).not.toHaveBeenCalled();
  });

  it('an observed AWS-owned key restores AWS_OWNED_KEY', async () => {
    const input = await run(
      { ...BASE },
      { ...BASE, EncryptionConfiguration: { Type: 'CUSTOMER_MANAGED_KMS_KEY', KmsKeyId: KEY } },
      {
        replayingState: true,
        restoredObservedProperties: { EncryptionConfiguration: { Type: 'AWS_OWNED_KEY' } },
      }
    );
    expect(input['encryptionConfiguration']).toEqual({ type: 'AWS_OWNED_KEY' });
  });

  describe('a restored value AWS refuses (its log group or key went with the restored deploy)', () => {
    const refusal = (name: string): Error => Object.assign(new Error('refused'), { name });
    const failedDeclared = {
      ...BASE,
      LoggingConfiguration: {
        Level: 'ERROR',
        Destinations: [{ CloudWatchLogsLogGroup: { LogGroupArn: LOG_ARN } }],
      },
    };
    const snapshot: UpdateContext = {
      replayingState: true,
      restoredObservedProperties: {
        LoggingConfiguration: {
          Level: 'ALL',
          Destinations: [{ CloudWatchLogsLogGroup: { LogGroupArn: `${LOG_ARN}gone` } }],
        },
      },
    };

    it('sends the revert once more without the restored config, and warns', async () => {
      let calls = 0;
      mockSend.mockImplementation(async (cmd: unknown) => {
        if (cmd instanceof DescribeStateMachineCommand) return { name: 'sm', revisionId: 'r' };
        if (cmd instanceof UpdateStateMachineCommand && calls++ === 0) {
          throw refusal('InvalidLoggingConfiguration');
        }
        return {};
      });
      await provider.update('SM', ARN, TYPE, { ...BASE }, failedDeclared, snapshot);
      const inputs = updateInputs();
      expect(inputs).toHaveLength(2);
      expect(inputs[0]!['loggingConfiguration']).toBeDefined();
      expect(inputs[1]!['loggingConfiguration']).toBeUndefined();
      expect(inputs[1]!['definition']).toBe(BASE.DefinitionString);
      expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('AWS refused the pre-deploy LoggingConfiguration'));
    });

    it.each([
      ['InvalidEncryptionConfiguration', 'EncryptionConfiguration', 'encryptionConfiguration'],
      ['KmsAccessDeniedException', 'EncryptionConfiguration', 'encryptionConfiguration'],
      ['KmsInvalidStateException', 'EncryptionConfiguration', 'encryptionConfiguration'],
      ['InvalidLoggingConfiguration', 'LoggingConfiguration', 'loggingConfiguration'],
    ] as const)('%s on a restored %s resends without it', async (name, key, sdk) => {
      const row = ROWS.find((r) => r.key === key)!;
      let calls = 0;
      mockSend.mockImplementation(async (cmd: unknown) => {
        if (cmd instanceof DescribeStateMachineCommand) return { name: 'sm', revisionId: 'r' };
        if (cmd instanceof UpdateStateMachineCommand && calls++ === 0) throw refusal(name);
        return {};
      });
      await provider.update(
        'SM',
        ARN,
        TYPE,
        { ...BASE },
        { ...BASE, [key]: row.failed },
        { replayingState: true, restoredObservedProperties: { [key]: row.observed } }
      );
      const inputs = updateInputs();
      expect(inputs).toHaveLength(2);
      expect(inputs[0]![sdk]).toEqual(row.restored);
      expect(inputs[1]![sdk]).toBeUndefined();
      expect(warnSpy).toHaveBeenCalledWith(
        expect.stringContaining(`AWS refused the pre-deploy ${key} cdkd recorded (${name})`)
      );
    });

    it('ValidationException is not a restore refusal: it stands', async () => {
      mockSend.mockImplementation(async (cmd: unknown) => {
        if (cmd instanceof UpdateStateMachineCommand) throw refusal('ValidationException');
        return {};
      });
      await expect(
        provider.update('SM', ARN, TYPE, { ...BASE }, failedDeclared, snapshot)
      ).rejects.toThrow(/Failed to update/);
      expect(updateInputs()).toHaveLength(1);
    });

    it('a declared config is never dropped: the refusal stands', async () => {
      mockSend.mockImplementation(async (cmd: unknown) => {
        if (cmd instanceof UpdateStateMachineCommand) throw refusal('InvalidLoggingConfiguration');
        return {};
      });
      await expect(
        provider.update('SM', ARN, TYPE, { ...failedDeclared }, { ...BASE }, snapshot)
      ).rejects.toThrow(/Failed to update/);
      expect(updateInputs()).toHaveLength(1);
    });

    it('a refusal no restored value can cause stands on a revert', async () => {
      mockSend.mockImplementation(async (cmd: unknown) => {
        if (cmd instanceof UpdateStateMachineCommand) throw refusal('AccessDeniedException');
        return {};
      });
      await expect(
        provider.update('SM', ARN, TYPE, { ...BASE }, failedDeclared, snapshot)
      ).rejects.toThrow(/Failed to update/);
      expect(updateInputs()).toHaveLength(1);
    });
  });

  it('the observed snapshot is never read off a revert: a plain deploy ignores it', async () => {
    const input = await run(
      { ...BASE },
      { ...BASE, TracingConfiguration: { Enabled: false } },
      { restoredObservedProperties: { TracingConfiguration: { Enabled: true } } }
    );
    expect(input['tracingConfiguration']).toBeUndefined();
  });
});
