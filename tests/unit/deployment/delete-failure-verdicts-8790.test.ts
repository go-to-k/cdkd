/**
 * go-to-k/cdkd#8790, row 18: every delete path reads a FAILED delete through
 * one of two verdicts, never its own copy.
 *
 *   - "already gone" (`isAlreadyDeletedFailure`): the deploy's DELETE of a
 *     removed resource and `cdkd destroy` drop the record on it; Cloud
 *     Control's poll marks every failure carrying one of its needles that is
 *     not its own not-found (`markNotGoneOnNeedle`).
 *   - "re-send it" (`isRetryableDeleteFailure`): `cdkd destroy`'s loop, the
 *     rollback replay and the protection flip's prediction of that loop
 *     (`isTerminalDeleteFailure`). The deferred delete of a replaced old copy
 *     re-sends only an in-use refusal or a throttle, by design (#5111, #9134).
 */
import { spawnSync } from 'node:child_process';
import { describe, expect, it } from 'vite-plus/test';
import {
  isAlreadyDeletedFailure,
  mayReadAsAlreadyDeleted,
} from '../../../src/deployment/already-deleted.js';
import { CdkdError } from '../../../src/utils/error-handler.js';
import {
  isRetryableDeleteFailure,
  markNonRetryable,
} from '../../../src/deployment/retryable-errors.js';
import {
  retryWhileInUse,
  supersededInUseRetry,
} from '../../../src/deployment/superseded-resources.js';
import {
  ALREADY_DELETED_NEEDLES,
  messageReadsAsAlreadyDeleted,
  REPLACEMENT_FALLBACK_NEEDLES,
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
    expect(isAlreadyDeletedFailure(FAILURES[4]![1](), 'Function not found: f', [])).toBe(true);
    const refusal = FAILURES[7]![1]();
    expect(isAlreadyDeletedFailure(refusal, refusal.message, [])).toBe(false);
    expect(isAlreadyDeletedFailure(new Error('x'), 'Rate exceeded', [])).toBe(false);
  });

  it("never reads the resource's own name as the needle (go-to-k/cdkd#8947)", () => {
    const verdict = (message: string, ...names: string[]): boolean =>
      isAlreadyDeletedFailure(new Error(message), message, names);
    expect(verdict('Failed to delete ANotFoundExceptionB: denied', 'ANotFoundExceptionB')).toBe(false);
    // The physical id embeds the logical one: the longer name goes first.
    expect(verdict('NotFoundException-x-NoSuchEntity: denied', 'NotFoundException', 'NotFoundException-x-NoSuchEntity')).toBe(false);
    expect(verdict('Function not found: ANotFoundExceptionB', 'ANotFoundExceptionB')).toBe(true);
    // A name that spells no needle leaves the text alone.
    expect(verdict('Table not found', 'found')).toBe(true);
  });

  it('keeps the needles every reader acted on before they were shared', () => {
    // Pinned apart from the module: the deploy's DELETE and destroy matched
    // these, and a needle added here reads more failures as gone.
    expect([...ALREADY_DELETED_NEEDLES].sort()).toEqual(
      ['No policy found', 'NoSuchEntity', 'NotFoundException', 'does not exist', 'not found'].sort()
    );
    // The update-failure fallback CREATES beside the old resource on "gone",
    // so it never gains `NoSuchEntity` / `No policy found`.
    expect([...REPLACEMENT_FALLBACK_NEEDLES].sort()).toEqual(
      ['NotFound', 'does not exist', 'not found'].sort()
    );
  });

  it("marks every failure the gone readers would act on when the CC poll says it is not the resource's", () => {
    for (const needles of [ALREADY_DELETED_NEEDLES, REPLACEMENT_FALLBACK_NEEDLES]) {
      for (const needle of needles) {
        const marked = markNotGoneOnNeedle(new Error(`the parent ${needle} here`));
        expect(isMarkedNotGone(marked), needle).toBe(true);
        expect(messageReadsAsAlreadyDeleted(`the parent ${needle} here`, needles)).toBe(true);
      }
    }
  });

  it(
    'no engine or CLI file spells a needle of its own',
    () => {
      // Providers keep their own not-found reads (a different decision: a
      // service's idempotency); every engine and CLI reader goes through the
      // shared needles.
      const grep = spawnSync(
        'git',
        [
          'grep',
          '--untracked',
          '-nE',
          "includes\\('(not found|does not exist|No policy found|NoSuchEntity|NotFoundException)'\\)",
          '--',
          'src/deployment',
          'src/cli',
        ],
        { encoding: 'utf8', timeout: CONTENDED_CASE_TIMEOUT_MS }
      );
      // git grep exits 1 for no match, 0 for a match, >1 on an error.
      expect(grep.status, grep.stderr).toBe(1);
      expect(grep.stdout).toBe('');
    },
    CONTENDED_CASE_TIMEOUT_MS
  );

  it('never reads a final-snapshot failure as gone, whatever it quotes', () => {
    const error = new CdkdError(
      'Failed while waiting for final snapshot snap-1: InvalidSnapshot.NotFound not found',
      'FINAL_SNAPSHOT_FAILED'
    );
    expect(isAlreadyDeletedFailure(error, error.message, [])).toBe(false);
    expect(mayReadAsAlreadyDeleted(error)).toBe(false);
  });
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
    'the deferred delete of a replaced old copy re-sends on %s only when it is an in-use refusal or a throttle',
    async (label, make) => {
      // Deliberately narrower than every other path (#5111): after a server
      // error the delete may be running, and a later deploy retries the kept
      // copy. A throttle refused it, as an in-use refusal does (#9134).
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
        expect(calls === 2).toBe(['throttle', '429 text', 'in use'].includes(label));
      } finally {
        Object.assign(supersededInUseRetry, saved);
      }
    }
  );
});
