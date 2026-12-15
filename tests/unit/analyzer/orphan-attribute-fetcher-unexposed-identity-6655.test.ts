import { describe, it, expect, vi } from 'vite-plus/test';
import { CFN_REJECTED_GETATT_ATTRIBUTES } from '../../../src/deployment/intrinsic-resolver/getatt-refusals.js';
import { rewriteResourceReferences } from '../../../src/analyzer/orphan-rewriter.js';
import { AttributeFetcher } from '../../../src/analyzer/orphan-rewriter/attribute-fetcher.js';
import type { ProviderRegistry } from '../../../src/provisioning/provider-registry.js';
import type { ResourceState } from '../../../src/types/state.js';

vi.mock('../../../src/utils/logger.js', () => {
  const fns = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), child: () => fns };
  return { getLogger: () => fns };
});

/**
 * go-to-k/cdkd#6655: `cdkd orphan` substitutes a sibling's `Fn::GetAtt` to the
 * orphan outside the resolver, so the unexposed-identity refusal is applied at
 * the fetcher too: neither the live read, the record nor the `--force` cache
 * fallback may write an id CloudFormation would not have resolved.
 */
const record = (resourceType: string, attributes: Record<string, unknown>): ResourceState => ({
  physicalId: 'phys-x',
  resourceType,
  properties: {},
  attributes,
  dependencies: [],
});

const fetcherWith = (orphan: ResourceState, force: boolean) => {
  const getAttribute = vi.fn(async (_p: string, _t: string, attr: string) => `live-${attr}`);
  const registry = {
    getProviderFor: vi.fn(() => ({ provider: { getAttribute } })),
  } as unknown as ProviderRegistry;
  return {
    fetcher: new AttributeFetcher({ X: orphan }, registry, { force }),
    getAttribute,
    getProviderFor: registry.getProviderFor,
  };
};

describe('cdkd orphan: GetAtt of an unexposed recorded identity id (#6655)', () => {
  it.each([false, true])(
    'TableId is refused without a live read (force=%s)',
    async (force) => {
      const { fetcher, getAttribute } = fetcherWith(
        record('AWS::DynamoDB::Table', { TableId: 'tid', Arn: 'arn:t' }),
        force
      );
      await expect(fetcher.getAtt('X', 'TableId')).resolves.toEqual({
        ok: false,
        reason:
          'CloudFormation does not expose TableId as an attribute of AWS::DynamoDB::Table; ' +
          'cdkd records it for its own identity checks only',
      });
      expect(getAttribute).not.toHaveBeenCalled();
    }
  );

  it('an exposed identity id (RoleId) still resolves through the live read', async () => {
    const { fetcher, getAttribute } = fetcherWith(
      record('AWS::IAM::Role', { RoleId: 'AROAEXAMPLE' }),
      false
    );
    const result = await fetcher.getAtt('X', 'RoleId');
    expect(result.ok).toBe(true);
    expect(getAttribute).toHaveBeenCalledOnce();
  });

  it('a non-identity attribute of the same type is unchanged', async () => {
    const { fetcher, getAttribute } = fetcherWith(
      record('AWS::DynamoDB::Table', { TableId: 'tid', StreamArn: 'arn:s' }),
      false
    );
    const result = await fetcher.getAtt('X', 'StreamArn');
    expect(result.ok).toBe(true);
    expect(getAttribute).toHaveBeenCalledOnce();
  });
});

describe('cdkd orphan: CloudFormation-rejected attributes (#8329)', () => {
  it.each([...CFN_REJECTED_GETATT_ATTRIBUTES])('never substitutes %s, even with --force', async (key) => {
    const [type, attribute] = key.split('.') as [string, string];
    for (const force of [false, true]) {
      for (const provisionedBy of ['sdk', 'cc-api'] as const) {
        for (const attributes of [{}, { [attribute]: 'cached' }]) {
          const { fetcher, getAttribute, getProviderFor } = fetcherWith(
            { ...record(type, attributes), provisionedBy },
            force
          );
          await expect(fetcher.getAtt('X', attribute)).resolves.toMatchObject({
            ok: false,
            reason: expect.stringContaining(`CloudFormation does not support this attribute in Fn::GetAtt (${key})`),
          });
          expect(getAttribute).not.toHaveBeenCalled();
          expect(getProviderFor).not.toHaveBeenCalled();
        }
      }
    }
  });

  // A provider with no getAttribute would normally let --force splice a
  // cached value. Exercise both GetAtt spellings and Sub at the state boundary.
  it.each([...CFN_REJECTED_GETATT_ATTRIBUTES])('leaves %s unresolved in the rewritten state', async (key) => {
    const [type, attribute] = key.split('.') as [string, string];
    const getProviderFor = vi.fn(() => ({ provider: {} }));
    const registry = { getProviderFor } as unknown as ProviderRegistry;
    const properties = { Direct: { 'Fn::GetAtt': ['X', attribute] } };
    const attributes = { Short: { 'Fn::GetAtt': `X.${attribute}` } };
    const outputs = { Embedded: { 'Fn::Sub': 'before-${X.' + attribute + '}-after' } };
    const result = await rewriteResourceReferences(
      {
        version: 2,
        stackName: 'TestStack',
        region: 'us-east-1',
        lastModified: 0,
        resources: {
          X: record(type, { [attribute]: 'cached' }),
          Y: { ...record('AWS::S3::Bucket', structuredClone(attributes)), properties: structuredClone(properties) },
        },
        outputs: structuredClone(outputs),
      },
      ['X'],
      registry,
      { force: true }
    );

    expect(result.state.resources.Y?.properties).toEqual(properties);
    expect(result.state.resources.Y?.attributes).toEqual(attributes);
    expect(result.state.outputs).toEqual(outputs);
    expect(result.rewrites).toEqual([]);
    expect(result.unresolvable.map((item) => item.path).sort()).toEqual([
      'attributes.Short',
      'outputs.Embedded',
      'properties.Direct',
    ]);
    for (const item of result.unresolvable) {
      expect(item).toMatchObject({
        orphanLogicalId: 'X',
        attribute,
        reason: expect.stringContaining('--force leaves it unresolved'),
      });
    }
    expect(getProviderFor).not.toHaveBeenCalled();
  });

  it('still uses the --force cache for a supported attribute without a live reader', async () => {
    const registry = { getProviderFor: () => ({ provider: {} }) } as unknown as ProviderRegistry;
    const arn = 'arn:aws:s3:::ordinary-bucket';
    const fetcher = new AttributeFetcher({ X: record('AWS::S3::Bucket', { Arn: arn }) }, registry, { force: true });
    await expect(fetcher.getAtt('X', 'Arn')).resolves.toEqual({ ok: true, value: arn, fromCache: true });
  });
});
