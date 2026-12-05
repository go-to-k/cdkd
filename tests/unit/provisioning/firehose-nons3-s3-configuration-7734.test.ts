/**
 * go-to-k/cdkd#7734: the readback of every destination that goes through
 * `mapNonS3DestinationToCfn` (Elasticsearch, Amazonopensearchservice,
 * AmazonOpenSearchServerless, Splunk) left the SDK's `S3DestinationDescription`
 * unrenamed, so drift against the TEMPLATE's properties (no observed baseline:
 * `--no-capture-observed-state`, a throttled capture, an older record)
 * reported `S3Configuration` removed while AWS still delivered to the bucket.
 * Baselines captured before the fix hold the old key and are moved to
 * `S3Configuration` by `canonicalizeDriftPair`.
 */
import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';

const mockSend = vi.fn();

vi.mock('@aws-sdk/client-firehose', async () => {
  const actual = await vi.importActual<typeof import('@aws-sdk/client-firehose')>(
    '@aws-sdk/client-firehose'
  );
  return {
    ...actual,
    FirehoseClient: vi.fn(() => ({
      send: mockSend,
      config: { region: () => Promise.resolve('us-east-1') },
    })),
  };
});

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

import { FirehoseProvider } from '../../../src/provisioning/providers/firehose-provider.js';
import { PASS_THROUGH_DESTINATION_KEYS } from '../../../src/provisioning/providers/firehose/describe-to-cfn.js';
import { calculateResourceDrift } from '../../../src/analyzer/drift-calculator.js';

const TYPE = 'AWS::KinesisFirehose::DeliveryStream';
const ROLE = 'arn:aws:iam::123456789012:role/firehose';
const BUCKET = 'arn:aws:s3:::splunk-backup';

/** What `DescribeDeliveryStream` returns for the nested S3 destination. */
const S3_DESCRIPTION = {
  RoleARN: ROLE,
  BucketARN: BUCKET,
  Prefix: 'backup/',
  BufferingHints: { SizeInMBs: 5, IntervalInSeconds: 300 },
  CompressionFormat: 'UNCOMPRESSED',
  EncryptionConfiguration: { NoEncryptionConfig: 'NoEncryption' },
  CloudWatchLoggingOptions: { Enabled: false },
};

/** The template's `S3Configuration` for the same bucket. */
const S3_TEMPLATE = {
  RoleARN: ROLE,
  BucketARN: BUCKET,
  Prefix: 'backup/',
  BufferingHints: { SizeInMBs: 5, IntervalInSeconds: 300 },
  CompressionFormat: 'UNCOMPRESSED',
};

/**
 * Per destination: the SDK description key, its other members (description
 * spelling) and the template's other members.
 */
const DESTINATIONS: Record<
  (typeof PASS_THROUGH_DESTINATION_KEYS)[number],
  { descKey: string; desc: Record<string, unknown>; template: Record<string, unknown> }
> = {
  SplunkDestinationConfiguration: {
    descKey: 'SplunkDestinationDescription',
    desc: {
      HECEndpoint: 'https://splunk.example.com:8088',
      HECEndpointType: 'Raw',
      HECAcknowledgmentTimeoutInSeconds: 180,
      S3BackupMode: 'FailedEventsOnly',
      RetryOptions: { DurationInSeconds: 3600 },
    },
    template: {
      HECEndpoint: 'https://splunk.example.com:8088',
      HECEndpointType: 'Raw',
      S3BackupMode: 'FailedEventsOnly',
    },
  },
  ElasticsearchDestinationConfiguration: {
    descKey: 'ElasticsearchDestinationDescription',
    desc: {
      RoleARN: ROLE,
      DomainARN: 'arn:aws:es:us-east-1:123456789012:domain/logs',
      IndexName: 'logs',
      IndexRotationPeriod: 'OneDay',
      S3BackupMode: 'FailedDocumentsOnly',
    },
    template: {
      RoleARN: ROLE,
      DomainARN: 'arn:aws:es:us-east-1:123456789012:domain/logs',
      IndexName: 'logs',
    },
  },
  AmazonopensearchserviceDestinationConfiguration: {
    descKey: 'AmazonopensearchserviceDestinationDescription',
    desc: {
      RoleARN: ROLE,
      DomainARN: 'arn:aws:es:us-east-1:123456789012:domain/search',
      IndexName: 'search',
      S3BackupMode: 'FailedDocumentsOnly',
      VpcConfigurationDescription: {
        RoleARN: ROLE,
        SubnetIds: ['subnet-1'],
        SecurityGroupIds: ['sg-1'],
        VpcId: 'vpc-1',
      },
    },
    template: {
      RoleARN: ROLE,
      DomainARN: 'arn:aws:es:us-east-1:123456789012:domain/search',
      IndexName: 'search',
      VpcConfiguration: { RoleARN: ROLE, SubnetIds: ['subnet-1'], SecurityGroupIds: ['sg-1'] },
    },
  },
  AmazonOpenSearchServerlessDestinationConfiguration: {
    descKey: 'AmazonOpenSearchServerlessDestinationDescription',
    desc: {
      RoleARN: ROLE,
      CollectionEndpoint: 'https://abc.us-east-1.aoss.amazonaws.com',
      IndexName: 'serverless',
      S3BackupMode: 'FailedDocumentsOnly',
    },
    template: {
      RoleARN: ROLE,
      CollectionEndpoint: 'https://abc.us-east-1.aoss.amazonaws.com',
      IndexName: 'serverless',
    },
  },
};

const CASES = PASS_THROUGH_DESTINATION_KEYS.map((key) => [key] as const);

async function readBack(
  provider: FirehoseProvider,
  descKey: string,
  desc: Record<string, unknown>
): Promise<Record<string, unknown>> {
  mockSend
    .mockResolvedValueOnce({
      DeliveryStreamDescription: {
        DeliveryStreamName: 'stream',
        DeliveryStreamType: 'DirectPut',
        Destinations: [{ DestinationId: 'destinationId-000000000001', [descKey]: desc }],
      },
    })
    .mockResolvedValueOnce({ Tags: [] });
  return (await provider.readCurrentState('stream', 'Stream', TYPE)) as Record<string, unknown>;
}

describe('go-to-k/cdkd#7734: non-S3 destination readback maps S3DestinationDescription', () => {
  let provider: FirehoseProvider;

  beforeEach(() => {
    vi.clearAllMocks();
    provider = new FirehoseProvider();
  });

  it('covers every destination readCurrentState sends through the pass-through mapper', () => {
    // A literal, not read from the code: a destination dropped from the list
    // must fail here rather than leave the suite.
    expect([...PASS_THROUGH_DESTINATION_KEYS].sort()).toEqual([
      'AmazonOpenSearchServerlessDestinationConfiguration',
      'AmazonopensearchserviceDestinationConfiguration',
      'ElasticsearchDestinationConfiguration',
      'SplunkDestinationConfiguration',
    ]);
  });

  it.each(CASES)('%s: reads the S3 destination back as S3Configuration', async (key) => {
    const { descKey, desc } = DESTINATIONS[key];
    const result = await readBack(provider, descKey, {
      ...desc,
      S3DestinationDescription: S3_DESCRIPTION,
    });
    const dest = result[key] as Record<string, unknown>;
    expect(dest['S3DestinationDescription']).toBeUndefined();
    expect(dest['S3Configuration']).toEqual({
      ...S3_TEMPLATE,
      EncryptionConfiguration: { NoEncryptionConfig: 'NoEncryption' },
      CloudWatchLoggingOptions: { Enabled: false },
    });
    expect(dest['S3BackupMode']).toBe(desc['S3BackupMode']);
  });

  it.each(CASES)('%s: compares clean against the template properties', async (key) => {
    const { descKey, desc, template } = DESTINATIONS[key];
    const aws = await readBack(provider, descKey, { ...desc, S3DestinationDescription: S3_DESCRIPTION });
    const recorded = { DeliveryStreamType: 'DirectPut', [key]: { ...template, S3Configuration: S3_TEMPLATE } };
    expect(calculateResourceDrift(recorded, aws, { resourceType: TYPE })).toEqual([]);
  });

  it.each(CASES)('%s: a changed bucket prefix is still drift against the template', async (key) => {
    const { descKey, desc, template } = DESTINATIONS[key];
    const aws = await readBack(provider, descKey, {
      ...desc,
      S3DestinationDescription: { ...S3_DESCRIPTION, Prefix: 'moved/' },
    });
    const recorded = { [key]: { ...template, S3Configuration: S3_TEMPLATE } };
    const drifts = calculateResourceDrift(recorded, aws, { resourceType: TYPE });
    expect(drifts.map((d) => d.path)).toEqual([`${key}.S3Configuration.Prefix`]);
  });

  it('a destination without an S3 description gains no S3Configuration', async () => {
    const { descKey, desc } = DESTINATIONS.SplunkDestinationConfiguration;
    const result = await readBack(provider, descKey, desc);
    expect(result['SplunkDestinationConfiguration']).not.toHaveProperty('S3Configuration');
  });
});

describe('go-to-k/cdkd#7734: a baseline captured before the fix', () => {
  let provider: FirehoseProvider;

  beforeEach(() => {
    vi.clearAllMocks();
    provider = new FirehoseProvider();
  });

  /** The observed baseline the pre-fix readback captured: the description key. */
  function legacyBaseline(key: string, s3: Record<string, unknown>): Record<string, unknown> {
    const { desc } = DESTINATIONS[key as keyof typeof DESTINATIONS];
    // The pre-fix readback already renamed the VPC block; only the S3 key is old.
    const { VpcConfigurationDescription: vpc, ...dest } = desc;
    if (vpc !== undefined) {
      const { VpcId: _vpcId, ...vpcConfiguration } = vpc as Record<string, unknown>;
      dest['VpcConfiguration'] = vpcConfiguration;
    }
    return {
      DeliveryStreamType: 'DirectPut',
      [key]: { ...dest, S3DestinationDescription: s3 },
    };
  }

  async function driftPaths(baseline: Record<string, unknown>, aws: Record<string, unknown>) {
    const pair = await provider.canonicalizeDriftPair(TYPE, baseline, aws);
    return calculateResourceDrift(pair.baseline, pair.aws, { resourceType: TYPE }).map(
      (d) => d.path
    );
  }

  it.each(CASES)('%s: an unchanged stream reports no drift', async (key) => {
    const { descKey, desc } = DESTINATIONS[key];
    const aws = await readBack(provider, descKey, { ...desc, S3DestinationDescription: S3_DESCRIPTION });
    expect(await driftPaths(legacyBaseline(key, S3_DESCRIPTION), aws)).toEqual([]);
  });

  it.each(CASES)('%s: a bucket prefix changed since is still drift', async (key) => {
    const { descKey, desc } = DESTINATIONS[key];
    const aws = await readBack(provider, descKey, {
      ...desc,
      S3DestinationDescription: { ...S3_DESCRIPTION, Prefix: 'moved/' },
    });
    expect(await driftPaths(legacyBaseline(key, S3_DESCRIPTION), aws)).toEqual([
      `${key}.S3Configuration.Prefix`,
    ]);
  });

  it.each(CASES)('%s: the moved baseline is what drift --revert sends', async (key) => {
    const baseline = legacyBaseline(key, S3_DESCRIPTION);
    const { baseline: moved } = await provider.canonicalizeDriftPair(TYPE, baseline, {});
    const dest = moved[key] as Record<string, unknown>;
    expect(dest).not.toHaveProperty('S3DestinationDescription');
    expect(dest['S3Configuration']).toMatchObject(S3_TEMPLATE);
    // Non-mutating.
    expect(baseline[key]).toHaveProperty('S3DestinationDescription');
  });

  it('returns both bags by identity when no destination holds the old key', async () => {
    const baseline = { SplunkDestinationConfiguration: { S3Configuration: S3_TEMPLATE } };
    const aws = { SplunkDestinationConfiguration: { S3Configuration: S3_TEMPLATE } };
    const pair = await provider.canonicalizeDriftPair(TYPE, baseline, aws);
    expect(pair.baseline).toBe(baseline);
    expect(pair.aws).toBe(aws);
  });

  it('leaves a non-object legacy value out rather than mapping it', async () => {
    const baseline = { SplunkDestinationConfiguration: { HECEndpointType: 'Raw', S3DestinationDescription: 'x' } };
    const { baseline: moved } = await provider.canonicalizeDriftPair(TYPE, baseline, {});
    expect(moved['SplunkDestinationConfiguration']).toEqual({ HECEndpointType: 'Raw' });
  });
});

describe('go-to-k/cdkd#7734: the HttpEndpoint readback keeps its S3 backup', () => {
  let provider: FirehoseProvider;

  beforeEach(() => {
    vi.clearAllMocks();
    provider = new FirehoseProvider();
  });

  const HTTP_DESC = {
    RoleARN: ROLE,
    EndpointConfiguration: { Url: 'https://endpoint.example.com/', Name: 'ep' },
    S3BackupMode: 'FailedDataOnly',
  };
  const HTTP_TEMPLATE = {
    RoleARN: ROLE,
    EndpointConfiguration: { Url: 'https://endpoint.example.com/', Name: 'ep' },
    S3BackupMode: 'FailedDataOnly',
    S3Configuration: S3_TEMPLATE,
  };
  const KEY = 'HttpEndpointDestinationConfiguration';

  it('reads S3Configuration and S3BackupMode back', async () => {
    const aws = await readBack(provider, 'HttpEndpointDestinationDescription', {
      ...HTTP_DESC,
      S3DestinationDescription: S3_DESCRIPTION,
    });
    const dest = aws[KEY] as Record<string, unknown>;
    expect(dest['S3BackupMode']).toBe('FailedDataOnly');
    expect(dest['S3Configuration']).toMatchObject(S3_TEMPLATE);
    expect(dest).not.toHaveProperty('S3DestinationDescription');
  });

  it('compares clean against the template, and a moved prefix is drift', async () => {
    const clean = await readBack(provider, 'HttpEndpointDestinationDescription', {
      ...HTTP_DESC,
      S3DestinationDescription: S3_DESCRIPTION,
    });
    expect(calculateResourceDrift({ [KEY]: HTTP_TEMPLATE }, clean, { resourceType: TYPE })).toEqual(
      []
    );
    const moved = await readBack(provider, 'HttpEndpointDestinationDescription', {
      ...HTTP_DESC,
      S3DestinationDescription: { ...S3_DESCRIPTION, Prefix: 'moved/' },
    });
    expect(
      calculateResourceDrift({ [KEY]: HTTP_TEMPLATE }, moved, { resourceType: TYPE }).map(
        (d) => d.path
      )
    ).toEqual([`${KEY}.S3Configuration.Prefix`]);
  });

  /** Drift over an observed baseline walks the key union. */
  async function observedDrift(
    baseline: Record<string, unknown>,
    aws: Record<string, unknown>,
    properties: Record<string, unknown> = { [KEY]: HTTP_TEMPLATE }
  ) {
    const pair = await provider.canonicalizeDriftPair(TYPE, baseline, aws, properties);
    return calculateResourceDrift(pair.baseline, pair.aws, {
      resourceType: TYPE,
      unionWalkObjects: true,
    }).map((d) => d.path);
  }

  it('a baseline captured before the fix (no S3 members) reports nothing added', async () => {
    const aws = await readBack(provider, 'HttpEndpointDestinationDescription', {
      ...HTTP_DESC,
      S3DestinationDescription: S3_DESCRIPTION,
    });
    const { S3BackupMode: _mode, ...legacy } = HTTP_DESC;
    const baseline = { [KEY]: legacy };
    // Premise: without the completion the union walk reports both members.
    expect(
      calculateResourceDrift(baseline, aws, { resourceType: TYPE, unionWalkObjects: true }).map(
        (d) => d.path
      )
    ).toEqual(expect.arrayContaining([`${KEY}.S3BackupMode`, `${KEY}.S3Configuration`]));
    expect(await observedDrift(baseline, aws)).toEqual([]);
    // Non-mutating.
    expect(baseline[KEY]).not.toHaveProperty('S3Configuration');
  });

  it('on a legacy baseline, an out-of-band change to a declared S3 member is still drift', async () => {
    const aws = await readBack(provider, 'HttpEndpointDestinationDescription', {
      ...HTTP_DESC,
      S3BackupMode: 'AllData',
      S3DestinationDescription: { ...S3_DESCRIPTION, Prefix: 'moved/' },
    });
    const { S3BackupMode: _mode, ...legacy } = HTTP_DESC;
    const baseline = { [KEY]: legacy };
    expect((await observedDrift(baseline, aws)).sort()).toEqual([
      `${KEY}.S3BackupMode`,
      `${KEY}.S3Configuration.Prefix`,
    ]);
    // What drift --revert sends: the declared values, with the undeclared
    // placeholders taken from the readback.
    const { baseline: desired } = await provider.canonicalizeDriftPair(TYPE, baseline, aws, {
      [KEY]: HTTP_TEMPLATE,
    });
    const dest = desired[KEY] as Record<string, unknown>;
    expect(dest['S3BackupMode']).toBe('FailedDataOnly');
    expect(dest['S3Configuration']).toEqual({
      ...S3_TEMPLATE,
      EncryptionConfiguration: { NoEncryptionConfig: 'NoEncryption' },
      CloudWatchLoggingOptions: { Enabled: false },
    });
  });

  it('a template declaring only part of a nested S3 member keeps the live rest', async () => {
    const aws = await readBack(provider, 'HttpEndpointDestinationDescription', {
      ...HTTP_DESC,
      S3DestinationDescription: S3_DESCRIPTION,
    });
    const { S3BackupMode: _mode, ...legacy } = HTTP_DESC;
    const partial = {
      [KEY]: { ...HTTP_TEMPLATE, S3Configuration: { ...S3_TEMPLATE, BufferingHints: { SizeInMBs: 5 } } },
    };
    expect(await observedDrift({ [KEY]: legacy }, aws, partial)).toEqual([]);
  });

  it('a current-shape baseline is compared in full', async () => {
    const aws = await readBack(provider, 'HttpEndpointDestinationDescription', {
      ...HTTP_DESC,
      S3DestinationDescription: { ...S3_DESCRIPTION, Prefix: 'moved/' },
    });
    const current = await readBack(provider, 'HttpEndpointDestinationDescription', {
      ...HTTP_DESC,
      S3DestinationDescription: S3_DESCRIPTION,
    });
    const pair = await provider.canonicalizeDriftPair(TYPE, current, aws);
    expect(pair.baseline).toBe(current);
    expect(await observedDrift(current, aws)).toEqual([`${KEY}.S3Configuration.Prefix`]);
  });
});
