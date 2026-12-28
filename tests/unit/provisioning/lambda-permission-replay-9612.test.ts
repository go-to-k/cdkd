/**
 * go-to-k/cdkd#9612 with the real Lambda client over a fake transport: the SDK itself sends
 * AddPermission again after a lost answer, so the refusal cdkd reads can hide a live statement.
 */
import { Readable } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';
import { LambdaClient } from '@aws-sdk/client-lambda';

const transport = vi.hoisted(() => ({ handle: vi.fn() }));
const options = {
  region: 'us-east-1',
  credentials: { accessKeyId: 'AKIDEXAMPLE', secretAccessKey: 'secret' },
  requestHandler: transport as never,
};

vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({ lambda: new LambdaClient(options) }),
}));
vi.mock('../../../src/utils/ambient-client-defaults.js', () => ({
  ambientClientDefaults: () => options,
}));

import { LambdaPermissionProvider } from '../../../src/provisioning/providers/lambda-permission-provider.js';
import { disarmInterruptWatchForTests } from '../../../src/provisioning/interrupt-watch.js';
import { withDeferredReadinessScope } from '../../../src/provisioning/deferred-readiness.js';
import {
  isRefusedBeforeApplying,
  priorAttemptLookup,
  withPriorAttempts,
} from '../../../src/deployment/prior-attempt-scope.js';
import {
  hasReplayMayCollide,
  isNameCollisionErrorFrom,
} from '../../../src/deployment/retryable-errors/name-collision.js';

const TYPE = 'AWS::Lambda::Permission';
const reset = Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' });
const refusal = (message: string) => ({ status: 409, message });
const CONCURRENT = refusal(
  'The function could not be updated due to a concurrent update operation.'
);
const EXISTS = refusal('The statement id (A) provided already exists. Please provide a new one.');

const ERROR_TYPE: Record<number, string> = {
  400: 'InvalidParameterValueException',
  409: 'ResourceConflictException',
  500: 'ServiceException',
};

let adds: number;
/** One per AddPermission request; the last one repeats. */
let answers: Array<Error | typeof EXISTS>;
let onAdd: () => void;

const props = { FunctionName: 'fn', Action: 'lambda:InvokeFunction', Principal: 'events' };
const failure = async (op: () => Promise<unknown>): Promise<unknown> => {
  try {
    await op();
  } catch (error) {
    return error;
  }
  throw new Error('expected a failure');
};

beforeEach(() => {
  adds = 0;
  stopped = undefined;
  onAdd = () => undefined;
  transport.handle.mockReset();
  transport.handle.mockImplementation(async (request: { method: string }) => {
    const reply = (statusCode: number, headers: object, body: string) => ({
      response: {
        statusCode,
        headers: { 'content-type': 'application/json', ...headers },
        body: Readable.from([Buffer.from(body)]),
      },
    });
    if (request.method === 'DELETE') return reply(204, {}, '');
    const next = answers[Math.min(adds++, answers.length - 1)]!;
    onAdd();
    if (next instanceof Error) throw next;
    return reply(
      next.status,
      { 'x-amzn-errortype': ERROR_TYPE[next.status]! },
      JSON.stringify({ Type: 'User', message: next.message })
    );
  });
});
afterEach(() => disarmInterruptWatchForTests());

let stopped: 'sibling-failure' | undefined;
/** One attempt of the engine's create; the attempts of one create share `lookup`. */
const createIn = (lookup: ReturnType<typeof priorAttemptLookup>) =>
  withPriorAttempts(lookup, () =>
    withDeferredReadinessScope(
      {
        logicalId: 'A',
        resourceType: TYPE,
        deferred: new Map(),
        awaitUpstreamReadiness: async () => undefined,
        awaitUpstreamReadinessRaw: async () => undefined,
        awaitDeferredResource: () => undefined,
        stoppedBy: () => stopped,
      },
      () => new LambdaPermissionProvider().create('A', TYPE, props)
    )
  );

// The engine's retry hides the never-sent mark after such an attempt too, so an engine test cannot
// show whether the provider got it right.
it.each([
  ['no clear answer', { status: 500, message: 'internal' }, false],
  ['a definite refusal', { status: 400, message: 'invalid' }, true],
])('a retry stopped before its send, after %s: never sent is read only from proof', async (_what, first, unsent) => {
  answers = [first];
  const lookup = priorAttemptLookup('A', async () => []);
  await failure(() => createIn(lookup));
  stopped = 'sibling-failure';
  const error = await failure(() => createIn(lookup));
  expect(adds).toBe(1);
  expect(isRefusedBeforeApplying(error, 'A')).toBe(unsent);
}, 20_000);

describe('a policy change the SDK sent twice, then refused as concurrent (#9612)', () => {
  it('may have been applied, so a stop does not report it as never sent', async () => {
    answers = [reset, CONCURRENT];
    onAdd = () => {
      if (adds === 2) stopped = 'sibling-failure';
    };
    const lookup = priorAttemptLookup('A', async () => []);
    const error = await failure(() => createIn(lookup));
    expect(adds).toBe(2);
    expect(isRefusedBeforeApplying(error, 'A')).toBe(false);
  }, 20_000);

  it.each(['create', 'update'])(
    'an "already exists" after it can be its own statement (%s)',
    async (how) => {
      answers = [reset, CONCURRENT, EXISTS];
      const provider = new LambdaPermissionProvider();
      const error = await failure(() =>
        how === 'create'
          ? provider.create('A', TYPE, props)
          : provider.update('A', 'OldA', TYPE, props, { ...props, Principal: 'sns' })
      );
      expect(adds).toBe(3);
      expect(String(error)).toContain('already exists');
      expect(hasReplayMayCollide(error)).toBe(true);
      expect(isNameCollisionErrorFrom(error, 'A')).toBe(false);
    },
    20_000
  );

  it('an "already exists" with no lost answer before it stays another owner\'s', async () => {
    answers = [CONCURRENT, EXISTS];
    const provider = new LambdaPermissionProvider();
    const error = await failure(() => provider.create('A', TYPE, props));
    expect(adds).toBe(2);
    expect(hasReplayMayCollide(error)).toBe(false);
  }, 20_000);
});
