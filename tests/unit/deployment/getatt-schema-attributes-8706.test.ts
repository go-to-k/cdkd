/**
 * go-to-k/cdkd#8706: an `Fn::GetAtt` name the type's schema cannot answer never
 * resolves to the physical id.
 *
 * Measured (us-east-1, 2026-12-20, executed CloudFormation stacks):
 * `[Instance, PrimaryNetworkInterfaceId]` failed with `Requested attribute
 * PrimaryNetworkInterfaceId does not exist in schema for AWS::EC2::Instance`;
 * `ImageId` / `SubnetId` (writable, not listed as attributes) resolved to the
 * declared values. cdkd served the instance id for both shapes.
 *
 * Generated over the committed schema bundle (`TOP_LEVEL_PROPERTIES`, every
 * registry type) and the resource specification (`@aws-cdk/aws-service-spec`),
 * not the instances alone.
 */
import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { gunzipSync } from 'node:zlib';
import {
  IntrinsicFunctionResolver,
  type ResolverContext,
  resetAccountInfoCache,
} from '../../../src/deployment/intrinsic-function-resolver.js';
import { IntrinsicResolutionRefusalError } from '../../../src/utils/error-handler.js';
import { isMarkedNonRetryable } from '../../../src/deployment/retryable-errors.js';
import { TOP_LEVEL_PROPERTIES } from '../../../src/provisioning/top-level-required.generated.js';
import { PROPERTY_COVERAGE_BY_TYPE } from '../../../src/provisioning/property-coverage.generated.js';
import { WRITABLE_GETATT_ATTRIBUTES } from '../../../src/provisioning/getatt-attributes.generated.js';
import {
  SPEC_ATTRIBUTES_OUTSIDE_SCHEMA,
  isAttributeOutsideSchema,
  isUnlistedWritableAttribute,
} from '../../../src/deployment/getatt-schema-attributes.js';
import { PHYSICAL_ID_ATTRIBUTES } from '../../../src/deployment/intrinsic-resolver/getatt-refusals.js';
import { getSnapshotTopLevelWriteOnlyProperties } from '../../../src/provisioning/write-only-properties.js';

const warnSpy = vi.hoisted(() => vi.fn());
vi.mock('../../../src/utils/logger.js', () => {
  const fns = { debug: vi.fn(), info: vi.fn(), warn: warnSpy, error: vi.fn(), child: () => fns };
  return { getLogger: () => fns };
});
vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({ sts: { send: vi.fn().mockResolvedValue({ Account: '123456789012' }) } }),
}));

/** Every resource type of the resource specification, with its attribute names. */
function specAttributes(): Map<string, string[]> {
  const require = createRequire(import.meta.url);
  const pkg = require.resolve('@aws-cdk/aws-service-spec/package.json');
  const db = JSON.parse(gunzipSync(readFileSync(resolve(dirname(pkg), 'db.json.gz'))).toString('utf8')) as {
    schema: { resource: { entities: Record<string, { cloudFormationType?: string; attributes?: object }> } };
  };
  const out = new Map<string, string[]>();
  for (const entity of Object.values(db.schema.resource.entities)) {
    if (entity.cloudFormationType) out.set(entity.cloudFormationType, Object.keys(entity.attributes ?? {}));
  }
  return out;
}

const UNKNOWN = 'NotInAnySchema8706';
const DERIVED_FROM_PHYSICAL_ID = new Set([
  'AWS::Events::EventBus.Name',
  'AWS::SNS::Topic.TopicName',
  'AWS::SQS::Queue.QueueName',
]);
const resolveGetAtt = (
  type: string,
  physicalId: string,
  attr: string,
  provisionedBy: 'sdk' | 'cc-api',
  attributes: Record<string, unknown> = {},
  record: { properties?: Record<string, unknown>; observedProperties?: Record<string, unknown> } = {}
) =>
  new IntrinsicFunctionResolver('us-east-1').resolve({ 'Fn::GetAtt': ['X', attr] }, {
    template: { Resources: { X: { Type: type, Properties: {} } } },
    resources: {
      X: { physicalId, resourceType: type, properties: {}, attributes, dependencies: [], provisionedBy, ...record },
    },
  } as ResolverContext);
const outcome = (p: Promise<unknown>) =>
  p.then(
    (value) => ({ value }),
    (error: unknown) => ({ error })
  );

describe('Fn::GetAtt names the schema cannot answer (#8706)', () => {
  beforeEach(() => {
    resetAccountInfoCache();
    warnSpy.mockReset();
  });

  it('the specification attributes outside the schema are exactly the listed set', () => {
    const computed = new Set<string>();
    for (const [type, attributes] of specAttributes()) {
      const properties = TOP_LEVEL_PROPERTIES.get(type);
      if (properties === undefined) continue;
      for (const a of attributes) {
        if (!properties.includes(a.split('.')[0]!)) computed.add(`${type}.${a}`);
      }
    }
    expect([...computed].sort()).toEqual([...SPEC_ATTRIBUTES_OUTSIDE_SCHEMA].sort());
  });

  it('every schema property and every specification attribute of every registry type is answerable; any other name is not', () => {
    const spec = specAttributes();
    let types = 0;
    for (const [type, properties] of TOP_LEVEL_PROPERTIES) {
      types++;
      for (const p of properties) {
        expect(isAttributeOutsideSchema(type, p), `${type}.${p}`).toBe(false);
        expect(isAttributeOutsideSchema(type, `${p}.Member`), `${type}.${p}.Member`).toBe(false);
      }
      for (const a of spec.get(type) ?? []) {
        expect(isAttributeOutsideSchema(type, a), `${type}.${a} (spec)`).toBe(false);
      }
      expect(isAttributeOutsideSchema(type, UNKNOWN), type).toBe(type !== 'AWS::CloudFormation::CustomResource');
    }
    expect(types).toBeGreaterThan(1500);
    // No schema, no verdict.
    expect(isAttributeOutsideSchema('Custom::Thing', UNKNOWN)).toBe(false);
  });

  it.each(['sdk', 'cc-api'] as const)(
    'a name outside the schema is refused on every %s record of every SDK-provider type, never the physical id',
    async (route) => {
      const leaks: string[] = [];
      for (const type of PROPERTY_COVERAGE_BY_TYPE.keys()) {
        // A type the registry bundle lacks has no schema to decide by.
        if (!TOP_LEVEL_PROPERTIES.has(type)) continue;
        warnSpy.mockReset();
        const result = await outcome(resolveGetAtt(type, 'the-physical-id', UNKNOWN, route));
        const refused =
          'error' in result &&
          result.error instanceof IntrinsicResolutionRefusalError &&
          isMarkedNonRetryable(result.error) &&
          /declares no property/.test((result.error as Error).message);
        if (!refused || warnSpy.mock.calls.length > 0) leaks.push(type);
      }
      expect(leaks).toEqual([]);
      expect(PROPERTY_COVERAGE_BY_TYPE.size).toBeGreaterThan(100);
    }
  );

  it('a writable property no attribute list names is never served as the physical id on an SDK record', async () => {
    const leaks: string[] = [];
    let cases = 0;
    for (const [type, coverage] of PROPERTY_COVERAGE_BY_TYPE) {
      for (const p of TOP_LEVEL_PROPERTIES.get(type) ?? []) {
        if (!isUnlistedWritableAttribute(type, p, coverage.readOnly)) continue;
        // The physical id IS the identifier's value.
        if (coverage.primaryIdentifier.has(p) || PHYSICAL_ID_ATTRIBUTES.has(`${type}.${p}`)) continue;
        cases++;
        warnSpy.mockReset();
        const result = await outcome(resolveGetAtt(type, 'the-physical-id', p, 'sdk'));
        if (('value' in result && result.value === 'the-physical-id') || warnSpy.mock.calls.some((c) => /returning physical ID/.test(String(c[0])))) {
          leaks.push(`${type}.${p}`);
        }
      }
    }
    expect(leaks).toEqual([]);
    expect(cases).toBeGreaterThan(500);
  });

  it('go-to-k/cdkd#8715: every writable property of every SDK type answers its recorded value, declared first, then read back', async () => {
    const wrong: string[] = [];
    let unlistedCases = 0;
    for (const [type, coverage] of PROPERTY_COVERAGE_BY_TYPE) {
      const writeOnly = getSnapshotTopLevelWriteOnlyProperties(type);
      for (const p of TOP_LEVEL_PROPERTIES.get(type) ?? []) {
        if (coverage.readOnly.has(p)) continue;
        // A per-type arm derives these from the physical id (the bus name IS
        // it; a topic's or queue's name is cut from its ARN or URL).
        if (DERIVED_FROM_PHYSICAL_ID.has(`${type}.${p}`)) continue;
        const isWriteOnly = writeOnly?.has(p) !== false;
        const runs = [
          ['declared', { properties: { [p]: `declared-${p}` } }, `declared-${p}`],
          ['observed', { observedProperties: { [p]: `observed-${p}` } }, `observed-${p}`],
          ['both', { properties: { [p]: `declared-${p}` }, observedProperties: { [p]: `observed-${p}` } }, `declared-${p}`],
        ] as const;
        const unlisted = isUnlistedWritableAttribute(type, p, coverage.readOnly);
        if (unlisted && !isWriteOnly) unlistedCases++;
        for (const [label, record, want] of runs) {
          const r = await outcome(resolveGetAtt(type, 'the-physical-id', p, 'sdk', {}, record));
          const value = 'value' in r ? r.value : undefined;
          // A write-only value is never served; an unlisted name always reaches
          // the fallback, so it answers the record; a listed one may meet a
          // per-type arm first (a live read this fake cannot answer), never
          // the physical id.
          const ok = isWriteOnly
            ? value !== want
            : unlisted
              ? value === want
              : value === undefined || value !== 'the-physical-id';
          if (!ok) wrong.push(`${type}.${p} (${label})`);
        }
      }
    }
    expect(wrong).toEqual([]);
    expect(unlistedCases).toBeGreaterThan(500);
  });

  it('go-to-k/cdkd#8715: every SDK-provider type with a schema has a write-only snapshot (a missing one is never served, so this keeps the rule live)', () => {
    const missing = [...PROPERTY_COVERAGE_BY_TYPE.keys()].filter(
      (type) => TOP_LEVEL_PROPERTIES.has(type) && getSnapshotTopLevelWriteOnlyProperties(type) === undefined
    );
    expect(missing).toEqual([]);
  });

  it('go-to-k/cdkd#8715: a write-only property is never served, even a literal one', async () => {
    const r = await outcome(
      resolveGetAtt('AWS::RDS::DBInstance', 'db', 'MasterUserPassword', 'sdk', {}, { properties: { MasterUserPassword: 'literal-pw' } })
    );
    expect('value' in r && r.value).not.toBe('literal-pw');
  });

  it('go-to-k/cdkd#8715: a recorded stand-in is never served, nor replaced by the read-back', async () => {
    const cases: Array<Record<string, unknown>> = [
      { properties: { ImageId: '***' } },
      { properties: { ImageId: '{{resolve:ssm:/p}}' } },
      { properties: { Tenancy: ['a', '***'] } },
      { properties: { Tenancy: { nested: '***' } } },
      { properties: { ImageId: '***' }, observedProperties: { ImageId: 'ami-clean' } },
    ];
    for (const record of cases) {
      const attr = Object.keys(record['properties'] as object)[0]!;
      const r = await outcome(resolveGetAtt('AWS::EC2::Instance', 'i-1', attr, 'sdk', {}, record));
      expect('error' in r && r.error, JSON.stringify(record)).toBeInstanceOf(IntrinsicResolutionRefusalError);
    }
  });

  it('go-to-k/cdkd#8715: a served value passes through the attribute secrecy note (a NoEcho-declared read is recorded)', async () => {
    const recordedSecretValues = new Map<string, string>();
    await new IntrinsicFunctionResolver('us-east-1').resolve({ 'Fn::GetAtt': ['X', 'ImageId'] }, {
      template: { Resources: { X: { Type: 'AWS::EC2::Instance', Properties: {} } } },
      resources: {
        X: { physicalId: 'i-1', resourceType: 'AWS::EC2::Instance', properties: { ImageId: 'ami-0123456789abcdef0' }, attributes: {}, dependencies: [], provisionedBy: 'sdk' },
      },
      noEchoAttributeResources: new Map([['X', true]]),
      recordedSecretValues,
    } as unknown as ResolverContext);
    expect([...recordedSecretValues.values(), ...recordedSecretValues.keys()].join(' ')).toContain('ami-0123456789abcdef0');
  });

  it('go-to-k/cdkd#8722: a dotted member and a whole object are served from the record (measured on MetadataOptions); a prototype key never', async () => {
    await expect(
      resolveGetAtt('AWS::EC2::Instance', 'i-1', 'MetadataOptions.HttpTokens', 'sdk', {}, { properties: { MetadataOptions: { HttpTokens: 'required' } } })
    ).resolves.toBe('required');
    // An object comes from a read (a declared one may be partial).
    await expect(
      resolveGetAtt('AWS::EC2::Instance', 'i-1', 'MetadataOptions', 'sdk', {}, {
        properties: { MetadataOptions: { HttpTokens: 'required' } },
        observedProperties: { MetadataOptions: { HttpTokens: 'required', HttpEndpoint: 'enabled' } },
      })
    ).resolves.toEqual({ HttpTokens: 'required', HttpEndpoint: 'enabled' });
    const declaredOnly = await outcome(
      resolveGetAtt('AWS::EC2::Instance', 'i-1', 'MetadataOptions', 'sdk', {}, { properties: { MetadataOptions: { HttpTokens: 'required' } } })
    );
    expect('error' in declaredOnly && declaredOnly.error).toBeInstanceOf(IntrinsicResolutionRefusalError);
    const proto = await outcome(resolveGetAtt('AWS::EC2::Instance', 'i-1', 'ImageId.constructor', 'sdk', {}, { properties: { ImageId: 'ami-1' } }));
    expect('value' in proto && typeof proto.value).not.toBe('function');
  });

  it('AWS::EC2::Instance: PrimaryNetworkInterfaceId is refused on both routes; ImageId is served from the record, refused when it holds none; documented values are served', async () => {
    await expect(
      resolveGetAtt('AWS::EC2::Instance', 'i-1', 'ImageId', 'sdk', {}, { properties: { ImageId: 'ami-1' } })
    ).resolves.toBe('ami-1');
    await expect(
      resolveGetAtt('AWS::EC2::Instance', 'i-1', 'Tenancy', 'sdk', {}, { observedProperties: { Tenancy: 'default' } })
    ).resolves.toBe('default');
    for (const route of ['sdk', 'cc-api'] as const) {
      const r = await outcome(resolveGetAtt('AWS::EC2::Instance', 'i-1', 'PrimaryNetworkInterfaceId', route));
      expect('error' in r && (r.error as Error).message).toMatch(/schema declares no property PrimaryNetworkInterfaceId/);
    }
    const image = await outcome(resolveGetAtt('AWS::EC2::Instance', 'i-1', 'ImageId', 'sdk'));
    expect('error' in image && image.error).toBeInstanceOf(IntrinsicResolutionRefusalError);
    // A Cloud Control record holds the model, so the value is served from it.
    await expect(resolveGetAtt('AWS::EC2::Instance', 'i-1', 'ImageId', 'cc-api', { ImageId: 'ami-1' })).resolves.toBe('ami-1');
    await expect(resolveGetAtt('AWS::EC2::Instance', 'i-1', 'VpcId', 'sdk', { VpcId: 'vpc-1' })).resolves.toBe('vpc-1');
    await expect(
      resolveGetAtt('AWS::EC2::Instance', 'i-1', 'State.Name', 'sdk', { State: { Code: '16', Name: 'running' } })
    ).resolves.toBe('running');
  });

  it('a documented writable attribute keeps its prior arm (AWS::EC2::Instance AvailabilityZone is listed)', () => {
    expect(WRITABLE_GETATT_ATTRIBUTES['AWS::EC2::Instance']).toContain('AvailabilityZone');
    const readOnly = PROPERTY_COVERAGE_BY_TYPE.get('AWS::EC2::Instance')!.readOnly;
    expect(isUnlistedWritableAttribute('AWS::EC2::Instance', 'AvailabilityZone', readOnly)).toBe(false);
    expect(isUnlistedWritableAttribute('AWS::EC2::Instance', 'ImageId', readOnly)).toBe(true);
    expect(isUnlistedWritableAttribute('AWS::EC2::Instance', 'VpcId', readOnly)).toBe(false);
  });
});
