/**
 * go-to-k/cdkd#9027: a Cloud Control create whose answer was lost may have landed. A later attempt
 * of the same operation sends the same ClientToken, so AWS returns the first create instead of
 * making a second resource. The fake AWS keeps tokens as measured on 2026-12-24: a refused request
 * leaves none, an accepted one is returned again.
 */
import { beforeEach, describe, expect, it, vi } from 'vite-plus/test';

const mocks = vi.hoisted(() => ({ send: vi.fn() }));

vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({
    cloudControl: { send: mocks.send, config: { region: () => Promise.resolve('us-east-1') } },
    cloudFormation: { send: vi.fn(async () => ({})) },
  }),
}));

import { CloudControlProvider } from '../../../src/provisioning/cloud-control-provider.js';
import { hasUnansweredCreate, withCreateTokens } from '../../../src/deployment/create-token-scope.js';
import { createWithRollbackRetry } from '../../../src/deployment/rollback-executor/replay-retry.js';

type Answer = 'ok' | 'read-only' | 'lost' | 'throttled' | 'refused' | 'lost-then-throttled' | 'handler-failed';

const TYPE = 'AWS::SNS::Topic';
let made: string[];
let tokens: string[];
let answers: Answer[];

const failure = (name: string, status: number) =>
  Object.assign(new Error(name), { name, $metadata: { httpStatusCode: status } });

beforeEach(() => {
  made = [];
  tokens = [];
  const kept = new Map<string, string>();
  const failed = new Set<string>();
  mocks.send.mockReset();
  mocks.send.mockImplementation(async (command: { constructor: { name: string }; input: any }) => {
    if (command.constructor.name === 'CreateResourceCommand') {
      const token = command.input.ClientToken as string;
      tokens.push(token);
      const answer = answers.shift() ?? 'ok';
      if (answer === 'throttled') throw failure('ThrottlingException', 400);
      if (answer === 'refused') throw failure('ValidationException', 400);
      if (answer === 'read-only') {
        throw Object.assign(
          new Error('Invalid desired state: readOnlyProperties [/properties/Compliance] cannot be specified'),
          { name: 'ValidationException' }
        );
      }
      if (!kept.has(token)) {
        const id = `store-${kept.size + 1}`;
        kept.set(token, id);
        if (answer === 'handler-failed') failed.add(id);
        else made.push(id);
      }
      if (answer === 'lost') throw failure('GatewayTimeout', 504);
      // The SDK reports only the last of its own attempts.
      if (answer === 'lost-then-throttled') throw failure('ThrottlingException', 400);
      return { ProgressEvent: { RequestToken: kept.get(token) } };
    }
    if (command.constructor.name === 'GetResourceRequestStatusCommand') {
      const id = command.input.RequestToken as string;
      return {
        ProgressEvent: failed.has(id)
          ? { OperationStatus: 'FAILED', ErrorCode: 'InvalidRequest', StatusMessage: 'no' }
          : { OperationStatus: 'SUCCESS', Identifier: id },
      };
    }
    return {};
  });
});

/** The attempts of one operation, as the deploy engine runs them. */
async function attempts(bags: Array<Record<string, unknown>>, type = TYPE) {
  return withCreateTokens('A', async () => {
    const results: Array<string | undefined> = [];
    for (const bag of bags) {
      results.push(
        await new CloudControlProvider().create('A', type, bag).then(
          (created) => created.physicalId,
          () => undefined
        )
      );
    }
    return results;
  });
}

describe('a create sent again after its answer was lost (#9027)', () => {
  it.each(['lost', 'lost-then-throttled'] as const)(
    '%s: the second attempt gets the first resource',
    async (answer) => {
      answers = [answer];
      expect(await attempts([{}, {}])).toEqual([undefined, 'store-1']);
      expect(made).toEqual(['store-1']);
    }
  );

  it('keeps the token over several unanswered attempts', async () => {
    answers = ['lost', 'throttled', 'lost'];
    expect((await attempts([{}, {}, {}, {}])).at(-1)).toBe('store-1');
    expect(new Set(tokens).size).toBe(1);
    expect(made).toEqual(['store-1']);
  });

  it.each(['throttled', 'refused'] as const)('%s: the next attempt creates', async (answer) => {
    answers = [answer];
    expect(await attempts([{}, {}])).toEqual([undefined, 'store-1']);
  });

  it('a create whose handler failed is asked for anew, not answered with that failure', async () => {
    answers = ['handler-failed'];
    expect(await attempts([{}, {}])).toEqual([undefined, 'store-2']);
    expect(new Set(tokens).size).toBe(2);
  });

  it('another desired state gets its own token, which AWS would refuse otherwise', async () => {
    answers = ['lost'];
    await attempts([{ DisplayName: 'a' }, { DisplayName: 'b' }]);
    expect(new Set(tokens).size).toBe(2);
  });

  it('a lost second send without the read-only values (#9059) is found again as well', async () => {
    const rule = { ConfigRuleName: 'r', Compliance: { Type: 'declared' } };
    answers = ['read-only', 'lost', 'read-only', 'ok'];
    expect(await attempts([rule, rule], 'AWS::Config::ConfigRule')).toEqual([undefined, 'store-1']);
    expect(made).toEqual(['store-1']);
    expect(tokens).toHaveLength(4);
    expect(tokens[3]).toBe(tokens[1]);
    expect(tokens[1]).not.toBe(tokens[0]);
  });

  it('two operations never share a token', async () => {
    answers = ['lost'];
    await attempts([{}]);
    await attempts([{}]);
    expect(new Set(tokens).size).toBe(2);
  });

  it('a rollback re-creating the resource keeps the token over its retries as well', async () => {
    vi.useFakeTimers();
    try {
      answers = ['lost', 'lost-then-throttled'];
      const provider = new CloudControlProvider();
      const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
      const created = createWithRollbackRetry(
        provider,
        () => provider.create('A', TYPE, {}),
        'A',
        logger as never,
        undefined,
        (text) => text,
        { isRetryable: () => true, interruptedMessage: 'stopped', resourceType: TYPE }
      );
      await vi.advanceTimersByTimeAsync(10 * 60_000);
      expect((await created).physicalId).toBe('store-1');
      expect(made).toEqual(['store-1']);
      expect(tokens.length).toBeGreaterThan(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('an unanswered create may have landed until AWS answers', async () => {
    await withCreateTokens('A', async () => {
      const send = () => new CloudControlProvider().create('A', TYPE, {}).catch(() => undefined);
      answers = ['lost-then-throttled'];
      expect(hasUnansweredCreate('A')).toBe(false);
      await send();
      expect(hasUnansweredCreate('A')).toBe(true);
      expect(hasUnansweredCreate('B')).toBe(false);
      await send();
      expect(hasUnansweredCreate('A')).toBe(false);
    });
  });

  it('a create outside an operation still sends a token of its own', async () => {
    answers = [];
    await new CloudControlProvider().create('A', TYPE, {});
    expect(tokens[0]).toMatch(/^[0-9a-f-]{36}$/);
  });
});
