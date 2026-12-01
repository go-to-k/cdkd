import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';
import {
  CreateBucketCommand,
  GetBucketDefaultStorageClassCommand,
  GetBucketLocationCommand,
  HeadBucketCommand,
  PutBucketDefaultStorageClassCommand,
} from '@aws-sdk/client-s3';

// go-to-k/cdkd#7461: DefaultStorageClass on the SDK route. Measured on real
// S3: a bucket that never set it reads back STANDARD, there is no Delete call,
// and a CloudFormation update that drops INTELLIGENT_TIERING leaves the bucket
// reading STANDARD — so STANDARD is the unset state and a removal Puts it.

const mockSend = vi.hoisted(() => vi.fn());

vi.mock('@aws-sdk/client-s3', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@aws-sdk/client-s3')>()),
  ...(await import('./s3-create-client-forward.js')).forwardedS3Client(),
}));

vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({
    s3: { send: mockSend, config: { region: () => Promise.resolve('eu-west-1') } },
    credentialConfig: {},
  }),
}));

vi.mock('../../../src/utils/logger.js', () => {
  const childLogger = {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    child: vi.fn(function (this: unknown) {
      return this;
    }),
  };
  return { getLogger: () => ({ child: () => childLogger }) };
});

import {
  S3BucketProvider,
  resetS3BucketCreateRetryStateForTests,
} from '../../../src/provisioning/providers/s3-bucket-provider.js';

const TYPE = 'AWS::S3::Bucket';
const BUCKET = 'bucket';

let liveClass: () => unknown;

const named = (name: string): Error => Object.assign(new Error(name), { name });
const puts = (): unknown[] =>
  mockSend.mock.calls
    .map(([c]) => c as unknown)
    .filter((c) => c instanceof PutBucketDefaultStorageClassCommand)
    .map((c) => (c as PutBucketDefaultStorageClassCommand).input);

beforeEach(() => {
  resetS3BucketCreateRetryStateForTests();
  liveClass = () => ({ DefaultStorageClassConfiguration: { DefaultStorageClass: 'STANDARD' } });
  mockSend.mockImplementation(async (command: unknown) => {
    if (command instanceof GetBucketDefaultStorageClassCommand) return liveClass();
    if (command instanceof GetBucketLocationCommand) return { LocationConstraint: 'eu-west-1' };
    if (command instanceof HeadBucketCommand) return {};
    return {};
  });
});

describe('DefaultStorageClass writes (go-to-k/cdkd#7461)', () => {
  it('sends a declared value on create, after CreateBucket', async () => {
    await new S3BucketProvider().create('B', TYPE, {
      BucketName: BUCKET,
      DefaultStorageClass: 'INTELLIGENT_TIERING',
    });
    expect(puts()).toEqual([
      {
        Bucket: BUCKET,
        DefaultStorageClassConfiguration: { DefaultStorageClass: 'INTELLIGENT_TIERING' },
      },
    ]);
    const order = mockSend.mock.calls.map(([c]) => (c as object).constructor.name);
    expect(order.indexOf('CreateBucketCommand')).toBeGreaterThanOrEqual(0);
    expect(order.indexOf('CreateBucketCommand')).toBeLessThan(
      order.indexOf('PutBucketDefaultStorageClassCommand')
    );
  });

  it('sends nothing on a create that does not declare it', async () => {
    await new S3BucketProvider().create('B', TYPE, { BucketName: BUCKET });
    expect(mockSend.mock.calls.some(([c]) => c instanceof CreateBucketCommand)).toBe(true);
    expect(puts()).toEqual([]);
  });

  it('deletes the new bucket when S3 refuses the value', async () => {
    mockSend.mockImplementation(async (command: unknown) => {
      if (command instanceof PutBucketDefaultStorageClassCommand) throw named('InvalidArgument');
      return {};
    });
    await expect(
      new S3BucketProvider().create('B', TYPE, {
        BucketName: BUCKET,
        DefaultStorageClass: 'GLACIER',
      })
    ).rejects.toThrow();
    const names = mockSend.mock.calls.map(([c]) => (c as object).constructor.name);
    expect(names).toContain('DeleteBucketCommand');
  });

  it.each([
    ['adds it', {}, { DefaultStorageClass: 'INTELLIGENT_TIERING' }, 'INTELLIGENT_TIERING'],
    [
      'changes it',
      { DefaultStorageClass: 'INTELLIGENT_TIERING' },
      { DefaultStorageClass: 'STANDARD' },
      'STANDARD',
    ],
    // CloudFormation parity: a removal resets the bucket to STANDARD.
    ['removes it', { DefaultStorageClass: 'INTELLIGENT_TIERING' }, {}, 'STANDARD'],
    // Compared as DECLARED: the live value under an undeclared one may be
    // anything (an adopted bucket, a console change), so the explicit default
    // is written rather than assumed.
    ['declares the default', {}, { DefaultStorageClass: 'STANDARD' }, 'STANDARD'],
    ['removes the declared default', { DefaultStorageClass: 'STANDARD' }, {}, 'STANDARD'],
    // By presence, never `??`: a declared null goes to S3, which refuses it,
    // rather than being read as the default and silently written as STANDARD.
    ['declares null', { DefaultStorageClass: 'INTELLIGENT_TIERING' }, { DefaultStorageClass: null }, null],
  ])('Puts once when the update %s', async (_label, previous, desired, sentValue) => {
    await new S3BucketProvider().update(
      'B',
      BUCKET,
      TYPE,
      { BucketName: BUCKET, ...desired },
      { BucketName: BUCKET, ...previous }
    );
    expect(puts()).toEqual([
      { Bucket: BUCKET, DefaultStorageClassConfiguration: { DefaultStorageClass: sentValue } },
    ]);
  });

  it.each([
    ['both absent', {}, {}],
    ['unchanged', { DefaultStorageClass: 'INTELLIGENT_TIERING' }, { DefaultStorageClass: 'INTELLIGENT_TIERING' }],
  ])('writes nothing when it does not move (%s)', async (_label, previous, desired) => {
    await new S3BucketProvider().update(
      'B',
      BUCKET,
      TYPE,
      { BucketName: BUCKET, ...desired },
      { BucketName: BUCKET, ...previous }
    );
    expect(puts()).toEqual([]);
  });
});

describe('DefaultStorageClass readback (go-to-k/cdkd#7461)', () => {
  it('omits it at the default when the template does not declare it', async () => {
    const state = (await new S3BucketProvider().readCurrentState(BUCKET, 'B', TYPE)) as object;
    expect(state).not.toHaveProperty('DefaultStorageClass');
  });

  it('reads a bucket S3 reports no configuration for as the default', async () => {
    liveClass = () => ({});
    const state = (await new S3BucketProvider().readCurrentState(BUCKET, 'B', TYPE)) as object;
    expect(state).not.toHaveProperty('DefaultStorageClass');
  });

  it('reads it back once it moves away from the default', async () => {
    liveClass = () => ({
      DefaultStorageClassConfiguration: { DefaultStorageClass: 'INTELLIGENT_TIERING' },
    });
    const state = await new S3BucketProvider().readCurrentState(BUCKET, 'B', TYPE);
    expect(state).toHaveProperty('DefaultStorageClass', 'INTELLIGENT_TIERING');
  });

  it('reads the default back when the template declares it', async () => {
    const state = await new S3BucketProvider().readCurrentState(BUCKET, 'B', TYPE, {
      BucketName: BUCKET,
      DefaultStorageClass: 'STANDARD',
    });
    expect(state).toHaveProperty('DefaultStorageClass', 'STANDARD');
  });

  // go-to-k/cdkd#6759's rule: never report clean over a value never compared.
  it('fails the drift read when the read is denied', async () => {
    liveClass = () => {
      throw named('AccessDenied');
    };
    await expect(new S3BucketProvider().readCurrentState(BUCKET, 'B', TYPE)).rejects.toThrow(
      'AccessDenied'
    );
  });

  it('a drift --revert of a console change on an undeclared bucket resets it', async () => {
    liveClass = () => ({
      DefaultStorageClassConfiguration: { DefaultStorageClass: 'INTELLIGENT_TIERING' },
    });
    const provider = new S3BucketProvider();
    const current = (await provider.readCurrentState(BUCKET, 'B', TYPE)) as Record<
      string,
      unknown
    >;
    expect(current).toHaveProperty('DefaultStorageClass', 'INTELLIGENT_TIERING');
    // The revert sends a key named by getDriftAbsentMeansDefaultKeys absent.
    expect(provider.getDriftAbsentMeansDefaultKeys(TYPE, { BucketName: BUCKET })).toContain(
      'DefaultStorageClass'
    );
    mockSend.mockClear();
    await provider.update('B', BUCKET, TYPE, { BucketName: BUCKET }, current, {
      desiredFromAwsReadback: true,
    });
    expect(puts()).toEqual([
      { Bucket: BUCKET, DefaultStorageClassConfiguration: { DefaultStorageClass: 'STANDARD' } },
    ]);
  });

  it('round-trips a readback through update() with no write', async () => {
    liveClass = () => ({
      DefaultStorageClassConfiguration: { DefaultStorageClass: 'INTELLIGENT_TIERING' },
    });
    const provider = new S3BucketProvider();
    const state = (await provider.readCurrentState(BUCKET, 'B', TYPE)) as Record<string, unknown>;
    mockSend.mockClear();
    const bag = { BucketName: BUCKET, DefaultStorageClass: state['DefaultStorageClass'] };
    await provider.update('B', BUCKET, TYPE, bag, bag);
    expect(puts()).toEqual([]);
  });

  it('names the key for the absent-means-default comparison only at its default', () => {
    const provider = new S3BucketProvider();
    expect(provider.getDriftAbsentMeansDefaultKeys(TYPE, {})).toContain('DefaultStorageClass');
    expect(
      provider.getDriftAbsentMeansDefaultKeys(TYPE, { DefaultStorageClass: 'STANDARD' })
    ).toContain('DefaultStorageClass');
    expect(
      provider.getDriftAbsentMeansDefaultKeys(TYPE, { DefaultStorageClass: 'INTELLIGENT_TIERING' })
    ).not.toContain('DefaultStorageClass');
  });
});
