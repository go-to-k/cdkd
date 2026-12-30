import { describe, it, expect } from 'vite-plus/test';
import {
  carriesResponseUploadRefusal,
  RESPONSE_UPLOAD_EXPIRED_SIGNATURES,
  RESPONSE_UPLOAD_REFUSAL_HINT,
  RESPONSE_UPLOAD_REFUSAL_SIGNATURES,
  RESPONSE_UPLOAD_TIMEOUT_POINTER,
} from '../../../src/provisioning/providers/custom-resource/response-upload-refusal.js';
import {
  isExplicitDenyError,
  isIamPropagationError,
  isNameCollisionError,
  isResourcePolicyPrincipalError,
  isRetryableTransientError,
} from '../../../src/deployment/retryable-errors.js';
import { isNotFoundMessage } from '../../../src/provisioning/cloud-control-provider.js';
import {
  CR_TRANSIENT_AUTHZ_LOG_SIGNALS,
  CR_TRANSIENT_AUTHZ_SIGNALS,
} from '../../../src/provisioning/providers/custom-resource/retry-policy.js';

// go-to-k/cdkd#8065. Each line below is what the handler printed or threw
// when its PUT to an EXPIRED pre-signed S3 URL came back 403 AccessDenied
// (measured 2026-12-12 by running the aws-cdk-lib 2.278.0 handler code
// itself against the URL; the Python and inline cfn-response lines by
// running their exact statements). Lambda prefixes a Node `console.log` line
// with `timestamp\trequestId\tLEVEL\t`; a Python `print` is bare.
const MEASURED: ReadonlyArray<{ name: string; text: string }> = [
  {
    name: 'nodejs-entrypoint FunctionError payload',
    text: '{"errorType":"Error","errorMessage":"Unsuccessful HTTP response: 403","trace":["Error: Unsuccessful HTTP response: 403","    at ClientRequest.<anonymous> (/var/task/index.js:1:1)"]}',
  },
  {
    name: 'nodejs-entrypoint log tail (runtime Invoke Error line)',
    text: '2026-12-12T00:00:00.000Z\tabc\tERROR\tInvoke Error \t{"errorType":"Error","errorMessage":"Unsuccessful HTTP response: 403"}',
  },
  {
    name: 'DnsValidatedCertificate FunctionError payload',
    text: '{"errorType":"Error","errorMessage":"Server returned error 403: Forbidden"}',
  },
  {
    name: 'S3 notifications handler print',
    text: 'send(..) failed executing request.urlopen(..): HTTP Error 403: Forbidden',
  },
  {
    name: 'BucketDeployment logger.exception',
    text: '[ERROR]\t2026-12-12T00:00:00.000Z\tabc\t| unable to send response: HTTP%20Error%20403%3A%20Forbidden',
  },
  {
    name: 'inline cfn-response (Node) console.log',
    text: 'START RequestId: abc\n2026-12-12T00:00:00.000Z\tabc\tINFO\tStatus code: 403\nEND RequestId: abc',
  },
  { name: 'inline cfnresponse (Python) print', text: 'Response body:\n{}\nStatus code: 403\n' },
  {
    name: 'inline cfn-response under LogFormat JSON',
    text: '{"timestamp":"2026-12-12T00:00:00.000Z","level":"INFO","requestId":"abc","message":"Status code: 403"}',
  },
];

// go-to-k/cdkd#9785: S3 answers 400 ExpiredToken, not 403, once the credentials that signed the URL
// expired. The handlers render the status through the same statements.
const EXPIRED = MEASURED.map(({ name, text }) => ({
  name,
  text: text.replaceAll('403', '400').replaceAll('Forbidden', 'Bad Request'),
}));

describe('carriesResponseUploadRefusal (go-to-k/cdkd#8065)', () => {
  it.each(EXPIRED)('recognizes the same line for expired credentials: $name', ({ text }) => {
    expect(carriesResponseUploadRefusal(text, true)).toBe(true);
    // The URL still works, so the 400 is about another request of the handler.
    expect(carriesResponseUploadRefusal(text)).toBe(false);
  });

  it.each(MEASURED)('recognizes the measured 403: $name', ({ text }) => {
    expect(carriesResponseUploadRefusal(text)).toBe(true);
  });

  it('every signature is reached by a measured line', () => {
    for (const sig of RESPONSE_UPLOAD_REFUSAL_SIGNATURES) {
      expect(MEASURED.some((m) => m.text.includes(sig.text)), sig.text).toBe(true);
    }
    for (const sig of RESPONSE_UPLOAD_EXPIRED_SIGNATURES) {
      expect(EXPIRED.some((m) => m.text.includes(sig.text)), sig.text).toBe(true);
    }
  });

  it.each([
    ['no output', undefined],
    ['empty', ''],
    ['another status', '{"errorMessage":"Unsuccessful HTTP response: 404"}'],
    ['a successful inline cfn-response', 'Status code: 200'],
    ['notifications success line', 'Status code: OK'],
    ['403 inside other text', 'calling the API returned Status code: 403 from upstream'],
    ['a 4030 status', 'Status code: 4030'],
    ['a JSON line quoting it in another field', '{"message":"ok","detail":"Status code: 403"}'],
    ['a JSON line with other message text', '{"message":"upstream Status code: 403"}'],
    ['an unrelated urllib 403', 'HTTP Error 403: Forbidden while downloading the asset'],
  ])('does not match %s', (_name, text) => {
    expect(carriesResponseUploadRefusal(text)).toBe(false);
  });
});

describe('the appended text stays out of every substring classifier', () => {
  // The hint and the pointer are appended to THROWN messages, which the
  // retry, IAM-propagation, name-collision and already-deleted classifiers
  // read by substring. A match would re-run, re-time or drop a resource.
  const ALREADY_DELETED_NEEDLES = [
    'does not exist',
    'was not found',
    'not found',
    'No policy found',
    'NoSuchEntity',
    'NotFoundException',
    'ResourceNotFoundException',
  ];
  it.each([
    ['hint', RESPONSE_UPLOAD_REFUSAL_HINT],
    ['timeout pointer', RESPONSE_UPLOAD_TIMEOUT_POINTER],
  ])('%s', (_name, text) => {
    expect(isRetryableTransientError(new Error(text), text)).toBe(false);
    expect(isIamPropagationError(text)).toBe(false);
    expect(isExplicitDenyError(text)).toBe(false);
    expect(isResourcePolicyPrincipalError(text)).toBe(false);
    expect(isNameCollisionError(text)).toBe(false);
    expect(isNotFoundMessage(text)).toBe(false);
    for (const needle of ALREADY_DELETED_NEEDLES) expect(text).not.toContain(needle);
    const lower = text.toLowerCase();
    for (const signal of [...CR_TRANSIENT_AUTHZ_SIGNALS, ...CR_TRANSIENT_AUTHZ_LOG_SIGNALS]) {
      expect(lower).not.toContain(signal);
    }
    // Appending it to a message must not make that message read as a refusal.
    expect(carriesResponseUploadRefusal(text)).toBe(false);
  });
});
