/**
 * go-to-k/cdkd#8604: an `AWS::CloudWatch::AnomalyDetector`'s `Ref`,
 * `Fn::GetAtt AnomalyDetectorId` and `Fn::GetAtt Id` are the AWS-assigned id
 * (measured against CloudFormation), while cdkd's physical id stays the metric
 * descriptor. A record written before #8604 holds the descriptor under both id
 * attributes; every reader takes it as absent, and a deploy heals it once.
 */
import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';
import {
  IntrinsicFunctionResolver,
  type ResolverContext,
  resetAccountInfoCache,
} from '../../../src/deployment/intrinsic-function-resolver.js';
import type { StaleAttributeHealOutcome } from '../../../src/deployment/stale-attribute-heal.js';
import { AttributeHealer } from '../../../src/deployment/deploy-engine/attribute-healer.js';
import {
  cfnRefValueFromPhysicalId,
  refStateLookupFromResource,
} from '../../../src/deployment/intrinsic-resolver/ref-values.js';
import { findAffectedExports } from '../../../src/deployment/export-change-guard.js';
import { servableRecordedAttribute } from '../../../src/analyzer/orphan-rewriter/recorded-attributes.js';
import {
  ANOMALY_DETECTOR_ID_ATTRIBUTES,
  isLegacyAnomalyDetectorIdAttribute,
} from '../../../src/provisioning/anomaly-detector-id.js';
import type { ResourceState, StackState } from '../../../src/types/state.js';
import { STATE_SCHEMA_VERSION_CURRENT } from '../../../src/types/state.js';

vi.mock('../../../src/utils/logger.js', () => {
  const fns = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), child: () => fns };
  return { getLogger: () => fns };
});

const TYPE = 'AWS::CloudWatch::AnomalyDetector';
const DESCRIPTOR = 'CdkdGetAtt8601:m1:Average';
/** The value CloudFormation's `Ref` returned for the same template (#8604). */
const AWS_ID = '9C90AC0926DCC4E8BB682BDDBDC45DDC-Average-60-None';
const PROPS = { Namespace: 'CdkdGetAtt8601', MetricName: 'm1', Stat: 'Average' };

function record(attributes: Record<string, unknown> | undefined): ResourceState {
  return {
    physicalId: DESCRIPTOR,
    resourceType: TYPE,
    properties: PROPS,
    ...(attributes !== undefined && { attributes }),
    dependencies: [],
    provisionedBy: 'sdk',
  } as ResourceState;
}

const NEW = record({ AnomalyDetectorId: AWS_ID, Id: AWS_ID });
const LEGACY = record({ AnomalyDetectorId: DESCRIPTOR, Id: DESCRIPTOR });

/** Every way a template reads the id. */
const READERS: Array<[string, unknown]> = [
  ['Ref', { Ref: 'D' }],
  ['GetAtt AnomalyDetectorId', { 'Fn::GetAtt': ['D', 'AnomalyDetectorId'] }],
  ['GetAtt Id', { 'Fn::GetAtt': ['D', 'Id'] }],
  ['GetAtt string form', { 'Fn::GetAtt': 'D.AnomalyDetectorId' }],
  ['Fn::Sub', { 'Fn::Sub': 'id=${D}/${D.Id}' }],
];

function resolve(
  value: unknown,
  resource: ResourceState,
  healer?: ResolverContext['attributeHealer']
): Promise<unknown> {
  return new IntrinsicFunctionResolver('us-east-1').resolve(value, {
    template: { Resources: { D: { Type: TYPE, Properties: PROPS } } },
    resources: { D: resource },
    ...(healer && { attributeHealer: healer }),
  });
}

/** A deploy's healer over `baseline`, the provider's read answering `live`. */
function deployHealer(baseline: ResourceState, live: Record<string, unknown>) {
  const provider = {
    import: vi.fn(async () => ({ physicalId: DESCRIPTOR, attributes: live })),
  };
  const healer = new AttributeHealer({
    providerRegistry: { getProviderFor: () => ({ provider, provisionedBy: 'sdk' }) } as never,
    baseline: { D: baseline },
    stackRegion: 'us-east-1',
    logger: { debug: () => undefined },
    resolvedSecretsOf: () => undefined,
    namingSecrets: () => ({}) as never,
  });
  const asResolverHealer = (logicalId: string, resource: ResourceState) =>
    healer.heal(logicalId, resource, 'App');
  return { healer, provider, asResolverHealer };
}

const expected = (name: string, id: string): unknown =>
  name === 'Fn::Sub' ? `id=${id}/${id}` : id;

describe('a record written since #8604', () => {
  beforeEach(() => resetAccountInfoCache());

  it.each(READERS)('%s resolves to the recorded AWS id with no read', async (name, value) => {
    const healer = vi.fn();
    await expect(resolve(value, NEW, healer)).resolves.toBe(expected(name, AWS_ID));
    expect(healer).not.toHaveBeenCalled();
  });

  it('the Ref value for state-lookup readers (orphan, import siblings) is the AWS id', () => {
    expect(cfnRefValueFromPhysicalId(TYPE, DESCRIPTOR, refStateLookupFromResource(NEW))).toBe(
      AWS_ID
    );
  });

  it('cdkd orphan serves the recorded id under both names', () => {
    for (const name of ANOMALY_DETECTOR_ID_ATTRIBUTES) {
      expect(servableRecordedAttribute(NEW, name)).toEqual({ served: true, value: AWS_ID });
    }
  });
});

describe('a record written before #8604 (descriptor under the id attributes)', () => {
  beforeEach(() => resetAccountInfoCache());

  it.each(READERS)('%s heals through the read and serves the AWS id', async (name, value) => {
    const healer = vi.fn(
      async (): Promise<StaleAttributeHealOutcome> => ({
        kind: 'read',
        attributes: { AnomalyDetectorId: AWS_ID, Id: AWS_ID },
      })
    );
    await expect(resolve(value, LEGACY, healer)).resolves.toBe(expected(name, AWS_ID));
    expect(healer).toHaveBeenCalled();
  });

  it('a record with no id attribute at all heals the same way', async () => {
    const healer = vi.fn(
      async (): Promise<StaleAttributeHealOutcome> => ({
        kind: 'read',
        attributes: { AnomalyDetectorId: AWS_ID, Id: AWS_ID },
      })
    );
    await expect(resolve({ Ref: 'D' }, record(undefined), healer)).resolves.toBe(AWS_ID);
  });

  it('the deploy reads once, records the AWS id over the descriptor, and the next deploy reads nothing', async () => {
    const first = deployHealer(LEGACY, { AnomalyDetectorId: AWS_ID, Id: AWS_ID });
    await expect(resolve({ Ref: 'D' }, LEGACY, first.asResolverHealer)).resolves.toBe(AWS_ID);
    await expect(
      resolve({ 'Fn::GetAtt': ['D', 'Id'] }, LEGACY, first.asResolverHealer)
    ).resolves.toBe(AWS_ID);
    expect(first.provider.import).toHaveBeenCalledTimes(1);
    const saved = first.healer.withHealedAttributes('D', LEGACY);
    expect(saved.attributes).toEqual({ AnomalyDetectorId: AWS_ID, Id: AWS_ID });
    expect(saved.physicalId).toBe(DESCRIPTOR);

    const second = deployHealer(saved, { AnomalyDetectorId: AWS_ID, Id: AWS_ID });
    await expect(resolve({ Ref: 'D' }, saved, second.asResolverHealer)).resolves.toBe(AWS_ID);
    expect(second.provider.import).not.toHaveBeenCalled();
  });

  it('a record nothing references costs no read', async () => {
    const { provider, asResolverHealer } = deployHealer(LEGACY, { AnomalyDetectorId: AWS_ID });
    await resolve({ 'Fn::Sub': 'plain' }, LEGACY, asResolverHealer);
    expect(provider.import).not.toHaveBeenCalled();
  });

  it('a reader with no heal keeps the pre-#8604 value rather than failing', async () => {
    await expect(resolve({ Ref: 'D' }, LEGACY)).resolves.toBe(DESCRIPTOR);
    expect(cfnRefValueFromPhysicalId(TYPE, DESCRIPTOR, refStateLookupFromResource(LEGACY))).toBe(
      DESCRIPTOR
    );
  });

  it('cdkd orphan does not serve the descriptor copy as the recorded id', () => {
    for (const name of ANOMALY_DETECTOR_ID_ATTRIBUTES) {
      expect(servableRecordedAttribute(LEGACY, name)).toEqual({ served: false });
    }
  });
});

describe('a record whose physical id is the AWS id (migrated from CloudFormation)', () => {
  const MIGRATED = {
    ...record({ AnomalyDetectorId: AWS_ID, Id: AWS_ID }),
    physicalId: AWS_ID,
  } as ResourceState;

  it.each(READERS)('%s serves the recorded id with no read', async (name, value) => {
    const healer = vi.fn();
    await expect(resolve(value, MIGRATED, healer)).resolves.toBe(expected(name, AWS_ID));
    expect(healer).not.toHaveBeenCalled();
  });
});

describe('isLegacyAnomalyDetectorIdAttribute', () => {
  it('holds only for an id attribute equal to the record physical id', () => {
    expect(isLegacyAnomalyDetectorIdAttribute(TYPE, 'Id', DESCRIPTOR, DESCRIPTOR)).toBe(true);
    expect(isLegacyAnomalyDetectorIdAttribute(TYPE, 'AnomalyDetectorId', AWS_ID, DESCRIPTOR)).toBe(
      false
    );
    expect(isLegacyAnomalyDetectorIdAttribute(TYPE, 'Other', DESCRIPTOR, DESCRIPTOR)).toBe(false);
    // A trimmed-mean stat puts `:` in the AWS id too; the shape, not `:`, decides.
    const tm = '898C045613019B2702481B69DA7E4705-TM(10%:90%)-60-None';
    expect(isLegacyAnomalyDetectorIdAttribute(TYPE, 'Id', tm, tm)).toBe(false);
    expect(isLegacyAnomalyDetectorIdAttribute(TYPE, 'Id', 'NS:M:TM(10%:90%)', 'NS:M:TM(10%:90%)')).toBe(
      true
    );
    expect(
      isLegacyAnomalyDetectorIdAttribute('AWS::CloudWatch::Alarm', 'Id', 'x', 'x')
    ).toBe(false);
  });
});

describe('an export of the id published by a cdkd before #8604', () => {
  const EXPORT = 'Producer:DetectorId';
  const state = (resource: ResourceState): StackState =>
    ({
      version: STATE_SCHEMA_VERSION_CURRENT,
      stackName: 'Producer',
      region: 'us-east-1',
      resources: { D: resource },
      outputs: { DetectorId: DESCRIPTOR, [EXPORT]: DESCRIPTOR },
      exportNames: [EXPORT],
      lastModified: 0,
    }) as StackState;

  it.each([
    ['Ref', { Ref: 'D' }],
    ['GetAtt Id', { 'Fn::GetAtt': ['D', 'Id'] }],
  ])('moving to the AWS id (%s) is a respelling, not a change', async (_name, value) => {
    const affected = await findAffectedExports({
      template: {
        Resources: { D: { Type: TYPE, Properties: PROPS } },
        Outputs: { DetectorId: { Value: value, Export: { Name: EXPORT } } },
      },
      conditions: {},
      changes: new Map(),
      currentState: state(NEW),
      resolve: (v) => resolve(v, NEW),
      replaces: () => false,
    });
    expect(affected).toEqual([]);
  });

  it('a value that moved for another reason is still a change', async () => {
    const affected = await findAffectedExports({
      template: {
        Resources: { D: { Type: TYPE, Properties: PROPS } },
        Outputs: {
          DetectorId: { Value: { 'Fn::Sub': 'x-${D}' }, Export: { Name: EXPORT } },
        },
      },
      conditions: {},
      changes: new Map(),
      currentState: state(NEW),
      resolve: (v) => resolve(v, NEW),
      replaces: () => false,
    });
    expect(affected).toEqual([{ exportName: EXPORT, reason: 'changed' }]);
  });
});
