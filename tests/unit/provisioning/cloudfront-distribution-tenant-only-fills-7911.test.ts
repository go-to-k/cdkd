/**
 * go-to-k/cdkd#7911: every update of a multi-tenant (`ConnectionMode:
 * tenant-only`) distribution was refused ("You can't specify the
 * TrustedSigners field for a multi-tenant distribution"), because the update
 * filled members such a distribution does not support.
 *
 * The invariant, generated over template shapes and every top-level removal:
 * each member path the `UpdateDistribution` request carries is one the live
 * read of the distribution carries or one the template declares. `LIVE` is
 * `GetDistributionConfig` of a tenant-only distribution verbatim (us-east-1,
 * 2026-12-09); `REFUSED` lists the members `UpdateDistribution` refused on it,
 * each sent alone at its off value against that read.
 */
import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';

const mockSend = vi.fn();

vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({
    cloudFront: { send: mockSend, config: { region: () => Promise.resolve('us-east-1') } },
  }),
}));

vi.mock('../../../src/utils/logger.js', () => {
  const logger = {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    child: vi.fn(function (this: unknown) {
      return this;
    }),
  };
  return { getLogger: () => logger };
});

import { CloudFrontDistributionProvider } from '../../../src/provisioning/providers/cloudfront-distribution-provider.js';
import { REMOVAL_RESET_DEFAULTS } from '../../../src/provisioning/providers/cloudfront-distribution/shared.js';

const POLICY = '658327ea-f89d-4fab-a63d-7e88639e58f6';

const liveBehavior = (extra: Record<string, unknown>) => ({
  ...extra,
  TargetOriginId: 'o1',
  TrustedKeyGroups: { Enabled: false, Quantity: 0 },
  ViewerProtocolPolicy: 'allow-all',
  AllowedMethods: {
    Quantity: 2,
    Items: ['HEAD', 'GET'],
    CachedMethods: { Quantity: 2, Items: ['HEAD', 'GET'] },
  },
  Compress: false,
  LambdaFunctionAssociations: { Quantity: 0 },
  FunctionAssociations: { Quantity: 0 },
  FieldLevelEncryptionId: '',
  CachePolicyId: POLICY,
  GrpcConfig: { Enabled: false },
});

const originTail = {
  ConnectionAttempts: 3,
  ConnectionTimeout: 10,
  OriginShield: { Enabled: false },
  OriginAccessControlId: '',
};

/** GetDistributionConfig of a tenant-only distribution, us-east-1, 2026-12-09. */
const LIVE: Record<string, unknown> = {
  CallerReference: 'b8-7911-probe-1',
  DefaultRootObject: '',
  Origins: {
    Quantity: 2,
    Items: [
      {
        Id: 's3',
        DomainName: 'b8-7911-nonexistent.s3.us-east-1.amazonaws.com',
        OriginPath: '',
        CustomHeaders: { Quantity: 0 },
        S3OriginConfig: { OriginAccessIdentity: '', OriginReadTimeout: 30 },
        ...originTail,
      },
      {
        Id: 'o1',
        DomainName: 'example.com',
        OriginPath: '',
        CustomHeaders: { Quantity: 0 },
        CustomOriginConfig: {
          HTTPPort: 80,
          HTTPSPort: 443,
          OriginProtocolPolicy: 'https-only',
          OriginSslProtocols: { Quantity: 3, Items: ['TLSv1', 'TLSv1.1', 'TLSv1.2'] },
          OriginReadTimeout: 30,
          OriginKeepaliveTimeout: 5,
        },
        ...originTail,
      },
    ],
  },
  OriginGroups: { Quantity: 0 },
  DefaultCacheBehavior: liveBehavior({}),
  CacheBehaviors: { Quantity: 1, Items: [liveBehavior({ PathPattern: '/x/*' })] },
  CustomErrorResponses: {
    Quantity: 1,
    Items: [
      { ErrorCode: 404, ResponsePagePath: '/e.html', ResponseCode: '404', ErrorCachingMinTTL: 300 },
    ],
  },
  Comment: 'probe-cer2',
  Logging: { Enabled: false, IncludeCookies: false, Bucket: '', Prefix: '' },
  Enabled: true,
  ViewerCertificate: {
    CloudFrontDefaultCertificate: true,
    SSLSupportMethod: 'sni-only',
    MinimumProtocolVersion: 'TLSv1.2_2021',
    CertificateSource: 'cloudfront',
  },
  Restrictions: { GeoRestriction: { RestrictionType: 'none', Quantity: 0 } },
  WebACLId: '',
  HttpVersion: 'http2',
  TenantConfig: {
    ParameterDefinitions: [
      {
        Name: 'p1',
        Definition: { StringSchema: { Comment: 'c1', DefaultValue: 'd1', Required: false } },
      },
    ],
  },
  ConnectionMode: 'tenant-only',
};

/**
 * Members `UpdateDistribution` refused on that distribution ("You can't
 * specify the <name> field for a multi-tenant distribution"), each sent alone
 * at its off value. `ForwardedValues` / `MinTTL` only reach a request on a
 * behavior without a cache policy, which the API refuses first.
 */
const REFUSED = [
  'TrustedSigners',
  'SmoothStreaming',
  'ForwardedValues',
  'MinTTL',
  'PriceClass',
  'IsIPV6Enabled',
  'Aliases',
  'Staging',
  'ContinuousDeploymentPolicyId',
];

/** Sparse CFn behavior / origins, as an L1 template carries them. */
const behavior = (extra: Record<string, unknown> = {}) => ({
  TargetOriginId: 'o1',
  ViewerProtocolPolicy: 'allow-all',
  CachePolicyId: POLICY,
  ...extra,
});
const ORIGINS = [
  {
    Id: 's3',
    DomainName: 'b8-7911-nonexistent.s3.us-east-1.amazonaws.com',
    S3OriginConfig: {},
  },
  { Id: 'o1', DomainName: 'example.com', CustomOriginConfig: { OriginProtocolPolicy: 'https-only' } },
];
const TENANT_CONFIG = {
  ParameterDefinitions: [
    {
      Name: 'p1',
      Definition: { StringSchema: { Required: false, Comment: 'c1', DefaultValue: 'd1' } },
    },
  ],
};
const BASE: Record<string, unknown> = {
  Enabled: true,
  ConnectionMode: 'tenant-only',
  Comment: 'b8-7911',
  Origins: ORIGINS,
  DefaultCacheBehavior: behavior(),
  CacheBehaviors: [behavior({ PathPattern: '/x/*' })],
  CustomErrorResponses: [{ ErrorCode: 404, ResponsePagePath: '/e.html', ResponseCode: '404' }],
  TenantConfig: TENANT_CONFIG,
  ViewerCertificate: { CloudFrontDefaultCertificate: true, MinimumProtocolVersion: 'TLSv1.2_2021' },
};

interface Case {
  name: string;
  next: Record<string, unknown>;
  prev: Record<string, unknown>;
}

const CASES: Case[] = [
  { name: 'Comment-only change', next: { ...BASE, Comment: 'changed' }, prev: BASE },
  {
    name: 'StringSchema.Comment removed',
    next: {
      ...BASE,
      TenantConfig: {
        ParameterDefinitions: [
          { Name: 'p1', Definition: { StringSchema: { Required: false, DefaultValue: 'd1' } } },
        ],
      },
    },
    prev: BASE,
  },
  { name: 'ParameterDefinitions removed', next: { ...BASE, TenantConfig: {} }, prev: BASE },
  {
    name: 'new cache behavior',
    next: {
      ...BASE,
      CacheBehaviors: [behavior({ PathPattern: '/x/*' }), behavior({ PathPattern: '/y/*' })],
    },
    prev: BASE,
  },
  {
    name: 'new custom origin',
    next: {
      ...BASE,
      Origins: [
        ...ORIGINS,
        { Id: 'o2', DomainName: 'example.org', CustomOriginConfig: { OriginProtocolPolicy: 'https-only' } },
      ],
    },
    prev: BASE,
  },
  {
    name: 'AllowedMethods without CachedMethods',
    next: {
      ...BASE,
      DefaultCacheBehavior: behavior({ AllowedMethods: ['GET', 'HEAD', 'OPTIONS'] }),
    },
    prev: BASE,
  },
  // Every top-level member with a removal default, removed since the previous template.
  ...Object.keys(REMOVAL_RESET_DEFAULTS)
    .filter((key) => key !== 'Comment')
    .map((key) => ({
      name: `${key} removed from the template`,
      next: Object.fromEntries(Object.entries(BASE).filter(([k]) => k !== key)),
      prev: { ...BASE, [key]: structuredClone(REMOVAL_RESET_DEFAULTS[key]) },
    })),
];

/**
 * Every member path of `value`, with list elements as `[]` and the cache
 * behaviors / origins collapsed onto one level each, so a request member is
 * matched against the same member of any live behavior or origin.
 */
function memberPaths(value: unknown): Set<string> {
  const paths = new Set<string>();
  const walk = (v: unknown, prefix: string): void => {
    if (Array.isArray(v)) {
      for (const item of v) walk(item, `${prefix}[]`);
      return;
    }
    if (v === null || typeof v !== 'object') return;
    for (const [key, child] of Object.entries(v as Record<string, unknown>)) {
      // The read omits an empty `Items`; sending `Items: []` is accepted
      // (measured on the same distribution), so it is no member of its own.
      if (Array.isArray(child) && child.length === 0) continue;
      const path = (prefix === '' ? key : `${prefix}.${key}`)
        .replace(/^(DefaultCacheBehavior|CacheBehaviors\.Items\[\])(?=\.|$)/, 'Behavior')
        .replace(/^Origins\.Items\[\](?=\.|$)/, 'Origin');
      paths.add(path);
      walk(child, path);
    }
  };
  walk(value, '');
  return paths;
}

/**
 * Member names the CFn-to-SDK conversion writes for a member the template
 * DECLARES (a rename, or the `{ Quantity, Items }` wrapper): a converted path
 * ending in one of these, or in a name the raw template spells, is the
 * template's. Any other member the conversion adds is a fill, and must be one
 * the live read carries.
 */
const CONVERSION_NAMES = new Set([
  'Quantity',
  'Items',
  'CustomHeaders',
  'OriginSslProtocols',
  'IsIPV6Enabled',
  'ACMCertificateArn',
  'SSLSupportMethod',
  'IAMCertificateId',
]);

function keyNames(value: unknown, names = new Set<string>()): Set<string> {
  if (Array.isArray(value)) value.forEach((v) => keyNames(v, names));
  else if (value !== null && typeof value === 'object') {
    for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
      names.add(key);
      keyNames(child, names);
    }
  }
  return names;
}

const leaf = (path: string): string => path.slice(path.lastIndexOf('.') + 1).replace(/\[\]$/, '');

const named = (paths: Set<string>, name: string): string[] =>
  [...paths].filter((p) => p === name || p.endsWith(`.${name}`));

describe('a tenant-only distribution update sends only members the live read or the template carries (#7911)', () => {
  let provider: CloudFrontDistributionProvider;

  beforeEach(() => {
    mockSend.mockReset();
    provider = new CloudFrontDistributionProvider();
  });

  async function request(
    live: Record<string, unknown>,
    next: Record<string, unknown>,
    prev: Record<string, unknown>
  ): Promise<Record<string, unknown>> {
    mockSend.mockReset();
    mockSend.mockImplementation((cmd: { constructor: { name: string } }) => {
      if (cmd.constructor.name === 'GetDistributionConfigCommand') {
        return Promise.resolve({ ETag: 'E1', DistributionConfig: structuredClone(live) });
      }
      if (cmd.constructor.name === 'GetDistributionCommand') {
        return Promise.resolve({ Distribution: { Id: 'E1', DomainName: 'd.cloudfront.net' } });
      }
      return Promise.resolve({});
    });
    await provider.update(
      'D',
      'E35T4GRFG56NOL',
      'AWS::CloudFront::Distribution',
      { DistributionConfig: next },
      { DistributionConfig: prev }
    );
    const sent = mockSend.mock.calls
      .map((c) => c[0] as { constructor: { name: string }; input: Record<string, unknown> })
      .filter((c) => c.constructor.name === 'UpdateDistributionCommand');
    expect(sent).toHaveLength(1);
    return sent[0]!.input['DistributionConfig'] as Record<string, unknown>;
  }

  it.each(CASES)('$name', async ({ next, prev }) => {
    const sent = memberPaths(await request(LIVE, next, prev));
    const declaredNames = keyNames(next);
    const declared = [...memberPaths(provider.convertToSdkFormat(next))].filter(
      (p) => declaredNames.has(leaf(p)) || CONVERSION_NAMES.has(leaf(p))
    );
    const allowed = new Set([...memberPaths(LIVE), ...declared]);
    expect([...sent].filter((p) => !allowed.has(p))).toEqual([]);
    for (const name of REFUSED) expect(named(sent, name)).toEqual([]);
  });

  it('covers every member a removal resets, beside the template shapes', () => {
    expect(CASES.length).toBeGreaterThanOrEqual(6 + Object.keys(REMOVAL_RESET_DEFAULTS).length - 1);
  });

  it('still sends a member the template declares (AWS refuses it, as CloudFormation would)', async () => {
    const sent = await request(
      LIVE,
      { ...BASE, DefaultCacheBehavior: behavior({ SmoothStreaming: false }) },
      BASE
    );
    expect((sent['DefaultCacheBehavior'] as Record<string, unknown>)['SmoothStreaming']).toBe(false);
  });

  it('fills the first custom origin of a distribution whose live origins are all S3', async () => {
    const live = {
      ...LIVE,
      Origins: { Quantity: 1, Items: [(LIVE['Origins'] as { Items: unknown[] }).Items[0]] },
    };
    const sent = await request(live, BASE, BASE);
    const o1 = (sent['Origins'] as { Items: Record<string, unknown>[] }).Items.find(
      (o) => o['Id'] === 'o1'
    )!;
    expect(o1['CustomOriginConfig']).toMatchObject({
      OriginReadTimeout: 30,
      OriginKeepaliveTimeout: 5,
      OriginSslProtocols: { Quantity: 3, Items: ['TLSv1', 'TLSv1.1', 'TLSv1.2'] },
    });
  });

  it('a standard distribution keeps every fill (the live read decides only for tenant-only)', async () => {
    const live = Object.fromEntries(Object.entries(LIVE).filter(([k]) => k !== 'ConnectionMode'));
    const next = Object.fromEntries(Object.entries(BASE).filter(([k]) => k !== 'ConnectionMode'));
    const sent = await request(live, next, next);
    expect(sent['DefaultCacheBehavior']).toMatchObject({
      SmoothStreaming: false,
      TrustedSigners: { Enabled: false, Quantity: 0 },
    });
    const direct = await request({ ...live, ConnectionMode: 'direct' }, next, {
      ...next,
      PriceClass: 'PriceClass_100',
    });
    expect(direct['PriceClass']).toBe('PriceClass_All');
  });
});
