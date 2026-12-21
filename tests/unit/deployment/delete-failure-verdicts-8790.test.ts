/**
 * go-to-k/cdkd#8790, row 18: every delete path reads a FAILED delete through
 * one of two verdicts, never its own copy.
 *
 *   - "already gone" (`isAlreadyDeletedFailure`): the deploy's DELETE of a
 *     removed resource and `cdkd destroy` drop the record on it; Cloud
 *     Control's poll marks every failure carrying one of its needles that is
 *     not its own not-found (`markNotGoneOnNeedle`).
 *   - "re-send it" (`isRetryableDeleteFailure`): `cdkd destroy`'s loop, the
 *     rollback replay, the deferred delete of a replaced old copy and the
 *     protection flip's prediction of that loop (`isTerminalDeleteFailure`).
 */
import { execFileSync } from 'node:child_process';
import { describe, expect, it } from 'vite-plus/test';
import { isAlreadyDeletedFailure } from '../../../src/deployment/already-deleted.js';
import {
  isRetryableDeleteFailure,
  markNonRetryable,
} from '../../../src/deployment/retryable-errors.js';
import {
  isInUseRefusal,
  retryWhileInUse,
  supersededInUseRetry,
} from '../../../src/deployment/superseded-resources.js';
import {
  ALREADY_DELETED_NEEDLES,
  messageReadsAsAlreadyDeleted,
} from '../../../src/provisioning/already-deleted-message.js';
import { markNotGoneOnNeedle } from '../../../src/provisioning/cloud-control/poll-failure.js';
import { isMarkedNotGone } from '../../../src/provisioning/not-gone.js';
import { isTerminalDeleteFailure } from '../../../src/provisioning/providers/deletion-protection-compensation/flip-record.js';
import { CONTENDED_CASE_TIMEOUT_MS } from '../../contended-case-timeout.js';

function awsError(name: string, message: string, status?: number): Error {
  const error = new Error(message);
  error.name = name;
  // Shaped as the SDK throws it, so the classification text carries the name.
  Object.assign(error, { $fault: 'client', $metadata: { httpStatusCode: status ?? 400 } });
  return error;
}

const FAILURES: ReadonlyArray<readonly [string, () => Error]> = [
  ['throttle', () => awsError('ThrottlingException', 'Rate exceeded', 400)],
  ['429 text', () => new Error('Too Many Requests')],
  ['5xx', () => awsError('InternalFailure', 'internal error', 500)],
  [
    'in use',
    () => awsError('DependencyViolation', 'Subnet subnet-1 has dependencies and cannot be deleted.'),
  ],
  ['not found', () => awsError('ResourceNotFoundException', 'Function not found: f')],
  ['no such entity', () => awsError('NoSuchEntity', 'The role with name r cannot be found.')],
  ['access denied', () => awsError('AccessDeniedException', 'not allowed')],
  [
    'refusal naming a needle',
    () => markNonRetryable(new Error('refusing NotFoundException-named resource')) as Error,
  ],
];

describe('one "already gone" verdict for every delete path (go-to-k/cdkd#8790)', () => {
  it('reads the needles, and never a typed cdkd failure', () => {
    expect(isAlreadyDeletedFailure(FAILURES[4]![1](), 'Function not found: f')).toBe(true);
    const refusal = FAILURES[7]![1]();
    expect(isAlreadyDeletedFailure(refusal, refusal.message)).toBe(false);
    expect(isAlreadyDeletedFailure(new Error('x'), 'Rate exceeded')).toBe(false);
  });

  it("marks every failure the gone readers would act on when the CC poll says it is not the resource's", () => {
    for (const needle of ALREADY_DELETED_NEEDLES) {
      const marked = markNotGoneOnNeedle(new Error(`the parent ${needle} here`));
      expect(isMarkedNotGone(marked), needle).toBe(true);
      expect(messageReadsAsAlreadyDeleted(`the parent ${needle} here`)).toBe(true);
    }
  });

  it(
    'no source file but the shared module spells the needle list',
    () => {
      // `'No policy found'` occurs in no AWS error a second decision reads:
      // a hit outside the shared module is another copy of the list.
      const hits = execFileSync('git', ['grep', '--untracked', '-l', "'No policy found'", '--', 'src/'], {
        encoding: 'utf8',
        timeout: CONTENDED_CASE_TIMEOUT_MS,
      })
        .split('\n')
        .filter(Boolean);
      expect(hits).toEqual(['src/provisioning/already-deleted-message.ts']);
    },
    CONTENDED_CASE_TIMEOUT_MS
  );
});

describe('one "re-send it" verdict for every delete retry (go-to-k/cdkd#8790)', () => {
  it.each(FAILURES)('the protection flip predicts the loop on %s', (_label, make) => {
    const error = make();
    expect(isTerminalDeleteFailure(error)).toBe(!isRetryableDeleteFailure(error));
  });

  it('retries throttles, 5xx and in-use failures, and nothing a cdkd refusal or a not-found says', () => {
    const verdicts = Object.fromEntries(
      FAILURES.map(([label, make]) => [label, isRetryableDeleteFailure(make())])
    );
    expect(verdicts).toEqual({
      throttle: true,
      '429 text': true,
      '5xx': true,
      'in use': true,
      'not found': false,
      'no such entity': false,
      'access denied': false,
      'refusal naming a needle': false,
    });
  });

  it.each(FAILURES)(
    'the deferred delete of a replaced old copy re-sends on %s whenever the other paths do',
    async (_label, make) => {
      const saved = { ...supersededInUseRetry };
      supersededInUseRetry.attempts = 2;
      supersededInUseRetry.delayMs = 0;
      try {
        let calls = 0;
        await retryWhileInUse(
          () => {
            calls++;
            if (calls === 1) throw make();
            return Promise.resolve('deleted');
          },
          () => false
        ).catch(() => undefined);
        expect(calls === 2).toBe(isRetryableDeleteFailure(make()) || isInUseRefusal(make()));
      } finally {
        Object.assign(supersededInUseRetry, saved);
      }
    }
  );
});
