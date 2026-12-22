import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';
import {
  IntrinsicFunctionResolver,
  cfnRefValueFromPhysicalId,
  refStateLookupFromResource,
  resetAccountInfoCache,
  type RedactedAttributeRead,
  type ResolverContext,
} from '../../../src/deployment/intrinsic-function-resolver.js';
import { SECRET_MASK } from '../../../src/deployment/secret-redaction.js';
import type { CloudFormationTemplate } from '../../../src/types/resource.js';
import type { ResourceState } from '../../../src/types/state.js';

vi.mock('../../../src/utils/logger.js', () => ({
  getLogger: () => ({
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    child: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }),
  }),
}));

vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({
    sts: { send: vi.fn().mockResolvedValue({ Account: '123456789012' }) },
  }),
}));

const TABLE_TYPE = 'AWS::S3Tables::Table';
const TABLE_COMPOSITE = 'arn:aws:s3tables:us-east-1:123456789012:bucket/b|ns_zz2847|orders_zz2847';
const TABLE_ARN =
  'arn:aws:s3tables:us-east-1:123456789012:bucket/b/table/6f1f5a90-2847-4b1a-9d6f-zz2847zz';

function contextFor(
  record: Partial<ResourceState> & { resourceType?: string },
  redactedAttributeReads?: RedactedAttributeRead[]
): ResolverContext {
  const resourceType = record.resourceType ?? TABLE_TYPE;
  const template: CloudFormationTemplate = {
    Resources: { T: { Type: resourceType, Properties: {} } },
  };
  return {
    template,
    resources: {
      T: {
        physicalId: record.physicalId ?? TABLE_COMPOSITE,
        resourceType,
        properties: record.properties ?? {},
        ...(record.attributes && { attributes: record.attributes }),
        dependencies: [],
      },
    },
    ...(redactedAttributeReads && { redactedAttributeReads }),
  };
}

describe('refStateLookupFromResource refuses to serve a masked Ref value (#2847)', () => {
  it('skips a masked leaf and reports the key, so the caller falls back instead of returning ***', () => {
    const reported: string[] = [];
    const lookup = refStateLookupFromResource(
      { attributes: { TableARN: SECRET_MASK } },
      (key) => reported.push(key)
    );

    expect(lookup(['TableARN'])).toBeUndefined();
    expect(reported).toEqual(['TableARN']);
  });

  it('serves an ORDINARY value and reports nothing — the other direction', () => {
    const reported: string[] = [];
    const lookup = refStateLookupFromResource(
      { attributes: { TableARN: TABLE_ARN } },
      (key) => reported.push(key)
    );

    expect(lookup(['TableARN'])).toBe(TABLE_ARN);
    expect(reported).toEqual([]);
  });

  it('falls through a masked properties leaf to a LIVE attributes leaf and reports nothing', () => {
    const reported: string[] = [];
    const lookup = refStateLookupFromResource(
      { properties: { TableARN: SECRET_MASK }, attributes: { TableARN: TABLE_ARN } },
      (key) => reported.push(key)
    );

    expect(lookup(['TableARN'])).toBe(TABLE_ARN);
    expect(reported).toEqual([]);
  });

  it('reports nothing for an ABSENT key, so the pre-existing graceful degradation is untouched', () => {
    const reported: string[] = [];
    const lookup = refStateLookupFromResource({ properties: {}, attributes: {} }, (key) =>
      reported.push(key)
    );

    expect(lookup(['RepositoryId'])).toBeUndefined();
    expect(reported).toEqual([]);
  });

  it('WITH NO CALLBACK, hands back the mask exactly as it did before #2847', () => {
    const refValue = cfnRefValueFromPhysicalId(
      TABLE_TYPE,
      TABLE_COMPOSITE,
      refStateLookupFromResource({ attributes: { TableARN: SECRET_MASK } })
    );

    expect(refValue).toBe(SECRET_MASK);
    expect(refValue).not.toBe(TABLE_COMPOSITE);
  });
});

describe('resolveRef records a redacted read instead of shipping the mask (#2847)', () => {
  let resolver: IntrinsicFunctionResolver;

  beforeEach(() => {
    resolver = new IntrinsicFunctionResolver('us-east-1');
    resetAccountInfoCache();
  });

  it('resolves a masked S3Tables TableARN to something other than the mask, and NOTES the read', async () => {
    const redactedAttributeReads: RedactedAttributeRead[] = [];
    const context = contextFor({ attributes: { TableARN: SECRET_MASK } }, redactedAttributeReads);

    const value = await resolver.resolve({ Ref: 'T' }, context);

    expect(value).not.toBe(SECRET_MASK);
    expect(redactedAttributeReads.map((read) => read.display)).toEqual([
      'Ref T (state key TableARN)',
    ]);
  });

  it('records the read ONCE however many times the same Ref is resolved', async () => {
    const redactedAttributeReads: RedactedAttributeRead[] = [];
    const context = contextFor({ attributes: { TableARN: SECRET_MASK } }, redactedAttributeReads);

    await resolver.resolve({ Ref: 'T' }, context);
    await resolver.resolve({ Ref: 'T' }, context);

    expect(redactedAttributeReads.map((read) => read.display)).toEqual([
      'Ref T (state key TableARN)',
    ]);
  });

  it('resolves an ORDINARY TableARN normally and records nothing', async () => {
    const redactedAttributeReads: RedactedAttributeRead[] = [];
    const context = contextFor({ attributes: { TableARN: TABLE_ARN } }, redactedAttributeReads);

    const value = await resolver.resolve({ Ref: 'T' }, context);

    expect(value).toBe(TABLE_ARN);
    expect(redactedAttributeReads).toEqual([]);
  });

  it.each([
    ['AWS::Backup::BackupSelection', 'SelectionId', 'sel-2847_plan-2847'],
    ['AWS::CodeCommit::Repository', 'RepositoryId', 'repo-name-2847'],
    ['AWS::AppSync::DataSource', 'DataSourceArn', 'abcd1234|ds2847'],
  ])(
    'covers the %s recovery branch too — one masked key, one recorded read',
    async (resourceType, key, physicalId) => {
      const redactedAttributeReads: RedactedAttributeRead[] = [];
      const context = contextFor(
        { resourceType, physicalId, attributes: { [key]: SECRET_MASK } },
        redactedAttributeReads
      );

      const value = await resolver.resolve({ Ref: 'T' }, context);

      expect(value).not.toBe(SECRET_MASK);
      expect(redactedAttributeReads.map((read) => read.display)).toEqual([
        `Ref T (state key ${key})`,
      ]);
      expect(redactedAttributeReads[0]?.kind).toBe('ref-state-key');
      expect(redactedAttributeReads[0]?.logicalId).toBe('T');
      expect(redactedAttributeReads[0]?.key).toBe(key);
    }
  );

  describe('AWS::Glue::Table DatabaseName anchor', () => {
    it('records a read when the anchor of a `|`-bearing id is masked', async () => {
      const redactedAttributeReads: RedactedAttributeRead[] = [];
      const context = contextFor(
        {
          resourceType: 'AWS::Glue::Table',
          physicalId: 'mydb|a|b',
          properties: { DatabaseName: SECRET_MASK },
        },
        redactedAttributeReads
      );

      const value = await resolver.resolve({ Ref: 'T' }, context);

      expect(value).toBe('a|b');
      expect(redactedAttributeReads.map((read) => read.display)).toEqual([
        'Ref T (state key DatabaseName)',
      ]);
    });

    it('anchors on a clean attribute beside a masked property when no bag is declared', async () => {
      const context = contextFor({
        resourceType: 'AWS::Glue::Table',
        physicalId: 'x|y|t',
        properties: { DatabaseName: SECRET_MASK },
        attributes: { DatabaseName: 'x|y' },
      });

      await expect(resolver.resolve({ Ref: 'T' }, context)).resolves.toBe('t');
    });

    it('leaves another type serving the first mask beside a clean attribute', () => {
      const lookup = refStateLookupFromResource({
        properties: { TableName: SECRET_MASK },
        attributes: { TableName: 'orders' },
      });
      expect(lookup(['TableName'])).toBe(SECRET_MASK);
      expect(lookup(['TableName'], { preferCleanValue: true })).toBe('orders');
    });

    it.each([
      ['123456789012|mydb|orders', 'mydb', 'orders'],
      ['123456789012|x|y|t', 'x|y', 't'],
      ['123456789012|mydb|a|b', 'mydb', 'a|b'],
    ])('places the table name in the Cloud Control id %s', async (physicalId, db, table) => {
      const context = contextFor({
        resourceType: 'AWS::Glue::Table',
        physicalId,
        properties: { CatalogId: '123456789012', DatabaseName: db },
      });

      await expect(resolver.resolve({ Ref: 'T' }, context)).resolves.toBe(table);
    });

    it('serves the MASK, not a guess, when no bag is declared', async () => {
      const context = contextFor({
        resourceType: 'AWS::Glue::Table',
        physicalId: 'x|y|t',
        properties: { DatabaseName: SECRET_MASK },
      });

      await expect(resolver.resolve({ Ref: 'T' }, context)).resolves.toBe(SECRET_MASK);
    });

    it('records nothing for a two-segment id, masked anchor or not', async () => {
      const redactedAttributeReads: RedactedAttributeRead[] = [];
      const context = contextFor(
        {
          resourceType: 'AWS::Glue::Table',
          physicalId: 'mydb|orders',
          properties: { DatabaseName: SECRET_MASK },
        },
        redactedAttributeReads
      );

      await expect(resolver.resolve({ Ref: 'T' }, context)).resolves.toBe('orders');
      expect(redactedAttributeReads).toEqual([]);
    });
  });

  it('serves the MASK when the context declares no redactedAttributeReads bag', async () => {
    const context = contextFor({ attributes: { TableARN: SECRET_MASK } });

    await expect(resolver.resolve({ Ref: 'T' }, context)).resolves.toBe(SECRET_MASK);
  });

  it('reports the FIRST masked key when several of the looked-up keys are masked', () => {
    const reported: string[] = [];
    const lookup = refStateLookupFromResource(
      { properties: { TableName: SECRET_MASK, Name: SECRET_MASK } },
      (key) => reported.push(key)
    );

    expect(lookup(['TableName', 'Name'])).toBeUndefined();
    expect(reported).toEqual(['TableName']);
  });

  it('keeps BOTH entries when an attribute read RENDERS identically to a Ref one', async () => {
    // The renders collide on purpose; the attribute read must go first so display-only dedup drops
    // the Ref one.
    const redactedAttributeReads: RedactedAttributeRead[] = [];
    const template: CloudFormationTemplate = {
      Resources: {
        'Ref Foo': { Type: 'Custom::Thing', Properties: {} },
        'Foo.Bar': { Type: TABLE_TYPE, Properties: {} },
      },
    };
    const context: ResolverContext = {
      template,
      resources: {
        'Ref Foo': {
          physicalId: 'cr-phys',
          resourceType: 'Custom::Thing',
          properties: {},
          attributes: { 'Bar (state key TableARN)': SECRET_MASK },
          dependencies: [],
        },
        'Foo.Bar': {
          physicalId: TABLE_COMPOSITE,
          resourceType: TABLE_TYPE,
          properties: {},
          attributes: { TableARN: SECRET_MASK },
          dependencies: [],
        },
      },
      redactedAttributeReads,
    };

    await resolver.resolve({ 'Fn::GetAtt': ['Ref Foo', 'Bar (state key TableARN)'] }, context);
    await resolver.resolve({ Ref: 'Foo.Bar' }, context);

    expect(redactedAttributeReads.map((read) => read.display)).toEqual([
      'Ref Foo.Bar (state key TableARN)',
      'Ref Foo.Bar (state key TableARN)',
    ]);
    expect(redactedAttributeReads.map((read) => read.kind)).toEqual([
      'attribute',
      'ref-state-key',
    ]);
  });

  it('still collapses a genuine repeat of the SAME structured entry', async () => {
    const redactedAttributeReads: RedactedAttributeRead[] = [];
    const context = contextFor({ attributes: { TableARN: SECRET_MASK } }, redactedAttributeReads);

    await resolver.resolve({ Ref: 'T' }, context);
    await resolver.resolve({ Ref: 'T' }, context);
    await resolver.resolve({ Ref: 'T' }, context);

    expect(redactedAttributeReads).toHaveLength(1);
  });
});
