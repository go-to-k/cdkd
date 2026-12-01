/**
 * go-to-k/cdkd#7538: CloudFormation keeps a zip function's live `Handler`
 * when the template removes it (real CloudFormation A/B, us-east-1: the stack
 * updated in place and the live handler stayed), so a template removal sends
 * nothing for it. A rollback revert puts back the restored record's observed
 * handler. A removed `DurableConfig` replaces the function before update()
 * runs, so update() sends nothing for it either.
 */
import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';
import { UpdateFunctionConfigurationCommand } from '@aws-sdk/client-lambda';

const { mockSend, warn } = vi.hoisted(() => ({ mockSend: vi.fn(), warn: vi.fn() }));

vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({
    lambda: { send: mockSend, config: { region: () => Promise.resolve('us-east-1') } },
    ec2: { send: vi.fn() },
  }),
}));

vi.mock('../../../src/utils/logger.js', () => {
  const childLogger = {
    debug: vi.fn(),
    info: vi.fn(),
    warn,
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

import { LambdaFunctionProvider } from '../../../src/provisioning/providers/lambda-function-provider.js';

const TYPE = 'AWS::Lambda::Function';
const BASE = {
  FunctionName: 'fn',
  Code: { S3Bucket: 'b', S3Key: 'k' },
  Role: 'arn:aws:iam::123456789012:role/exec',
  Runtime: 'nodejs20.x',
};
const WITH_HANDLER = { ...BASE, Handler: 'index.handler' };

const configInputs = (): Array<Record<string, unknown>> =>
  mockSend.mock.calls
    .map((c) => c[0] as unknown)
    .filter((c): c is UpdateFunctionConfigurationCommand => c instanceof UpdateFunctionConfigurationCommand)
    .map((c) => c.input as unknown as Record<string, unknown>);

describe('AWS::Lambda::Function Handler removal (go-to-k/cdkd#7538)', () => {
  let provider: LambdaFunctionProvider;

  beforeEach(() => {
    mockSend.mockReset();
    warn.mockReset();
    mockSend.mockResolvedValue({
      Configuration: {
        FunctionArn: 'arn:fn',
        FunctionName: 'fn',
        State: 'Active',
        LastUpdateStatus: 'Successful',
      },
      Tags: {},
    });
    provider = new LambdaFunctionProvider();
  });

  it('a template removal sends no UpdateFunctionConfiguration (the live handler is kept)', async () => {
    await provider.update('Fn', 'fn', TYPE, { ...BASE }, { ...WITH_HANDLER });
    expect(configInputs()).toEqual([]);
    expect(warn).not.toHaveBeenCalled();
  });

  it('a template removal beside a Timeout change sends no Handler member', async () => {
    await provider.update('Fn', 'fn', TYPE, { ...BASE, Timeout: 9 }, { ...WITH_HANDLER });
    const inputs = configInputs();
    expect(inputs).toHaveLength(1);
    expect(inputs[0]).toMatchObject({ Timeout: 9 });
    expect(inputs[0]!['Handler']).toBeUndefined();
  });

  it('a declared change still sends the declared handler', async () => {
    await provider.update('Fn', 'fn', TYPE, { ...BASE, Handler: 'app.main' }, { ...WITH_HANDLER });
    expect(configInputs()).toEqual([expect.objectContaining({ Handler: 'app.main' })]);
  });

  it('a rollback revert puts back the restored record observed handler', async () => {
    await provider.update(
      'Fn',
      'fn',
      TYPE,
      { ...BASE },
      { ...BASE, Handler: 'failed.handler' },
      {
        replayingState: true,
        restoredObservedProperties: { ...BASE, Handler: 'before.handler' },
      }
    );
    expect(configInputs()).toEqual([expect.objectContaining({ Handler: 'before.handler' })]);
  });

  it('a rollback revert whose observed handler equals the failed one sends nothing', async () => {
    await provider.update(
      'Fn',
      'fn',
      TYPE,
      { ...BASE },
      { ...WITH_HANDLER },
      { replayingState: true, restoredObservedProperties: { ...WITH_HANDLER } }
    );
    expect(configInputs()).toEqual([]);
  });

  it('a rollback revert with no usable reading sends nothing and warns', async () => {
    for (const observed of [
      undefined,
      { ...BASE },
      { ...BASE, Handler: '***' },
      { ...BASE, Handler: '{{resolve:secretsmanager:h}}' },
      { ...BASE, Handler: '' },
    ]) {
      mockSend.mockClear();
      warn.mockReset();
      await provider.update(
        'Fn',
        'fn',
        TYPE,
        { ...BASE },
        { ...WITH_HANDLER },
        { replayingState: true, restoredObservedProperties: observed }
      );
      expect(configInputs()).toEqual([]);
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('Handler is absent from the state being restored'));
    }
  });

  it('a rollback revert of a function with no Handler on either side (an image function) sends nothing and does not warn', async () => {
    await provider.update(
      'Fn',
      'fn',
      TYPE,
      { ...BASE },
      { ...BASE },
      { replayingState: true, restoredObservedProperties: { ...BASE } }
    );
    expect(configInputs()).toEqual([]);
    expect(warn).not.toHaveBeenCalled();
  });
});

describe('AWS::Lambda::Function DurableConfig removal (go-to-k/cdkd#7538)', () => {
  it('update() sends no UpdateFunctionConfiguration for it (the engine replaces the function)', async () => {
    mockSend.mockReset();
    mockSend.mockResolvedValue({
      Configuration: { State: 'Active', LastUpdateStatus: 'Successful' },
      Tags: {},
    });
    const durable = { ...WITH_HANDLER, DurableConfig: { ExecutionTimeout: 3600 } };
    await new LambdaFunctionProvider().update('Fn', 'fn', TYPE, { ...WITH_HANDLER }, durable);
    expect(configInputs()).toEqual([]);
  });
});
