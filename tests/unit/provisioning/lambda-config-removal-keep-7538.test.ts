/**
 * go-to-k/cdkd#7538: CloudFormation keeps a Lambda EventInvokeConfig's removed
 * DestinationConfig / MaximumEventAgeInSeconds / MaximumRetryAttempts and an
 * event source mapping's removed KmsKeyArn (real CloudFormation A/B). A
 * template removal keeps the live value; a rollback revert puts back what the
 * restored record observed.
 */
import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';
import {
  GetEventSourceMappingCommand,
  PutFunctionEventInvokeConfigCommand,
  ResourceNotFoundException,
  UpdateEventSourceMappingCommand,
  UpdateFunctionEventInvokeConfigCommand,
} from '@aws-sdk/client-lambda';

const mockSend = vi.fn();
const warn = vi.fn();

vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({
    lambda: { send: mockSend, config: { region: () => Promise.resolve('us-east-1') } },
  }),
}));

vi.mock('@aws-sdk/client-lambda', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@aws-sdk/client-lambda')>()),
  LambdaClient: vi.fn(() => ({ send: (command: unknown) => mockSend(command), config: {} })),
}));

vi.mock('../../../src/utils/logger.js', () => {
  const childLogger = {
    debug: vi.fn(),
    info: vi.fn(),
    warn: (...args: unknown[]) => warn(...args),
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
      warn: vi.fn(),
      error: vi.fn(),
    }),
  };
});

import { LambdaEventInvokeConfigProvider } from '../../../src/provisioning/providers/lambda-event-invoke-config-provider.js';
import { LambdaEventSourceMappingProvider } from '../../../src/provisioning/providers/lambda-eventsource-provider.js';
import { isRetryableTransientError } from '../../../src/deployment/retryable-errors.js';

const EIC = 'AWS::Lambda::EventInvokeConfig';
const DLQ = 'arn:aws:sqs:us-east-1:123456789012:dlq';
const OK_Q = 'arn:aws:sqs:us-east-1:123456789012:ok';
const NEW_Q = 'arn:aws:sqs:us-east-1:123456789012:new';
const FULL = {
  FunctionName: 'my-fn',
  Qualifier: '$LATEST',
  MaximumEventAgeInSeconds: 120,
  MaximumRetryAttempts: 0,
  DestinationConfig: { OnFailure: { Destination: DLQ } },
};

const sent = (): Array<{ name: string; input: Record<string, unknown> }> =>
  mockSend.mock.calls.map(([command]) => ({
    name: (command as { constructor: { name: string } }).constructor.name,
    input: (command as { input: Record<string, unknown> }).input,
  }));

function without(bag: Record<string, unknown>, key: string): Record<string, unknown> {
  const out = { ...bag };
  delete out[key];
  return out;
}

describe('EventInvokeConfig: a removed field keeps its live value (#7538)', () => {
  const provider = (): LambdaEventInvokeConfigProvider => new LambdaEventInvokeConfigProvider();

  beforeEach(() => {
    vi.clearAllMocks();
    mockSend.mockResolvedValue({});
  });

  for (const key of ['DestinationConfig', 'MaximumEventAgeInSeconds', 'MaximumRetryAttempts']) {
    it(`sends nothing when the template removes ${key} alone`, async () => {
      const result = await provider().update('Cfg', 'my-fn|$LATEST', EIC, without(FULL, key), FULL);
      expect(result.wasReplaced).toBe(false);
      expect(mockSend).not.toHaveBeenCalled();
    });

    it(`merges through Update, without ${key}, when the removal rides a change`, async () => {
      const desired = { ...without(FULL, key) };
      const changeKey = key === 'MaximumEventAgeInSeconds' ? 'MaximumRetryAttempts' : 'MaximumEventAgeInSeconds';
      desired[changeKey] = changeKey === 'MaximumRetryAttempts' ? 2 : 300;
      await provider().update('Cfg', 'my-fn|$LATEST', EIC, desired, FULL);
      const calls = sent();
      expect(calls.map((c) => c.name)).toEqual(['UpdateFunctionEventInvokeConfigCommand']);
      expect(key in calls[0]!.input).toBe(false);
      expect(calls[0]!.input[changeKey]).toBe(desired[changeKey]);
    });
  }

  it('refuses before any call when all three are removed, as AWS and CloudFormation do', async () => {
    const error = await provider()
      .update('Cfg', 'my-fn|$LATEST', EIC, { FunctionName: 'my-fn', Qualifier: '$LATEST' }, FULL)
      .then(
        () => undefined,
        (e: unknown) => e as Error
      );
    expect(error?.message).toContain(
      'declares none of DestinationConfig, MaximumEventAgeInSeconds and MaximumRetryAttempts'
    );
    expect(isRetryableTransientError(error, error?.message ?? '')).toBe(false);
    expect(mockSend).not.toHaveBeenCalled();
  });

  it('clears a DestinationConfig member dropped from a still-declared DestinationConfig', async () => {
    const previous = {
      ...FULL,
      DestinationConfig: { OnFailure: { Destination: DLQ }, OnSuccess: { Destination: OK_Q } },
    };
    await provider().update('Cfg', 'my-fn|$LATEST', EIC, FULL, previous);
    const [call] = sent();
    expect(call?.name).toBe('UpdateFunctionEventInvokeConfigCommand');
    expect(call?.input['DestinationConfig']).toEqual({
      OnFailure: { Destination: DLQ },
      OnSuccess: { Destination: '' },
    });
  });

  it('writes the declared config whole when AWS has none to merge into', async () => {
    mockSend.mockImplementation((command: unknown) =>
      command instanceof UpdateFunctionEventInvokeConfigCommand
        ? Promise.reject(new ResourceNotFoundException({ message: 'gone', $metadata: {} }))
        : Promise.resolve({})
    );
    await provider().update('Cfg', 'my-fn|$LATEST', EIC, { ...FULL, MaximumRetryAttempts: 2 }, FULL);
    expect(sent().map((c) => c.name)).toEqual([
      'UpdateFunctionEventInvokeConfigCommand',
      'PutFunctionEventInvokeConfigCommand',
    ]);
    expect(sent()[1]!.input).toMatchObject({ MaximumRetryAttempts: 2, MaximumEventAgeInSeconds: 120 });
  });

  it('Puts the declared config onto a moved function (#4118), which has nothing to merge into', async () => {
    const desired = { ...without(FULL, 'MaximumRetryAttempts'), FunctionName: 'other-fn' };
    const result = await provider().update('Cfg', 'my-fn|$LATEST', EIC, desired, FULL);
    expect(sent().map((c) => c.name)).toEqual(['PutFunctionEventInvokeConfigCommand']);
    expect('MaximumRetryAttempts' in sent()[0]!.input).toBe(false);
    expect(result.physicalId).toBe('other-fn|$LATEST');
  });

  describe('rollback revert', () => {
    const restoredRecord = without(FULL, 'MaximumRetryAttempts');

    it('Puts back the observed configuration, an unset field staying unset', async () => {
      // The restored deploy removed MaximumRetryAttempts while AWS held none
      // (the snapshot omits it); the failed deploy set 0.
      await provider().update('Cfg', 'my-fn|$LATEST', EIC, restoredRecord, FULL, {
        replayingState: true,
        restoredObservedProperties: without(FULL, 'MaximumRetryAttempts'),
      });
      const calls = sent();
      expect(calls.map((c) => c.name)).toEqual(['PutFunctionEventInvokeConfigCommand']);
      expect(calls[0]!.input).toEqual({
        FunctionName: 'my-fn',
        MaximumEventAgeInSeconds: 120,
        DestinationConfig: { OnFailure: { Destination: DLQ } },
      });
      expect(warn).not.toHaveBeenCalled();
    });

    it('Puts back an observed value the restored template omits', async () => {
      await provider().update('Cfg', 'my-fn|$LATEST', EIC, restoredRecord, FULL, {
        replayingState: true,
        restoredObservedProperties: { ...FULL, MaximumRetryAttempts: 2 },
      });
      expect(sent()[0]).toMatchObject({
        name: 'PutFunctionEventInvokeConfigCommand',
        input: { MaximumRetryAttempts: 2, MaximumEventAgeInSeconds: 120 },
      });
    });

    it('restores a whole DestinationConfig the failed deploy added', async () => {
      const restored = without(FULL, 'DestinationConfig');
      const failed = { ...FULL, DestinationConfig: { OnFailure: { Destination: NEW_Q } } };
      await provider().update('Cfg', 'my-fn|$LATEST', EIC, restored, failed, {
        replayingState: true,
        restoredObservedProperties: FULL,
      });
      expect(sent()[0]).toMatchObject({
        name: 'PutFunctionEventInvokeConfigCommand',
        input: { DestinationConfig: { OnFailure: { Destination: DLQ } } },
      });
    });

    it('keeps the live value and warns with no snapshot', async () => {
      await provider().update('Cfg', 'my-fn|$LATEST', EIC, restoredRecord, FULL, {
        replayingState: true,
      });
      expect(mockSend).not.toHaveBeenCalled();
      expect(String(warn.mock.calls[0]?.[0])).toContain(
        'no usable pre-deploy reading of MaximumRetryAttempts,'
      );
      expect(String(warn.mock.calls[0]?.[0])).toContain('the live MaximumRetryAttempts');
    });

    it('keeps the live value and warns on a redacted snapshot field', async () => {
      await provider().update('Cfg', 'my-fn|$LATEST', EIC, restoredRecord, FULL, {
        replayingState: true,
        restoredObservedProperties: { ...FULL, MaximumRetryAttempts: '{{resolve:ssm:/n}}' },
      });
      expect(sent().some((c) => c.name === 'PutFunctionEventInvokeConfigCommand')).toBe(false);
      expect(warn).toHaveBeenCalledTimes(1);
    });

    it('never sends a redacted destination from the snapshot', async () => {
      const restored = without(FULL, 'DestinationConfig');
      await provider().update('Cfg', 'my-fn|$LATEST', EIC, restored, FULL, {
        replayingState: true,
        restoredObservedProperties: {
          ...FULL,
          DestinationConfig: { OnFailure: { Destination: '{{resolve:ssm:/d}}' } },
        },
      });
      expect(sent().some((c) => c.name === 'PutFunctionEventInvokeConfigCommand')).toBe(false);
      expect(JSON.stringify(sent())).not.toContain('resolve:');
      expect(warn).toHaveBeenCalledTimes(1);
    });

    it('names the unusable field, not the restored one, when another field blocks the whole write', async () => {
      await provider().update('Cfg', 'my-fn|$LATEST', EIC, without(restoredRecord, 'DestinationConfig'), FULL, {
        replayingState: true,
        restoredObservedProperties: { ...FULL, DestinationConfig: { OnFailure: { Destination: '***' } } },
      });
      expect(sent().some((c) => c.name === 'PutFunctionEventInvokeConfigCommand')).toBe(false);
      const text = String(warn.mock.calls[0]?.[0]);
      expect(text).toContain('no usable pre-deploy reading of DestinationConfig,');
      expect(text).toContain('the live DestinationConfig, MaximumRetryAttempts the failed deploy applied stay');
    });

    it('writes the whole snapshot onto a moved function, keeping fields the record omits (#4118)', async () => {
      // The forward update Put the config onto 'other-fn'; the revert goes
      // back to 'my-fn', whose config kept MaximumRetryAttempts 2 and the DLQ
      // from earlier removals the record does not name.
      const restored = { FunctionName: 'my-fn', Qualifier: '$LATEST', MaximumEventAgeInSeconds: 120 };
      const result = await provider().update(
        'Cfg',
        'other-fn|$LATEST',
        EIC,
        restored,
        { ...restored, FunctionName: 'other-fn' },
        {
          replayingState: true,
          restoredObservedProperties: { ...FULL, MaximumRetryAttempts: 2 },
        }
      );
      expect(sent()).toEqual([
        {
          name: 'PutFunctionEventInvokeConfigCommand',
          input: {
            FunctionName: 'my-fn',
            MaximumEventAgeInSeconds: 120,
            MaximumRetryAttempts: 2,
            DestinationConfig: { OnFailure: { Destination: DLQ } },
          },
        },
      ]);
      expect(result.physicalId).toBe('my-fn|$LATEST');
    });

    it('writes nothing onto a moved function with no snapshot, and warns', async () => {
      const restored = { FunctionName: 'my-fn', Qualifier: '$LATEST', MaximumEventAgeInSeconds: 120 };
      const result = await provider().update(
        'Cfg',
        'other-fn|$LATEST',
        EIC,
        restored,
        { ...restored, FunctionName: 'other-fn' },
        { replayingState: true }
      );
      expect(mockSend).not.toHaveBeenCalled();
      expect(result.physicalId).toBe('my-fn|$LATEST');
      expect(String(warn.mock.calls[0]?.[0])).toContain('the restored function keeps its live configuration');
    });

    it('says so readably when the snapshot holds no field at all', async () => {
      await provider().update('Cfg', 'my-fn|$LATEST', EIC, { FunctionName: 'my-fn' }, FULL, {
        replayingState: true,
        restoredObservedProperties: { FunctionName: 'my-fn', Qualifier: '$LATEST' },
      }).catch(() => undefined);
      expect(String(warn.mock.calls[0]?.[0])).toContain('no usable pre-deploy reading of any of its fields,');
    });

    it('restores nothing when the failed record did not declare the field either', async () => {
      await provider().update(
        'Cfg',
        'my-fn|$LATEST',
        EIC,
        restoredRecord,
        { ...restoredRecord, MaximumEventAgeInSeconds: 300 },
        { replayingState: true, restoredObservedProperties: { ...FULL, MaximumRetryAttempts: 2 } }
      );
      expect(sent().map((c) => c.name)).toEqual(['UpdateFunctionEventInvokeConfigCommand']);
      expect('MaximumRetryAttempts' in sent()[0]!.input).toBe(false);
    });

    it('falls back to the merging Update when AWS refuses the restored destination', async () => {
      mockSend.mockImplementation((command: unknown) =>
        command instanceof PutFunctionEventInvokeConfigCommand
          ? Promise.reject(
              Object.assign(new Error('The destination ARN is invalid.'), {
                name: 'InvalidParameterValueException',
              })
            )
          : Promise.resolve({})
      );
      await provider().update('Cfg', 'my-fn|$LATEST', EIC, restoredRecord, FULL, {
        replayingState: true,
        restoredObservedProperties: FULL,
      });
      expect(sent().map((c) => c.name)).toEqual([
        'PutFunctionEventInvokeConfigCommand',
        'UpdateFunctionEventInvokeConfigCommand',
      ]);
      expect(String(warn.mock.calls[0]?.[0])).toContain('AWS refused the pre-deploy configuration');
    });
  });
});

describe('EventSourceMapping: a removed KmsKeyArn keeps the live key (#7538)', () => {
  const UUID = 'abcdef12-3456-7890-abcd-ef1234567890';
  const SQS = 'arn:aws:sqs:us-east-1:123456789012:q';
  const KEY = 'arn:aws:kms:us-east-1:123456789012:key/old';
  const FAILED_KEY = 'arn:aws:kms:us-east-1:123456789012:key/new';
  const FILTER = { Filters: [{ Pattern: '{"body":{"a":["b"]}}' }] };
  const restored = { FunctionName: 'fn', EventSourceArn: SQS, FilterCriteria: FILTER };
  const failed = { ...restored, KmsKeyArn: FAILED_KEY };

  beforeEach(() => {
    vi.clearAllMocks();
    mockSend.mockImplementation((command: unknown) => {
      if (command instanceof UpdateEventSourceMappingCommand) {
        return Promise.resolve({ UUID, EventSourceMappingArn: `arn:esm:${UUID}` });
      }
      if (command instanceof GetEventSourceMappingCommand) {
        return Promise.resolve({ State: 'Enabled', Tags: {} });
      }
      return Promise.resolve({ Tags: {} });
    });
  });

  const updateInput = (): Record<string, unknown> =>
    sent().find((c) => c.name === 'UpdateEventSourceMappingCommand')!.input;
  const run = (context?: Record<string, unknown>): Promise<unknown> =>
    new LambdaEventSourceMappingProvider().update(
      'L',
      UUID,
      'AWS::Lambda::EventSourceMapping',
      restored,
      failed,
      context
    );

  it('sends no KMSKeyArn on a template removal', async () => {
    await run();
    expect('KMSKeyArn' in updateInput()).toBe(false);
  });

  it('puts back the observed key on a rollback revert', async () => {
    await run({ replayingState: true, restoredObservedProperties: { ...restored, KmsKeyArn: KEY } });
    expect(updateInput()['KMSKeyArn']).toBe(KEY);
  });

  it("puts back the AWS-owned key ('') when the snapshot held none", async () => {
    await run({ replayingState: true, restoredObservedProperties: restored });
    expect(updateInput()['KMSKeyArn']).toBe('');
  });

  it('keeps the live key and warns with no snapshot', async () => {
    await run({ replayingState: true });
    expect('KMSKeyArn' in updateInput()).toBe(false);
    expect(String(warn.mock.calls[0]?.[0])).toContain('declares no KmsKeyArn');
  });

  it('keeps the live key and warns on a redacted snapshot value', async () => {
    await run({
      replayingState: true,
      restoredObservedProperties: { ...restored, KmsKeyArn: '{{resolve:ssm:/k}}' },
    });
    expect('KMSKeyArn' in updateInput()).toBe(false);
    expect(warn).toHaveBeenCalled();
  });

  it('sends nothing on a drift revert, which is no rollback', async () => {
    await run({ desiredFromAwsReadback: true });
    expect('KMSKeyArn' in updateInput()).toBe(false);
    // No rollback arm ran: it would warn here, with no snapshot to read.
    expect(warn).not.toHaveBeenCalled();
  });
});
