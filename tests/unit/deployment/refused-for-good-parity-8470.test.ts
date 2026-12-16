/**
 * go-to-k/cdkd#8470 split `refusedForGood`'s chain walk out to share it with
 * `refusedAsInvalidRequest`. The #7747 verdict must not move: this walks an
 * enumerated input space against a transcription of the implementation
 * before the split (origin/main at the #8472 merge) and fails on any
 * difference, with a floor per verdict class.
 */
import { describe, it, expect } from 'vite-plus/test';
import { refusedForGood } from '../../../src/deployment/rollback-executor/replay-completed-settle.js';
import {
  isAmbiguousOutcomeError,
  isThrottlingError,
  isTransientServerError,
} from '../../../src/deployment/retryable-errors.js';
import { isAmbiguousSocketError } from '../../../src/deployment/retryable-errors/transient.js';
import { RETRYABLE_ERROR_MESSAGE_PATTERNS } from '../../../src/deployment/retryable-errors/patterns.js';
import { DEPENDENT_RELEASE_ERROR_MESSAGE_PATTERNS } from '../../../src/deployment/retryable-errors/dependent-release.js';
import { namesMovableToken } from '../../../src/deployment/rollback-executor/revision-readers.js';

// --- transcription of the pre-split implementation ---
const STILL_RETRYABLE_TEXT = RETRYABLE_ERROR_MESSAGE_PATTERNS.filter((p) => p !== 'does not exist');
const NOT_FOUND_NAME =
  /^(ResourceNotFound|NoSuch|NotFound)|NotFound(Exception)?$|DoesNotExist(Exception)?$|NonExistent/;
const INVALID_NAME = /^(InvalidParameter|InvalidRequest|ValidationException)/;
const AUTH_ERROR =
  /Token|UnrecognizedClient|AccessDenied|SignatureDoesNotMatch|AuthFailure|Credentials|NotAuthorized|Unauthorized/i;
function before(error: unknown, lostIds: readonly string[] = []): boolean {
  const links: object[] = [];
  for (let link: unknown = error; link !== null && typeof link === 'object' && links.length < 8; ) {
    if (links.includes(link)) break;
    links.push(link);
    link = (link as { cause?: unknown }).cause;
  }
  if (links.length === 0) return false;
  const textOf = (link: object, ...keys: string[]): string => {
    for (const key of keys) {
      const value = (link as Record<string, unknown>)[key];
      if (typeof value === 'string') return value;
    }
    return '';
  };
  const nameOf = (link: object): string => textOf(link, 'name', 'Code');
  const ccCodeOf = (link: object): string => {
    const code = (link as { ccErrorCode?: unknown }).ccErrorCode;
    return typeof code === 'string' ? code : '';
  };
  const messageOf = (link: object): string => textOf(link, 'message', 'Message');
  for (const link of links) {
    if (AUTH_ERROR.test(nameOf(link)) || AUTH_ERROR.test(ccCodeOf(link))) return false;
    const message = messageOf(link);
    if (
      isThrottlingError(link) ||
      isTransientServerError(link) ||
      isAmbiguousOutcomeError(link) ||
      isAmbiguousSocketError(link) ||
      STILL_RETRYABLE_TEXT.some((p) => message.includes(p)) ||
      DEPENDENT_RELEASE_ERROR_MESSAGE_PATTERNS.some((p) => p.test(message))
    ) {
      return false;
    }
  }
  if (links.some((l) => ccCodeOf(l) === 'NotFound' || NOT_FOUND_NAME.test(nameOf(l)))) return true;
  const text = links.map(messageOf).join('\n');
  return (
    links.some((l) => ccCodeOf(l) === 'InvalidRequest' || INVALID_NAME.test(nameOf(l))) &&
    lostIds.some((id) => namesMovableToken(text, id))
  );
}
// --- end of transcription ---

const NAMES = [
  undefined,
  'Error',
  'ProvisioningError',
  'InvalidRequestException',
  'InvalidParameterValue',
  'ValidationException',
  'ResourceNotFoundException',
  'NoSuchEntity',
  'ThrottlingException',
  'AccessDeniedException',
  'ExpiredTokenException',
  'InternalFailure',
];
const CC_CODES = [undefined, 'InvalidRequest', 'NotFound', 'Throttling', 'AccessDenied', 'InternalFailure', 'GeneralServiceException'];
const MESSAGES = [
  undefined,
  'Drop column is not supported in Amazon Keyspaces yet',
  'the referenced resource x-lost-0000000001 was not found',
  'Rate exceeded',
  'The role defined for the function cannot be assumed by Lambda.',
  'resource does not exist',
  'socket hang up',
];
const STATUS = [undefined, 400, 500];
const LOST = [[], ['x-lost-0000000001'], ['y-other-000000001']];

function link(name: string | undefined, code: string | undefined, message: string | undefined, status?: number): object {
  const e: Record<string, unknown> = message === undefined ? {} : { message };
  if (name !== undefined) e['name'] = name;
  if (code !== undefined) e['ccErrorCode'] = code;
  if (status !== undefined) e['$metadata'] = { httpStatusCode: status };
  return e;
}

describe('refusedForGood after the #8470 split', () => {
  it('matches the pre-split implementation over the enumerated space', () => {
    // A floor per verdict class: the NotFound arm, the invalid-plus-lost-id arm, false.
    const counts = { notFound: 0, invalidLost: 0, false: 0 };
    const diffs: string[] = [];
    const check = (error: unknown, lost: readonly string[], label: string): void => {
      const want = before(error, lost);
      const got = refusedForGood(error, lost);
      if (!want) counts.false++;
      else if (before(error, [])) counts.notFound++;
      else counts.invalidLost++;
      if (want !== got) diffs.push(`${label} lost=${lost.join(',')}: before=${want} after=${got}`);
    };
    for (const name of NAMES)
      for (const code of CC_CODES)
        for (const message of MESSAGES)
          for (const status of STATUS)
            for (const lost of LOST) {
              const single = link(name, code, message, status);
              check(single, lost, `${name}/${code}/${message}/${status}`);
              // As an SDK provider throws it: a wrapper with AWS's error as `cause`.
              check({ name: 'ProvisioningError', message: 'Failed to update R', cause: single }, lost, `wrapped ${name}/${code}`);
              // The `Code` / `Message` spelling some SDK errors carry.
              const capital: Record<string, unknown> = { ...(code !== undefined && { ccErrorCode: code }) };
              if (name !== undefined) capital['Code'] = name;
              if (message !== undefined) capital['Message'] = message;
              check(capital, lost, `capital ${name}/${code}/${message}`);
            }
    const cyclic: Record<string, unknown> = { name: 'InvalidRequestException', message: 'x-lost-0000000001' };
    cyclic['cause'] = cyclic;
    check(cyclic, ['x-lost-0000000001'], 'cyclic');
    for (const v of [null, undefined, 'InvalidRequest', 42]) check(v, ['x-lost-0000000001'], String(v));
    expect(diffs).toEqual([]);
    expect(counts.notFound).toBeGreaterThan(50);
    expect(counts.invalidLost).toBeGreaterThan(20);
    expect(counts.false).toBeGreaterThan(500);
  });
});
