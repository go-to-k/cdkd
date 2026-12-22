import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';

const mockCloudControlSend = vi.fn();
const mockS3Send = vi.fn();
let clientRegion: string | undefined = 'us-east-1';
let clientRegionRejects = false;

const resolveClientRegion = (): Promise<string | undefined> => {
  if (!clientRegionRejects) return Promise.resolve(clientRegion);
  // Must look AWS-authored: a bare `Error` passes through `describeAwsFailure` unredacted and
  // leaves redaction untested.
  const error = new Error(
    'User: arn:aws:sts::123456789012:assumed-role/ProdDeployRole/ci-run-4711 is not authorized to perform: sts:GetCallerIdentity'
  );
  error.name = 'AccessDenied';
  Object.assign(error, { $metadata: { httpStatusCode: 403, attempts: 1 }, $fault: 'client' });
  return Promise.reject(error);
};

vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({
    cloudControl: { send: mockCloudControlSend, config: { region: resolveClientRegion } },
    s3: { send: mockS3Send, config: { region: resolveClientRegion } },
    ec2: { send: vi.fn(), config: { region: resolveClientRegion } },
  }),
}));

/**
 * Injected S3 protection entry: the real table has none, so without it the guard's order against
 * the protection flip is unobservable.
 */
let injectedS3ProtectionEntry: CcProtectionEntry | undefined;
vi.mock('../../../src/provisioning/cc-protection-properties.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../src/provisioning/cc-protection-properties.js')>()),
  ccProtectionProperty: (type: string) =>
    type === 'AWS::S3::Bucket' ? injectedS3ProtectionEntry : undefined,
}));

vi.mock('../../../src/deployment/intrinsic-function-resolver.js', () => ({
  getAccountInfo: () =>
    Promise.resolve({ partition: 'aws', region: 'us-east-1', accountId: '123456789012' }),
}));

const mockWarn = vi.fn();
const mockDebug = vi.fn();
vi.mock('../../../src/utils/logger.js', () => ({
  getLogger: () => {
    const child = {
      debug: mockDebug,
      info: vi.fn(),
      warn: mockWarn,
      error: vi.fn(),
      child: vi.fn(() => child),
    };
    return { child: () => child, debug: mockDebug, info: vi.fn(), warn: mockWarn, error: vi.fn() };
  },
}));

import {
  CloudControlProvider,
  requiresCcDeleteIdentityCheck,
  isNotFoundMessage,
  CC_DELETE_REGION_IDENTITY_GUARD,
} from '../../../src/provisioning/cloud-control-provider.js';
import { deleteIndeterminateGuards } from '../../../src/deployment/delete-outcome.js';
import { isMarkedNonRetryable } from '../../../src/deployment/retryable-errors.js';
import type { CcProtectionEntry } from '../../../src/provisioning/cc-protection-properties.js';

const S3 = 'AWS::S3::Bucket';
const BUCKET = 'poisoned-stack-bucket';

function wireCloudControl(): void {
  mockCloudControlSend.mockImplementation((cmd: { constructor: { name: string } }) => {
    const name = cmd.constructor.name;
    if (name === 'DeleteResourceCommand') {
      return Promise.resolve({ ProgressEvent: { RequestToken: 'tok-delete' } });
    }
    if (name === 'UpdateResourceCommand') {
      return Promise.resolve({ ProgressEvent: { RequestToken: 'tok-update' } });
    }
    if (name === 'GetResourceRequestStatusCommand') {
      return Promise.resolve({ ProgressEvent: { OperationStatus: 'SUCCESS' } });
    }
    return Promise.resolve({});
  });
}

/**
 * Takes the whole response: the SDK can express us-east-1 as an absent `LocationConstraint`, which
 * a string-only helper cannot.
 */
function wireBucketLocationResponse(response: Record<string, unknown>): void {
  mockS3Send.mockImplementation(() => Promise.resolve(response));
}

function wireBucketLocation(constraint: string): void {
  wireBucketLocationResponse({ LocationConstraint: constraint });
}

function wireBucketLocationError(name: string, message: string): void {
  mockS3Send.mockImplementation(() => {
    const error = new Error(message);
    error.name = name;
    // `$metadata` marks the error as AWS-authored; without it `describeAwsFailure` does not
    // redact.
    Object.assign(error, {
      $metadata: { httpStatusCode: name === 'NoSuchBucket' ? 404 : 403, attempts: 1 },
      $fault: 'client',
    });
    return Promise.reject(error);
  });
}

const ccCallNames = (): string[] =>
  mockCloudControlSend.mock.calls.map((c) => c[0]?.constructor?.name as string);
const s3CallNames = (): string[] =>
  mockS3Send.mock.calls.map((c) => c[0]?.constructor?.name as string);

const US_EAST_1_SPELLINGS = [
  ['an absent field', {}],
  ['an empty string', { LocationConstraint: '' }],
  ['an explicit null', { LocationConstraint: null }],
] as const;

describe('requiresCcDeleteIdentityCheck -- both polarities of the routing decision', () => {
  it('selects AWS::S3::Bucket', () => {
    expect(requiresCcDeleteIdentityCheck(S3)).toBe(true);
  });

  it('leaves every control type on the unguarded path', () => {
    for (const type of [
      'AWS::SQS::Queue',
      'AWS::DynamoDB::Table',
      'AWS::Lambda::Function',
      'AWS::EC2::Instance',
      'AWS::AutoScaling::AutoScalingGroup',
      'AWS::S3::BucketPolicy',
      'AWS::S3Express::DirectoryBucket',
    ]) {
      expect(requiresCcDeleteIdentityCheck(type)).toBe(false);
    }
  });
});

describe('CloudControlProvider.delete -- S3 bucket identity confirmation (issue #2283)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    clientRegion = 'us-east-1';
    clientRegionRejects = false;
    injectedS3ProtectionEntry = undefined;
    wireCloudControl();
  });

  it('REFUSES the delete when the bucket lives in another region, and never issues DeleteResource', async () => {
    wireBucketLocation('us-west-2');
    const provider = new CloudControlProvider();

    await expect(
      provider.delete('Bucket', BUCKET, S3, undefined, { expectedRegion: 'us-east-1' })
    ).rejects.toThrow(/Refusing to delete S3 bucket/);

    expect(ccCallNames()).toEqual([]);
    expect(s3CallNames()).toEqual(['GetBucketLocationCommand']);
  });

  it('marks the refusal non-retryable so withRetry does not re-run the whole delete', async () => {
    wireBucketLocation('eu-west-1');
    const provider = new CloudControlProvider();

    const error = await provider
      .delete('Bucket', BUCKET, S3, undefined, { expectedRegion: 'us-east-1' })
      .then(
        () => undefined,
        (e: unknown) => e
      );

    expect(error).toBeInstanceOf(Error);
    expect(isMarkedNonRetryable(error)).toBe(true);
  });

  it('words the refusal so the not-found / transient classifiers do not claim it', async () => {
    wireBucketLocation('us-west-2');
    const provider = new CloudControlProvider();

    const error = (await provider
      .delete('Bucket', BUCKET, S3, undefined, { expectedRegion: 'us-east-1' })
      .then(
        () => undefined,
        (e: unknown) => e
      )) as Error;

    expect(isNotFoundMessage(error.message)).toBe(false);
    expect(error.message).not.toMatch(/does not exist|not found|no such/i);
    expect(error.message).toContain('us-west-2');
    expect(error.message).toContain('us-east-1');
    expect(error.message).toContain('--region does not change this comparison');
  });

  it('PROCEEDS when the bucket is confirmed in the targeted region', async () => {
    wireBucketLocation('us-east-1');
    const provider = new CloudControlProvider();

    await provider.delete('Bucket', BUCKET, S3, undefined, { expectedRegion: 'us-east-1' });

    expect(ccCallNames()).toContain('DeleteResourceCommand');
    expect(s3CallNames()).toEqual(['GetBucketLocationCommand']);
    expect(mockWarn).not.toHaveBeenCalled();
  });

  for (const [label, response] of US_EAST_1_SPELLINGS) {
    it(`folds ${label} to us-east-1 and PROCEEDS when the destroy targets us-east-1`, async () => {
      wireBucketLocationResponse(response);
      const provider = new CloudControlProvider();

      await provider.delete('Bucket', BUCKET, S3, undefined, { expectedRegion: 'us-east-1' });

      expect(ccCallNames()).toContain('DeleteResourceCommand');
      expect(s3CallNames()).toEqual(['GetBucketLocationCommand']);
      expect(mockWarn).not.toHaveBeenCalled();
    });

    it(`folds ${label} to us-east-1 and REFUSES when the destroy targets us-west-2`, async () => {
      // Client region moves with the state region, else the client/state pre-flight refuses before
      // the bucket probe runs.
      clientRegion = 'us-west-2';
      wireBucketLocationResponse(response);
      const provider = new CloudControlProvider();

      await expect(
        provider.delete('Bucket', BUCKET, S3, undefined, { expectedRegion: 'us-west-2' })
      ).rejects.toThrow(/lives in us-east-1/);
      expect(ccCallNames()).toEqual([]);
    });
  }

  it('folds the legacy EU constraint to eu-west-1', async () => {
    clientRegion = 'eu-west-1';
    wireBucketLocation('EU');
    const provider = new CloudControlProvider();
    await provider.delete('Bucket', BUCKET, S3, undefined, { expectedRegion: 'eu-west-1' });
    expect(ccCallNames()).toContain('DeleteResourceCommand');
    expect(mockWarn).not.toHaveBeenCalled();
  });

  it('does NOT overfold: eu-central-1 is a real region, not the legacy EU alias', async () => {
    clientRegion = 'eu-west-1';
    wireBucketLocation('eu-central-1');
    const provider = new CloudControlProvider();

    await expect(
      provider.delete('Bucket', BUCKET, S3, undefined, { expectedRegion: 'eu-west-1' })
    ).rejects.toThrow(/lives in eu-central-1/);
    expect(ccCallNames()).toEqual([]);
  });

  it('compares case-insensitively so a --region US-EAST-1 destroy is not refused', async () => {
    wireBucketLocation('us-east-1');
    const provider = new CloudControlProvider();
    await provider.delete('Bucket', BUCKET, S3, undefined, { expectedRegion: 'US-EAST-1' });
    expect(ccCallNames()).toContain('DeleteResourceCommand');
  });

  it('refuses a client/state region disagreement BEFORE probing the bucket (issue #2301)', async () => {
    clientRegion = 'us-east-1';
    wireBucketLocation('us-west-2');
    const provider = new CloudControlProvider();

    await expect(
      provider.delete('Bucket', BUCKET, S3, undefined, { expectedRegion: 'us-west-2' })
    ).rejects.toThrow(/AWS client region us-east-1 does not match stack state region us-west-2/);

    expect(mockS3Send).not.toHaveBeenCalled();
    expect(ccCallNames()).toEqual([]);
  });

  it('falls back to the client region when state carried none, and can refuse on it', async () => {
    clientRegion = 'us-east-1';
    wireBucketLocation('ap-northeast-1');
    const provider = new CloudControlProvider();

    await expect(provider.delete('Bucket', BUCKET, S3)).rejects.toThrow(/lives in ap-northeast-1/);
    expect(ccCallNames()).toEqual([]);
  });

  it('treats an EMPTY recorded region as absent and consults the client instead', async () => {
    clientRegion = 'us-east-1';
    wireBucketLocation('us-east-1');
    const provider = new CloudControlProvider();

    await provider.delete('Bucket', BUCKET, S3, undefined, { expectedRegion: '' });

    expect(ccCallNames()).toContain('DeleteResourceCommand');
    expect(s3CallNames()).toEqual(['GetBucketLocationCommand']);
    expect(mockWarn).not.toHaveBeenCalled();
  });

  it('trims a PADDED recorded region rather than refusing on the whitespace', async () => {
    wireBucketLocation('us-east-1');
    const provider = new CloudControlProvider();

    await provider.delete('Bucket', BUCKET, S3, undefined, { expectedRegion: '  us-east-1  ' });

    expect(ccCallNames()).toContain('DeleteResourceCommand');
    expect(s3CallNames()).toEqual(['GetBucketLocationCommand']);
  });

  it('trims a PADDED client region too, on the fallback path', async () => {
    clientRegion = '  us-east-1  ';
    wireBucketLocation('us-east-1');
    const provider = new CloudControlProvider();

    await provider.delete('Bucket', BUCKET, S3);

    expect(ccCallNames()).toContain('DeleteResourceCommand');
    expect(s3CallNames()).toEqual(['GetBucketLocationCommand']);
  });

  it('WARNS and proceeds when no region can be determined at all', async () => {
    clientRegion = undefined;
    wireBucketLocation('us-west-2');
    const provider = new CloudControlProvider();

    await provider.delete('Bucket', BUCKET, S3);

    expect(ccCallNames()).toContain('DeleteResourceCommand');
    expect(mockS3Send).not.toHaveBeenCalled();
    expect(mockWarn).toHaveBeenCalledTimes(1);
    expect(String(mockWarn.mock.calls[0]?.[0])).toContain('reports a region');
  });

  it('does not ABORT the delete when the client region chain itself rejects', async () => {
    clientRegionRejects = true;
    wireBucketLocation('us-west-2');
    const provider = new CloudControlProvider();

    await provider.delete('Bucket', BUCKET, S3);

    expect(ccCallNames()).toContain('DeleteResourceCommand');
    expect(mockWarn).toHaveBeenCalledTimes(1);
  });

  it('PROCEEDS with a default-verbosity WARN when the probe cannot answer', async () => {
    wireBucketLocationError(
      'AccessDenied',
      'User is not authorized to perform: s3:GetBucketLocation'
    );
    const provider = new CloudControlProvider();

    await provider.delete('Bucket', BUCKET, S3, undefined, { expectedRegion: 'us-east-1' });

    expect(ccCallNames()).toContain('DeleteResourceCommand');
    expect(mockWarn).toHaveBeenCalledTimes(1);
    const warned = String(mockWarn.mock.calls[0]?.[0]);
    expect(warned).toContain(BUCKET);
    // Don't assert on `s3:GetBucketLocation`: the warn's static remedy text always contains it.
    expect(warned).toContain('AccessDenied');
    expect(warned).not.toContain('arn:aws:sts::');
  });

  it('treats an ABSENT bucket as absent, not as indeterminate: no warn, delete proceeds', async () => {
    wireBucketLocationError('NoSuchBucket', 'The specified bucket does not exist');
    const provider = new CloudControlProvider();

    await provider.delete('Bucket', BUCKET, S3, undefined, { expectedRegion: 'us-east-1' });

    expect(ccCallNames()).toContain('DeleteResourceCommand');
    expect(mockWarn).not.toHaveBeenCalled();
  });

  it('reads the wire CODE, not the message: a bare 404 whose message says "does not exist" is indeterminate', async () => {
    wireBucketLocationError('NotFound', 'The specified bucket does not exist');
    const provider = new CloudControlProvider();

    await provider.delete('Bucket', BUCKET, S3, undefined, { expectedRegion: 'us-east-1' });

    expect(ccCallNames()).toContain('DeleteResourceCommand');
    expect(mockWarn).toHaveBeenCalledTimes(1);
  });
});

describe('CloudControlProvider.delete -- the confirmation precedes --remove-protection', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    clientRegion = 'us-east-1';
    clientRegionRejects = false;
    injectedS3ProtectionEntry = undefined;
    wireCloudControl();
  });

  it('REFUSES a foreign-region bucket even when --remove-protection was passed', async () => {
    wireBucketLocation('us-west-2');
    const provider = new CloudControlProvider();

    await expect(
      provider.delete('Bucket', BUCKET, S3, undefined, {
        expectedRegion: 'us-east-1',
        removeProtection: true,
      })
    ).rejects.toThrow(/Refusing to delete S3 bucket/);

    expect(ccCallNames()).toEqual([]);
    expect(s3CallNames()).toEqual(['GetBucketLocationCommand']);
  });

  it('still probes, and still proceeds, on a confirmed bucket under --remove-protection', async () => {
    wireBucketLocation('us-east-1');
    const provider = new CloudControlProvider();

    await provider.delete('Bucket', BUCKET, S3, undefined, {
      expectedRegion: 'us-east-1',
      removeProtection: true,
    });

    expect(ccCallNames()).toContain('DeleteResourceCommand');
    expect(s3CallNames()).toEqual(['GetBucketLocationCommand']);
  });

  it('the injected protection entry really does reach the provider', async () => {
    injectedS3ProtectionEntry = {
      property: 'DeletionProtectionEnabled',
      offValue: false,
      onValue: true,
    };
    wireBucketLocation('us-east-1');
    const provider = new CloudControlProvider();

    await provider.delete('Bucket', BUCKET, S3, undefined, {
      expectedRegion: 'us-east-1',
      removeProtection: true,
    });

    expect(ccCallNames()).toContain('UpdateResourceCommand');
    expect(ccCallNames()).toContain('DeleteResourceCommand');
  });

  it('runs the confirmation BEFORE the protection flip, not merely before the delete', async () => {
    injectedS3ProtectionEntry = {
      property: 'DeletionProtectionEnabled',
      offValue: false,
      onValue: true,
    };
    wireBucketLocation('us-west-2');
    const provider = new CloudControlProvider();

    await expect(
      provider.delete('Bucket', BUCKET, S3, undefined, {
        expectedRegion: 'us-east-1',
        removeProtection: true,
      })
    ).rejects.toThrow(/Refusing to delete S3 bucket/);

    expect(ccCallNames()).toEqual([]);
    expect(s3CallNames()).toEqual(['GetBucketLocationCommand']);
  });
});

describe('CloudControlProvider.delete -- control types keep their existing route', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    clientRegion = 'us-east-1';
    clientRegionRejects = false;
    injectedS3ProtectionEntry = undefined;
    wireCloudControl();
    // Foreign region on purpose: a control type that wrongly probed would refuse.
    wireBucketLocation('us-west-2');
  });

  it('issues DeleteResource for AWS::SQS::Queue with no identity probe', async () => {
    const provider = new CloudControlProvider();
    await provider.delete(
      'Queue',
      'https://sqs.us-east-1.amazonaws.com/1/q',
      'AWS::SQS::Queue',
      undefined,
      { expectedRegion: 'us-east-1' }
    );

    expect(ccCallNames()).toContain('DeleteResourceCommand');
    expect(mockS3Send).not.toHaveBeenCalled();
    expect(mockWarn).not.toHaveBeenCalled();
  });

  it('issues DeleteResource for AWS::DynamoDB::Table with no identity probe', async () => {
    const provider = new CloudControlProvider();
    await provider.delete('Table', 'my-table', 'AWS::DynamoDB::Table', undefined, {
      expectedRegion: 'us-east-1',
    });

    expect(ccCallNames()).toContain('DeleteResourceCommand');
    expect(mockS3Send).not.toHaveBeenCalled();
  });
});

describe('CloudControlProvider.delete -- indeterminate guards are REPORTED (issue #2301)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    clientRegion = 'us-east-1';
    clientRegionRejects = false;
    injectedS3ProtectionEntry = undefined;
    wireCloudControl();
  });

  it('reports the DENIED probe by ERROR CLASS, never AWS\'s own wording', async () => {
    wireBucketLocationError(
      'AccessDenied',
      'User: arn:aws:sts::123456789012:assumed-role/ProdDeployRole/ci-run-4711 is not authorized to perform: s3:GetBucketLocation'
    );
    const provider = new CloudControlProvider();

    const result = await provider.delete('Bucket', BUCKET, S3, undefined, {
      expectedRegion: 'us-east-1',
    });

    const guards = deleteIndeterminateGuards(result);
    expect(guards).toEqual([
      {
        guard: CC_DELETE_REGION_IDENTITY_GUARD,
        reason: `s3:GetBucketLocation on ${BUCKET} could not be answered: AccessDenied. Re-run with --verbose for AWS's own message.`,
      },
    ]);
    const persisted = JSON.stringify(guards);
    for (const secret of [
      '123456789012',
      'assumed-role',
      'ProdDeployRole',
      'ci-run-4711',
      'arn:aws:sts::',
    ]) {
      expect(persisted).not.toContain(secret);
    }
    expect(result).toMatchObject({ outcome: 'deleted' });
    expect(ccCallNames()).toContain('DeleteResourceCommand');
  });

  it('withholds a secret-derived bucket name from the persisted reason', async () => {
    wireBucketLocationError('AccessDenied', 'denied');
    const provider = new CloudControlProvider();

    const result = await provider.delete(
      'Bucket',
      BUCKET,
      S3,
      { BucketName: '{{resolve:secretsmanager:bucket-name:SecretString:::}}' },
      { expectedRegion: 'us-east-1' }
    );

    const guards = deleteIndeterminateGuards(result);
    expect(guards).toEqual([
      {
        guard: CC_DELETE_REGION_IDENTITY_GUARD,
        reason: `s3:GetBucketLocation on *** could not be answered: AccessDenied. Re-run with --verbose for AWS's own message.`,
      },
    ]);
    expect(result).toMatchObject({ outcome: 'deleted' });
  });

  it('joins the redacted cause to the next sentence with exactly one period', async () => {
    wireBucketLocationError('AccessDenied', 'Access Denied');
    const provider = new CloudControlProvider();

    await provider.delete('Bucket', BUCKET, S3, undefined, { expectedRegion: 'us-east-1' });

    const warned = mockWarn.mock.calls.map((c) => String(c[0])).join('\n');
    expect(warned).toContain("message. S3 bucket names are globally unique");
    expect(warned).not.toContain('..');
  });

  it('reports NO region on record and no client region, as its own distinct reason', async () => {
    clientRegion = undefined;
    const provider = new CloudControlProvider();

    const result = await provider.delete('Bucket', BUCKET, S3);

    expect(deleteIndeterminateGuards(result)).toEqual([
      {
        guard: CC_DELETE_REGION_IDENTITY_GUARD,
        reason: 'neither the stack state nor the AWS client reports a region',
      },
    ]);
  });

  it('distinguishes a REJECTING region chain from one that simply reported nothing', async () => {
    clientRegionRejects = true;
    const provider = new CloudControlProvider();

    const result = await provider.delete('Bucket', BUCKET, S3);

    const guards = deleteIndeterminateGuards(result);
    expect(guards).toHaveLength(1);
    expect(guards[0]!.guard).toBe(CC_DELETE_REGION_IDENTITY_GUARD);
    expect(guards[0]!.reason).toContain("the AWS client's region could not be resolved");
    expect(guards[0]!.reason).toContain('AccessDenied');
    expect(guards[0]!.reason).not.toContain('arn:aws:sts::');
    expect(guards[0]!.reason).not.toContain('assumed-role');
    expect(String(mockWarn.mock.calls[0]?.[0])).toContain(
      "the AWS client's region could not be resolved"
    );
  });

  it('carries the guard through the idempotent NotFound arm too', async () => {
    wireBucketLocationError('AccessDenied', 'Access Denied');
    mockCloudControlSend.mockImplementation((cmd: { constructor: { name: string } }) => {
      if (cmd.constructor.name === 'DeleteResourceCommand') {
        const error = new Error('Resource of type AWS::S3::Bucket was not found');
        error.name = 'ResourceNotFoundException';
        return Promise.reject(error);
      }
      return Promise.resolve({});
    });
    const provider = new CloudControlProvider();

    const result = await provider.delete('Bucket', BUCKET, S3, undefined, {
      expectedRegion: 'us-east-1',
    });

    expect(deleteIndeterminateGuards(result)).toHaveLength(1);
  });

  it('carries the guard out of the --remove-protection compensation boundary too (issue #2204)', async () => {
    injectedS3ProtectionEntry = {
      property: 'DeletionProtectionEnabled',
      offValue: false,
      onValue: true,
    };
    wireBucketLocationError('AccessDenied', 'Access Denied');
    const provider = new CloudControlProvider();

    const result = await provider.delete('Bucket', BUCKET, S3, undefined, {
      expectedRegion: 'us-east-1',
      removeProtection: true,
    });

    expect(ccCallNames()).toContain('UpdateResourceCommand');
    expect(deleteIndeterminateGuards(result)).toHaveLength(1);
  });

  it('reports NOTHING on a CONFIRMED bucket -- the negative control', async () => {
    wireBucketLocation('us-east-1');
    const provider = new CloudControlProvider();

    const result = await provider.delete('Bucket', BUCKET, S3, undefined, {
      expectedRegion: 'us-east-1',
    });

    expect(result).toBeUndefined();
    expect(deleteIndeterminateGuards(result)).toEqual([]);
  });

  it('reports NOTHING for an ABSENT bucket, which is a verdict and not an indeterminacy', async () => {
    wireBucketLocationError('NoSuchBucket', 'The specified bucket does not exist');
    const provider = new CloudControlProvider();

    const result = await provider.delete('Bucket', BUCKET, S3, undefined, {
      expectedRegion: 'us-east-1',
    });

    expect(result).toBeUndefined();
  });

  it('reports NOTHING for an unguarded type, which never runs the probe at all', async () => {
    const provider = new CloudControlProvider();

    const result = await provider.delete('Queue', 'some-queue', 'AWS::SQS::Queue', undefined, {
      expectedRegion: 'us-east-1',
    });

    expect(result).toBeUndefined();
    expect(mockS3Send).not.toHaveBeenCalled();
  });

  it('still REFUSES a foreign-region bucket -- an answered probe is not indeterminate', async () => {
    wireBucketLocation('us-west-2');
    const provider = new CloudControlProvider();

    await expect(
      provider.delete('Bucket', BUCKET, S3, undefined, { expectedRegion: 'us-east-1' })
    ).rejects.toThrow(/Refusing to delete S3 bucket/);
    expect(ccCallNames()).not.toContain('DeleteResourceCommand');
  });
});
