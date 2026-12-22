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
    lambda: { send: mockSend, config: { region: () => Promise.resolve('us-east-1') } },
  }),
}));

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

import { LambdaUrlProvider } from '../../../src/provisioning/providers/lambda-url-provider.js';

const RESOURCE_TYPE = 'AWS::Lambda::Url';
const FN_ARN = 'arn:aws:lambda:us-east-1:123456789012:function:my-fn';
const URL = 'https://abc123.lambda-url.us-east-1.on.aws/';

describe('LambdaUrlProvider AuthType effectiveProperties (issue #1654)', () => {
  let provider: LambdaUrlProvider;

  beforeEach(() => {
    mockSend.mockReset();
    childLogger.warn.mockReset();
    mockSend.mockResolvedValue({ FunctionUrl: URL, FunctionArn: FN_ARN });
    provider = new LambdaUrlProvider();
  });

  const updateInput = (): Record<string, unknown> | undefined =>
    mockSend.mock.calls.find((c) => c[0].constructor.name === 'UpdateFunctionUrlConfigCommand')?.[0]
      .input as Record<string, unknown> | undefined;

  it('records the PREVIOUS AuthType — the value actually SENT', async () => {
    const desired = {
      TargetFunctionArn: FN_ARN,
      AuthType: null,
      InvokeMode: 'RESPONSE_STREAM',
    };

    const result = await provider.update('MyUrl', FN_ARN, RESOURCE_TYPE, desired, {
      TargetFunctionArn: FN_ARN,
      AuthType: 'AWS_IAM',
      InvokeMode: 'BUFFERED',
    }, { replayingState: true });

    expect(updateInput()?.['AuthType']).toBe('AWS_IAM');
    expect(result.effectiveProperties?.['AuthType']).toBe('AWS_IAM');
    expect(result.effectiveProperties).toEqual({ ...desired, AuthType: 'AWS_IAM' });
    expect(childLogger.warn).toHaveBeenCalledWith(
      expect.stringContaining('AWS::Lambda::Url AuthType must be a non-empty string')
    );
  });

  it.each([
    ['a number', 42],
    ['an object', { Type: 'AWS_IAM' }],
    ['an array', ['AWS_IAM']],
    ['a blank string', '   '],
  ])('records the PREVIOUS AuthType when the desired value is %s', async (_label, desiredAuth) => {
    const result = await provider.update(
      'MyUrl',
      FN_ARN,
      RESOURCE_TYPE,
      { TargetFunctionArn: FN_ARN, AuthType: desiredAuth },
      { TargetFunctionArn: FN_ARN, AuthType: 'AWS_IAM' },
      { replayingState: true }
    );

    expect(updateInput()?.['AuthType']).toBe('AWS_IAM');
    expect(result.effectiveProperties?.['AuthType']).toBe('AWS_IAM');
  });

  it('DROPS AuthType when the update omitted it (nothing was sent)', async () => {
    const desired = { TargetFunctionArn: FN_ARN, AuthType: '', InvokeMode: 'RESPONSE_STREAM' };

    const result = await provider.update('MyUrl', FN_ARN, RESOURCE_TYPE, desired, {
      TargetFunctionArn: FN_ARN,
      AuthType: null,
      InvokeMode: 'BUFFERED',
    }, { replayingState: true });

    const input = updateInput();
    expect(input && 'AuthType' in input).toBe(false);

    expect(result.effectiveProperties).toBeDefined();
    expect('AuthType' in (result.effectiveProperties ?? {})).toBe(false);
    expect(result.effectiveProperties).toEqual({
      TargetFunctionArn: FN_ARN,
      InvokeMode: 'RESPONSE_STREAM',
    });
    expect(result.effectiveProperties?.['AuthType']).not.toBe('NONE');
  });

  it('drops the key on the omitted arm when the previous side is ABSENT too', async () => {
    const result = await provider.update(
      'MyUrl',
      FN_ARN,
      RESOURCE_TYPE,
      { TargetFunctionArn: FN_ARN, AuthType: '', InvokeMode: 'RESPONSE_STREAM' },
      { TargetFunctionArn: FN_ARN, InvokeMode: 'BUFFERED' },
      { replayingState: true }
    );

    expect(result.effectiveProperties).toBeDefined();
    expect('AuthType' in (result.effectiveProperties ?? {})).toBe(false);
    expect(result.effectiveProperties).toEqual({
      TargetFunctionArn: FN_ARN,
      InvokeMode: 'RESPONSE_STREAM',
    });
  });

  it('answers with NO effectiveProperties for a VALID desired AuthType', async () => {
    const result = await provider.update(
      'MyUrl',
      FN_ARN,
      RESOURCE_TYPE,
      { TargetFunctionArn: FN_ARN, AuthType: 'AWS_IAM' },
      { TargetFunctionArn: FN_ARN, AuthType: 'NONE' }
    );

    expect(updateInput()?.['AuthType']).toBe('AWS_IAM');
    expect(result.effectiveProperties).toBeUndefined();
  });

  it('REFUSES an ABSENT desired AuthType on a template-path update (issue #7571)', async () => {
    await expect(
      provider.update(
        'MyUrl',
        FN_ARN,
        RESOURCE_TYPE,
        { TargetFunctionArn: FN_ARN, InvokeMode: 'RESPONSE_STREAM' },
        { TargetFunctionArn: FN_ARN, AuthType: 'AWS_IAM', InvokeMode: 'BUFFERED' }
      )
    ).rejects.toThrow(/MyUrl declares no AuthType.*CloudFormation refuses the same template/);

    expect(mockSend).not.toHaveBeenCalled();
  });

  it('answers with NO effectiveProperties on the diff-based no-op path', async () => {
    const same = { TargetFunctionArn: FN_ARN, AuthType: 'AWS_IAM' };

    const result = await provider.update('MyUrl', FN_ARN, RESOURCE_TYPE, same, { ...same });

    expect(updateInput()).toBeUndefined();
    expect(result.effectiveProperties).toBeUndefined();
  });
});

describe('LambdaUrlProvider absent AuthType on a state replay (issue #1654 review)', () => {
  let provider: LambdaUrlProvider;

  beforeEach(() => {
    mockSend.mockReset();
    childLogger.warn.mockReset();
    mockSend.mockResolvedValue({ FunctionUrl: URL, FunctionArn: FN_ARN });
    provider = new LambdaUrlProvider();
  });

  const createInput = (): Record<string, unknown> | undefined =>
    mockSend.mock.calls.find((c) => c[0].constructor.name === 'CreateFunctionUrlConfigCommand')?.[0]
      .input as Record<string, unknown> | undefined;

  it('WARNS that the URL is being created PUBLIC when the replayed record has no AuthType', async () => {
    await provider.create(
      'MyUrl',
      RESOURCE_TYPE,
      { TargetFunctionArn: FN_ARN },
      { replayingState: true }
    );

    expect(createInput()?.['AuthType']).toBe('NONE');
    expect(childLogger.warn).toHaveBeenCalledWith(
      expect.stringContaining('cdkd cannot vouch for the auth type')
    );
    expect(childLogger.warn).toHaveBeenCalledWith(expect.stringContaining('PUBLIC'));
    expect(childLogger.warn).toHaveBeenCalledWith(expect.stringContaining('MyUrl'));
  });

  it('REFUSES an ordinary template-path create with an absent AuthType (issue #7571)', async () => {
    await expect(
      provider.create('MyUrl', RESOURCE_TYPE, { TargetFunctionArn: FN_ARN })
    ).rejects.toThrow(/MyUrl declares no AuthType.*Nothing was created/);

    expect(mockSend).not.toHaveBeenCalled();
    expect(childLogger.warn).not.toHaveBeenCalled();
  });

  it('REFUSES when the context carries replayingState: false', async () => {
    await expect(
      provider.create('MyUrl', RESOURCE_TYPE, { TargetFunctionArn: FN_ARN }, { replayingState: false })
    ).rejects.toThrow(/declares no AuthType/);

    expect(mockSend).not.toHaveBeenCalled();
    expect(childLogger.warn).not.toHaveBeenCalled();
  });

  it('does NOT warn on a replay whose record carries a VALID AuthType', async () => {
    await provider.create(
      'MyUrl',
      RESOURCE_TYPE,
      { TargetFunctionArn: FN_ARN, AuthType: 'AWS_IAM' },
      { replayingState: true }
    );

    expect(createInput()?.['AuthType']).toBe('AWS_IAM');
    expect(childLogger.warn).not.toHaveBeenCalled();
  });

  it('keeps the MALFORMED-value warning distinct from the absent-value one', async () => {
    await provider.create(
      'MyUrl',
      RESOURCE_TYPE,
      { TargetFunctionArn: FN_ARN, AuthType: '' },
      { replayingState: true }
    );

    expect(childLogger.warn).toHaveBeenCalledWith(
      expect.stringContaining('AWS::Lambda::Url AuthType must be a non-empty string')
    );
    expect(childLogger.warn).not.toHaveBeenCalledWith(
      expect.stringContaining('cdkd cannot vouch for the auth type')
    );
  });
});
