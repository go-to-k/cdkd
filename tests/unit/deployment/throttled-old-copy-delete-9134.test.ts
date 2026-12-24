/** go-to-k/cdkd#9134: the delete of a replaced resource's old copy is sent again after a throttle. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';
import {
  deleteSupersededEntry,
  retryWhileInUse,
  supersededInUseRetry,
} from '../../../src/deployment/superseded-resources.js';
import { isDeleteStarted, markDeleteAccepted, markDeleteStarted } from '../../../src/provisioning/delete-started.js';
import { markWaitAbandoned } from '../../../src/provisioning/wait-abandoned.js';
import { replacedDeleteFailureVerdict } from '../../../src/deployment/rollback-executor/replaced-survivor.js';
import { isMarkedNotGone } from '../../../src/provisioning/not-gone.js';
import { markNonRetryable } from '../../../src/deployment/retryable-errors.js';
import {
  CloudControlOperationFailedError,
  CloudControlWaitAbandonedError,
} from '../../../src/provisioning/cloud-control/shared.js';
import { ProvisioningError } from '../../../src/utils/error-handler.js';
import type { ResourceProvider } from '../../../src/types/resource.js';

const TYPE = 'AWS::SageMaker::ModelPackage';
const failed = (message: string, code?: string): Error =>
  new CloudControlOperationFailedError(
    `DELETE failed for Old: ${message}`,
    TYPE,
    'Old',
    'old-id',
    code,
    'DELETE'
  );
const named = (name: string, message = 'slow down'): Error =>
  Object.assign(new Error(message), { name });
const wrapped = (cause: Error): Error =>
  new ProvisioningError(`Failed to delete Old: ${cause.message}`, TYPE, 'Old', 'old-id', cause);
const RELAYED = 'Rate exceeded (Service: SageMaker, Status Code: 400, Request ID: 1)';

const defaults = { ...supersededInUseRetry };
beforeEach(() => {
  supersededInUseRetry.delayMs = 0;
});
afterEach(() => {
  Object.assign(supersededInUseRetry, defaults);
});

const RETRIED: ReadonlyArray<readonly [string, () => Error]> = [
  ['a throttle in the status message', () => failed(RELAYED, 'GeneralServiceException')],
  ['a throttle in the status message, without a code', () => failed(RELAYED)],
  ['the handler code Throttling', () => failed('Slow down', 'Throttling')],
  ['a ThrottlingException of the call itself', () => wrapped(named('ThrottlingException'))],
  ['an HTTP 429', () => Object.assign(new Error('x'), { $metadata: { httpStatusCode: 429 } })],
  [
    'a throttled delete of a resource stripped before it',
    () => markDeleteStarted(wrapped(named('ThrottlingException'))),
  ],
  ['an in-use refusal', () => named('ResourceInUseException')],
];
const FINAL: ReadonlyArray<readonly [string, () => Error]> = [
  ['a denied delete', () => failed('User is not authorized to perform this', 'AccessDenied')],
  ['an invalid request', () => failed('Cannot delete a published version', 'InvalidRequest')],
  ['a server error', () => failed('Internal Failure', 'InternalFailure')],
  ['an HTTP 503', () => Object.assign(new Error('x'), { $metadata: { httpStatusCode: 503 } })],
  [
    'a throttled status poll, whose delete may be running',
    () =>
      new CloudControlWaitAbandonedError(
        'accepted, but cdkd stopped waiting (Rate exceeded)',
        TYPE,
        'Old',
        'token',
        'DELETE',
        'old-id',
        named('ThrottlingException')
      ),
  ],
  [
    'a wait a provider gave up on, throttled',
    () => markWaitAbandoned(wrapped(named('ThrottlingException'))),
  ],
  [
    'a denial that quotes the words of a throttle',
    () => named('AccessDenied', 'not allowed on alarm:Too Many Requests'),
  ],
  [
    'a throttled read after the delete was accepted',
    () => markDeleteAccepted(wrapped(named('TooManyRequestsException'))),
  ],
  [
    'the same, marked on the cause',
    () => wrapped(markDeleteAccepted(named('ThrottlingException', 'Rate exceeded'))),
  ],
  [
    'a denial a handler reports that quotes the words of a throttle',
    () => failed('not allowed on alarm:Too Many Requests', 'AccessDenied'),
  ],
  ['a throttle a provider marked final', () => markNonRetryable(failed(RELAYED, 'Throttling'))],
];

describe('retryWhileInUse', () => {
  it.each(RETRIED)('%s is sent again', async (_what, refusal) => {
    const send = vi.fn(async () => 'deleted').mockRejectedValueOnce(refusal());
    await expect(retryWhileInUse(send, () => false)).resolves.toBe('deleted');
    expect(send).toHaveBeenCalledTimes(2);
  });

  it.each(FINAL)('%s is final', async (_what, refusal) => {
    const send = vi.fn(async () => 'deleted').mockRejectedValue(refusal());
    await expect(retryWhileInUse(send, () => false)).rejects.toThrow();
    expect(send).toHaveBeenCalledTimes(1);
  });

  it('keeps the mark of an attempt that had started the delete', async () => {
    const send = vi
      .fn(async () => 'deleted')
      .mockRejectedValueOnce(markDeleteStarted(named('ResourceInUseException')))
      .mockRejectedValue(failed('no', 'AccessDenied'));
    const error = await retryWhileInUse(send, () => false).catch((e: unknown) => e);
    expect((error as Error).message).toContain('no');
    expect(isDeleteStarted(error)).toBe(true);
  });

  it('a throttle after an attempt that had started the delete is still sent again', async () => {
    const send = vi
      .fn(async () => 'deleted')
      .mockRejectedValueOnce(markDeleteStarted(named('ResourceInUseException')))
      .mockRejectedValueOnce(failed(RELAYED));
    await expect(retryWhileInUse(send, () => false)).resolves.toBe('deleted');
    expect(send).toHaveBeenCalledTimes(3);
  });

  it('a denial after a throttle, which may have started the delete, does not read as kept', async () => {
    const denied = (): Error => named('AccessDeniedException');
    const send = vi
      .fn(async () => 'deleted')
      .mockRejectedValueOnce(failed('Slow down', 'Throttling'))
      .mockRejectedValue(denied());
    const error = await retryWhileInUse(send, () => false).catch((e: unknown) => e);
    expect(replacedDeleteFailureVerdict(denied())).toBe('kept');
    expect(replacedDeleteFailureVerdict(error)).toBe('unconfirmed');
  });

  it.each([
    ['is still ours', 'ours', 2],
    ['cannot be compared', { incomparable: 'x' }, 2],
    ['is gone', 'gone', 1],
    ['is another generation', { notOurs: 'recreated' }, 1],
  ] as const)('a re-send first asks whether the name %s', async (_what, judged, sends) => {
    const send = vi.fn(async () => 'deleted').mockRejectedValueOnce(failed(RELAYED));
    const judge = vi.fn(async () => judged as never);
    const done = retryWhileInUse(send, () => false, judge).then(
      () => 2,
      (error: unknown) => (isMarkedNotGone(error) ? 1 : 0)
    );
    expect(await done).toBe(sends);
    expect(send).toHaveBeenCalledTimes(sends);
    expect(judge).toHaveBeenCalledTimes(1);
  });

  it('an interrupt during that check ends the re-sends', async () => {
    const send = vi.fn(async () => 'deleted').mockRejectedValueOnce(failed(RELAYED));
    let stopped = false;
    const judge = async () => {
      stopped = true;
      return 'ours' as const;
    };
    await expect(retryWhileInUse(send, () => stopped, judge)).rejects.toThrow('Rate exceeded');
    expect(send).toHaveBeenCalledTimes(1);
  });

  it('a throttle that lasts spends the same budget, and an interrupt ends it', async () => {
    const always = vi.fn(async () => {
      throw failed(RELAYED);
    });
    await expect(retryWhileInUse(always, () => false)).rejects.toThrow('Rate exceeded');
    expect(always).toHaveBeenCalledTimes(defaults.attempts);
    always.mockClear();
    await expect(retryWhileInUse(always, () => true)).rejects.toThrow('Rate exceeded');
    expect(always).toHaveBeenCalledTimes(1);
  });
});

describe('deleteSupersededEntry', () => {
  const run = async (options: { once?: boolean; removeProtection?: boolean }) => {
    const del = vi.fn(async () => undefined).mockRejectedValueOnce(wrapped(failed(RELAYED)));
    const outcome = await deleteSupersededEntry(
      {
        logicalId: 'Old',
        supersededAt: 1,
        state: {
          physicalId: 'old-id',
          resourceType: TYPE,
          properties: {},
          attributes: {},
          dependencies: [],
        },
      },
      {
        provider: { delete: del } as unknown as ResourceProvider,
        region: 'us-east-1',
        maskSecrets: (text) => text,
        secretCorpora: [],
        withDeadline: (_context, send) => send(),
        stop: () => false,
        ...options,
      }
    );
    return { kind: outcome.kind, sends: del.mock.calls.length };
  };

  it('does not send again to a name another generation took during the wait', async () => {
    const del = vi.fn(async () => undefined).mockRejectedValue(wrapped(failed(RELAYED)));
    const reads = ['us-east-1|1|2020-01-01', 'us-east-1|1|2026-01-01'];
    const outcome = await deleteSupersededEntry(
      {
        logicalId: 'Old',
        supersededAt: 1,
        identity: 'us-east-1|1|2020-01-01',
        state: {
          physicalId: 'old-id',
          resourceType: 'AWS::S3::Bucket',
          properties: {},
          attributes: {},
          dependencies: [],
        },
      },
      {
        provider: { delete: del } as unknown as ResourceProvider,
        region: 'us-east-1',
        maskSecrets: (text) => text,
        secretCorpora: [],
        withDeadline: (_context, send) => send(),
        stop: () => false,
        holderProvider: () => ({
          replacedSurvivorIdentity: async () =>
            ({ kind: 'owned', identity: reads.shift() ?? 'us-east-1|1|2026-01-01' }) as never,
        }),
      }
    );
    expect(outcome.kind).toBe('failed');
    expect(del).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['the cleanup of a deploy, and a destroy', {}, { kind: 'deleted', sends: 2 }],
    ['a destroy with --remove-protection', { removeProtection: true }, { kind: 'deleted', sends: 2 }],
    ['the pass before the cleanup, which sends it again', { once: true }, { kind: 'failed', sends: 1 }],
  ] as const)('%s', async (_what, options, expected) => {
    expect(await run(options)).toEqual(expected);
  });
});
