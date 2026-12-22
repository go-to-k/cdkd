import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';

const { mockSend, childLogger } = vi.hoisted(() => ({
  mockSend: vi.fn(),
  childLogger: {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    child: vi.fn((): unknown => childLogger),
  },
}));

vi.mock('@aws-sdk/client-s3', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@aws-sdk/client-s3')>()),
  ...(await import('./s3-create-client-forward.js')).forwardedS3Client(),
}));

vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({
    s3: { send: mockSend, config: { region: () => Promise.resolve('us-east-1') } },
  }),
}));

vi.mock('../../../src/utils/logger.js', () => {
  return {
    getLogger: () => ({
      child: () => childLogger,
      debug: vi.fn(),
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
    }),
  };
});

import { NoSuchBucket } from '@aws-sdk/client-s3';
import { S3BucketProvider } from '../../../src/provisioning/providers/s3-bucket-provider.js';
import {
  createSecretMasker,
  SECRET_MASK,
  type RecordedSecretValues,
} from '../../../src/deployment/secret-redaction.js';

function sendAnsweringNoBucket(cmd: unknown): Promise<unknown> {
  if ((cmd as { constructor: { name: string } }).constructor.name === 'GetBucketLocationCommand') {
    return Promise.reject(
      new NoSuchBucket({
        message: 'The specified bucket does not exist',
        $metadata: { httpStatusCode: 404 },
      })
    );
  }
  return Promise.resolve({});
}

const RESOURCE_TYPE = 'AWS::S3::Bucket';
const BUCKET = 'analytics-source-bucket';

/** Must exceed MIN_NEEDLE_LENGTH, or substring masking declines it. */
const SECRET_PLAINTEXT = 's3-2178-destination-plaintext';

/**
 * Keep the quote and newline: JSON.stringify escapes them, so only this value catches masking
 * applied after the stringify.
 */
const SECRET_WITH_ESCAPES = 's3-2178 "quoted" and\nnewlined plaintext';

function masker(): (text: string) => string {
  const bag: RecordedSecretValues = new Map([
    [SECRET_PLAINTEXT, '{{resolve:secretsmanager:s3/dest:SecretString:arn::}}'],
    [SECRET_WITH_ESCAPES, '{{resolve:secretsmanager:s3/dest:SecretString:note::}}'],
  ]);
  return createSecretMasker(bag);
}

function inventoryProps(destination: unknown): Record<string, unknown> {
  return {
    BucketName: BUCKET,
    InventoryConfigurations: [
      { Id: 'daily', Enabled: true, ScheduleFrequency: 'Daily', Destination: destination },
    ],
  };
}

function analyticsProps(destination: unknown): Record<string, unknown> {
  return {
    BucketName: BUCKET,
    AnalyticsConfigurations: [
      {
        Id: 'daily',
        StorageClassAnalysis: {
          DataExport: { OutputSchemaVersion: 'V_1', Destination: destination },
        },
      },
    ],
  };
}

async function refusalFrom(drive: () => Promise<unknown>): Promise<string> {
  try {
    await drive();
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
  throw new Error('expected the destination-shape guard to refuse, but it did not');
}

function warnings(): string {
  return childLogger.warn.mock.calls.map((c) => String(c[0])).join('\n---\n');
}

let provider: S3BucketProvider;

beforeEach(() => {
  vi.clearAllMocks();
  childLogger.child.mockReturnValue(childLogger);
  provider = new S3BucketProvider();
  mockSend.mockImplementation(sendAnsweringNoBucket);
});

describe('create(): the destination refusal masks a resolved secret (issue #2178)', () => {
  it('masks the STRING branch, which is the one that goes through JSON.stringify', async () => {
    const message = await refusalFrom(() =>
      provider.create('B', RESOURCE_TYPE, inventoryProps(SECRET_PLAINTEXT), {
        maskSecrets: masker(),
      })
    );

    expect(message).toContain('must be an object');
    expect(message).toContain(`a string "${SECRET_MASK}"`);
    expect(message).not.toContain(SECRET_PLAINTEXT);
  });

  it('masks the same branch on the ANALYTICS applier, not only the inventory one', async () => {
    const message = await refusalFrom(() =>
      provider.create('B', RESOURCE_TYPE, analyticsProps(SECRET_PLAINTEXT), {
        maskSecrets: masker(),
      })
    );

    expect(message).toContain(`a string "${SECRET_MASK}"`);
    expect(message).not.toContain(SECRET_PLAINTEXT);
  });

  it('masks BEFORE the stringify, so an escapable secret is still caught', async () => {
    const message = await refusalFrom(() =>
      provider.create('B', RESOURCE_TYPE, inventoryProps(SECRET_WITH_ESCAPES), {
        maskSecrets: masker(),
      })
    );

    expect(message).toContain(`a string "${SECRET_MASK}"`);
    expect(message).not.toContain('quoted');
  });

  it('masks KEY names, which the static critic cannot see (no JSON.stringify there)', async () => {
    const message = await refusalFrom(() =>
      provider.create('B', RESOURCE_TYPE, inventoryProps({ [SECRET_PLAINTEXT]: 'x' }), {
        maskSecrets: masker(),
      })
    );

    expect(message).toContain('has no destination bucket (BucketArn)');
    expect(message).toContain(`an object with keys [${SECRET_MASK}]`);
    expect(message).not.toContain(SECRET_PLAINTEXT);
  });

  it('CONTROL: with no masker on the context the value is still named verbatim', async () => {
    const message = await refusalFrom(() =>
      provider.create('B', RESOURCE_TYPE, inventoryProps(SECRET_PLAINTEXT))
    );

    expect(message).toContain(`a string "${SECRET_PLAINTEXT}"`);
  });
});

describe('update(): the WARN-only twin of the same refusal is masked too', () => {
  it('masks the value in the warning the update path logs', async () => {
    await provider.update(
      'B',
      BUCKET,
      RESOURCE_TYPE,
      inventoryProps(SECRET_PLAINTEXT),
      { BucketName: BUCKET },
      { maskSecrets: masker(), replayingState: true }
    );

    const logged = warnings();
    expect(logged).toContain('must be an object');
    expect(logged).toContain(`a string "${SECRET_MASK}"`);
    expect(logged).not.toContain(SECRET_PLAINTEXT);
  });

  it('masks the ANALYTICS update warning as well', async () => {
    await provider.update(
      'B',
      BUCKET,
      RESOURCE_TYPE,
      analyticsProps(SECRET_PLAINTEXT),
      { BucketName: BUCKET },
      { maskSecrets: masker(), replayingState: true }
    );

    const logged = warnings();
    expect(logged).toContain(`a string "${SECRET_MASK}"`);
    expect(logged).not.toContain(SECRET_PLAINTEXT);
  });

  it('CONTROL: with no masker on the context the warning still names the value', async () => {
    await provider.update(
      'B',
      BUCKET,
      RESOURCE_TYPE,
      inventoryProps(SECRET_PLAINTEXT),
      { BucketName: BUCKET },
      { replayingState: true }
    );

    expect(warnings()).toContain(`a string "${SECRET_PLAINTEXT}"`);
  });
});

describe('update() on the template path: the thrown pre-flight refusal masks a resolved secret (issue #3740)', () => {
  it.each([
    ['inventory', inventoryProps],
    ['analytics', analyticsProps],
  ])('masks the %s destination value in the thrown refusal', async (_label, props) => {
    const message = await refusalFrom(() =>
      provider.update('B', BUCKET, RESOURCE_TYPE, props(SECRET_PLAINTEXT), { BucketName: BUCKET }, {
        maskSecrets: masker(),
      })
    );

    expect(message).toMatch(/fix the template value$/);
    expect(message).toContain(`a string "${SECRET_MASK}"`);
    expect(message).not.toContain(SECRET_PLAINTEXT);
    expect(mockSend).not.toHaveBeenCalled();
  });

  it.each([
    ['inventory', inventoryProps],
    ['analytics', analyticsProps],
  ])('CONTROL (%s): with no masker the thrown refusal names the value', async (_label, props) => {
    const message = await refusalFrom(() =>
      provider.update('B', BUCKET, RESOURCE_TYPE, props(SECRET_PLAINTEXT), { BucketName: BUCKET })
    );

    expect(message).toMatch(/fix the template value$/);
    expect(message).toContain(SECRET_PLAINTEXT);
  });
});
