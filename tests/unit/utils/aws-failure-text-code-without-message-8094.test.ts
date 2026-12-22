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

/** Literals on purpose, so a drift in this wording is caught rather than followed. */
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

const NAME_IS_A_NEEDLE: Record<string, readonly string[]> = {
  NotFound: ['isNotFoundMessage', 'alreadyDeletedNeedles'],
  KMSKeyNotFound: ['isNotFoundMessage', 'alreadyDeletedNeedles'],
  'InvalidSubnetID.NotFound': ['isNotFoundMessage', 'alreadyDeletedNeedles'],
  PrincipalNotFound: ['isNotFoundMessage', 'alreadyDeletedNeedles'],
  NoSuchKey: ['isNotFoundMessage'],
  DependencyViolation: ['retryablePatterns', 'isRetryableTransientError'],
};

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
    // A literal, not read from the enum, so an SDK that drops codes cannot silently shrink the
    // walk.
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
