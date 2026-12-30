import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';

// go-to-k/cdkd#7741 / #7742: the CloudFront Distribution members CloudFormation
// fills with a default the API requires, and the Lambda@Edge IncludeBody that
// CloudFormation keeps when a template drops it. Every expected value below is
// what CloudFormation recorded for the same template (us-east-1, 2026-12-05,
// the #7683 batch-3 A/B), or the registry schema default where they agree.

const mockSend = vi.fn();
const { childLogger } = vi.hoisted(() => ({
  childLogger: {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    child: vi.fn(function (this: unknown) {
      return this;
    }),
  },
}));

vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({
    cloudFront: { send: mockSend, config: { region: () => Promise.resolve('us-east-1') } },
  }),
}));

vi.mock('../../../src/utils/logger.js', () => ({
  getLogger: () => ({
    child: () => childLogger,
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  }),
}));

import { withUnsentMembers } from '../../../src/deployment/unsent-members.js';
import { CloudFrontDistributionProvider } from '../../../src/provisioning/providers/cloudfront-distribution-provider.js';

type Bag = Record<string, unknown>;
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Sent = any;

const ID = 'EDFDVBD6EXAMPLE';
const CACHE_POLICY = '4135ea2d-6df8-44a3-9df3-4b5a84be39ad';

const customOrigin = (extra: Bag = {}): Bag => ({
  Id: 'web',
  DomainName: 'example.com',
  CustomOriginConfig: { OriginProtocolPolicy: 'https-only', ...extra },
});

/** A legacy (ForwardedValues) behavior that omits every member CloudFormation defaults. */
const legacyBehavior = (extra: Bag = {}): Bag => ({
  TargetOriginId: 'web',
  ViewerProtocolPolicy: 'allow-all',
  ForwardedValues: { QueryString: false },
  ...extra,
});

const config = (extra: Bag = {}): Bag => ({
  Enabled: false,
  Origins: [customOrigin({ OriginSSLProtocols: ['TLSv1.2'] })],
  DefaultCacheBehavior: legacyBehavior(),
  ...extra,
});

describe('CloudFront Distribution CloudFormation defaults (#7741, #7742)', () => {
  let provider: CloudFrontDistributionProvider;

  beforeEach(() => {
    vi.clearAllMocks();
    delete process.env['CDKD_FULL_WAIT'];
    delete process.env['CDKD_WAIT_FLAGS_AVAILABLE'];
    provider = new CloudFrontDistributionProvider();
  });

  const create = async (distributionConfig: Bag): Promise<Sent> => {
    mockSend.mockResolvedValueOnce({ Distribution: { Id: ID, DomainName: 'd1.cloudfront.net' } });
    await provider.create('Dist', 'AWS::CloudFront::Distribution', {
      DistributionConfig: distributionConfig,
    });
    return mockSend.mock.calls[0][0].input.DistributionConfig;
  };

  const update = async (
    live: Bag,
    next: Bag,
    prev: Bag = next,
    context?: Record<string, unknown>
  ): Promise<Sent> => {
    mockSend.mockResolvedValueOnce({ ETag: 'ETAG1', DistributionConfig: live });
    mockSend.mockResolvedValueOnce({});
    mockSend.mockResolvedValueOnce({ Distribution: { Id: ID, DomainName: 'd1.cloudfront.net' } });
    await provider.update(
      'Dist',
      ID,
      'AWS::CloudFront::Distribution',
      { DistributionConfig: next },
      { DistributionConfig: prev },
      context
    );
    return mockSend.mock.calls[1][0].input.DistributionConfig;
  };

  describe('#7741 on create', () => {
    it('fills the legacy TTLs and forwarded values of a behavior without a cache policy', async () => {
      const sent = await create(
        config({ CacheBehaviors: [legacyBehavior({ PathPattern: '/api/*' })] })
      );
      for (const behavior of [sent.DefaultCacheBehavior, sent.CacheBehaviors.Items[0]]) {
        expect(behavior).toMatchObject({ MinTTL: 0, DefaultTTL: 86400, MaxTTL: 31536000 });
        expect(behavior.ForwardedValues).toEqual({
          QueryString: false,
          Headers: { Quantity: 0, Items: [] },
          QueryStringCacheKeys: { Quantity: 0, Items: [] },
          Cookies: { Forward: 'none' },
        });
      }
    });

    it('sends declared TTLs and forwarded values as declared', async () => {
      const sent = await create(
        config({
          DefaultCacheBehavior: legacyBehavior({
            MinTTL: 5,
            DefaultTTL: 300,
            MaxTTL: 600,
            ForwardedValues: {
              QueryString: true,
              Headers: ['Origin'],
              QueryStringCacheKeys: ['q'],
              Cookies: { Forward: 'whitelist', WhitelistedNames: ['a'] },
            },
          }),
        })
      );
      expect(sent.DefaultCacheBehavior).toMatchObject({ MinTTL: 5, DefaultTTL: 300, MaxTTL: 600 });
      expect(sent.DefaultCacheBehavior.ForwardedValues).toEqual({
        QueryString: true,
        Headers: { Quantity: 1, Items: ['Origin'] },
        QueryStringCacheKeys: { Quantity: 1, Items: ['q'] },
        Cookies: { Forward: 'whitelist', WhitelistedNames: { Quantity: 1, Items: ['a'] } },
      });
    });

    it('gives a behavior with a cache policy no TTL, which the API forbids beside it', async () => {
      const sent = await create(
        config({
          DefaultCacheBehavior: {
            TargetOriginId: 'web',
            ViewerProtocolPolicy: 'allow-all',
            CachePolicyId: CACHE_POLICY,
          },
        })
      );
      expect(sent.DefaultCacheBehavior.MinTTL).toBeUndefined();
      expect(sent.DefaultCacheBehavior.DefaultTTL).toBeUndefined();
      expect(sent.DefaultCacheBehavior.MaxTTL).toBeUndefined();
      expect(sent.DefaultCacheBehavior.ForwardedValues).toBeUndefined();
    });

    it('treats an empty CachePolicyId as no cache policy (the schema default)', async () => {
      const sent = await create(config({ DefaultCacheBehavior: legacyBehavior({ CachePolicyId: '' }) }));
      expect(sent.DefaultCacheBehavior).toMatchObject({ MinTTL: 0, DefaultTTL: 86400, MaxTTL: 31536000 });
    });

    it('fills ErrorCachingMinTTL 300 per custom error response, keeping a declared one', async () => {
      const sent = await create(
        config({
          CustomErrorResponses: [
            { ErrorCode: 404, ResponseCode: 200, ResponsePagePath: '/e.html' },
            { ErrorCode: 500, ErrorCachingMinTTL: 30 },
          ],
        })
      );
      expect(sent.CustomErrorResponses).toEqual({
        Quantity: 2,
        Items: [
          { ErrorCode: 404, ResponseCode: 200, ResponsePagePath: '/e.html', ErrorCachingMinTTL: 300 },
          { ErrorCode: 500, ErrorCachingMinTTL: 30 },
        ],
      });
    });

    it("fills an S3 origin's OriginAccessIdentity with '', keeping a declared one", async () => {
      const sent = await create(
        config({
          Origins: [
            { Id: 'a', DomainName: 'a.s3.amazonaws.com', S3OriginConfig: { OriginReadTimeout: 40 } },
            { Id: 'b', DomainName: 'b.s3.amazonaws.com', S3OriginConfig: { OriginAccessIdentity: 'origin-access-identity/cloudfront/X' } },
          ],
        })
      );
      expect(sent.Origins.Items[0].S3OriginConfig).toEqual({ OriginReadTimeout: 40, OriginAccessIdentity: '' });
      expect(sent.Origins.Items[1].S3OriginConfig).toEqual({
        OriginAccessIdentity: 'origin-access-identity/cloudfront/X',
      });
    });

    it.each(['whitelist', 'blacklist', 'none'])(
      'ends a %s GeoRestriction without Locations on none / 0, as CloudFormation does',
      async (type) => {
        const sent = await create(
          config({ Restrictions: { GeoRestriction: { RestrictionType: type } } })
        );
        expect(sent.Restrictions).toEqual({ GeoRestriction: { RestrictionType: 'none', Quantity: 0 } });
      }
    );

    it('keeps a GeoRestriction with Locations, an empty list included', async () => {
      const sent = await create(
        config({ Restrictions: { GeoRestriction: { RestrictionType: 'whitelist', Locations: ['JP'] } } })
      );
      expect(sent.Restrictions.GeoRestriction).toEqual({ RestrictionType: 'whitelist', Quantity: 1, Items: ['JP'] });
      const empty = await (async () => {
        vi.clearAllMocks();
        return create(config({ Restrictions: { GeoRestriction: { RestrictionType: 'whitelist', Locations: [] } } }));
      })();
      expect(empty.Restrictions.GeoRestriction).toEqual({ RestrictionType: 'whitelist', Quantity: 0, Items: [] });
    });

    it.each([true, 'true'])(
      'fills MinimumProtocolVersion TLSv1 for the default certificate (%j)',
      async (flag) => {
        const sent = await create(config({ ViewerCertificate: { CloudFrontDefaultCertificate: flag } }));
        expect(sent.ViewerCertificate).toEqual({ CloudFrontDefaultCertificate: flag, MinimumProtocolVersion: 'TLSv1' });
      }
    );

    it('leaves a custom certificate without MinimumProtocolVersion as declared (no CloudFormation default)', async () => {
      const sent = await create(
        config({ ViewerCertificate: { AcmCertificateArn: 'arn:aws:acm:us-east-1:123456789012:certificate/x', SslSupportMethod: 'sni-only' } })
      );
      expect(sent.ViewerCertificate).toEqual({
        ACMCertificateArn: 'arn:aws:acm:us-east-1:123456789012:certificate/x',
        SSLSupportMethod: 'sni-only',
      });
    });

    it('keeps a declared MinimumProtocolVersion', async () => {
      const sent = await create(
        config({ ViewerCertificate: { CloudFrontDefaultCertificate: true, MinimumProtocolVersion: 'TLSv1.2_2021' } })
      );
      expect(sent.ViewerCertificate.MinimumProtocolVersion).toBe('TLSv1.2_2021');
    });

    // A deliberate divergence from CloudFormation (#6490, kept by #7741): an
    // omitted OriginSSLProtocols is NOT sent at create, so CloudFront records
    // TLSv1-TLSv1.2. CloudFormation's [SSLv3, TLSv1] would cap CloudFront-to-
    // origin TLS at 1.0 and break a TLS 1.2-only origin with 502s.
    it('sends no OriginSslProtocols for a custom origin that omits it, never SSLv3', async () => {
      const sent = await create(
        config({ Origins: [customOrigin(), { ...customOrigin({ OriginSSLProtocols: ['TLSv1.2'] }), Id: 'b' }] })
      );
      expect(sent.Origins.Items[0].CustomOriginConfig.OriginSslProtocols).toBeUndefined();
      expect(sent.Origins.Items[1].CustomOriginConfig.OriginSslProtocols).toEqual({
        Quantity: 1,
        Items: ['TLSv1.2'],
      });
    });

    it('does not mutate the template it was given', async () => {
      const template = config({
        CacheBehaviors: [legacyBehavior({ PathPattern: '/a' })],
        CustomErrorResponses: [{ ErrorCode: 404 }],
        Origins: [customOrigin(), { Id: 's3', DomainName: 'b.s3.amazonaws.com', S3OriginConfig: {} }],
        Restrictions: { GeoRestriction: { RestrictionType: 'whitelist' } },
        ViewerCertificate: { CloudFrontDefaultCertificate: true },
      });
      const before = structuredClone(template);
      await create(template);
      expect(template).toEqual(before);
    });
  });

  describe('#7741 on update', () => {
    const live = (extra: Bag = {}): Bag => ({
      CallerReference: 'ref',
      Enabled: false,
      Origins: {
        Quantity: 1,
        Items: [
          {
            Id: 'web',
            DomainName: 'example.com',
            CustomOriginConfig: {
              HTTPPort: 80,
              HTTPSPort: 443,
              OriginProtocolPolicy: 'https-only',
              OriginSslProtocols: { Quantity: 1, Items: ['TLSv1.2'] },
            },
          },
        ],
      },
      ...extra,
    });

    it('resets removed TTLs, headers and cache keys to the CloudFormation defaults', async () => {
      const prev = config({
        DefaultCacheBehavior: legacyBehavior({
          MinTTL: 5,
          MaxTTL: 600,
          ForwardedValues: { QueryString: true, Headers: ['Origin'], QueryStringCacheKeys: ['q'], Cookies: { Forward: 'all' } },
        }),
      });
      const next = config({
        DefaultCacheBehavior: legacyBehavior({ ForwardedValues: { QueryString: true, Cookies: { Forward: 'all' } } }),
      });
      const sent = await update(live(), next, prev);
      expect(sent.DefaultCacheBehavior).toMatchObject({ MinTTL: 0, DefaultTTL: 86400, MaxTTL: 31536000 });
      expect(sent.DefaultCacheBehavior.ForwardedValues).toEqual({
        QueryString: true,
        Cookies: { Forward: 'all' },
        Headers: { Quantity: 0, Items: [] },
        QueryStringCacheKeys: { Quantity: 0, Items: [] },
      });
    });

    it('fills them on an update that does not touch the behavior', async () => {
      const next = config({ Comment: 'changed' });
      const sent = await update(live(), next, config());
      expect(sent.DefaultCacheBehavior).toMatchObject({ MinTTL: 0, DefaultTTL: 86400, MaxTTL: 31536000 });
    });

    it('resets a removed ErrorCachingMinTTL, OriginAccessIdentity, Locations and MinimumProtocolVersion', async () => {
      const prev = config({
        CustomErrorResponses: [{ ErrorCode: 404, ErrorCachingMinTTL: 30 }],
        Origins: [{ Id: 's3', DomainName: 'b.s3.amazonaws.com', S3OriginConfig: { OriginAccessIdentity: 'origin-access-identity/cloudfront/X' } }],
        Restrictions: { GeoRestriction: { RestrictionType: 'whitelist', Locations: ['US'] } },
        ViewerCertificate: { CloudFrontDefaultCertificate: true, MinimumProtocolVersion: 'TLSv1' },
      });
      const next = config({
        CustomErrorResponses: [{ ErrorCode: 404 }],
        Origins: [{ Id: 's3', DomainName: 'b.s3.amazonaws.com', S3OriginConfig: {} }],
        Restrictions: { GeoRestriction: { RestrictionType: 'whitelist' } },
        ViewerCertificate: { CloudFrontDefaultCertificate: true },
      });
      const sent = await update(live(), next, prev);
      expect(sent.CustomErrorResponses.Items[0].ErrorCachingMinTTL).toBe(300);
      expect(sent.Origins.Items[0].S3OriginConfig.OriginAccessIdentity).toBe('');
      expect(sent.Restrictions).toEqual({ GeoRestriction: { RestrictionType: 'none', Quantity: 0 } });
      expect(sent.ViewerCertificate).toEqual({ CloudFrontDefaultCertificate: true, MinimumProtocolVersion: 'TLSv1' });
    });

    it.each([
      ['none', {}, { ResponsePagePath: '', ResponseCode: '' }],
      ['both', { ResponsePagePath: '/e.html', ResponseCode: 200 }, { ResponsePagePath: '/e.html', ResponseCode: 200 }],
    ])(
      'sends the page and code UpdateDistribution requires of an error response declaring %s (#9844)',
      async (_what, declared, expected) => {
        const next = config({
          Comment: 'changed',
          CustomErrorResponses: [{ ErrorCode: 403, ErrorCachingMinTTL: 6, ...declared }],
        });
        const sent = await update(live(), next, next);
        expect(sent.CustomErrorResponses).toEqual({
          Quantity: 1,
          Items: [{ ErrorCode: 403, ErrorCachingMinTTL: 6, ...expected }],
        });
      }
    );

    it('resets a ViewerCertificate removed outright to the default certificate with TLSv1', async () => {
      const prev = config({ ViewerCertificate: { CloudFrontDefaultCertificate: true, MinimumProtocolVersion: 'TLSv1' } });
      const sent = await update(live(), config(), prev);
      expect(sent.ViewerCertificate).toEqual({ CloudFrontDefaultCertificate: true, MinimumProtocolVersion: 'TLSv1' });
    });

    it("keeps an existing origin's live OriginSslProtocols (an older cdkd's create default included)", async () => {
      const older = live();
      (older['Origins'] as Sent).Items[0].CustomOriginConfig.OriginSslProtocols = {
        Quantity: 3,
        Items: ['TLSv1', 'TLSv1.1', 'TLSv1.2'],
      };
      const sent = await update(older, config({ Origins: [customOrigin()] }));
      expect(sent.Origins.Items[0].CustomOriginConfig.OriginSslProtocols).toEqual({
        Quantity: 3,
        Items: ['TLSv1', 'TLSv1.1', 'TLSv1.2'],
      });
    });

    it("gives an origin new in the update what CloudFront records at create (TLSv1-TLSv1.2), never SSLv3", async () => {
      // UpdateDistribution requires the member, so the update sends the value
      // an omitted create would have ended on.
      const sent = await update(live(), config({ Origins: [{ ...customOrigin(), Id: 'new' }] }));
      expect(sent.Origins.Items[0].CustomOriginConfig.OriginSslProtocols).toEqual({
        Quantity: 3,
        Items: ['TLSv1', 'TLSv1.1', 'TLSv1.2'],
      });
    });
  });

  describe('#7742 Lambda@Edge IncludeBody', () => {
    const ARN = 'arn:aws:lambda:us-east-1:123456789012:function:edge:1';
    const assoc = (extra: Bag = {}): Bag => ({ EventType: 'origin-request', LambdaFunctionARN: ARN, ...extra });
    const withAssociations = (defaultAssoc: Bag, orderedAssoc: Bag): Bag =>
      config({
        DefaultCacheBehavior: legacyBehavior({ LambdaFunctionAssociations: [defaultAssoc] }),
        CacheBehaviors: [legacyBehavior({ PathPattern: '/api/*', LambdaFunctionAssociations: [orderedAssoc] })],
      });
    const liveAssoc = (includeBody: boolean): Bag => ({
      Quantity: 1,
      Items: [{ EventType: 'origin-request', LambdaFunctionARN: ARN, IncludeBody: includeBody }],
    });
    const liveWith = (defaultBody: boolean, orderedBody: boolean): Bag => ({
      CallerReference: 'ref',
      Enabled: false,
      DefaultCacheBehavior: { TargetOriginId: 'web', LambdaFunctionAssociations: liveAssoc(defaultBody) },
      CacheBehaviors: {
        Quantity: 1,
        Items: [{ PathPattern: '/api/*', TargetOriginId: 'web', LambdaFunctionAssociations: liveAssoc(orderedBody) }],
      },
    });
    const bodies = (sent: Sent) => [
      sent.DefaultCacheBehavior.LambdaFunctionAssociations.Items[0].IncludeBody,
      sent.CacheBehaviors.Items[0].LambdaFunctionAssociations.Items[0].IncludeBody,
    ];
    const replayWarnings = () =>
      childLogger.warn.mock.calls.map((c) => String(c[0])).filter((w) => w.includes('without IncludeBody'));

    it('keeps the live IncludeBody when the template removes it, on both behaviors', async () => {
      const sent = await update(
        liveWith(true, true),
        withAssociations(assoc(), assoc()),
        withAssociations(assoc({ IncludeBody: true }), assoc({ IncludeBody: true }))
      );
      expect(bodies(sent)).toEqual([true, true]);
      expect(replayWarnings()).toHaveLength(0);
    });

    it('sends a declared IncludeBody over the live one', async () => {
      const sent = await update(
        liveWith(true, false),
        withAssociations(assoc({ IncludeBody: false }), assoc({ IncludeBody: true }))
      );
      expect(bodies(sent)).toEqual([false, true]);
    });

    it('matches the live association by path pattern and event type', async () => {
      const live = liveWith(true, false);
      const sent = await update(live, withAssociations(assoc(), assoc({ EventType: 'viewer-request' })));
      expect(bodies(sent)).toEqual([true, undefined]);
    });

    it('leaves IncludeBody omitted when nothing live matches (CloudFront records false)', async () => {
      const sent = await update(
        { CallerReference: 'ref', Enabled: false },
        withAssociations(assoc(), assoc())
      );
      expect(bodies(sent)).toEqual([undefined, undefined]);
    });

    const observed = (body: unknown): Bag => ({
      DistributionConfig: {
        DefaultCacheBehavior: { LambdaFunctionAssociations: [{ EventType: 'origin-request', IncludeBody: body }] },
        CacheBehaviors: [
          { PathPattern: '/api/*', LambdaFunctionAssociations: [{ EventType: 'origin-request', IncludeBody: body }] },
        ],
      },
    });

    it("on a rollback replay, restores the RESTORED record's snapshot over the failed deploy's value", async () => {
      const sent = await update(
        liveWith(true, true),
        withAssociations(assoc(), assoc()),
        withAssociations(assoc({ IncludeBody: true }), assoc({ IncludeBody: true })),
        { replayingState: true, restoredObservedProperties: observed(false) }
      );
      expect(bodies(sent)).toEqual([false, false]);
      expect(replayWarnings()).toHaveLength(0);
    });

    it.each([
      ['no snapshot', undefined],
      ['a masked value', observed('***')],
    ])('on a rollback replay with %s, keeps the live value and warns', async (_l, snapshot) => {
      const sent = await update(
        liveWith(true, true),
        withAssociations(assoc(), assoc()),
        withAssociations(assoc({ IncludeBody: true }), assoc({ IncludeBody: true })),
        { replayingState: true, restoredObservedProperties: snapshot }
      );
      expect(bodies(sent)).toEqual([true, true]);
      expect(replayWarnings()).toHaveLength(2);
    });

    it("on a rollback replay where nothing live matches (the failed deploy dropped the association), sends the snapshot's value", async () => {
      const sent = await update(
        { CallerReference: 'ref', Enabled: false },
        withAssociations(assoc(), assoc()),
        config(),
        { replayingState: true, restoredObservedProperties: observed(true) }
      );
      expect(bodies(sent)).toEqual([true, true]);
      expect(replayWarnings()).toHaveLength(0);
    });

    it('outside a replay, ignores a restored snapshot', async () => {
      const sent = await update(
        liveWith(true, true),
        withAssociations(assoc(), assoc()),
        withAssociations(assoc({ IncludeBody: true }), assoc({ IncludeBody: true })),
        { restoredObservedProperties: observed(false) }
      );
      expect(bodies(sent)).toEqual([true, true]);
    });
  });
});

describe('drift baseline of a geo restriction whose locations were dropped', () => {
  const geo = (GeoRestriction: Bag): Bag => ({
    DistributionConfig: { Enabled: true, Restrictions: { GeoRestriction } },
  });
  const LISTED = geo({ RestrictionType: 'whitelist', Locations: ['JP'] });
  const DROPPED = geo({ RestrictionType: 'whitelist' });
  const NONE = geo({ RestrictionType: 'none' });
  const settle = (after: Bag, read: Bag) =>
    withUnsentMembers(read, {
      logicalId: 'D',
      record: {
        physicalId: ID,
        resourceType: 'AWS::CloudFront::Distribution',
        properties: after,
        observedProperties: read,
        attributes: {},
        dependencies: [],
      },
      provider: new CloudFrontDistributionProvider(),
      readContext: undefined,
      read,
      keys: ['DistributionConfig'],
      before: [LISTED],
      earlierOf: () => LISTED,
    });

  it('takes the type cdkd sent, not the earlier one', async () => {
    expect((await settle(DROPPED, NONE)).baseline).toEqual(NONE);
  });

  it('keeps the earlier type where AWS holds another one than cdkd sent', async () => {
    const live = geo({ RestrictionType: 'blacklist', Locations: ['US'] });
    expect((await settle(DROPPED, live)).baseline).toMatchObject(DROPPED);
  });
});
