import { describe, it, expect } from 'vite-plus/test';
import {
  describeAwsFailure,
  describeAwsStatusReason,
  safeStringify,
  VERBOSE_POINTER,
} from '../../../src/utils/aws-failure-text.js';
import { CdkdError, ProvisioningError } from '../../../src/utils/error-handler.js';

const ACCOUNT = '123456789012';
const ROLE = 'cdkd-deploy-role';
const SESSION = 'cdkd-session-8f21';
const ARN = `arn:aws:sts::${ACCOUNT}:assumed-role/${ROLE}/${SESSION}`;
const AWS_TEXT =
  `User: ${ARN} is not authorized to perform: s3:GetBucketLocation on resource: ` +
  `"arn:aws:s3:::my-bucket" because no identity-based policy allows it`;

function awsShaped(marker: '$metadata' | '$fault', name = 'AccessDenied'): Error {
  const e = new Error(AWS_TEXT);
  const value = marker === '$metadata' ? { httpStatusCode: 403 } : 'client';
  return Object.assign(e, { name, [marker]: value });
}

function expectWithheld(summary: string): void {
  expect(summary).not.toContain(ARN);
  expect(summary).not.toContain(ACCOUNT);
  expect(summary).not.toContain(ROLE);
  expect(summary).not.toContain(SESSION);
  expect(summary).not.toContain('assumed-role');
  expect(summary).not.toContain('is not authorized to perform');
}

describe('describeAwsFailure: which failures are AWS-authored (issue #2302)', () => {
  it.each(['$metadata', '$fault'] as const)(
    'redacts a failure whose ONLY service signal is %s',
    (marker) => {
      const failure = describeAwsFailure(awsShaped(marker));

      expect(failure.redacted).toBe(true);
      expect(failure.summary).toContain('AccessDenied');
      expect(failure.summary).toContain('--verbose');
      expectWithheld(failure.summary);
      expect(failure.detail).toBe(AWS_TEXT);
    }
  );

  it('does NOT treat a $metadata without a status code as AWS-authored (issue #3297)', () => {
    // Keep the retry-stamp shape, not `{}`: smithy retry middleware adds `$metadata` even to
    // socket errors.
    const e = Object.assign(new Error('connect ECONNREFUSED 10.0.0.1:443'), {
      name: 'Error',
      code: 'ECONNREFUSED',
      $metadata: { attempts: 3, totalRetryDelay: 58 },
    });

    const failure = describeAwsFailure(e);

    expect(failure.redacted).toBe(false);
    expect(failure.summary).toBe('connect ECONNREFUSED 10.0.0.1:443');
    expect(failure.detail).toBe('connect ECONNREFUSED 10.0.0.1:443');
  });

  it('redacts a CredentialsProviderError, which carries neither service signal', () => {
    const e = Object.assign(
      new Error("Command failed: /bin/sh -c 'vault read'\nvault: token hvs.SECRET rejected"),
      { name: 'CredentialsProviderError' }
    );

    const failure = describeAwsFailure(e);

    expect(failure.redacted).toBe(true);
    expect(failure.summary).toContain('CredentialsProviderError');
    expect(failure.summary).not.toContain('hvs.SECRET');
    expect(failure.summary).not.toContain('/bin/sh');
    expect(failure.detail).toContain('hvs.SECRET');
  });

  it('does NOT redact the *ProviderError siblings, whose text is the remedy', () => {
    for (const [name, message] of [
      ['TokenProviderError', "Token is expired. To refresh this SSO session run 'aws sso login'."],
      ['ProviderError', 'Could not load credentials from any providers'],
      [
        'InstanceMetadataV1FallbackError',
        'AWS EC2 Metadata v1 fallback has been blocked by AWS SDK configuration',
      ],
    ] as const) {
      const failure = describeAwsFailure(Object.assign(new Error(message), { name }));

      expect(failure.redacted, `${name} must not be reduced`).toBe(false);
      expect(failure.summary).toBe(message);
    }
  });

  it('falls back to `Error` when the SDK nulled the name out', () => {
    const e = Object.assign(new Error(AWS_TEXT), { name: '', $metadata: { httpStatusCode: 500 } });

    const failure = describeAwsFailure(e);

    expect(failure.summary).toBe("Error. Re-run with --verbose for AWS's own message.");
    expectWithheld(failure.summary);
  });

  it('prints the ACTUAL class, so the summary cannot be a literal', () => {
    const failure = describeAwsFailure(awsShaped('$metadata', 'ThrottlingException'));
    expect(failure.summary).toContain('ThrottlingException');
    expect(failure.summary).not.toContain('AccessDenied');
  });
});

describe('describeAwsFailure: what must pass through UNTOUCHED (issue #2302)', () => {
  it('passes a cdkd-authored PLAIN Error through verbatim', () => {
    const text =
      'bucket my-bucket is not empty. Matching CloudFormation, cdkd does not delete a ' +
      'non-empty bucket unless it opted into automatic emptying.';

    const failure = describeAwsFailure(new Error(text));

    expect(failure.redacted).toBe(false);
    expect(failure.summary).toBe(text);
    expect(failure.detail).toBe(text);
    expect(failure.summary).not.toContain('--verbose');
  });

  it('passes a CdkdError and a ProvisioningError through verbatim', () => {
    const refusal = new CdkdError('Refusing to adopt it.', 'ASSET_STORAGE_FOREIGN_REGION_BUCKET');
    const provisioning = new ProvisioningError(
      'Refusing to delete S3 bucket b: the bucket lives in ap-northeast-1.',
      'AWS::S3::Bucket',
      'MyBucket'
    );

    for (const e of [refusal, provisioning]) {
      const failure = describeAwsFailure(e);
      expect(failure.redacted).toBe(false);
      expect(failure.summary).toBe(e.message);
    }
  });

  it('withholds a NON-Error throw entirely, and still routes it to detail', () => {
    const failure = describeAwsFailure(`denied for ${ARN}`);

    expect(failure.redacted).toBe(true);
    expect(failure.summary).toBe(
      "a non-Error value of type string. Re-run with --verbose for AWS's own message."
    );
    expect(failure.summary).not.toContain(ARN);
    expect(failure.detail).toBe(`denied for ${ARN}`);
  });
});

describe('the property cdkd prose matchers depend on (go-to-k/cdkd#3348)', () => {
  it('keeps the needle in .detail and loses it from .summary', () => {
    // The error name must contain none of the matcher's needles while the message does, or the
    // `.summary` substitution goes undetected.
    const noSuchBucket = Object.assign(new Error('The specified bucket does not exist'), {
      name: 'NoSuchBucket',
      $fault: 'client',
    });

    const described = describeAwsFailure(noSuchBucket);

    expect(described.redacted, 'the fixture must be AWS-AUTHORED, or the two halves agree').toBe(
      true
    );
    expect(described.detail).toContain('does not exist');
    expect(described.summary).not.toContain('does not exist');
    for (const needle of [
      'does not exist',
      'not found',
      'No policy found',
      'NoSuchEntity',
      'NotFoundException',
    ]) {
      expect(described.summary, `\`.summary\` must not carry ${needle}`).not.toContain(needle);
    }
  });
});

describe('safeStringify: the guarded 1:1 replacement for a bare String(x)', () => {
  it('names a truthy name that converts to an empty string Error in the summary', () => {
    const error = Object.assign(new Error('Access denied'), { $fault: 'client' });
    Object.defineProperty(error, 'name', { value: [] });
    expect(describeAwsFailure(error).summary).toBe(`Error. ${VERBOSE_POINTER}`);
  });

  it('describeAwsFailure does not throw for an AWS-authored failure whose name cannot be converted', () => {
    const error = Object.assign(new Error('Access denied'), { $fault: 'client' });
    Object.defineProperty(error, 'name', { value: Object.create(null) });
    const failure = describeAwsFailure(error);
    expect(failure.redacted).toBe(true);
    expect(failure.summary).toBe(`a value that could not be converted to text. ${VERBOSE_POINTER}`);
    expect(failure.detail).toBe('Access denied');
  });

  it('keeps the wire code that `.detail` drops, which is the whole reason for the split', () => {
    const awsFailure = awsShaped('$metadata');

    expect(safeStringify(awsFailure)).toBe(`AccessDenied: ${AWS_TEXT}`);
    expect(describeAwsFailure(awsFailure).detail).toBe(AWS_TEXT);
    expect(describeAwsFailure(awsFailure).detail).not.toContain('AccessDenied');
  });

  it('agrees with String() for every value String() can convert', () => {
    for (const value of [
      new Error('boom'),
      Object.assign(new Error('boom'), { name: 'ThrottlingException' }),
      new Error(''),
      'a bare string',
      42,
      0,
      null,
      undefined,
      true,
      { toString: () => 'a custom toString' },
      ['a', 'b'],
      Symbol('s'),
    ]) {
      expect(safeStringify(value)).toBe(String(value));
    }
  });

  it('returns a sentence instead of throwing for the shapes String() throws on', () => {
    for (const hostile of [
      Object.create(null) as object,
      { toString: null },
      {
        toString() {
          throw new Error('hostile toString');
        },
      },
    ]) {
      expect(() => String(hostile)).toThrow();
      expect(safeStringify(hostile)).toBe('a value that could not be converted to text');
    }
  });
});

describe('describeAwsStatusReason: a Describe-reported reason (go-to-k/cdkd#2319)', () => {
  const ROLE = 'arn:aws:iam::210987654321:role/EMR_DefaultRole';

  it('withholds the message behind its code and the --verbose pointer', () => {
    const text = describeAwsStatusReason(
      { code: 'VALIDATION_ERROR', message: `Service role ${ROLE} has insufficient permissions` },
      'no state-change reason reported'
    );
    expect(text.summary).toBe(`VALIDATION_ERROR. ${VERBOSE_POINTER}`);
    expect(text.summary).not.toContain('210987654321');
    expect(text.detail).toBe(`Service role ${ROLE} has insufficient permissions`);
    expect(text.redacted).toBe(true);
  });

  it('omits the code clause when the service reports none (FSx)', () => {
    const text = describeAwsStatusReason({ message: `quota for ${ROLE}` }, 'no failure details');
    expect(text.summary).toBe(VERBOSE_POINTER);
    expect(text.redacted).toBe(true);
  });

  it.each([undefined, {}, { message: '' }])(
    'keeps the cdkd fallback, unredacted, when there is no message (%o)',
    (reason) => {
      const text = describeAwsStatusReason(reason, 'no state-change reason reported');
      expect(text).toEqual({
        summary: 'no state-change reason reported',
        detail: 'no state-change reason reported',
        redacted: false,
      });
    }
  );
});
