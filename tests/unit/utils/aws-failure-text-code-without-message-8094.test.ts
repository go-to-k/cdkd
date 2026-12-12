/**
 * go-to-k/cdkd#8094: a failure AWS reports with a machine code and NO message
 * printed `Unknown error` (Cloud Control's FAILED event) or cdkd's fallback
 * (`describeAwsStatusReason`), dropping the code.
 *
 * The fix puts the code in the message through ONE formatter,
 * `failureCodeWithoutMessage`. The message is also what cdkd's retry and
 * name-collision classifiers read by substring, so the second half of this
 * file walks every Cloud Control handler code through every message-text
 * classifier and asserts the verdict is the one the old text got.
 */
import { describe, it, expect } from 'vite-plus/test';
import { HandlerErrorCode } from '@aws-sdk/client-cloudcontrol';
import {
  describeAwsStatusReason,
  failureCodeWithoutMessage,
} from '../../../src/utils/aws-failure-text.js';
import {
  DEPENDENT_RELEASE_ERROR_MESSAGE_PATTERNS,
  IAM_PROPAGATION_ERROR_MESSAGE_PATTERNS,
  NAME_COOLDOWN_ERROR_MESSAGE_PATTERNS,
  RESOURCE_POLICY_PRINCIPAL_PATTERNS,
  RETRYABLE_ERROR_MESSAGE_PATTERNS,
  isAmbiguousOutcomeError,
  isExplicitDenyError,
  isIamPropagationError,
  isNameCollisionError,
  isNameCooldownError,
  isRecreateRetryableError,
  isResourcePolicyPrincipalError,
  isRetryableTransientError,
  isThrottlingError,
  isTransientServerError,
  isUpdateUnsupportedError,
} from '../../../src/deployment/retryable-errors.js';
import {
  parseEmptyMemberRefusals,
  parseEmptyValueRefusal,
  parseModelValidationRefusal,
  parseServiceEmptyValueRefusals,
} from '../../../src/provisioning/cc-model-validation-empty-key-retry.js';
import { handlerAuthFailureHint } from '../../../src/provisioning/cloud-control/caller-identity.js';
import {
  isNotFoundMessage,
  isTransientPollFailure,
} from '../../../src/provisioning/cloud-control/poll-failure.js';
import { progressEventFailureText } from '../../../src/provisioning/cloud-control/wait.js';

describe('failureCodeWithoutMessage (go-to-k/cdkd#8094)', () => {
  it('names the code and who returned no message', () => {
    expect(
      failureCodeWithoutMessage('InternalFailure', 'the Cloud Control handler', 'ErrorCode')
    ).toBe('ErrorCode:InternalFailure (the Cloud Control handler returned no message).');
    expect(failureCodeWithoutMessage(' Code ', 'AWS')).toBe('code:Code (AWS returned no message).');
  });
});

describe('describeAwsStatusReason with a code and no message (go-to-k/cdkd#8094)', () => {
  it.each([{ code: 'X', message: '' }, { code: 'X' }])(
    'prints the code instead of the fallback (%o)',
    (reason) => {
      const text = describeAwsStatusReason(reason, 'no state-change reason reported');
      expect(text).toEqual({
        summary: 'code:X (AWS returned no message).',
        detail: 'code:X (AWS returned no message).',
        // Nothing is withheld, so no caller stamps `markRedactedCause`.
        redacted: false,
      });
    }
  );

  it.each([{ code: '', message: '' }, { code: '  ' }, {}, { code: 'Bad\nCode' }, { code: 'A B' }])(
    'keeps the fallback when there is no printable code either (%o)',
    (reason) => {
      expect(describeAwsStatusReason(reason, 'fb')).toEqual({
        summary: 'fb',
        detail: 'fb',
        redacted: false,
      });
    }
  );
});

describe('progressEventFailureText (go-to-k/cdkd#8094)', () => {
  it('keeps the handler StatusMessage when there is one', () => {
    expect(
      progressEventFailureText({ StatusMessage: 'Property validation failure', ErrorCode: 'InvalidRequest' })
    ).toBe('Property validation failure');
  });

  it.each(['', '   ', undefined])('names the ErrorCode when StatusMessage is %o', (msg) => {
    expect(progressEventFailureText({ StatusMessage: msg, ErrorCode: 'InternalFailure' })).toBe(
      'ErrorCode:InternalFailure (the Cloud Control handler returned no message).'
    );
  });

  it('says neither arrived when there is no code either', () => {
    expect(progressEventFailureText({})).toBe(
      'the Cloud Control handler returned no message and no error code'
    );
  });

  it('drops a code that sanitizing would change (it lands in a persisted message)', () => {
    expect(progressEventFailureText({ ErrorCode: 'Bad\nCode' as HandlerErrorCode })).toBe(
      'the Cloud Control handler returned no message and no error code'
    );
  });
});

/**
 * The substrings the already-deleted classifiers read off a DELETE failure
 * (`deploy-engine/delete.ts`, `destroy-runner/delete-resource.ts`,
 * `update-in-place/replace-fallback.ts`, `markNotGoneOnNeedle`). Literals, so
 * a drift in this wording is caught rather than followed.
 */
const ALREADY_DELETED_NEEDLES = [
  'does not exist',
  'was not found',
  'not found',
  'No policy found',
  'NoSuchEntity',
  'NotFound',
  'NotFoundException',
  'ResourceNotFoundException',
];

/**
 * Codes whose own NAME is a classifier needle: the code IS AWS's reason, so
 * the text now says what `Unknown error` hid, and only these fields may move.
 *
 * - Not-found names (`NotFound`, `KMSKeyNotFound`, `*.NotFound`,
 *   `PrincipalNotFound`, `NoSuchKey`)
 *   may move the two not-found verdicts. The decision that drops state is
 *   typed and unchanged: Cloud Control's DELETE absorbs `ErrorCode: NotFound`
 *   by code (`isCcDeleteGoneError`) before any message is read, its other
 *   delete failures are `markNotGoneOnNeedle`d, `deploy-engine/delete.ts` and
 *   the destroy runner need `NotFoundException` / `not found`, and the
 *   remnant cleanup's `isNotFoundMessage` reads the DELETE's error, never a
 *   create's. The VPC endpoint printed `(LastError InvalidSubnetID.NotFound)`
 *   before #8094.
 * - `DependencyViolation` may move the transient-retry verdict, as AWS's own
 *   `DependencyViolation` message always did. No `describeAwsStatusReason`
 *   caller reads a status reason that carries it (it is an EC2 API error, not
 *   a reported state), and the EC2 sites that could (VPC endpoint, NAT) print
 *   the code unchanged and throw `markNonRetryable`.
 */
const NAME_IS_A_NEEDLE: Record<string, readonly string[]> = {
  NotFound: ['isNotFoundMessage', 'alreadyDeletedNeedles'],
  KMSKeyNotFound: ['isNotFoundMessage', 'alreadyDeletedNeedles'],
  'InvalidSubnetID.NotFound': ['isNotFoundMessage', 'alreadyDeletedNeedles'],
  PrincipalNotFound: ['isNotFoundMessage', 'alreadyDeletedNeedles'],
  NoSuchKey: ['isNotFoundMessage'],
  DependencyViolation: ['retryablePatterns', 'isRetryableTransientError'],
};

/**
 * Every message-text verdict cdkd takes on a failure, for a plain `Error`
 * carrying `message` (no typed field, so ONLY the text decides).
 */
function verdicts(message: string): Record<string, unknown> {
  const error = new Error(message);
  const any = (patterns: readonly (string | RegExp)[]): string[] =>
    patterns
      .filter((p) => (typeof p === 'string' ? message.includes(p) : p.test(message)))
      .map(String);
  return {
    retryablePatterns: any(RETRYABLE_ERROR_MESSAGE_PATTERNS),
    iamPatterns: any(IAM_PROPAGATION_ERROR_MESSAGE_PATTERNS),
    cooldownPatterns: any(NAME_COOLDOWN_ERROR_MESSAGE_PATTERNS),
    principalPatterns: any(RESOURCE_POLICY_PRINCIPAL_PATTERNS),
    dependentRelease: any(DEPENDENT_RELEASE_ERROR_MESSAGE_PATTERNS),
    isNotFoundMessage: isNotFoundMessage(message),
    alreadyDeletedNeedles: any(ALREADY_DELETED_NEEDLES),
    isRetryableTransientError: isRetryableTransientError(error, message),
    isIamPropagationError: isIamPropagationError(message),
    isNameCollisionError: isNameCollisionError(message),
    isNameCooldownError: isNameCooldownError(message),
    isRecreateRetryableError: isRecreateRetryableError(message, error),
    isResourcePolicyPrincipalError: isResourcePolicyPrincipalError(message),
    isExplicitDenyError: isExplicitDenyError(message),
    isAmbiguousOutcomeError: isAmbiguousOutcomeError(error),
    isThrottlingError: isThrottlingError(error),
    isTransientServerError: isTransientServerError(error),
    isTransientPollFailure: isTransientPollFailure(error),
    isUpdateUnsupportedError: isUpdateUnsupportedError(error, 'Res'),
    handlerAuthFailureHint: handlerAuthFailureHint(message),
    parseModelValidationRefusal: parseModelValidationRefusal(error),
    parseEmptyValueRefusal: parseEmptyValueRefusal(error),
    parseServiceEmptyValueRefusals: parseServiceEmptyValueRefusals(error),
    parseEmptyMemberRefusals: parseEmptyMemberRefusals(error),
  };
}

describe('the code-only wording moves no message-text classifier (go-to-k/cdkd#8094)', () => {
  // Every Cloud Control handler code, plus service-side code shapes the
  // `describeAwsStatusReason` readers pass (NAT FailureCode, VPC endpoint
  // LastError, Firehose Type, EMR StateChangeReason) that carry a needle-like
  // token: an exception suffix, a dotted not-found, a throttle, a denial.
  const codes: string[] = [
    ...Object.values(HandlerErrorCode),
    'ResourceAlreadyExistsException',
    'EntityAlreadyExists',
    'InvalidSubnetID.NotFound',
    'KMSKeyNotFound',
    'NoSuchKey',
    'DependencyViolation',
    'PrincipalNotFound',
    'DUPLICATE_REQUEST',
    'NAMESPACE_NOT_FOUND',
    'ThrottlingException',
    'RequestLimitExceeded',
    'AccessDeniedException',
    'ENI_ACCESS_DENIED',
    'InsufficientFreeAddressesInSubnet',
    'VALIDATION_ERROR',
    'InternalError',
  ];
  const heads = ['CREATE failed for Res: ', 'UPDATE failed for Res: ', 'DELETE failed for Res: '];

  it('walks every Cloud Control handler code (floor)', () => {
    // A literal, never read from the enum: an SDK that dropped codes would
    // otherwise shrink the walk silently.
    expect(Object.values(HandlerErrorCode).length).toBeGreaterThanOrEqual(16);
  });

  it.each(codes.flatMap((code) => heads.map((head) => ({ code, head }))))(
    '$code after $head: same verdicts as the old `Unknown error` text',
    ({ code, head }) => {
      const before = verdicts(`${head}Unknown error`);
      const cc = verdicts(
        `${head}${progressEventFailureText({ ErrorCode: code as HandlerErrorCode })}`
      );
      const aws = verdicts(`${head}${describeAwsStatusReason({ code }, 'Unknown error').summary}`);
      const moves = NAME_IS_A_NEEDLE[code] ?? [];
      for (const after of [cc, aws]) {
        for (const field of moves) {
          // The move happens, so the exemption is live, then is set aside.
          expect(after[field], `${code} ${field}`).not.toEqual(before[field]);
          after[field] = before[field];
        }
      }
      expect(cc).toEqual(before);
      expect(aws).toEqual(before);
    }
  );

  it('the no-code wording matches the old text too', () => {
    for (const head of heads) {
      expect(verdicts(`${head}${progressEventFailureText({})}`)).toEqual(
        verdicts(`${head}Unknown error`)
      );
    }
  });
});
