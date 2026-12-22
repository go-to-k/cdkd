import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';
import { BucketLocationConstraint, NoSuchBucket } from '@aws-sdk/client-s3';
import { RegionInfo } from 'aws-cdk-lib/region-info';
import { ENUM_ABSENT_REGION, ENUM_ABSENT_REGION_MISCASED } from '../_enum-absent-region.js';

const { mockSend, clientRegion } = vi.hoisted(() => ({
  mockSend: vi.fn(),
  clientRegion: { value: 'us-east-1' as string | undefined },
}));

vi.mock('@aws-sdk/client-s3', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@aws-sdk/client-s3')>()),
  ...(await import('./s3-create-client-forward.js')).forwardedS3Client(),
}));

vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({
    s3: { send: mockSend, config: { region: () => Promise.resolve(clientRegion.value) } },
  }),
}));

vi.mock('../../../src/utils/logger.js', () => {
  const childLogger = {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    child: vi.fn(function (this: unknown) { return this; }),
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

import { S3BucketProvider } from '../../../src/provisioning/providers/s3-bucket-provider.js';

const RESOURCE_TYPE = 'AWS::S3::Bucket';
const BUCKET = 'my-globally-unique-bucket';
const CREATE_PROPS = { BucketName: BUCKET };

describe('S3BucketProvider create() CreateBucketConfiguration region case (issue #2282)', () => {
  let provider: S3BucketProvider;

  beforeEach(() => {
    vi.clearAllMocks();
    clientRegion.value = 'us-east-1';
    // Route by command, not `*Once` primers: only us-east-1 rows issue the pre-flight
    // GetBucketLocation.
    mockSend.mockImplementation((cmd: { constructor: { name: string } }) =>
      cmd.constructor.name === 'GetBucketLocationCommand'
        ?
          Promise.reject(
            new NoSuchBucket({
              message: 'The specified bucket does not exist',
              $metadata: { httpStatusCode: 404 },
            })
          )
        : Promise.resolve({})
    );
    provider = new S3BucketProvider();
  });

  const createBucketInput = (): Record<string, unknown> => {
    const call = mockSend.mock.calls.find(
      (c) => (c[0] as { constructor: { name: string } }).constructor.name === 'CreateBucketCommand'
    );
    expect(call, 'no CreateBucketCommand was sent').toBeDefined();
    return (call as [{ input: Record<string, unknown> }])[0].input;
  };

  describe('us-east-1 -- the field must be OMITTED', () => {
    it.each([
      ['the canonical spelling', 'us-east-1'],
      ['a raw `--region US-EAST-1` spelling', 'US-EAST-1'],
      ['a mixed-case spelling', 'US-east-1'],
    ])('sends no CreateBucketConfiguration for %s', async (_label, region) => {
      clientRegion.value = region;

      await provider.create('MyBucket', RESOURCE_TYPE, CREATE_PROPS);

      expect(createBucketInput()).not.toHaveProperty('CreateBucketConfiguration');
    });
  });

  describe('every other region -- the field carries the CANONICAL spelling', () => {
    it.each([
      ['the canonical spelling', 'eu-west-1'],
      ['a raw `--region EU-WEST-1` spelling', 'EU-WEST-1'],
      ['a mixed-case spelling', 'Eu-West-1'],
    ])('sends LocationConstraint eu-west-1 for %s', async (_label, region) => {
      clientRegion.value = region;

      await provider.create('MyBucket', RESOURCE_TYPE, CREATE_PROPS);

      expect(createBucketInput()['CreateBucketConfiguration']).toEqual({
        LocationConstraint: 'eu-west-1',
      });
    });
  });

  it('never puts an uppercase letter on the wire, for any spelling of any region', async () => {
    for (const region of ['AP-NORTHEAST-1', 'ap-northeast-1', 'Sa-East-1']) {
      vi.clearAllMocks();
      clientRegion.value = region;

      await provider.create('MyBucket', RESOURCE_TYPE, CREATE_PROPS);

      const config = createBucketInput()['CreateBucketConfiguration'] as
        | { LocationConstraint: string }
        | undefined;
      expect(config?.LocationConstraint).toBe(region.toLowerCase());
    }
  });

  it.each([
    ['an empty string', ''],
    ['undefined', undefined],
  ])('falls back to us-east-1, sending no CreateBucketConfiguration, for %s', async (_label, region) => {
    clientRegion.value = region;

    await provider.create('MyBucket', RESOURCE_TYPE, CREATE_PROPS);

    expect(createBucketInput()).not.toHaveProperty('CreateBucketConfiguration');
  });

  /**
   * Do not filter these regions by SDK enum membership: that omits CreateBucketConfiguration for
   * regions the enum lacks and breaks the deploy there.
   */
  describe('regions the cast must send unfiltered (issue #2322)', () => {
    const CAST_SWEPT_REGIONS: string[] = [
      'ap-east-2',
      'ap-southeast-6',
      'ap-southeast-7',
      'ca-west-1',
      'eu-isoe-west-1',
      'eusc-de-east-1',
      'mx-central-1',
      'us-iso-east-1',
      'us-iso-west-1',
      'us-isob-east-1',
      'us-isob-west-1',
      'us-isof-east-1',
      'us-isof-south-1',
    ];

    it('pins only REAL regions -- every name is in the region table', () => {
      const real = new Set(RegionInfo.regions.map((r) => r.name));
      expect(real.has('eu-west-1'), 'guard-the-guard: the table must be non-empty').toBe(true);
      expect(CAST_SWEPT_REGIONS.filter((r) => !real.has(r))).toEqual([]);
    });

    it('still sweeps at least one enum MEMBER -- the frozen list keeps both polarities', () => {
      const members = new Set<string>(Object.values(BucketLocationConstraint));
      expect(members.has('eu-west-1'), 'guard-the-guard: the enum must be populated').toBe(true);
      expect(
        CAST_SWEPT_REGIONS.filter((r) => members.has(r)),
        'no swept region is an enum MEMBER -- the member polarity was pruned away'
      ).not.toEqual([]);
      expect(
        CAST_SWEPT_REGIONS.length,
        'the frozen sweep list lost entries -- it may only grow'
      ).toBeGreaterThanOrEqual(13);
    });

    it('the region the other three cast-site fences pin is still absent from the enum', () => {
      const members = new Set<string>(Object.values(BucketLocationConstraint));
      expect(members.has('eu-west-1'), 'guard-the-guard: the enum must be populated').toBe(true);
      expect(ENUM_ABSENT_REGION).not.toBe('us-east-1');
      expect(
        members.has(ENUM_ABSENT_REGION),
        `${ENUM_ABSENT_REGION} is now an enum member -- the three sibling fences are INERT; re-derive it in tests/unit/_enum-absent-region.ts`
      ).toBe(false);

      expect(ENUM_ABSENT_REGION_MISCASED.toLowerCase()).toBe(ENUM_ABSENT_REGION);
      expect(ENUM_ABSENT_REGION_MISCASED).not.toBe(ENUM_ABSENT_REGION);
    });

    it('still has a gap to fence -- the shipped enum omits SOME of these regions', () => {
      const members = new Set<string>(Object.values(BucketLocationConstraint));

      expect(members.has('eu-west-1')).toBe(true);
      expect(members.has('us-east-1')).toBe(false);

      // A floor, not an exact match: the SDK enum may grow to include some of these regions.
      const absent = CAST_SWEPT_REGIONS.filter((r) => !members.has(r));
      expect(absent.length).toBeGreaterThan(0);
    });

    it.each(CAST_SWEPT_REGIONS)(
      'sends LocationConstraint %s verbatim, with no membership filter',
      async (region) => {
        clientRegion.value = region;

        await provider.create('MyBucket', RESOURCE_TYPE, CREATE_PROPS);

        expect(createBucketInput()['CreateBucketConfiguration']).toEqual({
          LocationConstraint: region,
        });
      }
    );

    it('folds a mis-cased enum-absent region rather than dropping the field', async () => {
      clientRegion.value = ENUM_ABSENT_REGION_MISCASED;

      await provider.create('MyBucket', RESOURCE_TYPE, CREATE_PROPS);

      expect(createBucketInput()['CreateBucketConfiguration']).toEqual({
        LocationConstraint: ENUM_ABSENT_REGION,
      });
    });
  });
});
