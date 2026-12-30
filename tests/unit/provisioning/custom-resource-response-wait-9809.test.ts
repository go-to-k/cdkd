import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';

/**
 * go-to-k/cdkd#9809: how long a handler is waited for. CloudFormation waits `ServiceTimeout`
 * seconds, an hour without it, whether the handler is a function or behind an SNS topic.
 */
const { s3Send, snsSend, lambdaSend, stsSend } = vi.hoisted(() => ({
  stsSend: vi.fn(),
  s3Send: vi.fn(),
  snsSend: vi.fn(),
  lambdaSend: vi.fn(),
}));
vi.mock('../../../src/utils/aws-clients.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../src/utils/aws-clients.js')>();
  const client = (send: unknown) => ({ send, config: { region: () => Promise.resolve('us-east-1') } });
  return {
    ...actual,
    getAwsClients: () => ({
      ...actual.getAwsClients(),
      sts: client(stsSend),
      s3: client(s3Send),
      sns: client(snsSend),
      lambda: client(lambdaSend),
    }),
  };
});

import { CustomResourceProvider } from '../../../src/provisioning/providers/custom-resource-provider.js';
import { responseWait } from '../../../src/provisioning/providers/custom-resource/response-wait.js';

const HOUR = 3_600_000;
const LAMBDA = 'arn:aws:lambda:us-east-1:123456789012:function:handler';
const TOPIC = 'arn:aws:sns:us-east-1:123456789012:handler';

describe('responseWait', () => {
  it.each([
    [undefined, HOUR],
    ['60', 60_000],
    [60, 60_000],
    ['3600', HOUR],
    // CloudFormation refuses these; none may shorten or lengthen the wait.
    ['0', HOUR],
    ['7200', HOUR],
    ['1.5', HOUR],
    ['soon', HOUR],
    ['', HOUR],
    ['***', HOUR],
    [{ Ref: 'X' }, HOUR],
  ])('ServiceTimeout %s waits %i ms', (ServiceTimeout, timeoutMs) => {
    expect(responseWait('Custom::X', { ServiceTimeout }, HOUR)).toEqual({ timeoutMs, cutShort: false });
  });

  it('never goes past the wait’s own limit', () => {
    expect(responseWait('Custom::X', { ServiceTimeout: '60' }, 1_000)).toEqual({
      timeoutMs: 1_000,
      cutShort: true,
    });
    expect(responseWait(undefined, undefined, 1_000).timeoutMs).toBe(1_000);
  });
});

describe('the wait of a request', () => {
  let provider: CustomResourceProvider;
  let poll: ReturnType<typeof vi.spyOn>;
  beforeEach(() => {
    provider = new CustomResourceProvider({ responseBucket: 'bucket' });
    provider.responseClientResolved = true;
    vi.spyOn(provider, 'waitForBackingLambdaReady').mockResolvedValue(undefined);
    vi.spyOn(provider, 'presignResponseURL').mockResolvedValue('https://bucket.example/key');
    poll = vi.spyOn(provider, 'pollS3Response').mockResolvedValue({ Status: 'SUCCESS' } as never);
    stsSend.mockResolvedValue({ Account: '123456789012' });
    s3Send.mockResolvedValue({});
    snsSend.mockResolvedValue({});
    lambdaSend.mockResolvedValue({ Payload: new TextEncoder().encode('null') });
  });

  it.each([
    [LAMBDA, undefined, HOUR],
    [LAMBDA, 60, 60_000],
    [TOPIC, undefined, HOUR],
    [TOPIC, 60, 60_000],
  ])('to %s with ServiceTimeout %s lasts %i ms, on every operation', async (ServiceToken, asked, ms) => {
    const props = { ServiceToken, ...(asked !== undefined && { ServiceTimeout: asked }) };
    await provider.create('Thing', 'Custom::X', props);
    await provider.update('Thing', 'id', 'Custom::X', { ...props, A: '2' }, props);
    await provider.delete('Thing', 'id', 'Custom::X', props);
    expect(poll.mock.calls.map((call: unknown[]) => [call[2], call[3]])).toEqual([
      ['Create', ms],
      ['Update', ms],
      ['Delete', ms],
    ]);
  });
});

it('a handler that returns something of its own can still answer later', async () => {
  const provider = new CustomResourceProvider({ responseBucket: 'bucket' });
  const poll = vi.spyOn(provider, 'pollS3Response').mockResolvedValue({ Status: 'SUCCESS' } as never);
  const Payload = new TextEncoder().encode(JSON.stringify({ build: { id: 'x' } })) as never;
  await provider.getCustomResourceResponse({ Payload } as never, 'key', 'Thing', 'Create', undefined);
  expect(poll.mock.calls[0]?.[3]).toBe(HOUR);
});

describe('a handler behind an SNS topic', () => {
  let provider: CustomResourceProvider;
  let ready: ReturnType<typeof vi.spyOn>;
  const FUNCTIONS = [LAMBDA, `${LAMBDA}-2`];
  let states: Record<string, unknown>;
  let refuseRead: boolean;
  const sent = () => snsSend.mock.calls.map(([command]) => command.constructor.name);
  beforeEach(() => {
    states = {};
    refuseRead = false;
    provider = new CustomResourceProvider({ responseBucket: 'bucket' });
    provider.responseClientResolved = true;
    ready = vi.spyOn(provider, 'waitForBackingLambdaReady').mockResolvedValue(undefined);
    vi.spyOn(provider, 'presignResponseURL').mockResolvedValue('https://bucket.example/key');
    vi.spyOn(provider, 'pollS3Response').mockResolvedValue({ Status: 'SUCCESS' } as never);
    stsSend.mockResolvedValue({ Account: '123456789012' });
    s3Send.mockResolvedValue({});
    snsSend.mockImplementation(async (command) => {
      if (command.constructor.name !== 'ListSubscriptionsByTopicCommand') return {};
      if (refuseRead) throw Object.assign(new Error('no'), { name: 'AuthorizationErrorException' });
      return command.input.NextToken === undefined
        ? { Subscriptions: [{ Protocol: 'lambda', Endpoint: FUNCTIONS[0] }], NextToken: 'more' }
        : { Subscriptions: [{ Protocol: 'sqs', Endpoint: 'q' }, { Protocol: 'lambda', Endpoint: FUNCTIONS[1] }] };
    });
    lambdaSend.mockImplementation(
      async (command) => states[command.input.FunctionName as string] ?? { State: 'Active' }
    );
  });
  const create = () => provider.create('Thing', 'Custom::X', { ServiceToken: TOPIC });

  it('that is ready gets the message at once', async () => {
    await create();
    expect(ready).not.toHaveBeenCalled();
    expect(sent().at(-1)).toBe('PublishCommand');
  });

  it.each([{ State: 'Pending' }, { State: 'Active', LastUpdateStatus: 'InProgress' }])(
    'that is not ready (%o) is waited for before the message',
    async (state) => {
      states[FUNCTIONS[1]!] = state;
      ready.mockImplementation(async () => {
        expect(sent()).not.toContain('PublishCommand');
      });
      await create();
      expect(ready.mock.calls.map((call: unknown[]) => call[0])).toEqual([FUNCTIONS[1]]);
      expect(sent().at(-1)).toBe('PublishCommand');
    }
  );

  it('whose subscriptions cannot be read still gets the message', async () => {
    refuseRead = true;
    await create();
    expect(sent().at(-1)).toBe('PublishCommand');
  });

  it('is waited for although another subscriber cannot be read', async () => {
    states[FUNCTIONS[1]!] = { State: 'Pending' };
    const answer = lambdaSend.getMockImplementation()!;
    lambdaSend.mockImplementation(async (command) => {
      if (command.input.FunctionName === FUNCTIONS[0]) throw new Error('another account');
      return answer(command);
    });
    await create();
    expect(ready.mock.calls.map((call: unknown[]) => call[0])).toEqual([FUNCTIONS[1]]);
  });

  it('gets the message although another subscriber never becomes ready', async () => {
    states[FUNCTIONS[0]!] = { State: 'Pending' };
    ready.mockRejectedValue(new Error('it failed'));
    await create();
    expect(sent().at(-1)).toBe('PublishCommand');
  });

  it('gets a Delete without a read', async () => {
    await provider.delete('Thing', 'id', 'Custom::X', { ServiceToken: TOPIC });
    expect(sent()).toEqual(['PublishCommand']);
  });
});

describe('the last seconds of the wait', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  const waitFor = async (answersAtMs: number, timeoutMs: number) => {
    const provider = new CustomResourceProvider({ responseBucket: 'bucket' });
    vi.spyOn(provider, 'cleanupResponseObject').mockResolvedValue(undefined);
    const start = Date.now();
    s3Send.mockImplementation(() =>
      Date.now() - start >= answersAtMs
        ? Promise.resolve({ Body: { transformToString: () => Promise.resolve('{"Status":"SUCCESS"}') } })
        : Promise.reject(Object.assign(new Error('no key'), { name: 'NoSuchKey' }))
    );
    const outcome = provider.pollS3Response('key', 'Thing', 'Create', timeoutMs, true).then(
      (response) => response.Status,
      (error: Error) => error.message
    );
    await vi.advanceTimersByTimeAsync(timeoutMs * 2);
    return outcome;
  };

  it.each([
    [50_000, 60_000],
    [59_000, 60_000],
    [115_000, 120_000],
    [0, 1_000],
  ])('an answer after %i ms of %i ms is read', async (answersAtMs, timeoutMs) => {
    expect(await waitFor(answersAtMs, timeoutMs)).toBe('SUCCESS');
  });

  it('gives up at the limit, not a sleep later', async () => {
    expect(await waitFor(61_000, 60_000)).toContain('after 60 seconds');
  });
});
