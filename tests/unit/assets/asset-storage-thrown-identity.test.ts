import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';

/**
 * Fixtures use S3's real AccessDenied wording: a bare `Access Denied` cannot tell printing the
 * class from printing the message.
 */

const { mockS3Send, mockLoggerDebug, mockLoggerInfo, mockLoggerWarn } = vi.hoisted(() => ({
  mockS3Send: vi.fn(),
  mockLoggerDebug: vi.fn(),
  mockLoggerInfo: vi.fn(),
  mockLoggerWarn: vi.fn(),
}));

vi.mock('@aws-sdk/client-s3', () => ({
  S3Client: vi.fn((cfg?: { region?: string }) => ({
    send: mockS3Send,
    destroy: vi.fn(),
    config: { region: async () => cfg?.region ?? 'us-east-1' },
  })),
  HeadBucketCommand: vi.fn((input) => ({ ...input, _type: 'HeadBucket' })),
  CreateBucketCommand: vi.fn((input) => ({ ...input, _type: 'CreateBucket' })),
  GetBucketLocationCommand: vi.fn((input) => ({ ...input, _type: 'GetBucketLocation' })),
  PutBucketEncryptionCommand: vi.fn((input) => ({ ...input, _type: 'PutBucketEncryption' })),
  PutPublicAccessBlockCommand: vi.fn((input) => ({ ...input, _type: 'PutPublicAccessBlock' })),
  PutBucketPolicyCommand: vi.fn((input) => ({ ...input, _type: 'PutBucketPolicy' })),
}));

vi.mock('@aws-sdk/client-ecr', () => ({
  ECRClient: vi.fn(() => ({ send: vi.fn().mockResolvedValue({}), destroy: vi.fn() })),
  DescribeRepositoriesCommand: vi.fn((input) => ({ ...input, _type: 'DescribeRepositories' })),
  CreateRepositoryCommand: vi.fn((input) => ({ ...input, _type: 'CreateRepository' })),
  PutImageTagMutabilityCommand: vi.fn((input) => ({ ...input, _type: 'PutImageTagMutability' })),
}));

vi.mock('../../../src/utils/logger.js', () => {
  const base = {
    debug: mockLoggerDebug,
    info: mockLoggerInfo,
    warn: mockLoggerWarn,
    error: vi.fn(),
  };
  return { getLogger: () => ({ ...base, child: () => ({ ...base }) }) };
});

import { S3Client } from '@aws-sdk/client-s3';
import { ECRClient } from '@aws-sdk/client-ecr';
import { ensureAssetStorage } from '../../../src/assets/asset-storage.js';
import {
  hasRedactedCause,
  retryClassificationText,
} from '../../../src/deployment/retryable-errors.js';
import type { S3StateBackend } from '../../../src/state/s3-state-backend.js';

const ACCOUNT = '123456789012';
const REGION = 'us-east-1';
const FOREIGN = 'ap-northeast-1';
const BUCKET = 'shared-assets';

const CALLER_ACCOUNT = '123456789012';
const CALLER_ROLE = 'cdkd-deploy-role';
const CALLER_SESSION = 'cdkd-session-8f21';
const CALLER_ARN = `arn:aws:sts::${CALLER_ACCOUNT}:assumed-role/${CALLER_ROLE}/${CALLER_SESSION}`;

function accessDeniedNamingTheCaller(): Error {
  const e = new Error(
    `User: ${CALLER_ARN} is not authorized to perform: s3:GetBucketLocation ` +
      `on resource: "arn:aws:s3:::${BUCKET}" because no identity-based policy ` +
      `allows the s3:GetBucketLocation action`
  );
  return Object.assign(e, { name: 'AccessDenied', $metadata: { httpStatusCode: 403 } });
}

function throttled(): Error {
  const e = new Error('Please reduce your request rate.');
  return Object.assign(e, { name: 'ThrottlingException', $metadata: { httpStatusCode: 503 } });
}

function ownedByYouWithoutRegionHeader(): Error {
  const e = new Error('Your previous request to create the named bucket succeeded and you already own it.');
  return Object.assign(e, {
    name: 'BucketAlreadyOwnedByYou',
    $metadata: { httpStatusCode: 409 },
    $response: {
      headers: {
        'x-amz-request-id': 'ZZZ0000000000001',
        'content-type': 'application/xml',
        server: 'AmazonS3',
      },
    },
  });
}

function ownedByYouInRegion(bucketRegion: string): Error {
  const e = new Error('Your previous request to create the named bucket succeeded and you already own it.');
  return Object.assign(e, {
    name: 'BucketAlreadyOwnedByYou',
    $metadata: { httpStatusCode: 409 },
    $response: { headers: { 'x-amz-bucket-region': bucketRegion } },
  });
}

function notFound(): Error {
  return Object.assign(new Error('Not Found'), {
    name: 'NotFound',
    $metadata: { httpStatusCode: 404 },
  });
}

function makeOptions() {
  const putRawObject = vi.fn().mockResolvedValue(undefined);
  const getRawObject = vi.fn().mockResolvedValue(null);
  return {
    putRawObject,
    options: {
      s3Client: new S3Client({ region: REGION }) as S3Client,
      ecrClient: new ECRClient({}) as ECRClient,
      stateBackend: { putRawObject, getRawObject } as unknown as S3StateBackend,
      accountId: ACCOUNT,
      region: REGION,
      force: false,
      // A region-free custom bucket name is required to reach the region guard; the default name
      // embeds the region.
      assetBucketName: BUCKET,
    },
  };
}

function primeFailingProbe(probeError: Error): void {
  mockS3Send.mockImplementation((cmd: { _type: string }) => {
    if (cmd._type === 'HeadBucket') return Promise.reject(notFound());
    if (cmd._type === 'CreateBucket') return Promise.reject(ownedByYouWithoutRegionHeader());
    if (cmd._type === 'GetBucketLocation') return Promise.reject(probeError);
    return Promise.resolve({});
  });
}

const debugText = (): string => mockLoggerDebug.mock.calls.map((c) => String(c[0])).join('\n');
const defaultLevelText = (): string =>
  [...mockLoggerInfo.mock.calls, ...mockLoggerWarn.mock.calls]
    .map((c) => String(c[0]))
    .join('\n');

async function captureRefusal(): Promise<Error> {
  const { options } = makeOptions();
  try {
    await ensureAssetStorage(options);
  } catch (error) {
    return error as Error;
  }
  throw new Error('expected ensureAssetStorage to refuse, but it resolved');
}

describe('asset-bucket region refusal: caller identity must not reach the THROWN message (issue #2302)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('names the error CLASS and withholds the account id, role ARN and session name', async () => {
    primeFailingProbe(accessDeniedNamingTheCaller());

    const thrown = await captureRefusal();

    expect(thrown).toMatchObject({ code: 'ASSET_STORAGE_FOREIGN_REGION_BUCKET' });
    expect(thrown.message).toContain('region probe failed: AccessDenied');
    expect(thrown.message).toContain('--verbose');

    expect(thrown.message).not.toContain(CALLER_ARN);
    expect(thrown.message).not.toContain(CALLER_ACCOUNT);
    expect(thrown.message).not.toContain(CALLER_ROLE);
    expect(thrown.message).not.toContain(CALLER_SESSION);
    expect(thrown.message).not.toContain('assumed-role');
    expect(thrown.message).not.toContain('is not authorized to perform');

    expect(hasRedactedCause(thrown)).toBe(false);
    expect(retryClassificationText(thrown)).toBe(thrown.message);
  });

  it("keeps AWS's own message reachable at logger.debug, and nowhere at default level", async () => {
    primeFailingProbe(accessDeniedNamingTheCaller());

    await captureRefusal();

    const debug = debugText();
    expect(debug).toContain('no identity-based policy allows');
    expect(debug).toContain(CALLER_ARN);
    expect(debug).toContain(BUCKET);

    expect(defaultLevelText()).not.toContain(CALLER_ARN);
    expect(defaultLevelText()).not.toContain('assumed-role');
  });

  it('prints the ACTUAL class, not a hardcoded AccessDenied', async () => {
    primeFailingProbe(throttled());

    const thrown = await captureRefusal();

    expect(thrown.message).toContain('region probe failed: ThrottlingException');
    expect(thrown.message).not.toContain('Please reduce your request rate');
    expect(debugText()).toContain('Please reduce your request rate');
  });

  it('withholds a NON-Error probe rejection entirely, and still routes it to debug', async () => {
    mockS3Send.mockImplementation((cmd: { _type: string }) => {
      if (cmd._type === 'HeadBucket') return Promise.reject(notFound());
      if (cmd._type === 'CreateBucket') return Promise.reject(ownedByYouWithoutRegionHeader());
      if (cmd._type === 'GetBucketLocation')
        return Promise.reject(`denied for ${CALLER_ARN}` as unknown as Error);
      return Promise.resolve({});
    });

    const thrown = await captureRefusal();

    expect(thrown.message).toContain('non-Error value of type string');
    expect(thrown.message).not.toContain(CALLER_ARN);
    expect(debugText()).toContain(CALLER_ARN);
  });

  it('keeps a TRANSPORT failure\'s wording, which the retry stamp used to delete (issue #3297)', async () => {
    // Fixture needs `$metadata` without `$fault` or `httpStatusCode`, as the SDK stamps socket
    // errors.
    const socketFailure = Object.assign(new Error('connect ECONNREFUSED 10.0.0.1:443'), {
      code: 'ECONNREFUSED',
      $metadata: { attempts: 3, totalRetryDelay: 58 },
    });
    primeFailingProbe(socketFailure);

    const thrown = await captureRefusal();

    expect(thrown.message).toContain('connect ECONNREFUSED 10.0.0.1:443');
    expect(thrown.message).not.toContain('--verbose');
    expect(hasRedactedCause(thrown)).toBe(false);
    expect(debugText()).not.toContain('GetBucketLocation failed for asset bucket');
  });

  it('WITHHOLDS a credential-resolution failure, which used to pass through verbatim (issue #3297)', async () => {
    const credFailure = Object.assign(
      new Error("Command failed: /bin/sh -c 'vault read aws'\nvault: token hvs.SECRET rejected"),
      { name: 'CredentialsProviderError' }
    );
    primeFailingProbe(credFailure);

    const thrown = await captureRefusal();

    expect(thrown.message).toContain('CredentialsProviderError');
    expect(thrown.message).not.toContain('hvs.SECRET');
    expect(thrown.message).not.toContain('/bin/sh');
    expect(debugText()).toContain('hvs.SECRET');
    expect(defaultLevelText()).not.toContain('hvs.SECRET');
    expect(defaultLevelText()).not.toContain('/bin/sh');
  });

  it('NEGATIVE CONTROL: a NON-AWS probe failure is neither redacted nor echoed to debug', async () => {
    const cdkdAuthored = new Error('the injected S3 client has no credentials configured');
    mockS3Send.mockImplementation((cmd: { _type: string }) => {
      if (cmd._type === 'HeadBucket') return Promise.reject(notFound());
      if (cmd._type === 'CreateBucket') return Promise.reject(ownedByYouWithoutRegionHeader());
      if (cmd._type === 'GetBucketLocation') return Promise.reject(cdkdAuthored);
      return Promise.resolve({});
    });

    const thrown = await captureRefusal();

    expect(thrown.message).toContain(
      'region probe failed: the injected S3 client has no credentials configured'
    );
    expect(thrown.message).not.toContain('--verbose');
    expect(debugText()).not.toContain('GetBucketLocation failed for asset bucket');
    expect(hasRedactedCause(thrown)).toBe(false);
    expect(retryClassificationText(thrown)).toBe(thrown.message);
  });

  it('NEGATIVE CONTROL: the foreign-region refusal is unchanged and still names both regions', async () => {
    mockS3Send.mockImplementation((cmd: { _type: string }) => {
      if (cmd._type === 'HeadBucket') return Promise.reject(notFound());
      if (cmd._type === 'CreateBucket') return Promise.reject(ownedByYouInRegion(FOREIGN));
      return Promise.resolve({});
    });

    const thrown = await captureRefusal();

    expect(thrown).toMatchObject({ code: 'ASSET_STORAGE_FOREIGN_REGION_BUCKET' });
    expect(thrown.message).toContain(`resolves to a bucket in ${FOREIGN}`);
    expect(thrown.message).toContain(`while this operation targets ${REGION}`);
    expect(thrown.message).toContain('cdkd asset storage is per-region by design');
    expect(thrown.message).toContain(`cdkd bootstrap --region ${REGION} --asset-bucket`);
    expect(thrown.message).not.toContain('region probe failed');
    expect(debugText()).not.toContain('GetBucketLocation failed');
  });
});
