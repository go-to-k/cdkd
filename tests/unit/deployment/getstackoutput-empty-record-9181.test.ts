import { beforeEach, describe, expect, it, vi } from 'vite-plus/test';
import { recordHoldsNothing } from '../../../src/state/record-holds-nothing.js';
import type { S3StateBackend } from '../../../src/state/s3-state-backend.js';
import type { StackState } from '../../../src/types/state.js';

const send = vi.hoisted(() => vi.fn());
vi.mock('@aws-sdk/client-cloudformation', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@aws-sdk/client-cloudformation')>();
  return { ...actual, CloudFormationClient: vi.fn(() => ({ send, destroy: vi.fn() })) };
});

import {
  IntrinsicFunctionResolver,
  type ResolverContext,
} from '../../../src/deployment/intrinsic-function-resolver.js';
import { isMarkedNonRetryable } from '../../../src/deployment/retryable-errors.js';

const EMPTY = { version: 19, stackName: 'Shared', region: 'us-east-1', resources: {}, outputs: {} };
const TODAY =
  'Fn::GetStackOutput: output Msg not found in stack Shared (us-east-1). Available outputs: (none)';

/** Every member that makes a record hold something, or unreadable. */
const RECORDS: [string, Record<string, unknown>, boolean][] = [
  ['nothing', {}, true],
  ['empty lists', { orphans: [], supersededResources: [], pendingMovesOut: [], skippedOutputs: {} }, true],
  ['a resource', { resources: { Q: { physicalId: 'q' } } }, false],
  ['an orphan', { orphans: [{}] }, false],
  ['a superseded copy', { supersededResources: [{}] }, false],
  ['a pending move', { pendingMovesOut: [{}] }, false],
  ['a skipped output', { skippedOutputs: { Msg: 'reason' } }, false],
  ['another output', { outputs: { Other: 'v' } }, false],
  ['a resource list', { resources: [] }, false],
];

const GET_OUTPUT = { 'Fn::GetStackOutput': { StackName: 'Shared', OutputName: 'Msg' } };

const resolve = (
  record: Record<string, unknown>,
  cfnFallback = true,
  value: unknown = GET_OUTPUT
): Promise<unknown> =>
  new IntrinsicFunctionResolver('us-east-1', { cfnFallback }).resolve(
    value,
    {
      template: { Resources: {} },
      resources: {},
      stackName: 'App',
      stateBackend: {
        getState: vi.fn(async () => ({ state: { ...EMPTY, ...record }, etag: 'e' })),
        listStacks: vi.fn(async () => [{ stackName: 'Shared', region: 'us-east-1' }]),
      } as unknown as S3StateBackend,
    } as ResolverContext
  );

beforeEach(() => {
  send.mockReset();
  send.mockResolvedValue({ Stacks: [{ Outputs: [{ OutputKey: 'Msg', OutputValue: 'cfn' }] }] });
});

describe('Fn::GetStackOutput of a producer whose record holds nothing', () => {
  it.each(RECORDS)('a record with %s', async (_name, over, empty) => {
    expect(recordHoldsNothing({ ...EMPTY, ...over } as unknown as StackState)).toBe(empty);
    const got = await resolve(over).catch((error: Error) => error.message);
    if (empty) {
      expect(got).toBe('cfn');
    } else {
      expect(got).toContain('output Msg not found in stack Shared (us-east-1)');
      expect(send).not.toHaveBeenCalled();
    }
  });

  it('Fn::ImportValue reads past the same record', async () => {
    send.mockResolvedValue({ Exports: [{ Name: 'shared', Value: 'cfn' }] });
    expect(await resolve({}, true, { 'Fn::ImportValue': 'shared' })).toBe('cfn');
  });

  it('refuses a malformed outputs bag without asking CloudFormation', async () => {
    await expect(resolve({ outputs: 'abc' })).rejects.toThrow("no readable 'outputs' map");
    expect(send).not.toHaveBeenCalled();
  });

  it('keeps the not-found error when CloudFormation has no such stack', async () => {
    send.mockRejectedValue(
      Object.assign(new Error('Stack with id Shared does not exist'), { name: 'ValidationError' })
    );
    await expect(resolve({})).rejects.toThrow(TODAY);
  });

  it('leaves the error retryable after a failed lookup only', async () => {
    send.mockRejectedValue(Object.assign(new Error('Rate exceeded'), { name: 'Throttling' }));
    const failed = await resolve({}).catch((error: unknown) => error);
    expect((failed as Error).message).toBe(TODAY);
    expect(isMarkedNonRetryable(failed)).toBe(false);
    const off = await resolve({}, false).catch((error: unknown) => error);
    expect((off as Error).message).toBe(TODAY);
    expect(isMarkedNonRetryable(off)).toBe(true);
    expect(send).toHaveBeenCalledTimes(1);
  });
});
