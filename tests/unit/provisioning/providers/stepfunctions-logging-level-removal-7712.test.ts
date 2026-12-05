import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';
import {
  CreateStateMachineCommand,
  DescribeStateMachineCommand,
  UpdateStateMachineCommand,
} from '@aws-sdk/client-sfn';

/**
 * go-to-k/cdkd#7712: a template that keeps `LoggingConfiguration` but removes
 * its `Level` resets the level to OFF, as CloudFormation does (measured: its
 * update sends the block without a level and `UpdateStateMachine` reads back
 * OFF). The mapper used to fold every level-less block to "send nothing" (the
 * readback placeholder's fold), so the live level stayed. The `{}`
 * placeholder and a `drift --revert` readback still send nothing.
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
import { mapDeclaredLoggingConfiguration } from '../../../../src/provisioning/providers/stepfunctions/shared.js';
import type { UpdateContext } from '../../../../src/types/resource.js';

const TYPE = 'AWS::StepFunctions::StateMachine';
const ARN = 'arn:aws:states:us-east-1:123456789012:stateMachine:sm';
const BASE = {
  RoleArn: 'arn:aws:iam::123456789012:role/r',
  DefinitionString: '{"StartAt":"P","States":{"P":{"Type":"Pass","End":true}}}',
};
const LOG_ARN = 'arn:aws:logs:us-east-1:123456789012:log-group:lg:*';
const DESTINATIONS = [{ CloudWatchLogsLogGroup: { LogGroupArn: LOG_ARN } }];
const SDK_DESTINATIONS = [{ cloudWatchLogsLogGroup: { logGroupArn: LOG_ARN } }];
/** The issue's v1: level ALL with execution data and the log group. */
const WITH_LEVEL = { Level: 'ALL', IncludeExecutionData: true, Destinations: DESTINATIONS };
/** The issue's v2: the same block with `Level` removed. */
const LEVEL_REMOVED = { IncludeExecutionData: true, Destinations: DESTINATIONS };
const SENT_OFF = { level: 'OFF', includeExecutionData: true, destinations: SDK_DESTINATIONS };

const updateInputs = (): Record<string, unknown>[] =>
  mockSend.mock.calls
    .map((c) => c[0] as { input: Record<string, unknown> })
    .filter((c) => c instanceof UpdateStateMachineCommand)
    .map((c) => c.input);

describe('Step Functions removed LoggingConfiguration.Level resets to OFF (go-to-k/cdkd#7712)', () => {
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

  it('a template that removes Level sends level OFF with the declared members', async () => {
    const input = await run(
      { ...BASE, LoggingConfiguration: LEVEL_REMOVED },
      { ...BASE, LoggingConfiguration: WITH_LEVEL }
    );
    expect(input['loggingConfiguration']).toEqual(SENT_OFF);
    expect(warnSpy).not.toHaveBeenCalled();
  });

  it('a level-less block on both sides is sent as OFF too, as CloudFormation sends the block', async () => {
    const input = await run(
      { ...BASE, DefinitionString: '{"StartAt":"Q","States":{"Q":{"Type":"Pass","End":true}}}', LoggingConfiguration: LEVEL_REMOVED },
      { ...BASE, LoggingConfiguration: LEVEL_REMOVED }
    );
    expect(input['loggingConfiguration']).toEqual(SENT_OFF);
  });

  it('a block holding only IncludeExecutionData sends level OFF with it', async () => {
    const input = await run(
      { ...BASE, LoggingConfiguration: { IncludeExecutionData: false } },
      { ...BASE, LoggingConfiguration: WITH_LEVEL }
    );
    expect(input['loggingConfiguration']).toEqual({ level: 'OFF', includeExecutionData: false });
  });

  it.each([
    ['the {} placeholder', {}],
    ['a block whose members are all undefined', { Level: undefined, Destinations: undefined }],
  ])('%s sends nothing', async (_label, value) => {
    const input = await run(
      { ...BASE, LoggingConfiguration: value },
      { ...BASE, LoggingConfiguration: WITH_LEVEL }
    );
    expect(input['loggingConfiguration']).toBeUndefined();
  });

  it('a drift --revert readback (desiredFromAwsReadback) keeps the fold: a level-less block sends nothing', async () => {
    const input = await run(
      { ...BASE, LoggingConfiguration: LEVEL_REMOVED },
      { ...BASE, LoggingConfiguration: WITH_LEVEL },
      { desiredFromAwsReadback: true }
    );
    expect(input['loggingConfiguration']).toBeUndefined();
  });

  it('a drift --revert readback with a Level still sends it', async () => {
    const input = await run(
      { ...BASE, LoggingConfiguration: WITH_LEVEL },
      { ...BASE, LoggingConfiguration: LEVEL_REMOVED },
      { desiredFromAwsReadback: true }
    );
    expect(input['loggingConfiguration']).toEqual({ ...SENT_OFF, level: 'ALL' });
  });

  describe('rollback revert (replayingState)', () => {
    it('a restored record without Level puts back the observed level (a pre-fix deploy kept ALL)', async () => {
      const input = await run(
        { ...BASE, LoggingConfiguration: LEVEL_REMOVED },
        { ...BASE, LoggingConfiguration: { ...WITH_LEVEL, Level: 'ERROR' } },
        {
          replayingState: true,
          restoredObservedProperties: { LoggingConfiguration: WITH_LEVEL },
        }
      );
      expect(input['loggingConfiguration']).toEqual({ ...SENT_OFF, level: 'ALL' });
      expect(warnSpy).not.toHaveBeenCalled();
    });

    it('a restored record without Level whose snapshot reads OFF sends OFF', async () => {
      const input = await run(
        { ...BASE, LoggingConfiguration: LEVEL_REMOVED },
        { ...BASE, LoggingConfiguration: WITH_LEVEL },
        {
          replayingState: true,
          restoredObservedProperties: { LoggingConfiguration: { ...WITH_LEVEL, Level: 'OFF' } },
        }
      );
      expect(input['loggingConfiguration']).toEqual(SENT_OFF);
    });

    it.each([
      ['no snapshot', undefined],
      ['an unusable snapshot', { LoggingConfiguration: { Level: 'LOUD' } }],
      [
        'a snapshot naming a redacted log group',
        {
          LoggingConfiguration: {
            Level: 'ALL',
            Destinations: [{ CloudWatchLogsLogGroup: { LogGroupArn: '***' } }],
          },
        },
      ],
    ])('a restored record without Level and %s sends the declared OFF', async (_label, observed) => {
      const input = await run(
        { ...BASE, LoggingConfiguration: LEVEL_REMOVED },
        { ...BASE, LoggingConfiguration: WITH_LEVEL },
        {
          replayingState: true,
          ...(observed !== undefined && { restoredObservedProperties: observed }),
        }
      );
      expect(input['loggingConfiguration']).toEqual(SENT_OFF);
      expect(warnSpy).not.toHaveBeenCalled();
    });

    it('a restored record declaring Level replays as declared, whatever the snapshot reads', async () => {
      const input = await run(
        { ...BASE, LoggingConfiguration: { ...WITH_LEVEL, Level: 'ERROR' } },
        { ...BASE, LoggingConfiguration: WITH_LEVEL },
        {
          replayingState: true,
          restoredObservedProperties: { LoggingConfiguration: WITH_LEVEL },
        }
      );
      expect(input['loggingConfiguration']).toEqual({ ...SENT_OFF, level: 'ERROR' });
    });

    it('a plain template deploy never reads the snapshot: a level-less block sends OFF', async () => {
      const input = await run(
        { ...BASE, LoggingConfiguration: LEVEL_REMOVED },
        { ...BASE, LoggingConfiguration: WITH_LEVEL },
        { restoredObservedProperties: { LoggingConfiguration: WITH_LEVEL } }
      );
      expect(input['loggingConfiguration']).toEqual(SENT_OFF);
    });

    it('a failed deploy whose block lacked Level sent OFF, so the revert restores the snapshot', async () => {
      const input = await run(
        { ...BASE },
        { ...BASE, LoggingConfiguration: LEVEL_REMOVED },
        {
          replayingState: true,
          restoredObservedProperties: { LoggingConfiguration: WITH_LEVEL },
        }
      );
      expect(input['loggingConfiguration']).toEqual({ ...SENT_OFF, level: 'ALL' });
    });

    it('a failed deploy whose block lacked Level, with no snapshot, sends nothing and warns', async () => {
      const input = await run(
        { ...BASE },
        { ...BASE, LoggingConfiguration: LEVEL_REMOVED },
        { replayingState: true }
      );
      expect(input['loggingConfiguration']).toBeUndefined();
      expect(warnSpy).toHaveBeenCalledWith(
        expect.stringContaining('declares no LoggingConfiguration')
      );
    });

    const refuseFirst = (): void => {
      let calls = 0;
      mockSend.mockImplementation(async (cmd: unknown) => {
        if (cmd instanceof DescribeStateMachineCommand) return { name: 'sm', revisionId: 'r' };
        if (cmd instanceof UpdateStateMachineCommand && calls++ === 0) {
          throw Object.assign(new Error('refused'), { name: 'InvalidLoggingConfiguration' });
        }
        return {};
      });
    };

    it('a refused snapshot for a level-less record is sent once more as declared (OFF), with a warning', async () => {
      refuseFirst();
      await provider.update(
        'SM',
        ARN,
        TYPE,
        { ...BASE, LoggingConfiguration: LEVEL_REMOVED },
        { ...BASE, LoggingConfiguration: WITH_LEVEL },
        { replayingState: true, restoredObservedProperties: { LoggingConfiguration: WITH_LEVEL } }
      );
      const inputs = updateInputs();
      expect(inputs).toHaveLength(2);
      expect(inputs[0]!['loggingConfiguration']).toEqual({ ...SENT_OFF, level: 'ALL' });
      expect(inputs[1]!['loggingConfiguration']).toEqual(SENT_OFF);
      expect(warnSpy).toHaveBeenCalledWith(
        expect.stringContaining('sent as declared, at level OFF')
      );
    });

    it.each([
      ['no LoggingConfiguration', {}],
      ['the {} placeholder', { LoggingConfiguration: {} }],
    ])(
      'a refused snapshot for a record with %s drops it with the one keep warning',
      async (_label, declared) => {
        refuseFirst();
        await provider.update(
          'SM',
          ARN,
          TYPE,
          { ...BASE, ...declared },
          { ...BASE, LoggingConfiguration: WITH_LEVEL },
          { replayingState: true, restoredObservedProperties: { LoggingConfiguration: WITH_LEVEL } }
        );
        const inputs = updateInputs();
        expect(inputs).toHaveLength(2);
        expect(inputs[1]!['loggingConfiguration']).toBeUndefined();
        expect(warnSpy).toHaveBeenCalledTimes(1);
        expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('AWS refused the pre-deploy LoggingConfiguration'));
      }
    );

    it('a declared level-less block sent as declared is never dropped on a refusal', async () => {
      mockSend.mockImplementation(async (cmd: unknown) => {
        if (cmd instanceof UpdateStateMachineCommand) {
          throw Object.assign(new Error('refused'), { name: 'InvalidLoggingConfiguration' });
        }
        return {};
      });
      await expect(
        provider.update(
          'SM',
          ARN,
          TYPE,
          { ...BASE, LoggingConfiguration: LEVEL_REMOVED },
          { ...BASE, LoggingConfiguration: WITH_LEVEL },
          { replayingState: true }
        )
      ).rejects.toThrow(/Failed to update/);
      expect(updateInputs()).toHaveLength(1);
  });
  });

  it('a redacted recorded value in a level-less block sends nothing, as before', async () => {
    const input = await run(
      {
        ...BASE,
        LoggingConfiguration: {
          IncludeExecutionData: true,
          Destinations: [{ CloudWatchLogsLogGroup: { LogGroupArn: '***' } }],
        },
      },
      { ...BASE, LoggingConfiguration: WITH_LEVEL },
      { replayingState: true }
    );
    expect(input['loggingConfiguration']).toBeUndefined();
  });

  describe('create', () => {
    const createInput = async (logging: unknown): Promise<Record<string, unknown>> => {
      mockSend.mockImplementation(async (cmd: unknown) => {
        if (cmd instanceof CreateStateMachineCommand) return { stateMachineArn: ARN };
        if (cmd instanceof DescribeStateMachineCommand) return { name: 'sm', revisionId: 'r' };
        return {};
      });
      await provider.create('SM', TYPE, {
        ...BASE,
        StateMachineName: 'sm',
        LoggingConfiguration: logging,
      });
      const inputs = mockSend.mock.calls
        .map((c) => c[0] as { input: Record<string, unknown> })
        .filter((c) => c instanceof CreateStateMachineCommand)
        .map((c) => c.input);
      expect(inputs).toHaveLength(1);
      return inputs[0]!;
    };

    it('a level-less block is created at level OFF with its declared members, as the update sends', async () => {
      expect((await createInput(LEVEL_REMOVED))['loggingConfiguration']).toEqual(SENT_OFF);
    });

    it('the {} block still sends nothing on create', async () => {
      expect((await createInput({}))['loggingConfiguration']).toBeUndefined();
    });
  });

  it('TracingConfiguration {} keeps the live setting (CloudFormation refuses the shape; not a removal)', async () => {
    const input = await run(
      { ...BASE, TracingConfiguration: {} },
      { ...BASE, TracingConfiguration: { Enabled: true } }
    );
    expect(input['tracingConfiguration']).toBeUndefined();
  });

  it.each([
    ['null', null],
    ['a string', 'ALL'],
    ['an array', [{ Level: 'ALL' }]],
  ])('mapDeclaredLoggingConfiguration ignores %s', (_label, value) => {
    expect(mapDeclaredLoggingConfiguration(value)).toBeUndefined();
  });
});
