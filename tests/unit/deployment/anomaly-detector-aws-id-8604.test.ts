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
import {
  secretDerivedLiveAttribute,
  servableRecordedAttribute,
} from '../../../src/analyzer/orphan-rewriter/recorded-attributes.js';
import { AttributeFetcher } from '../../../src/analyzer/orphan-rewriter/attribute-fetcher.js';
import { rewriteResourceReferences } from '../../../src/analyzer/orphan-rewriter.js';
import {
  ANOMALY_DETECTOR_ID_ATTRIBUTES,
  isLegacyAnomalyDetectorIdAttribute,
} from '../../../src/provisioning/anomaly-detector-id.js';
import type { ResourceState, StackState } from '../../../src/types/state.js';
import { STATE_SCHEMA_VERSION_CURRENT } from '../../../src/types/state.js';

const log = vi.hoisted(() => ({ warn: [] as string[] }));
vi.mock('../../../src/utils/logger.js', () => {
  const fns = {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn((m: string) => log.warn.push(m)),
    error: vi.fn(),
    child: () => fns,
  };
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

describe('O1: a pre-#8604 record whose heal reads no id keeps the descriptor, warned once', () => {
  beforeEach(() => {
    resetAccountInfoCache();
    log.warn.length = 0;
  });

  // [name, outcome, cause, remedy]: only a failed read asks for the permission.
  const outcomes: Array<[string, StaleAttributeHealOutcome, RegExp, RegExp]> = [
    [
      'a denied read',
      { kind: 'failed', error: Object.assign(new Error('denied'), { name: 'AccessDenied' }) },
      /DescribeAnomalyDetectors read/,
      /Grant cloudwatch:DescribeAnomalyDetectors \(or fix what failed the read\) and run 'cdkd deploy' again/,
    ],
    [
      'no detector listed',
      { kind: 'not-found' },
      /lists no detector with its metric/,
      /may have been deleted outside cdkd: check it with 'cdkd drift', then run 'cdkd deploy' once it exists again/,
    ],
    [
      'a read with no id',
      { kind: 'read', attributes: {} },
      /reported no AnomalyDetectorId/,
      /Run 'cdkd deploy' again to read and record the AWS id/,
    ],
    [
      'no read attempted',
      { kind: 'not-attempted' },
      /no read was attempted/,
      /Run 'cdkd deploy' again to read and record the AWS id/,
    ],
  ];

  it.each(outcomes)('%s: Ref and both GetAtt names serve the descriptor, one warning', async (_n, outcome, cause, remedy) => {
    const healer = vi.fn(async (): Promise<StaleAttributeHealOutcome> => outcome);
    const resolver = new IntrinsicFunctionResolver('us-east-1');
    const ctx = {
      template: { Resources: { D: { Type: TYPE, Properties: PROPS } } },
      resources: { D: LEGACY },
      attributeHealer: healer,
    };
    for (const value of [
      { Ref: 'D' },
      { 'Fn::GetAtt': ['D', 'AnomalyDetectorId'] },
      { 'Fn::GetAtt': ['D', 'Id'] },
    ]) {
      await expect(resolver.resolve(value, ctx)).resolves.toBe(DESCRIPTOR);
    }
    const mine = log.warn.filter((m) => m.includes('AnomalyDetector D'));
    expect(mine).toHaveLength(1);
    expect(mine[0]).toMatch(cause);
    expect(mine[0]).toMatch(remedy);
    if (outcome.kind !== 'failed') expect(mine[0]).not.toMatch(/Grant/);
  });

  it('a reader with no heal warns too', async () => {
    await expect(resolve({ Ref: 'D' }, LEGACY)).resolves.toBe(DESCRIPTOR);
    expect(
      log.warn.some((m) =>
        /AnomalyDetector D: .*does not re-read the detector\. Run 'cdkd deploy': it reads and records the AWS id/.test(m)
      )
    ).toBe(true);
  });

  it('a record holding the AWS id never warns', async () => {
    await resolve({ Ref: 'D' }, NEW, vi.fn(async () => ({ kind: 'not-found' }) as const));
    expect(log.warn.filter((m) => m.includes('AnomalyDetector'))).toEqual([]);
  });

  it('the export guard judges a heal that cannot resolve the id as unchanged when the value stayed', async () => {
    const EXPORT = 'Producer:DetectorId';
    const affected = await findAffectedExports({
      template: {
        Resources: { D: { Type: TYPE, Properties: PROPS } },
        Outputs: { DetectorId: { Value: { Ref: 'D' }, Export: { Name: EXPORT } } },
      },
      conditions: {},
      changes: new Map(),
      currentState: {
        version: STATE_SCHEMA_VERSION_CURRENT,
        stackName: 'Producer',
        region: 'us-east-1',
        resources: { D: LEGACY },
        outputs: { DetectorId: DESCRIPTOR, [EXPORT]: DESCRIPTOR },
        exportNames: [EXPORT],
        lastModified: 0,
      } as StackState,
      resolve: (v) => resolve(v, LEGACY, vi.fn(async () => ({ kind: 'not-found' }) as const)),
      replaces: () => false,
    });
    expect(affected).toEqual([]);
  });

  it("the export guard's respelling probe failing leaves a moved value judged changed", async () => {
    const EXPORT = 'Producer:DetectorId';
    const probe = JSON.stringify({ 'Fn::GetAtt': ['D', 'AnomalyDetectorId'] });
    const affected = await findAffectedExports({
      template: {
        Resources: { D: { Type: TYPE, Properties: PROPS } },
        Outputs: { DetectorId: { Value: { Ref: 'D' }, Export: { Name: EXPORT } } },
      },
      conditions: {},
      changes: new Map(),
      currentState: {
        version: STATE_SCHEMA_VERSION_CURRENT,
        stackName: 'Producer',
        region: 'us-east-1',
        resources: { D: NEW },
        outputs: { DetectorId: DESCRIPTOR, [EXPORT]: DESCRIPTOR },
        exportNames: [EXPORT],
        lastModified: 0,
      } as StackState,
      resolve: async (v) => {
        if (JSON.stringify(v) === probe) throw new Error('read failed');
        return resolve(v, NEW);
      },
      replaces: () => false,
    });
    expect(affected).toEqual([{ exportName: EXPORT, reason: 'changed' }]);
  });
});

describe('cdkd orphan: Ref and GetAtt of one detector agree (O2, O3)', () => {
  function fetcher(orphan: ResourceState, getAttribute: (...a: unknown[]) => Promise<unknown>) {
    const provider = { getAttribute: vi.fn(getAttribute) };
    const registry = {
      getProviderFor: () => ({ provider, provisionedBy: 'sdk' }),
      getProvider: () => provider,
    };
    return { f: new AttributeFetcher({ D: orphan }, registry as never, {}), provider };
  }

  it('a pre-#8604 record: Ref and GetAtt both take the live AWS id', async () => {
    const { f, provider } = fetcher(LEGACY, async () => AWS_ID);
    await expect(f.refValue('D')).resolves.toEqual({ ok: true, value: AWS_ID });
    await expect(f.getAtt('D', 'Id')).resolves.toMatchObject({ ok: true, value: AWS_ID });
    expect(provider.getAttribute).toHaveBeenCalled();
  });

  it('a pre-#8604 record the live read cannot answer: both refused alike', async () => {
    const { f } = fetcher(LEGACY, async () => undefined);
    const ref = await f.refValue('D');
    const getAtt = await f.getAtt('D', 'AnomalyDetectorId');
    expect(ref.ok).toBe(false);
    expect(getAtt.ok).toBe(false);
  });

  it('a metric-math detector holding its AWS id serves it with no live read', async () => {
    const math = {
      ...NEW,
      physicalId: 'math:0123456789abcdef',
      properties: { MetricMathAnomalyDetector: { MetricDataQueries: [] } },
    } as ResourceState;
    const { f, provider } = fetcher(math, async () => undefined);
    await expect(f.refValue('D')).resolves.toEqual({ ok: true, value: AWS_ID });
    await expect(f.getAtt('D', 'Id')).resolves.toMatchObject({ ok: true, value: AWS_ID });
    expect(provider.getAttribute).not.toHaveBeenCalled();
  });
});

describe('O4: the orphan secret check reads a pre-#8604 descriptor copy as absent', () => {
  it('a record carrying a secret elsewhere refuses the live id only when the copy is absent', () => {
    const masked = { ...PROPS, Dimensions: [{ Name: 'q', Value: '***' }] };
    expect(
      secretDerivedLiveAttribute({ ...LEGACY, properties: masked } as ResourceState, 'Id')
    ).toBeDefined();
    expect(
      secretDerivedLiveAttribute({ ...NEW, properties: masked } as ResourceState, 'Id')
    ).toBeUndefined();
  });
});

describe('cdkd orphan rewrites a Ref of a detector to its AWS id (both rewrite arms)', () => {
  it.each([
    ['{Ref}', { Ref: 'D' }, AWS_ID],
    ['Fn::Sub ${D}', { 'Fn::Sub': 'id=${D}' }, `id=${AWS_ID}`],
  ])('%s of a pre-#8604 record takes the live AWS id, not the descriptor', async (_n, value, want) => {
    const provider = { getAttribute: vi.fn(async () => AWS_ID) };
    const registry = {
      getProviderFor: () => ({ provider, provisionedBy: 'sdk' }),
      getProvider: () => provider,
    };
    const state = {
      version: STATE_SCHEMA_VERSION_CURRENT,
      stackName: 's',
      region: 'us-east-1',
      resources: {
        D: LEGACY,
        Reader: {
          physicalId: '/p',
          resourceType: 'AWS::SSM::Parameter',
          properties: { Name: '/p', Type: 'String', Value: value },
          dependencies: ['D'],
        },
      },
      outputs: {},
      lastModified: 0,
    } as unknown as StackState;
    const result = await rewriteResourceReferences(state, ['D'], registry as never);
    expect(result.unresolvable).toEqual([]);
    expect(result.state.resources['Reader']?.properties['Value']).toBe(want);
    expect(provider.getAttribute).toHaveBeenCalled();
  });
});
