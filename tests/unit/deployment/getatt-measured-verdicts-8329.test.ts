import { describe, it, expect, vi } from 'vite-plus/test';
import {
  IntrinsicFunctionResolver,
  type ResolverContext,
} from '../../../src/deployment/intrinsic-function-resolver.js';
import { IntrinsicResolutionRefusalError } from '../../../src/utils/error-handler.js';
import { isMarkedNonRetryable } from '../../../src/deployment/retryable-errors.js';
import {
  CFN_REJECTED_GETATT_ATTRIBUTES,
  PHYSICAL_ID_ATTRIBUTES,
} from '../../../src/deployment/intrinsic-resolver/getatt-refusals.js';

vi.mock('../../../src/utils/logger.js', () => {
  const fns = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), child: () => fns };
  return { getLogger: () => fns };
});
vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({ sts: { send: vi.fn().mockResolvedValue({ Account: 'test-account' }) } }),
}));

function context(type: string, attributes: Record<string, string>, provisionedBy?: 'sdk' | 'cc-api') {
  const attributeHealer = vi.fn().mockResolvedValue({ kind: 'read', attributes: { Id: 'live' } });
  return {
    template: { Resources: { X: { Type: type, Properties: {} } } },
    resources: {
      X: {
        resourceType: type,
        physicalId: 'physical',
        properties: {},
        attributes,
        dependencies: [],
        provisionedBy,
      },
    },
    attributeHealer,
  } as ResolverContext;
}

function reads(attribute: string) {
  return [
    { 'Fn::GetAtt': ['X', attribute] },
    { 'Fn::GetAtt': `X.${attribute}` },
    { 'Fn::GetAtt': ['X', { 'Fn::Sub': attribute }] },
    { 'Fn::Sub': '${X.' + attribute + '}' },
  ];
}

describe('measured GetAtt verdicts (#8329)', () => {
  // Pin every measured row, including ones added after these probes. The
  // coverage parser tests independently require the six new rows to exist.
  it.each([...CFN_REJECTED_GETATT_ATTRIBUTES])('refuses %s before a cache hit or read-back', async (key) => {
    const [type, attribute] = key.split('.') as [string, string];
    for (const route of ['sdk', 'cc-api', undefined] as const) {
      for (const strictGetAtt of [false, true]) {
        const resolver = new IntrinsicFunctionResolver('us-east-1', { strictGetAtt });
        for (const attributes of [{}, { [attribute]: 'cached' }]) {
          const ctx = context(type, attributes, route);
          for (const read of reads(attribute)) {
            const error: unknown = await resolver.resolve(read, ctx).catch((e: unknown) => e);
            expect(error).toBeInstanceOf(IntrinsicResolutionRefusalError);
            expect(isMarkedNonRetryable(error)).toBe(true);
            const message = (error as Error).message;
            expect(message.includes('a nested stack supports only Outputs.<Key> attributes.')).toBe(
              type === 'AWS::CloudFormation::Stack'
            );
            expect(message).toContain(
              `Cannot resolve Fn::GetAtt [X, ${attribute}] for ${type}: CloudFormation does not support this attribute`
            );
          }
          expect(ctx.attributeHealer).not.toHaveBeenCalled();
        }
      }
    }
  });

  it.each([...PHYSICAL_ID_ATTRIBUTES])('resolves %s to the same value as Ref', async (key) => {
    const [type, attribute] = key.split('.') as [string, string];
    const resolver = new IntrinsicFunctionResolver('us-east-1');
    for (const route of ['sdk', 'cc-api', undefined] as const) {
      const ctx = context(type, {}, route);
      delete ctx.attributeHealer;
      const ref = await resolver.resolve({ Ref: 'X' }, ctx);
      expect(ref).toBe('physical');
      for (const read of reads(attribute)) {
        await expect(resolver.resolve(read, ctx)).resolves.toBe(ref);
      }
    }
  });

  it.each(['AWS::DocDB::DBCluster', 'AWS::ElasticLoadBalancingV2::ListenerCertificate'])(
    'keeps Ref independent of a rejected Id on %s',
    async (type) => {
      const resolver = new IntrinsicFunctionResolver('us-east-1');
      await expect(
        resolver.resolve({ Ref: 'X' }, context(type, { Id: 'cached' }, 'sdk'))
      ).resolves.toBe('physical');
    }
  );
});
