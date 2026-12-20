/**
 * go-to-k/cdkd#8722: `Fn::GetAtt` of a writable property the SDK record holds
 * no value for answers the value AWS holds, as CloudFormation does.
 *
 * Measured (us-east-1, 2026-12-20, executed stacks on `AWS::EC2::Instance`):
 * undeclared `Tenancy` -> `default`, undeclared `MetadataOptions.HttpEndpoint`
 * -> `enabled`, declared `MetadataOptions.HttpTokens` -> `required`, and the
 * whole `MetadataOptions` object accepted where an object is expected.
 *
 * Generated over every SDK-provider type's unlisted writable properties.
 */
import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';
import {
  IntrinsicFunctionResolver,
  type ResolverContext,
  resetAccountInfoCache,
} from '../../../src/deployment/intrinsic-function-resolver.js';
import { IntrinsicResolutionRefusalError } from '../../../src/utils/error-handler.js';
import { TOP_LEVEL_PROPERTIES } from '../../../src/provisioning/top-level-required.generated.js';
import { PROPERTY_COVERAGE_BY_TYPE } from '../../../src/provisioning/property-coverage.generated.js';
import {
  isUnlistedWritableAttribute,
  isWritablePropertyAttribute,
} from '../../../src/deployment/getatt-schema-attributes.js';
import { getSnapshotTopLevelWriteOnlyProperties } from '../../../src/provisioning/write-only-properties.js';
import type { StaleAttributeHealer } from '../../../src/deployment/stale-attribute-heal.js';

vi.mock('../../../src/utils/logger.js', () => {
  const fns = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), child: () => fns };
  return { getLogger: () => fns };
});
vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({ sts: { send: vi.fn().mockResolvedValue({ Account: '123456789012' }) } }),
}));

/** A healer whose heal reads nothing and whose property read answers `live`. */
function healerWith(live: Record<string, unknown> | undefined) {
  const readProperties = vi.fn(async () => live);
  const healer = Object.assign(async () => ({ kind: 'not-attempted' as const }), { readProperties });
  return { healer: healer as unknown as StaleAttributeHealer, readProperties };
}

const resolveWith = (
  type: string,
  attr: string,
  healer: StaleAttributeHealer | undefined,
  record: Record<string, unknown> = {},
  provisionedBy: 'sdk' | 'cc-api' = 'sdk'
) =>
  new IntrinsicFunctionResolver('us-east-1').resolve({ 'Fn::GetAtt': ['X', attr] }, {
    template: { Resources: { X: { Type: type, Properties: {} } } },
    resources: {
      X: { physicalId: 'the-physical-id', resourceType: type, properties: {}, attributes: {}, dependencies: [], provisionedBy, ...record },
    },
    ...(healer && { attributeHealer: healer }),
  } as ResolverContext);
const outcome = (p: Promise<unknown>) =>
  p.then(
    (value) => ({ value }),
    (error: unknown) => ({ error })
  );

describe('Fn::GetAtt of a writable property with no recorded value (#8722)', () => {
  beforeEach(() => resetAccountInfoCache());

  it('every unlisted writable property of every SDK type answers the live read', async () => {
    const wrong: string[] = [];
    let cases = 0;
    for (const [type, coverage] of PROPERTY_COVERAGE_BY_TYPE) {
      for (const p of TOP_LEVEL_PROPERTIES.get(type) ?? []) {
        if (!isUnlistedWritableAttribute(type, p, coverage.readOnly)) continue;
        const writeOnly = getSnapshotTopLevelWriteOnlyProperties(type)?.has(p) !== false;
        cases++;
        const { healer } = healerWith({ [p]: `live-${p}` });
        const r = await outcome(resolveWith(type, p, healer));
        const value = 'value' in r ? r.value : undefined;
        // A write-only property is never read back or served.
        if (writeOnly ? value === `live-${p}` : value !== `live-${p}`) wrong.push(`${type}.${p}`);
      }
    }
    expect(wrong).toEqual([]);
    expect(cases).toBeGreaterThan(500);
  });

  it('the measured EC2 shapes: an undeclared property, an undeclared member', async () => {
    const { healer } = healerWith({ Tenancy: 'default', MetadataOptions: { HttpEndpoint: 'enabled' } });
    await expect(resolveWith('AWS::EC2::Instance', 'Tenancy', healer)).resolves.toBe('default');
    await expect(resolveWith('AWS::EC2::Instance', 'MetadataOptions.HttpEndpoint', healer)).resolves.toBe('enabled');
  });

  it('a declared member missing from the record falls to the read-back, then the live read', async () => {
    const { healer, readProperties } = healerWith({ MetadataOptions: { HttpEndpoint: 'enabled' } });
    await expect(
      resolveWith('AWS::EC2::Instance', 'MetadataOptions.HttpEndpoint', healer, {
        properties: { MetadataOptions: { HttpTokens: 'required' } },
        observedProperties: { MetadataOptions: { HttpEndpoint: 'observed' } },
      })
    ).resolves.toBe('observed');
    expect(readProperties).not.toHaveBeenCalled();
    await expect(
      resolveWith('AWS::EC2::Instance', 'MetadataOptions.HttpEndpoint', healer, {
        properties: { MetadataOptions: { HttpTokens: 'required' } },
      })
    ).resolves.toBe('enabled');
  });

  it('a declared object is partial: the live read answers it whole', async () => {
    const full = { HttpTokens: 'required', HttpEndpoint: 'enabled', HttpPutResponseHopLimit: 2 };
    const { healer } = healerWith({ MetadataOptions: full });
    await expect(
      resolveWith('AWS::EC2::Instance', 'MetadataOptions', healer, { properties: { MetadataOptions: { HttpTokens: 'required' } } })
    ).resolves.toEqual(full);
  });

  it('no live read where the record holds the value, a stand-in, or a Cloud Control model', async () => {
    const { healer, readProperties } = healerWith({ Tenancy: 'live', KeyName: 'live' });
    await expect(resolveWith('AWS::EC2::Instance', 'Tenancy', healer, { properties: { Tenancy: 'dedicated' } })).resolves.toBe('dedicated');
    const masked = await outcome(resolveWith('AWS::EC2::Instance', 'KeyName', healer, { properties: { KeyName: '***' } }));
    expect('error' in masked && masked.error).toBeInstanceOf(IntrinsicResolutionRefusalError);
    const maskedHead = await outcome(
      resolveWith('AWS::EC2::Instance', 'MetadataOptions.HttpTokens', healer, { properties: { MetadataOptions: '***' } })
    );
    expect('error' in maskedHead && maskedHead.error).toBeInstanceOf(IntrinsicResolutionRefusalError);
    await outcome(resolveWith('AWS::EC2::Instance', 'Tenancy', healer, {}, 'cc-api'));
    expect(readProperties).not.toHaveBeenCalled();
  });

  it('a write-only property is never read live', async () => {
    const { healer, readProperties } = healerWith({ MasterUserPassword: 'live-pw' });
    expect(isWritablePropertyAttribute('AWS::RDS::DBInstance', 'MasterUserPassword', new Set())).toBe(false);
    const r = await outcome(resolveWith('AWS::RDS::DBInstance', 'MasterUserPassword', healer));
    expect('value' in r && r.value).not.toBe('live-pw');
    expect(readProperties).not.toHaveBeenCalled();
  });

  it('a read that lacks the path, holds a stand-in, or is unavailable refuses as before', async () => {
    for (const live of [undefined, {}, { Tenancy: '***' }, { Tenancy: '{{resolve:ssm:/p}}' }]) {
      const { healer } = healerWith(live);
      const r = await outcome(resolveWith('AWS::EC2::Instance', 'Tenancy', healer));
      expect('error' in r && r.error, JSON.stringify(live)).toBeInstanceOf(IntrinsicResolutionRefusalError);
    }
    const none = await outcome(resolveWith('AWS::EC2::Instance', 'Tenancy', undefined));
    expect('error' in none && none.error).toBeInstanceOf(IntrinsicResolutionRefusalError);
  });
});
