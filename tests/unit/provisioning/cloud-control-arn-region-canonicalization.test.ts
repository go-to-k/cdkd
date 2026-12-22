import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';

const ccClientRegion = vi.hoisted(() => ({ value: 'us-east-1' }));
const getAccountInfoCalls = vi.hoisted(() => [] as (string | undefined)[]);

vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({
    // `config.region` is a provider function on a real SDK client, not a string.
    cloudControl: {
      send: vi.fn(),
      config: { region: () => Promise.resolve(ccClientRegion.value) },
    },
    cloudFormation: { send: vi.fn() },
  }),
}));

// Like the real `getAccountInfo`, `region` must echo the override unfolded; folding it here lets
// every assertion pass without the fix.
vi.mock('../../../src/deployment/intrinsic-function-resolver.js', async () => {
  const { derivePartitionAndUrlSuffix } = await vi.importActual<
    typeof import('../../../src/utils/aws-partition.js')
  >('../../../src/utils/aws-partition.js');
  return {
    getAccountInfo: (overrideRegion?: string) => {
      getAccountInfoCalls.push(overrideRegion);
      const region = overrideRegion ?? 'us-east-1';
      return Promise.resolve({
        accountId: '123456789012',
        region,
        partition: derivePartitionAndUrlSuffix(region).partition,
      });
    },
  };
});

vi.mock('../../../src/utils/logger.js', () => {
  const child = {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    child: vi.fn(() => child),
  };
  return {
    getLogger: () => ({
      child: () => child,
      debug: vi.fn(),
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
    }),
  };
});

import { CloudControlProvider } from '../../../src/provisioning/cloud-control-provider.js';

describe('CloudControlProvider folds the region in synthesized ARNs (issue #1850)', () => {
  let provider: CloudControlProvider;

  const enrich = (resourceType: string, physicalId: string) =>
    (
      provider as unknown as {
        enrichResourceAttributes: (
          resourceType: string,
          physicalId: string,
          attributes: Record<string, unknown>
        ) => Promise<Record<string, unknown>>;
      }
    ).enrichResourceAttributes(resourceType, physicalId, {});

  beforeEach(() => {
    getAccountInfoCalls.length = 0;
    ccClientRegion.value = 'us-east-1';
    provider = new CloudControlProvider();
  });

  it.each([
    [
      'US-EAST-1',
      'AWS::KMS::Key',
      'abcd-1234',
      'Arn',
      'arn:aws:kms:us-east-1:123456789012:key/abcd-1234',
    ],
    [
      'us-east-1',
      'AWS::KMS::Key',
      'abcd-1234',
      'Arn',
      'arn:aws:kms:us-east-1:123456789012:key/abcd-1234',
    ],
    [
      'US-EAST-1',
      'AWS::ECR::Repository',
      'my-repo',
      'Arn',
      'arn:aws:ecr:us-east-1:123456789012:repository/my-repo',
    ],
    [
      'us-east-1',
      'AWS::ECR::Repository',
      'my-repo',
      'Arn',
      'arn:aws:ecr:us-east-1:123456789012:repository/my-repo',
    ],
    [
      'US-EAST-1',
      'AWS::ECR::Repository',
      'my-repo',
      'RepositoryUri',
      '123456789012.dkr.ecr.us-east-1.amazonaws.com/my-repo',
    ],
    [
      'us-east-1',
      'AWS::ECR::Repository',
      'my-repo',
      'RepositoryUri',
      '123456789012.dkr.ecr.us-east-1.amazonaws.com/my-repo',
    ],
    [
      'US-EAST-1',
      'AWS::Kinesis::Stream',
      'my-stream',
      'Arn',
      'arn:aws:kinesis:us-east-1:123456789012:stream/my-stream',
    ],
    [
      'us-east-1',
      'AWS::Kinesis::Stream',
      'my-stream',
      'Arn',
      'arn:aws:kinesis:us-east-1:123456789012:stream/my-stream',
    ],
  ])(
    'region %s: %s %s is enriched canonically',
    async (region, resourceType, physicalId, attribute, expected) => {
      ccClientRegion.value = region;

      const enriched = await enrich(resourceType, physicalId);

      expect(enriched[attribute]).toBe(expected);
      expect(getAccountInfoCalls).toContain(region);
    }
  );

  it.each([
    ['CN-NORTH-1', 'arn:aws-cn:kms:cn-north-1:123456789012:key/abcd-1234'],
    ['cn-north-1', 'arn:aws-cn:kms:cn-north-1:123456789012:key/abcd-1234'],
  ])('region %s carries the aws-cn partition AND a canonical region', async (region, expected) => {
    ccClientRegion.value = region;

    const enriched = await enrich('AWS::KMS::Key', 'abcd-1234');

    expect(enriched['Arn']).toBe(expected);
  });

  it.each([
    ['CN-NORTH-1', '123456789012.dkr.ecr.cn-north-1.amazonaws.com.cn/my-repo'],
    ['cn-north-1', '123456789012.dkr.ecr.cn-north-1.amazonaws.com.cn/my-repo'],
  ])('region %s keeps the partition URL suffix on RepositoryUri', async (region, expected) => {
    ccClientRegion.value = region;

    const enriched = await enrich('AWS::ECR::Repository', 'my-repo');

    expect(enriched['RepositoryUri']).toBe(expected);
  });

  it('an upper-cased region yields byte-identical values to the canonical one', async () => {
    ccClientRegion.value = 'US-EAST-1';
    const upperKms = await enrich('AWS::KMS::Key', 'abcd-1234');
    const upperEcr = await enrich('AWS::ECR::Repository', 'my-repo');
    const upperKinesis = await enrich('AWS::Kinesis::Stream', 'my-stream');

    ccClientRegion.value = 'us-east-1';
    const lowerKms = await enrich('AWS::KMS::Key', 'abcd-1234');
    const lowerEcr = await enrich('AWS::ECR::Repository', 'my-repo');
    const lowerKinesis = await enrich('AWS::Kinesis::Stream', 'my-stream');

    expect(upperKms['Arn']).toBe(lowerKms['Arn']);
    expect(upperEcr['Arn']).toBe(lowerEcr['Arn']);
    expect(upperEcr['RepositoryUri']).toBe(lowerEcr['RepositoryUri']);
    expect(upperKinesis['Arn']).toBe(lowerKinesis['Arn']);
  });

  it('no synthesized identifier carries an upper-cased region', async () => {
    ccClientRegion.value = 'US-EAST-1';

    const values: string[] = [];
    for (const [resourceType, physicalId] of [
      ['AWS::KMS::Key', 'abcd-1234'],
      ['AWS::ECR::Repository', 'my-repo'],
      ['AWS::Kinesis::Stream', 'my-stream'],
    ] as const) {
      const enriched = await enrich(resourceType, physicalId);
      values.push(
        ...Object.values(enriched).filter(
          (value): value is string =>
            typeof value === 'string' && (value.startsWith('arn:') || value.includes('.dkr.ecr.'))
        )
      );
    }

    expect(values.length).toBeGreaterThanOrEqual(4);
    for (const value of values) {
      expect(value).not.toContain('US-EAST-1');
      expect(value).toContain('us-east-1');
    }
  });
});
