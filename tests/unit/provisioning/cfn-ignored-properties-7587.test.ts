/**
 * Issue [#7587](https://github.com/go-to-k/cdkd/issues/7587): a key
 * `AWS::Logs::LogGroup` / `AWS::EC2::SecurityGroup` does not have deploys
 * under CloudFormation (measured: the key is ignored) but was routed through
 * Cloud Control, which refuses it. The deploy pre-flight now confirms such a
 * key against the live registry schema and keeps the resource on its SDK
 * provider; a key the live schema HAS keeps the Cloud Control route.
 */
import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';
import { ProviderRegistry } from '../../../src/provisioning/provider-registry.js';
import {
  findActionableSdkUnwired,
  findRoutableUnrecognizedProperties,
  PROPERTY_COVERAGE_BY_TYPE,
} from '../../../src/provisioning/property-coverage.js';
import { resolveCfnIgnoredProperties } from '../../../src/provisioning/cfn-ignored-properties.js';
import {
  isCfnIgnoredProperty,
  resetCfnIgnoredPropertiesForTest,
} from '../../../src/provisioning/cfn-ignored-registry.js';
import {
  CFN_ENFORCED_UNDECLARED_TYPES,
  CFN_IGNORED_UNDECLARED_TYPES,
} from '../../../src/provisioning/undeclared-properties-measured.js';
import { runInStackAwsScope } from '../../../src/utils/stack-aws-scope.js';

const LG = 'AWS::Logs::LogGroup';
const SG = 'AWS::EC2::SecurityGroup';
const BOGUS = 'CdkdBogus7587';
const NONE = new Set<string>();

/** A live schema reader answering `keys` for every type, counting calls. */
function liveSchema(keys: string[] | undefined) {
  return vi.fn(async (_type: string) => (keys === undefined ? undefined : new Set(keys)));
}

function makeRegistry() {
  const registry = new ProviderRegistry();
  const warn = vi.fn();
  const info = vi.fn();
  (registry as unknown as { logger: object }).logger = {
    info,
    warn,
    debug: vi.fn(),
    error: vi.fn(),
  };
  registry.register(LG, { create: vi.fn(), update: vi.fn(), delete: vi.fn() } as never);
  return { registry, warn, info };
}

beforeEach(() => {
  resetCfnIgnoredPropertiesForTest();
});

describe('the measured tables (go-to-k/cdkd#7587)', () => {
  it('lists the measured ignoring types, disjoint from the enforced set, each routable', () => {
    expect([...CFN_IGNORED_UNDECLARED_TYPES].sort()).toEqual([
      SG,
      // Measured with real resources to CREATE_COMPLETE / UPDATE_COMPLETE (#7958).
      'AWS::EC2::SecurityGroupIngress',
      'AWS::ElasticLoadBalancingV2::Listener',
      LG,
      'AWS::Route53::HostedZone',
      'AWS::WAFv2::WebACL',
    ]);
    for (const type of CFN_IGNORED_UNDECLARED_TYPES) {
      expect(CFN_ENFORCED_UNDECLARED_TYPES.has(type), type).toBe(false);
      expect(PROPERTY_COVERAGE_BY_TYPE.get(type)?.ccRouteUnavailable, type).toBe(false);
      // The premise: the bogus key would route today.
      expect(findRoutableUnrecognizedProperties(type, { [BOGUS]: 'x' }, NONE), type).toEqual([BOGUS]);
    }
  });
});

describe('the #7958 ignoring types stay on the SDK route', () => {
  it.each([
    'AWS::EC2::SecurityGroupIngress',
    'AWS::ElasticLoadBalancingV2::Listener',
    'AWS::Route53::HostedZone',
    'AWS::WAFv2::WebACL',
  ])('%s: a key the live schema lacks is recorded and no longer routes', async (type) => {
    const live = liveSchema([]);
    await resolveCfnIgnoredProperties(
      [{ resourceType: type, properties: { [BOGUS]: 'x' } }],
      undefined,
      NONE,
      live
    );
    expect(live).toHaveBeenCalledWith(type);
    expect(isCfnIgnoredProperty(type, BOGUS)).toBe(true);
    expect(findRoutableUnrecognizedProperties(type, { [BOGUS]: 'x' }, NONE)).toEqual([]);
    expect(findActionableSdkUnwired(type, { [BOGUS]: 'x' }, NONE)).toEqual([]);
  });
});

describe('resolveCfnIgnoredProperties (go-to-k/cdkd#7587)', () => {
  it('keeps a key the live schema lacks too off the Cloud Control route, one call per type', async () => {
    const live = liveSchema(['LogGroupName', 'RetentionInDays']);
    await resolveCfnIgnoredProperties(
      [
        { resourceType: LG, properties: { LogGroupName: 'a', [BOGUS]: 'x' } },
        { resourceType: LG, properties: { LogGroupName: 'b', [BOGUS]: 'y' } },
        { resourceType: SG, properties: { GroupDescription: 'd', [BOGUS]: 'z' } },
      ],
      undefined,
      NONE,
      live
    );
    expect(live.mock.calls.map((c) => c[0]).sort()).toEqual([SG, LG]);
    expect(isCfnIgnoredProperty(LG, BOGUS)).toBe(true);
    expect(isCfnIgnoredProperty(SG, BOGUS)).toBe(true);
    expect(findRoutableUnrecognizedProperties(LG, { [BOGUS]: 'x' }, NONE)).toEqual([]);
    expect(findActionableSdkUnwired(LG, { [BOGUS]: 'x' }, NONE)).toEqual([]);
  });

  it('keeps the Cloud Control route for a key the live schema has (published after the snapshot)', async () => {
    await resolveCfnIgnoredProperties(
      [{ resourceType: LG, properties: { [BOGUS]: 'x' } }],
      undefined,
      NONE,
      liveSchema([BOGUS])
    );
    expect(isCfnIgnoredProperty(LG, BOGUS)).toBe(false);
    expect(findRoutableUnrecognizedProperties(LG, { [BOGUS]: 'x' }, NONE)).toEqual([BOGUS]);
  });

  it('keeps today’s route when the live schema cannot be read', async () => {
    await resolveCfnIgnoredProperties(
      [{ resourceType: LG, properties: { [BOGUS]: 'x' } }],
      undefined,
      NONE,
      liveSchema(undefined)
    );
    expect(findRoutableUnrecognizedProperties(LG, { [BOGUS]: 'x' }, NONE)).toEqual([BOGUS]);
  });

  it('makes no call without a route-driving key on an ignoring type', async () => {
    const live = liveSchema([]);
    await resolveCfnIgnoredProperties(
      [
        // An ordinary bag.
        { resourceType: LG, properties: { LogGroupName: 'a', RetentionInDays: 7 } },
        // An enforced type: the #7573 pre-flight's concern.
        { resourceType: 'AWS::SNS::Topic', properties: { [BOGUS]: 'x' } },
        // Recorded unchanged: already stays on the SDK route.
        { resourceType: LG, properties: { [BOGUS]: 'x' }, previousProperties: { [BOGUS]: 'x' } },
        // A read-only key does not route.
        { resourceType: LG, properties: { Arn: 'x' } },
        // An `Fn::If` the conditions resolve to AWS::NoValue is absent.
        {
          resourceType: SG,
          properties: { [BOGUS]: { 'Fn::If': ['C', 'x', { Ref: 'AWS::NoValue' }] } },
        },
      ],
      { C: false },
      NONE,
      live
    );
    // An allow-listed (`--prefer-sdk-route`) key stays on the SDK route already.
    await resolveCfnIgnoredProperties(
      [{ resourceType: LG, properties: { [BOGUS]: 'x' } }],
      undefined,
      new Set([`${LG}:${BOGUS}`]),
      live
    );
    expect(live).not.toHaveBeenCalled();
  });

  it('reads the live schema for a recorded key whose raw value still holds an intrinsic', async () => {
    const live = liveSchema([]);
    await resolveCfnIgnoredProperties(
      [
        {
          resourceType: LG,
          properties: { [BOGUS]: { Ref: 'P' } },
          previousProperties: { [BOGUS]: 'old' },
        },
      ],
      undefined,
      NONE,
      live
    );
    expect(live).toHaveBeenCalledTimes(1);
    expect(isCfnIgnoredProperty(LG, BOGUS)).toBe(true);
  });

  it('confirms a key per region: another region still reads its own live schema', async () => {
    const inRegion = <T>(region: string, fn: () => T): T =>
      runInStackAwsScope({ region } as Parameters<typeof runInStackAwsScope>[0], fn);
    const resources = [{ resourceType: LG, properties: { [BOGUS]: 'x' } }];
    await inRegion('us-east-1', () =>
      resolveCfnIgnoredProperties(resources, undefined, NONE, liveSchema([]))
    );
    expect(inRegion('us-east-1', () => isCfnIgnoredProperty(LG, BOGUS))).toBe(true);
    // Published in eu-west-1 already: that region keeps the Cloud Control route.
    const live = liveSchema([BOGUS]);
    await inRegion('eu-west-1', () => resolveCfnIgnoredProperties(resources, undefined, NONE, live));
    expect(live).toHaveBeenCalledTimes(1);
    expect(inRegion('eu-west-1', () => isCfnIgnoredProperty(LG, BOGUS))).toBe(false);
    expect(
      inRegion('eu-west-1', () => findRoutableUnrecognizedProperties(LG, { [BOGUS]: 'x' }, NONE))
    ).toEqual([BOGUS]);
  });

  it('makes no second call for a key already confirmed', async () => {
    const live = liveSchema([]);
    const resources = [{ resourceType: LG, properties: { [BOGUS]: 'x' } }];
    await resolveCfnIgnoredProperties(resources, undefined, NONE, live);
    await resolveCfnIgnoredProperties(resources, undefined, NONE, live);
    expect(live).toHaveBeenCalledTimes(1);
  });
});

describe('routing and the warn for a confirmed key (go-to-k/cdkd#7587)', () => {
  it('routes a new resource to its SDK provider and warns the key will NOT reach AWS', async () => {
    await resolveCfnIgnoredProperties(
      [{ resourceType: LG, properties: { [BOGUS]: 'x' } }],
      undefined,
      NONE,
      liveSchema([])
    );
    const { registry, warn, info } = makeRegistry();
    expect(
      registry.getProviderFor({ resourceType: LG, properties: { LogGroupName: 'a', [BOGUS]: 'x' } })
        .provisionedBy
    ).toBe('sdk');
    registry.reportSdkUnwiredDecisions([
      { logicalId: 'Group', resourceType: LG, properties: { LogGroupName: 'a', [BOGUS]: 'x' } },
    ]);
    expect(info.mock.calls.map((c) => String(c[0])).join('\n')).not.toContain('routing via Cloud Control');
    const lines = warn.mock.calls.map((c) => String(c[0])).filter((l) => l.includes(BOGUS));
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain('Group (AWS::Logs::LogGroup): a property will NOT reach AWS');
    expect(lines[0]).toContain(
      "in neither cdkd's CFn schema snapshot nor this type's live CloudFormation registry schema"
    );
  });

  it('still routes an unconfirmed key via Cloud Control (control)', () => {
    const { registry } = makeRegistry();
    expect(
      registry.getProviderFor({ resourceType: LG, properties: { [BOGUS]: 'x' } }).provisionedBy
    ).toBe('cc-api');
  });
});
