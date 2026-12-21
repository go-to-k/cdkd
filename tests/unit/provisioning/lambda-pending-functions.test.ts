/**
 * go-to-k/cdkd#7376: the wait `awaitPendingLambdaFunctionsReferencedBy` runs —
 * dropped once Active, best effort on a failed wait, Ctrl-C propagated.
 */
import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';

const waiter = vi.hoisted(() => ({ impl: async (): Promise<void> => undefined }));
const interrupted = vi.hoisted(() => ({ value: false }));
const deadline = vi.hoisted(() => ({ expired: false }));
const warns = vi.hoisted(() => [] as string[]);

vi.mock('../../../src/deployment/resource-deadline.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../src/deployment/resource-deadline.js')>()),
  enclosingDeadlineExpired: () => deadline.expired,
}));

vi.mock('../../../src/utils/logger.js', () => {
  const fns = {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn((m: string) => warns.push(m)),
    error: vi.fn(),
    child: () => fns,
  };
  return { getLogger: () => fns };
});

vi.mock('../../../src/provisioning/providers/custom-resource/lambda-waiter.js', () => ({
  waitForLambdaFunctionActive: vi.fn((...args: unknown[]) => (waiter.impl as never as (...a: unknown[]) => Promise<void>)(...args)),
}));

vi.mock('../../../src/provisioning/interrupt-watch.js', () => ({
  startInterruptWatch: (what: string) => ({
    isInterrupted: () => interrupted.value,
    onInterrupted: () => new Error(`interrupted: ${what}`),
    dispose: () => undefined,
  }),
}));

import {
  awaitPendingLambdaFunctionsReferencedBy,
  notePendingLambdaFunction,
  pendingLambdaFunctionsReferencedBy,
  resetPendingLambdaFunctionsForTest,
} from '../../../src/provisioning/lambda-pending-functions.js';
import { waitForLambdaFunctionActive } from '../../../src/provisioning/providers/custom-resource/lambda-waiter.js';

const NAME = 'vpc-fn';
const ARN = `arn:aws:lambda:us-east-1:123456789012:function:${NAME}`;
const CLIENT = { marker: 'creating-client' };
const VERSION = 'AWS::Lambda::Version';

describe('awaitPendingLambdaFunctionsReferencedBy', () => {
  beforeEach(() => {
    interrupted.value = false;
    deadline.expired = false;
    warns.length = 0;
    waiter.impl = async () => undefined;
    resetPendingLambdaFunctionsForTest();
    notePendingLambdaFunction(CLIENT as never, 'Fn', NAME, ARN);
  });

  it('waits with the client that created the function, on its ARN', async () => {
    await awaitPendingLambdaFunctionsReferencedBy('V', VERSION, { FunctionName: NAME });
    expect(waitForLambdaFunctionActive).toHaveBeenCalledTimes(1);
    expect(vi.mocked(waitForLambdaFunctionActive).mock.calls[0]![0]).toBe(CLIENT);
    expect(vi.mocked(waitForLambdaFunctionActive).mock.calls[0]![1]).toBe(ARN);
  });

  it('a function seen Active is dropped: the next consumer makes no call', async () => {
    await awaitPendingLambdaFunctionsReferencedBy('V', VERSION, { FunctionName: NAME });
    expect(pendingLambdaFunctionsReferencedBy(VERSION, { FunctionName: NAME })).toStrictEqual([]);
    await awaitPendingLambdaFunctionsReferencedBy('V2', VERSION, { FunctionName: NAME });
    expect(waitForLambdaFunctionActive).toHaveBeenCalledTimes(1);
  });

  it('a failed wait proceeds (AWS decides) and is not repeated', async () => {
    waiter.impl = async () => {
      throw new Error('did not reach the Active state');
    };
    await expect(
      awaitPendingLambdaFunctionsReferencedBy('V', VERSION, { FunctionName: NAME })
    ).resolves.toBeUndefined();
    expect(pendingLambdaFunctionsReferencedBy(VERSION, { FunctionName: NAME })).toStrictEqual([]);
  });

  it('Ctrl-C during the wait throws and keeps the function for the next consumer', async () => {
    waiter.impl = async () => {
      interrupted.value = true;
      throw new Error('aborted');
    };
    await expect(
      awaitPendingLambdaFunctionsReferencedBy('V', VERSION, { FunctionName: NAME })
    ).rejects.toThrow(/interrupted/);
    expect(pendingLambdaFunctionsReferencedBy(VERSION, { FunctionName: NAME })).toStrictEqual([ARN]);
  });

  it('a failed wait warns naming the logical id, never the ARN or the name', async () => {
    waiter.impl = async () => {
      throw Object.assign(new Error(`Lambda function ${ARN} did not reach the Active state`), {
        name: 'TimeoutError',
      });
    };
    await awaitPendingLambdaFunctionsReferencedBy('V', VERSION, { FunctionName: NAME });
    expect(warns).toHaveLength(1);
    expect(warns[0]).toContain('Lambda function Fn did not report Active (TimeoutError)');
    expect(warns[0]).not.toContain(NAME);
  });

  it('a resource deadline that expired during the wait refuses the call', async () => {
    waiter.impl = async () => {
      deadline.expired = true;
    };
    await expect(
      awaitPendingLambdaFunctionsReferencedBy('V', VERSION, { FunctionName: NAME })
    ).rejects.toThrow(/V: its resource deadline expired .* the call was not sent/);
  });

  it('no match: no wait and no deadline refusal', async () => {
    deadline.expired = true;
    await expect(
      awaitPendingLambdaFunctionsReferencedBy('V', VERSION, { FunctionName: 'other' })
    ).resolves.toBeUndefined();
    expect(waitForLambdaFunctionActive).not.toHaveBeenCalled();
  });

  it('a create that returned no ARN records nothing', () => {
    resetPendingLambdaFunctionsForTest();
    notePendingLambdaFunction(CLIENT as never, 'Fn', NAME, undefined);
    expect(pendingLambdaFunctionsReferencedBy(VERSION, { FunctionName: NAME })).toStrictEqual([]);
  });
});
