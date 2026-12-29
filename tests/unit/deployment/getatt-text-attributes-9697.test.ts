/**
 * CloudFormation answers these attributes as text while the property of the same name holds
 * objects. Measured us-east-1, 2026-12-29.
 */
import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';
import {
  IntrinsicFunctionResolver,
  type ResolverContext,
  resetAccountInfoCache,
} from '../../../src/deployment/intrinsic-function-resolver.js';
import { TEXT_ATTRIBUTE_SHAPES } from '../../../src/deployment/intrinsic-resolver/getatt/text-attributes.js';
import { SHAPE_MISMATCHED_GETATT_ATTRIBUTES } from '../../../src/provisioning/getatt-attributes.generated.js';

vi.mock('../../../src/utils/logger.js', () => {
  const fns = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), child: () => fns };
  return { getLogger: () => fns };
});
vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({ sts: { send: vi.fn().mockResolvedValue({ Account: '123456789012' }) } }),
}));

const INPUT = 'AWS::MediaLive::Input';
const BUS = 'AWS::Events::EventBus';
const policy = { Version: '2012-10-17', Statement: [{ Sid: 'a', Effect: 'Allow' }] };
const destination = (Ip: string) => ({
  Ip,
  Port: '5000',
  NetworkRoutes: [],
  Url: `udp://${Ip}:5000`,
});

const resolveWith = (
  type: string,
  record: Record<string, unknown>,
  value: unknown,
  live?: Record<string, unknown>
) =>
  new IntrinsicFunctionResolver('us-east-1').resolve(value, {
    template: { Resources: { X: { Type: type, Properties: {} } } },
    resources: {
      X: {
        physicalId: 'x',
        resourceType: type,
        properties: {},
        attributes: {},
        dependencies: [],
        ...record,
      },
    },
    ...(live && {
      attributeHealer: Object.assign(async () => ({ kind: 'not-attempted' as const }), {
        readProperties: async () => live,
      }),
    }),
  } as unknown as ResolverContext);
const att = (name: string) => ({ 'Fn::GetAtt': ['X', name] });

describe('an attribute CloudFormation answers as text', () => {
  beforeEach(() => resetAccountInfoCache());

  it('has a row for every attribute whose shape differs from its property', () => {
    const rows = Object.fromEntries(
      Object.entries(TEXT_ATTRIBUTE_SHAPES).map(([type, row]) => [type, Object.keys(row).sort()])
    );
    expect(rows).toEqual(SHAPE_MISMATCHED_GETATT_ATTRIBUTES);
  });

  it.each(['Destinations', 'Sources'])('MediaLive input %s is the list of URLs', async (name) => {
    const record = {
      provisionedBy: 'cc-api',
      attributes: { [name]: [destination('192.0.2.1'), destination('192.0.2.2')] },
    };
    const urls = ['udp://192.0.2.1:5000', 'udp://192.0.2.2:5000'];
    await expect(resolveWith(INPUT, record, att(name))).resolves.toEqual(urls);
    await expect(resolveWith(INPUT, record, { 'Fn::Join': ['|', att(name)] })).resolves.toBe(
      urls.join('|')
    );
    await expect(resolveWith(INPUT, record, { 'Fn::Select': [1, att(name)] })).resolves.toBe(
      urls[1]
    );
  });

  it.each([
    ['its read-back', { properties: { Policy: policy }, observedProperties: { Policy: policy } }, undefined],
    ['a live read', { properties: { Policy: policy } }, { Policy: policy }],
    ['a Cloud Control model', { provisionedBy: 'cc-api', attributes: { Policy: policy } }, undefined],
    ['a document already held as text', { attributes: { Policy: JSON.stringify(policy) } }, undefined],
  ])('an event bus Policy is JSON text from %s', async (_label, record, live) => {
    const text = JSON.stringify(policy);
    await expect(resolveWith(BUS, record, att('Policy'), live)).resolves.toBe(text);
    await expect(
      resolveWith(BUS, record, { 'Fn::Sub': ['p=${P}', { P: att('Policy') }] }, live)
    ).resolves.toBe(`p=${text}`);
  });

  it('a member of the policy, and another attribute of the same type, keep their value', async () => {
    const record = { properties: {}, observedProperties: { Policy: policy } };
    await expect(resolveWith(BUS, record, att('Policy.Version'))).resolves.toBe('2012-10-17');
    const input = { provisionedBy: 'cc-api', attributes: { InputSourceType: 'STATIC' } };
    await expect(resolveWith(INPUT, input, att('InputSourceType'))).resolves.toBe('STATIC');
  });
});
